<script setup lang="ts">
// The Activity history page (#864): one tracker's own history, as its website
// shows it. Two trackers are never merged, since each holds its own copy of
// what the app's sync wrote. Actions arrive typed, so no tracker HTML is
// ever rendered here. `docs/trackers.md` § Activity history has the rules.
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { TRACKER_LABELS } from '@shared/trackers/labels';
import { userHistoryUrl } from '@shared/trackers/friend-links';
import { MAX_HISTORY_PAGES } from '@shared/trackers/history';
import OfflineNotice from '../shared/OfflineNotice.vue';
import TitleName from '../shared/TitleName';
import { connectedSources } from '../shared/view-sources';
import { useLibraryStore } from '../../stores/library';
import { useOfflineStore } from '../../stores/offline';
import { useTrackersStore } from '../../stores/trackers';
import { useActivityHistory } from '../../composables/use-activity-history';
import { useScrollRestoration } from '../../composables/use-scroll-restoration';
import { nameTooltip, shownName } from '../../composables/use-title-language';
import { historyActionText } from '../../lib/history-actions';
import {
  clockTime,
  dayLabel,
  filterHistory,
  filtersFor,
  groupByDay,
  sortHistory,
  type HistoryFilter
} from '../../lib/history-timeline';
import { LIST_META, listLabel } from '../../lib/list-status';
import { formatAgo } from '../../utils';

/** Pages the sentinel may read in a row before the user scrolls again. */
const MAX_AUTO_PAGES = 3;

const libraryStore = useLibraryStore();
const { currentView, activeAnimeId } = storeToRefs(libraryStore);
const trackersStore = useTrackersStore();
const { accounts, accountsLoaded, connected, primary, ratesByTracker } = storeToRefs(trackersStore);
const { isOffline } = storeToRefs(useOfflineStore());

// Back/Forward restores this page's scroll (#805).
const scrollRoot = ref<HTMLElement | null>(null);
useScrollRestoration(scrollRoot, 'activity-history:');

const shown = computed(
  () => currentView.value === 'activity-history' && activeAnimeId.value === null
);

// The header's pick, as the list page's: it resets when the primary changes,
// and a disconnected pick falls back to the default.
const sources = computed(() => connectedSources('history', connected.value));
const picked = ref<TrackerId | null>(null);
const source = computed<TrackerId | null>(() => {
  if (picked.value && sources.value.includes(picked.value)) return picked.value;
  if (primary.value && sources.value.includes(primary.value)) return primary.value;
  return sources.value[0] ?? null;
});
watch(primary, () => {
  picked.value = null;
});
watch(sources, (ids) => {
  if (picked.value && !ids.includes(picked.value)) picked.value = null;
});
function onPick(event: Event): void {
  picked.value = (event.target as HTMLSelectElement).value as TrackerId;
}

const userOf = (id: TrackerId): TrackerUser | null =>
  accounts.value.find((a) => a.trackerId === id)?.user ?? null;
const trackerName = computed(() => (source.value ? TRACKER_LABELS[source.value] : ''));

const { state, canLoadMore, loadFirst, loadMore } = useActivityHistory({
  source,
  userIdOf: (id) => userOf(id)?.id,
  shown,
  isOffline
});

const filter = ref<HistoryFilter>('all');
const filters = computed(() => (source.value ? filtersFor(source.value) : []));
watch(filters, (list) => {
  if (!list.some((f) => f.id === filter.value)) filter.value = 'all';
});

// Moves on every load and visit, so "Today" doesn't outlive the day.
const now = ref(new Date());
watch([shown, () => state.value?.rows], () => {
  now.value = new Date();
});

const sorted = computed(() => sortHistory(state.value?.rows ?? []));
const visible = computed(() => filterHistory(sorted.value, filter.value));
const days = computed(() => groupByDay(visible.value, now.value));
const hasRows = computed(() => sorted.value.length > 0);
const oldestDay = computed(() => {
  const last = sorted.value[sorted.value.length - 1];
  return last ? dayLabel(new Date(last.createdAt), now.value) : '';
});

