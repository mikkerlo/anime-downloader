<script setup lang="ts">
import { ref, reactive, computed, watch, onBeforeUnmount } from 'vue';
import { storeToRefs } from 'pinia';
import AnimeCard from '../shared/AnimeCard.vue';
import OfflineNotice from '../shared/OfflineNotice.vue';
import SearchFilterPanel from '../search/SearchFilterPanel.vue';
import ActiveFilterChips from '../search/ActiveFilterChips.vue';
import { useLibraryStore } from '../../stores/library';
import { useOfflineStore } from '../../stores/offline';
import { useSearchStore, type SearchPanelFilters } from '../../stores/search';
import { useTrackersStore } from '../../stores/trackers';
import { POSTER_SCHEME } from '../../utils';
import { useScrollRestoration } from '../../composables/use-scroll-restoration';

const libraryStore = useLibraryStore();
// Back/Forward restores this page's scroll (#805).
const scrollRoot = ref<HTMLElement | null>(null);
useScrollRestoration(scrollRoot, 'search:');
// The cards' list-status pill (#783): the primary's live status, by smotret id.
const trackersStore = useTrackersStore();
const { isOffline } = storeToRefs(useOfflineStore());
// The remote search's filters, submitted query and pages (#798). The store
// outlives this view's state only across a remount; Search is `v-show`.
const searchStore = useSearchStore();
const {
  filters,
  results,
  next,
  loading,
  loadingMore,
  error: remoteError,
  moreError,
  searched,
  isActive: filtersActive,
  activeChips,
  hiddenCount,
  errorSource,
  errorReason
} = storeToRefs(searchStore);
// Shikimori titles smotret-anime doesn't have (#798 S2) can't be opened or
// downloaded, so main leaves them out and counts them.
const hiddenText = computed(() =>
  hiddenCount.value === 1
    ? "1 matching title isn't on smotret-anime, so it's not available to download."
    : `${hiddenCount.value} matching titles aren't on smotret-anime, so they're not available to download.`
);
// A search submitted offline, or a filter changed offline, runs once on the
// next online edge (#568).
let pendingOfflineQuery = false;
watch(isOffline, (offline) => {
  if (!offline && pendingOfflineQuery) {
    pendingOfflineQuery = false;
    void runSearch();
  }
});

const query = ref('');
const searchInput = ref<HTMLInputElement | null>(null);

function focusInput(): void {
  searchInput.value?.focus();
  searchInput.value?.select();
}

defineExpose({ focusInput });
const starredIds = reactive(new Set<number>());
const priorityIds = reactive(new Set<number>());

// The filter panel, collapsed by default. A filter change re-runs after a
// 400 ms debounce, with the last submitted query, never the box's unsubmitted
// text.
const filtersOpen = ref(false);
// The genres smotret shows only to a signed-in caller are offered while a
// smotret-anime token is set. There is no settings broadcast, so it is read
// on mount and each time the panel opens; signed out, those genres go.
const smotretSignedIn = ref(false);
async function checkSignedIn(): Promise<void> {
  try {
    const token = await window.api.getSetting('token');
    smotretSignedIn.value = typeof token === 'string' && token.trim() !== '';
  } catch {
    smotretSignedIn.value = false;
  }
  if (!smotretSignedIn.value) searchStore.dropSignedInGenres();
}
void checkSignedIn();

function toggleFilters(): void {
  filtersOpen.value = !filtersOpen.value;
  if (filtersOpen.value) void checkSignedIn();
}
const FILTER_DEBOUNCE_MS = 400;
let filterTimer: ReturnType<typeof setTimeout> | null = null;

function cancelFilterRun(): void {
  if (filterTimer !== null) clearTimeout(filterTimer);
  filterTimer = null;
}

watch(
  filters,
  () => {
    cancelFilterRun();
    filterTimer = setTimeout(() => {
      filterTimer = null;
      onFiltersChanged();
    }, FILTER_DEBOUNCE_MS);
  },
  { deep: true }
);
// A change made just before an unmount must not run against the torn-down view.
onBeforeUnmount(cancelFilterRun);

function onFiltersChanged(): void {
  if (!searchStore.query && !filtersActive.value) {
    // Nothing left to search: back to the start.
    pendingOfflineQuery = false;
    searchStore.reset();
    clearLocal();
    return;
  }
  void runSearch();
}

function setFilter(key: keyof SearchPanelFilters, value: unknown): void {
  searchStore.setFilter(key, value as never);
}

// Local search over the titles this PC has (#571). Offline it replaces the
// remote results; online it is the "In your library" section above them.
const LOCAL_MIN_CODE_POINTS = 2;
const LOCAL_SECTION_MAX = 6;
const STATUS_CHIPS: { id: ShikiUserRateStatus; label: string }[] = [
  { id: 'watching', label: 'Watching' },
  { id: 'rewatching', label: 'Rewatching' },
  { id: 'planned', label: 'Planned' },
  { id: 'completed', label: 'Completed' },
  { id: 'on_hold', label: 'On hold' },
  { id: 'dropped', label: 'Dropped' }
];
const SOURCE_LABELS: Record<Exclude<LocalSource['kind'], 'shared'>, string> = {
  starred: 'Starred',
  downloaded: 'Downloaded',
  watching: 'Watching'
};

// A drive title (#583) names its library; the name is drive input, rendered as text.
function badgeLabel(s: LocalSource): string {
  return s.kind === 'shared' ? `On ${s.libraryName}` : SOURCE_LABELS[s.kind];
}

function badgeKey(s: LocalSource): string {
  return s.kind === 'shared' ? `shared:${s.libraryId}` : s.kind;
}

// `localAll` is the unfiltered hit list the chips are built from; the chips
// re-query main with `genre` / `status`.
const localAll = ref<LocalSearchResult[]>([]);
const localResults = ref<LocalSearchResult[]>([]);
const localSearched = ref(false);
const corpusSize = ref(0);
const tooShort = ref(false);
const showAllLocal = ref(false);
const genreFilter = ref<string | null>(null);
const statusFilter = ref<ShikiUserRateStatus | null>(null);
let localQuery = '';
let localGeneration = 0;
let filterGeneration = 0;
// The `localGeneration` whose results are on screen.
let landedGeneration = 0;

const genreChips = computed(() =>
  Array.from(new Set(localAll.value.flatMap((a) => a.genres))).sort((a, b) => a.localeCompare(b))
);
// `listStatus` is the primary tracker's status (#698), in the canonical
// vocabulary, so the chips are the same for every tracker.
const statusChips = computed(() =>
  STATUS_CHIPS.filter((s) => localAll.value.some((a) => a.listStatus === s.id))
);
const shownLocal = computed(() =>
  isOffline.value || showAllLocal.value
    ? localResults.value
    : localResults.value.slice(0, LOCAL_SECTION_MAX)
);
// Remote results already shown in "In your library" are dropped by id. With a
// filter active the section is hidden, so nothing is dropped.
const remoteResults = computed(() => {
  const shown = new Set(shownLocal.value.map((a) => a.id));
  return results.value.filter((a) => !shown.has(a.id));
});

// The Starred badge follows the star, not the snapshot the search returned.
function badgesOf(a: LocalSearchResult): LocalSource[] {
  const rest = a.localSources.filter((s) => s.kind !== 'starred');
  return starredIds.has(a.id) ? [{ kind: 'starred' }, ...rest] : rest;
}

// A title on this PC and on a drive asks for the bare poster form, which main
// serves from the drive on a poster-cache miss (#629). A drive-only result
// already points at its library's own poster.
function posterOnDrive(a: LocalSearchResult): boolean {
  return (
    a.localSources.some((s) => s.kind === 'shared') &&
    !a.posterUrlSmall.startsWith(`${POSTER_SCHEME}shared/`)
  );
}

function clearLocal(): void {
  localGeneration++;
  localAll.value = [];
  localResults.value = [];
  localSearched.value = false;
  corpusSize.value = 0;
}

async function loadPriority(): Promise<void> {
  const priority = await window.api.libraryGetPriority();
  priorityIds.clear();
  for (const id of priority) priorityIds.add(Number(id));
}