const showStamp = computed(
  () => !!state.value && state.value.fetchedAt !== null && (state.value.stale || isOffline.value)
);
// Nothing was ever saved here, and nothing could be asked.
const offlineEmpty = computed(
  () => !!state.value?.loaded && !hasRows.value && state.value.stale && !state.value.error
);
const errorText = computed(() => {
  const s = state.value;
  if (!s?.error) return '';
  return s.sessionExpired ? `${trackerName.value}: session expired` : s.error;
});
// Past the last page the app reads, the tracker's own page has the rest.
const olderUrl = computed(() => {
  const s = state.value;
  const user = source.value ? userOf(source.value) : null;
  if (!s || !user || s.stale || !s.hasMore || s.nextPage <= MAX_HISTORY_PAGES) return null;
  return userHistoryUrl(source.value!, user.nickname);
});
const atEnd = computed(() => {
  const s = state.value;
  return !!s && s.loaded && !s.stale && !s.error && !s.hasMore && hasRows.value;
});

// "Recently added": each title's status on this tracker now. None before that
// tracker's rates have loaded, and none for a title without a MAL id.
interface Pill {
  text: string;
  chip: string;
}
const pills = computed(() => {
  const out = new Map<number, Pill>();
  const id = source.value;
  if (filter.value !== 'added' || !id || ratesByTracker.value[id] === undefined) return out;
  for (const e of visible.value) {
    if (e.malId === null) continue;
    const status = trackersStore.rateFor(id, e.malId)?.status;
    out.set(
      e.id,
      status
        ? { text: listLabel(status), chip: LIST_META[status]?.chip ?? 'neutral' }
        : { text: 'Not on your list', chip: 'neutral' }
    );
  }
  return out;
});

function statusChip(action: TrackerHistoryAction): string | null {
  return action.kind === 'status' ? (LIST_META[action.status]?.chip ?? 'neutral') : null;
}

function openRow(entry: TrackerHistoryEntry): void {
  if (entry.smotretAnime) {
    libraryStore.openAnime(entry.smotretAnime.id, undefined, entry.smotretAnime);
  } else if (entry.titleUrl) {
    void window.api.shellOpenExternal(entry.titleUrl);
  }
}

function openExternal(url: string): void {
  void window.api.shellOpenExternal(url);
}

// ---- The sentinel --------------------------------------------------------------
// It reads the next page as the end comes near. A filter that matches little
// keeps it on screen, so it stops after MAX_AUTO_PAGES until the user scrolls
// or picks another filter; "Load more" is always there.
const sentinel = ref<HTMLElement | null>(null);
let autoPages = 0;
let observer: IntersectionObserver | null = null;

function onScroll(): void {
  if (autoPages === 0) return;
  autoPages = 0;
  rearm();
}
watch([filter, source], () => {
  autoPages = 0;
  rearm();
});

async function onNearEnd(): Promise<void> {
  const s = state.value;
  if (!shown.value || !s || s.loading || s.loadingMore || s.moreError) return;
  if (!canLoadMore.value || autoPages >= MAX_AUTO_PAGES) return;
  autoPages++;
  await loadMore();
}

// An observer only reports changes, so a sentinel still on screen after a page
// has to be observed anew.
function rearm(): void {
  if (!observer || !sentinel.value) return;
  observer.unobserve(sentinel.value);
  observer.observe(sentinel.value);
}