async function runLocal(q: string): Promise<void> {
  const generation = ++localGeneration;
  genreFilter.value = null;
  statusFilter.value = null;
  showAllLocal.value = false;
  try {
    const [response] = await Promise.all([window.api.searchLocal(q), libraryStore.loadPosterIds()]);
    if (generation !== localGeneration) return;
    landedGeneration = generation;
    localQuery = q;
    localAll.value = response.results;
    localResults.value = response.results;
    corpusSize.value = response.corpusSize;
    localSearched.value = true;
    for (const a of response.results) {
      if (a.localSources.some((s) => s.kind === 'starred')) starredIds.add(a.id);
      else starredIds.delete(a.id);
    }
  } catch (err) {
    console.error('Local search failed:', err);
    if (generation === localGeneration) clearLocal();
  }
}

async function setLocalFilter(
  genre: string | null,
  status: ShikiUserRateStatus | null
): Promise<void> {
  // A filter refines the landed query; it never supersedes an in-flight one.
  // While a newer search is in flight the old chips are inert, and a filter
  // already in flight yields to any search submitted after it.
  if (!localSearched.value || localGeneration !== landedGeneration) return;
  genreFilter.value = genre;
  statusFilter.value = status;
  const base = localGeneration;
  const generation = ++filterGeneration;
  try {
    const response = await window.api.searchLocal(localQuery, {
      ...(genre ? { genre } : {}),
      ...(status ? { status } : {})
    });
    if (generation === filterGeneration && base === localGeneration) {
      localResults.value = response.results;
    }
  } catch (err) {
    console.error('Local search failed:', err);
  }
}

function submit(): void {
  searchStore.setQuery(query.value);
  void runSearch();
}

// The submitted query with the current filters. An empty query is a search
// too when a filter is set: that is browsing (#798).
async function runSearch(): Promise<void> {
  cancelFilterRun();
  const q = searchStore.query;
  const filtered = filtersActive.value;
  if (!q && !filtered) return;
  const short = [...q].length < LOCAL_MIN_CODE_POINTS;
  if (isOffline.value) {
    pendingOfflineQuery = true;
    tooShort.value = !!q && short;
    if (!q || short) {
      clearLocal();
      return;
    }
    await Promise.all([runLocal(q), loadPriority().catch(() => {})]);
    return;
  }

  tooShort.value = false;
  // "In your library" is a title-match aid: it runs only for a query with no
  // filter. Its query goes first, so its section paints while the remote loads.
  let localDone: Promise<void> = Promise.resolve();
  if (short || filtered) clearLocal();
  else localDone = runLocal(q);
  if (await searchStore.run()) await overlay(results.value, true);
  await localDone;
}

// The star/priority overlay on its own (#781): its failure keeps the results.
// "Load more" passes the appended rows only.
async function overlay(rows: AdvancedSearchResult[], withPriority: boolean): Promise<void> {
  try {
    // One call for the whole priority list, cheaper than the N sequential
    // `libraryHas` round-trips below, which predate it.
    if (withPriority) await loadPriority();
    for (const anime of rows) {
      if (await window.api.libraryHas(anime.id)) {
        starredIds.add(anime.id);
      } else {
        starredIds.delete(anime.id);
      }
    }
  } catch (err) {
    console.error('Search star overlay failed:', err);
  }
}

async function loadMore(): Promise<void> {
  await overlay(await searchStore.loadMore(), false);
}

async function retry(): Promise<void> {
  const firstPage = !moreError.value;
  await overlay(await searchStore.retry(), firstPage);
}

// The `library` record shape: a search row carries the filters' extra fields
// (#798), and starring stores the card as given, so only these keys go.
function searchCard(a: AnimeSearchResult): AnimeSearchResult {
  const { id, title, titles, posterUrlSmall, numberOfEpisodes, type, typeTitle, year, season } = a;
  return { id, title, titles, posterUrlSmall, numberOfEpisodes, type, typeTitle, year, season };
}

// A local hit without its search-only fields, so starring it from here stores
// the same record a remote card would. A drive title's poster is stored as
// `anime-poster://<id>`, as the Shared Libraries tab stars it: that form keeps
// serving from the snapshot cache once the drive is unplugged (#582).
function plain(a: LocalSearchResult): AnimeSearchResult {
  const card = searchCard(a);
  if (a.posterUrlSmall.startsWith(`${POSTER_SCHEME}shared/`)) {
    card.posterUrlSmall = `${POSTER_SCHEME}${a.id}`;
  }
  return card;
}

async function toggleStar(anime: AnimeSearchResult): Promise<void> {
  const inLibrary = await window.api.libraryToggle(JSON.parse(JSON.stringify(anime)));
  if (inLibrary) {
    starredIds.add(anime.id);
  } else {
    starredIds.delete(anime.id);
    // Un-starring drops the id from the priority list main-side.
    priorityIds.delete(anime.id);
  }
}

async function togglePriority(anime: AnimeSearchResult): Promise<void> {
  const next = await window.api.librarySetPriority(
    JSON.parse(JSON.stringify(anime)),
    !priorityIds.has(anime.id)
  );
  priorityIds.clear();
  for (const id of next) priorityIds.add(Number(id));
  // Prioritizing also stars, so the star fills in the same tick.
  if (priorityIds.has(anime.id)) starredIds.add(anime.id);
}
</script>

<template>
  <main class="search-view">
    <header class="topbar">
      <h2>Search</h2>
      <span v-if="searched && !loading && !isOffline" class="sub" data-testid="search-count"
        >· {{ results.length }}{{ next ? '+' : '' }} titles</span
      >
      <span
        v-else-if="isOffline && !(localSearched && corpusSize === 0)"
        class="sub"
        data-testid="local-subtitle"
        >· Showing titles saved on this PC</span
      >
    </header>
    <div ref="scrollRoot" class="body">
      <div class="search-row">
        <form class="search-wrap" @submit.prevent="submit">
          <svg
            class="search-icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
            />
          </svg>
          <input
            ref="searchInput"
            v-model="query"
            type="text"
            class="search-input"
            placeholder="Search anime by title…"
          />
        </form>
        <button
          type="button"
          class="filters-toggle"
          :class="{ open: filtersOpen }"
          :aria-expanded="filtersOpen"
          data-testid="filters-toggle"
          @click="toggleFilters"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            aria-hidden="true"
          >
            <path stroke-linecap="round" stroke-linejoin="round" d="M3 5h18M6 12h12M10 19h4" />
          </svg>
          Filters
          <span v-if="activeChips.length > 0" class="tab-badge" data-testid="filters-count">{{
            activeChips.length
          }}</span>
        </button>
      </div>
      <SearchFilterPanel
        v-if="filtersOpen"
        :filters="filters"
        :disabled="isOffline"
        :signed-in="smotretSignedIn"
        @set="setFilter"
      />
      <ActiveFilterChips
        :chips="activeChips"
        @remove="searchStore.clearFilter"
        @clear-all="searchStore.clearAll"
      />

      <template v-if="isOffline">
        <div v-if="tooShort" class="status-text" data-testid="local-too-short">
          Type at least 2 characters
        </div>
        <OfflineNotice
          v-else-if="localSearched && corpusSize === 0"
          reason="Search needs an internet connection"
        />
        <template v-else-if="localSearched">
          <div
            v-if="genreChips.length > 0 || statusChips.length > 0"
            class="filter-row"
            data-testid="local-chips"
          >
            <div v-if="genreChips.length > 0" class="pill-tabs" data-testid="genre-chips">
              <button
                class="pill-tab"
                :class="{ active: genreFilter === null }"
                @click="setLocalFilter(null, statusFilter)"
              >
                All genres
              </button>
              <button
                v-for="g in genreChips"
                :key="g"
                class="pill-tab"
                :class="{ active: genreFilter === g }"
                @click="setLocalFilter(g, statusFilter)"
              >
                {{ g }}
              </button>
            </div>
            <div v-if="statusChips.length > 0" class="pill-tabs" data-testid="status-chips">
              <button
                class="pill-tab"
                :class="{ active: statusFilter === null }"
                @click="setLocalFilter(genreFilter, null)"
              >
                Any status
              </button>
              <button
                v-for="s in statusChips"
                :key="s.id"
                class="pill-tab"
                :class="{ active: statusFilter === s.id }"
                @click="setLocalFilter(genreFilter, s.id)"
              >
                {{ s.label }}
              </button>
            </div>
          </div>
        </template>
        <div v-else class="status-text">Search titles saved on this PC.</div>
      </template>

      <section v-if="shownLocal.length > 0" class="local-section" data-testid="local-section">
        <div v-if="!isOffline" class="section-head">
          <h3>In your library</h3>
          <span class="muted">{{ localResults.length }} saved on this PC</span>
          <button
            v-if="localResults.length > LOCAL_SECTION_MAX"
            type="button"
            class="show-all"
            data-testid="local-show-all"
            @click="showAllLocal = !showAllLocal"
          >
            {{ showAllLocal ? 'Show less' : 'Show all' }}
          </button>
        </div>
        <div class="poster-grid local-grid">
          <div
            v-for="anime in shownLocal"
            :key="anime.id"
            class="local-card"
            data-testid="local-card"
          >
            <AnimeCard
              :anime="anime"
              :starred="starredIds.has(anime.id)"
              :prioritized="priorityIds.has(anime.id)"
              :on-drive="posterOnDrive(anime)"
              :list-rate="trackersStore.cardRateFor(anime.id)"
              @toggle-star="toggleStar(plain(anime))"
              @toggle-priority="togglePriority(plain(anime))"
              @click="libraryStore.openAnime(anime.id, undefined, plain(anime))"
            />
            <div class="local-badges">
              <span
                v-for="s in badgesOf(anime)"
                :key="badgeKey(s)"
                class="local-badge"
                :class="`src-${s.kind}`"
                :data-testid="s.kind === 'shared' ? 'drive-badge' : undefined"
                :title="s.kind === 'shared' ? badgeLabel(s) : undefined"
                ><svg
                  v-if="s.kind === 'shared'"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  width="11"
                  height="11"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M4 14h16v5a1 1 0 01-1 1H5a1 1 0 01-1-1v-5zm0 0l2.5-9h11L20 14M8 17h.01"
                  /></svg
                ><span class="badge-text">{{ badgeLabel(s) }}</span></span
              >
            </div>
          </div>
        </div>
      </section>
      <div
        v-else-if="isOffline && localSearched && corpusSize > 0"
        class="empty-state"
        data-testid="local-empty"
      >
        <div class="es-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
            />
          </svg>
        </div>
        <p>Nothing saved on this PC matches</p>
      </div>

      <template v-if="!isOffline">
        <div
          v-if="shownLocal.length > 0 && (loading || remoteResults.length > 0)"
          class="section-head remote-head"
        >
          <h3>Search results</h3>
        </div>
        <div v-if="loading" class="status-text">Searching…</div>
        <div v-else-if="remoteResults.length > 0" class="poster-grid remote-grid">
          <AnimeCard
            v-for="anime in remoteResults"
            :key="anime.id"
            :anime="anime"
            :starred="starredIds.has(anime.id)"
            :prioritized="priorityIds.has(anime.id)"
            :list-rate="trackersStore.cardRateFor(anime.id)"
            @toggle-star="toggleStar(searchCard(anime))"
            @toggle-priority="togglePriority(searchCard(anime))"
            @click="libraryStore.openAnime(anime.id, undefined, searchCard(anime))"
          />
        </div>
        <div v-else-if="remoteError" class="empty-state" data-testid="search-remote-error">
          <div class="es-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"
              />
            </svg>
          </div>
          <p v-if="errorSource === 'shikimori'">
            Couldn't reach Shikimori for {{ errorReason }}. {{ remoteError }}
          </p>
          <p v-else>Couldn't search smotret-anime. {{ remoteError }}</p>
          <button type="button" class="retry-btn" data-testid="search-retry" @click="retry">
            Retry
          </button>
        </div>
        <div v-else-if="searched && shownLocal.length === 0" class="empty-state">
          <div class="es-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
              />
            </svg>
          </div>
          <p v-if="next">No matches yet. Load more to keep looking.</p>
          <p v-else>No titles match your search.</p>
        </div>
        <div v-else-if="!searched" class="status-text">Search for anime to get started.</div>

        <p
          v-if="!loading && searched && !remoteError && hiddenCount > 0"
          class="hidden-count"
          data-testid="search-hidden-count"
        >
          {{ hiddenText }}
        </p>
        <div v-if="!loading && searched && !remoteError" class="more-row">
          <div v-if="moreError" class="more-error" data-testid="search-more-error">
            <span v-if="errorSource === 'shikimori'"
              >Couldn't load more from Shikimori for {{ errorReason }}. {{ moreError }}</span
            >
            <span v-else>Couldn't load more from smotret-anime. {{ moreError }}</span>
            <button type="button" class="retry-btn" data-testid="search-more-retry" @click="retry">
              Retry
            </button>
          </div>
          <button
            v-else-if="next"
            type="button"
            class="retry-btn"
            data-testid="search-load-more"
            :disabled="loadingMore"
            @click="loadMore"
          >
            {{ loadingMore ? 'Loading…' : 'Load more' }}
          </button>
        </div>
      </template>
    </div>
  </main>