watch(
  sentinel,
  (el) => {
    observer?.disconnect();
    observer = null;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    observer = new IntersectionObserver(
      (records) => {
        if (records.some((r) => r.isIntersecting)) void onNearEnd();
      },
      { root: scrollRoot.value, rootMargin: '400px' }
    );
    observer.observe(el);
  },
  { flush: 'post' }
);
watch(
  () => [state.value?.loading, state.value?.loadingMore],
  () => void nextTick(rearm)
);
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <main class="history-view">
    <header class="topbar">
      <h2>History</h2>
      <div v-if="sources.length >= 2" class="select-wrap">
        <select :value="source" aria-label="Tracker" @change="onPick">
          <option v-for="id in sources" :key="id" :value="id">
            {{ TRACKER_LABELS[id] }}{{ id === primary ? ' (primary)' : '' }}
          </option>
        </select>
        <svg class="caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
        </svg>
      </div>
      <span v-else-if="source" class="sub" data-testid="history-tracker">{{ trackerName }}</span>
      <span v-if="showStamp" class="sub" data-testid="history-stamp"
        >Last updated {{ formatAgo(state!.fetchedAt!) }}</span
      >
      <span class="topbar-spacer"></span>
      <button
        v-if="source"
        class="hdr-btn"
        :disabled="state?.loading"
        data-testid="history-refresh"
        @click="loadFirst"
      >
        {{ state?.loading ? 'Refreshing…' : 'Refresh' }}
      </button>
    </header>

    <div ref="scrollRoot" class="body" @scroll.passive="onScroll">
      <template v-if="!source">
        <div v-if="accountsLoaded" class="empty-state" data-testid="history-no-source">
          <template v-if="connected.includes('mal')">
            <p>
              MyAnimeList doesn't keep a list history. Your list page shows each title's latest
              change.
            </p>
            <button class="hdr-btn" @click="libraryStore.navigateToRoot('tracker-list')">
              Open your list
            </button>
          </template>
          <template v-else>
            <p>Connect Shikimori or AniList to see your list history.</p>
            <button class="hdr-btn" @click="libraryStore.navigateToSettingsTab('trackers')">
              Open Settings
            </button>
          </template>
        </div>
      </template>

      <template v-else>
        <div v-if="hasRows" class="pill-tabs" role="group" aria-label="Filter">
          <button
            v-for="f in filters"
            :key="f.id"
            class="pill-tab"
            :class="{ active: filter === f.id }"
            :aria-pressed="filter === f.id"
            @click="filter = f.id"
          >
            {{ f.label }}
          </button>
        </div>

        <div v-if="!state?.loaded" class="status-text">Loading history…</div>
        <OfflineNotice v-else-if="offlineEmpty" reason="History needs an internet connection" />
        <div v-else-if="errorText && !hasRows" class="empty-state" data-testid="history-load-error">
          <p>Couldn't load your history. {{ errorText }}</p>
          <button
            v-if="state.sessionExpired"
            class="hdr-btn"
            @click="libraryStore.navigateToSettingsTab('trackers', source)"
          >
            Sign in again
          </button>
          <button v-else class="hdr-btn" :disabled="state.loading" @click="loadFirst">Retry</button>
        </div>
        <template v-else>
          <div v-if="errorText" class="line-error" data-testid="history-error">
            <span>{{ errorText }}</span>
            <button
              v-if="state.sessionExpired"
              class="hdr-btn sm"
              @click="libraryStore.navigateToSettingsTab('trackers', source)"
            >
              Sign in again
            </button>
            <button v-else class="hdr-btn sm" :disabled="state.loading" @click="loadFirst">
              Retry
            </button>
          </div>

          <section v-for="day in days" :key="day.key" class="day" data-testid="history-day">
            <h3>{{ day.label }}</h3>
            <button
              v-for="entry in day.entries"
              :key="entry.id"
              class="row"
              data-peek
              data-testid="history-row"
              :title="nameTooltip(entry.animeName, entry.names)"
              @click="openRow(entry)"
            >
              <span class="poster">
                <img
                  v-if="entry.smotretAnime?.posterUrlSmall || entry.animeImage"
                  :src="entry.smotretAnime?.posterUrlSmall || entry.animeImage"
                  :alt="shownName(entry.animeName, entry.names)"
                  loading="lazy"
                />
              </span>
              <span class="row-body">
                <span class="row-title"
                  ><TitleName :title="entry.animeName" :names="entry.names"
                /></span>
                <span class="row-detail">
                  <span
                    data-testid="history-action"
                    :class="statusChip(entry.action) ? ['chip', statusChip(entry.action)] : null"
                    >{{ historyActionText(entry.action) }}</span
                  >
                  <span
                    v-if="pills.get(entry.id)"
                    class="chip"
                    :class="pills.get(entry.id)!.chip"
                    data-testid="history-pill"
                    >{{ pills.get(entry.id)!.text }}</span
                  >
                </span>
              </span>
              <time class="when" :datetime="entry.createdAt">{{ clockTime(entry.createdAt) }}</time>
            </button>
          </section>

          <div v-if="days.length === 0" class="status-text" data-testid="history-empty">
            {{
              hasRows || state.hasMore
                ? 'Nothing here in the changes loaded so far.'
                : `No list activity on ${trackerName} yet.`
            }}
          </div>

          <div v-if="state.moreError" class="line-error foot" data-testid="history-more-error">
            <span>Couldn't load more. {{ state.moreError }}</span>
            <button class="hdr-btn sm" :disabled="state.loadingMore" @click="loadMore">
              Retry
            </button>
          </div>
          <div v-else-if="canLoadMore" ref="sentinel" class="foot">
            <button
              class="hdr-btn"
              :disabled="state.loading || state.loadingMore"
              data-testid="history-load-more"
              @click="loadMore"
            >
              {{ state.loadingMore ? 'Loading…' : 'Load more' }}
            </button>
          </div>
          <div v-else-if="olderUrl" class="foot">
            <button class="hdr-btn" data-testid="history-older" @click="openExternal(olderUrl)">
              Older history on {{ trackerName }} ↗
            </button>
          </div>
          <div v-else-if="atEnd" class="foot end" data-testid="history-end">
            {{ source === 'shikimori' ? "That's all Shikimori keeps" : "That's the last page" }},
            back to {{ oldestDay }}.
          </div>
        </template>
      </template>
    </div>
  </main>
</template>

<style scoped>
.history-view {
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
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.topbar-spacer {
  flex: 1;
}

.hdr-btn {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  padding: 9px 15px;
  border-radius: var(--radius-btn);
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--text-2);
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s var(--ease);
}

.hdr-btn:hover:not(:disabled) {
  background: var(--surface-3);
  color: var(--text);
}

.hdr-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.hdr-btn.sm {
  padding: 7px 12px;
  font-size: 0.8rem;
}

.body {
  flex: 1;
  overflow-y: auto;
  padding: var(--pad-y) var(--pad-x) 48px;
}

.pill-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  margin-bottom: 18px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-btn);
}

.pill-tab {
  padding: 6px 14px;
  border-radius: calc(var(--radius-btn) - 2px);
  background: none;
  border: none;
  color: var(--text-3);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
}

.pill-tab:hover {
  color: var(--text);
}

.pill-tab.active {
  background: var(--surface-3);
  color: var(--text);
}

.day {
  margin-bottom: 22px;
}

.day h3 {
  margin-bottom: 6px;
  color: var(--text-2);
  font-size: 0.88rem;
  font-weight: 700;
}

.row {
  display: flex;
  align-items: center;
  gap: 13px;
  width: 100%;
  padding: 9px 8px;
  background: none;
  border: none;
  border-top: 1px solid var(--border-soft);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.row:hover {
  background: var(--surface);
}

.poster {
  width: 38px;
  height: 54px;
  flex-shrink: 0;
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-deep);
}

.poster img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.row-body {
  flex: 1;
  min-width: 0;
}

.row-title {
  display: block;
  color: var(--text);
  font-size: 0.9rem;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-detail {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  color: var(--text-3);
  font-size: 0.8rem;
}

.when {
  flex-shrink: 0;
  color: var(--text-3);
  font-family: var(--font-data);
  font-size: 0.76rem;
}

.chip {
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  font-size: 0.7rem;
  font-weight: 700;
  padding: 3px 9px;
  border-radius: var(--radius-chip);
  letter-spacing: 0.03em;
}

.chip.green {
  background: color-mix(in srgb, var(--st-green) 16%, transparent);
  color: var(--st-green);
}

.chip.blue {
  background: color-mix(in srgb, var(--st-blue) 16%, transparent);
  color: var(--st-blue);
}

.chip.orange {
  background: color-mix(in srgb, var(--st-orange) 16%, transparent);
  color: var(--st-orange);
}

.chip.purple {
  background: color-mix(in srgb, var(--st-purple) 16%, transparent);
  color: var(--st-purple);
}

.chip.neutral {
  background: var(--surface-3);
  color: var(--text-2);
}

.line-error {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
  color: var(--text-3);
  font-size: 0.85rem;
}

.foot {
  display: flex;
  justify-content: center;
  padding: 10px 0;
}

.foot.end {
  color: var(--text-faint);
  font-size: 0.85rem;
}

.status-text {
  padding: 60px 20px;
  color: var(--text-faint);
  font-size: 1rem;
  text-align: center;
}
</style>