</template>

<style scoped>
.search-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-width: 0;
}

.topbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 var(--pad-x);
  height: 64px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg) 86%, transparent);
  backdrop-filter: blur(8px);
}

.topbar h2 {
  font-family: var(--font-display);
  font-size: 1.32rem;
  font-weight: 700;
  letter-spacing: -0.015em;
}

.topbar .sub {
  color: var(--text-3);
  font-size: 0.85rem;
}

.body {
  flex: 1;
  overflow-y: auto;
  padding: var(--pad-y) var(--pad-x) 48px;
}

.search-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.search-wrap {
  position: relative;
  flex: 1;
  max-width: 560px;
}

.filters-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 11px 15px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-input);
  color: var(--text-2);
  font: inherit;
  font-size: 0.88rem;
  font-weight: 600;
  cursor: pointer;
}

.filters-toggle svg {
  width: 16px;
  height: 16px;
}

.filters-toggle:hover,
.filters-toggle.open {
  color: var(--text);
  border-color: var(--border-strong);
}

.filters-toggle .tab-badge {
  margin-left: 0;
  background: var(--accent);
}

.more-row {
  display: flex;
  justify-content: center;
  margin-top: 22px;
}

.hidden-count {
  margin-top: 16px;
  text-align: center;
  color: var(--text-3);
  font-size: 0.86rem;
}

.more-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  color: var(--text-3);
  font-size: 0.9rem;
}

.retry-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border-strong);
  padding: 8px 14px;
  border-radius: var(--radius-btn);
  font-size: 0.86rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
}

.retry-btn:hover:not(:disabled) {
  background: var(--surface-3);
}

.retry-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.search-icon {
  position: absolute;
  left: 15px;
  top: 50%;
  transform: translateY(-50%);
  width: 19px;
  height: 19px;
  color: var(--text-3);
  pointer-events: none;
}

.search-input {
  width: 100%;
  padding: 12px 16px 12px 44px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-input);
  color: var(--text);
  font-size: 0.95rem;
  font-family: inherit;
  outline: none;
  transition: all 0.15s;
}

.search-input::placeholder {
  color: var(--text-faint);
}

.search-input:focus {
  border-color: var(--accent);
  background: var(--surface-2);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.filter-row {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
  margin-top: 16px;
}

.poster-grid {
  margin-top: 22px;
}

.local-section {
  margin-top: 22px;
}

.section-head {
  display: flex;
  align-items: baseline;
  gap: 12px;
}

.section-head h3 {
  font-family: var(--font-display);
  font-size: 1.04rem;
  font-weight: 700;
}

.section-head .muted {
  font-size: 0.82rem;
  color: var(--text-3);
}

.local-section .poster-grid {
  margin-top: 14px;
}

.remote-head {
  margin-top: 30px;
}

.show-all {
  margin-left: auto;
  background: none;
  border: none;
  color: var(--accent);
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
}

.show-all:hover {
  text-decoration: underline;
}

.local-card {
  position: relative;
}

.local-badges {
  position: absolute;
  top: 8px;
  left: 8px;
  right: 40px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  pointer-events: none;
}

.local-badge {
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  background: color-mix(in srgb, var(--bg-deep) 70%, transparent);
  backdrop-filter: blur(4px);
}

.local-badge.src-starred {
  color: var(--st-orange);
}

.local-badge.src-downloaded {
  color: var(--st-green);
}

.local-badge.src-watching {
  color: var(--st-blue);
}

.local-badge.src-shared {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  color: var(--st-purple);
}

.local-badge.src-shared svg {
  flex-shrink: 0;
}

.local-badge.src-shared .badge-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.status-text {
  text-align: center;
  color: var(--text-faint);
  font-size: 1.05rem;
  padding-top: 80px;
}
</style>
