<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch } from 'vue';
import { fileTitleOf } from '@shared/anime-title';
import { otherNames, shownTitle } from '../../composables/use-title-language';
import { getPosterSrc, POSTER_SCHEME } from '../../utils';
import { storeToRefs } from 'pinia';
import CleanupModal from '../shared/CleanupModal.vue';
import ExportDialog from '../shared-library/ExportDialog.vue';
import OfflineNotice from '../shared/OfflineNotice.vue';
import SystemOpenFailedNotice from '../shared/SystemOpenFailedNotice.vue';
import { anyConnectedSource } from '../shared/view-sources';
import { useLibraryStore } from '../../stores/library';
import { useOfflineStore } from '../../stores/offline';
import { usePlayerStore } from '../../stores/player';
import { usePlayerEngineStore } from '../../stores/player-engine';
import { useShikimoriStore } from '../../stores/shikimori';
import { AIRING_UNAVAILABLE_HINT, useTrackersStore } from '../../stores/trackers';
import { useDownloadsStore } from '../../stores/downloads';
import { useRecentlyViewedStore } from '../../stores/recently-viewed';
import { TRACKER_LABELS } from '@shared/trackers/labels';
import { useAnimeDetailPrefs } from '../../composables/use-anime-detail-prefs';
import { useChronology } from '../../composables/use-chronology';
import { provide } from 'vue';
import { useEpisodeList, PAGE_SIZE } from '../../composables/use-episode-list';
import { useEpisodeDownloads } from '../../composables/use-episode-downloads';
import { useTrackerRate } from '../../composables/use-tracker-rate';
import { useSkipDetection } from '../../composables/use-skip-detection';
import ChronologyPanel from '../detail/ChronologyPanel.vue';
import FriendsPanel from '../detail/FriendsPanel.vue';
import TrackerPanel from '../detail/TrackerPanel.vue';
import SkipDetectionPanel from '../detail/SkipDetectionPanel.vue';
import EpisodeList from '../detail/EpisodeList.vue';
import DriveEpisodes from '../shared-library/DriveEpisodes.vue';
import { rateText, useSharedLibrariesStore } from '../../stores/shared-libraries';
import { TrackerKey, SkipDetectionKey, EpisodeListKey, EpisodeDownloadsKey } from '../detail/keys';
import { TRANSLATION_TYPES } from '../detail/translation-types';
import { buildTitleRatings } from '../detail/ratings';
import { ipcErrorText } from '../../lib/ipc-error';
import { navShortcutLabel } from '../../composables/use-nav-inputs';
import { useScrollRestoration } from '../../composables/use-scroll-restoration';

const props = defineProps<{
  animeId: number;
  initialPrefs?: { translationType?: string; author?: string };
  focusEpisodeInt?: string;
}>();

const libraryStore = useLibraryStore();
const playerStore = usePlayerStore();
const shikimoriStore = useShikimoriStore();
const trackersStore = useTrackersStore();
const { anyAccount, accountsLoaded } = storeToRefs(trackersStore);
const downloadsStore = useDownloadsStore();
const recentlyViewed = useRecentlyViewedStore();
// The primary's sessionExpired + offline queue length are consumed by
// TrackerPanel directly from the trackers store; the composable handles the
// syncState/lastSyncError projections.

const anime = ref<AnimeDetail | null>(null);
const loading = ref(true);
// A cold open whose `get-anime` failed with nothing painted (#781). Set until a
// load paints the title; the fallback page shows it with Back and Retry.
const loadError = ref<string | null>(null);

// The fallback page's hero (#781): the card the title was opened from, else its
// Recently viewed entry (Home loads that list at startup and stays mounted).
const fallbackSnapshot = computed<AnimeSearchResult | null>(
  () =>
    libraryStore.openedSnapshot(props.animeId) ??
    recentlyViewed.entries.find((e) => e.animeId === props.animeId)?.anime ??
    null
);
const fallbackTitle = computed(() =>
  fallbackSnapshot.value ? shownTitle(fallbackSnapshot.value) : `Title #${props.animeId}`
);
const fallbackPoster = computed(() =>
  fallbackSnapshot.value?.posterUrlSmall
    ? getPosterSrc(props.animeId, fallbackSnapshot.value.posterUrlSmall, libraryStore.posterIds)
    : ''
);

// Attached Shared Libraries (#578). A title that is only on a drive renders in
// the attached form, from the drive's snapshot, with no network and no
// animeCache entry. A downloaded title keeps the normal page, plus an
// "On <library>" group for the episodes only the drive has.
const sharedStore = useSharedLibrariesStore();
const driveTitles = ref<AttachedTitleDetail[]>([]);
const attachedOnly = ref(false);
const attachedAnime = computed(() => driveTitles.value[0]?.anime ?? null);
// Every drive holding it is unplugged (#582): the attached form greys out and
// renders from the snapshot.
const attachedUnplugged = computed(
  () =>
    driveTitles.value.length > 0 &&
    driveTitles.value.every((t) => sharedStore.isAvailable(t.libraryId) === false)
);
// A claim PC's rate, from the library base (#582).
const attachedRate = computed(() => driveTitles.value.find((t) => t.rate)?.rate ?? null);
const localEpisodeInts = computed(
  () =>
    new Set(
      Object.entries(fileStatus.value)
        .filter(([, files]) => files.length > 0)
        .map(([episodeInt]) => episodeInt)
    )
);

async function loadDriveTitles(): Promise<void> {
  if (sharedStore.attachedCount === 0) await sharedStore.refresh().catch(() => {});
  const libs = sharedStore.librariesByAnimeId.get(props.animeId) ?? [];
  const titles = await Promise.all(
    libs.map((l) => window.api.sharedLibraryGetTitle(l.libraryId, props.animeId).catch(() => null))
  );
  driveTitles.value = titles.filter((t): t is AttachedTitleDetail => !!t);
}

const prefs = useAnimeDetailPrefs();
const { translationType, selectedAuthor } = prefs;

const chronology = useChronology();
const { shikiRelated, relatedLoading, relatedCollapsed, relatedDeferred } = chronology;

const dataSource = ref<'api' | 'cache' | null>(null);
const isOffline = computed(() => dataSource.value === 'cache');
const { isOffline: appOffline } = storeToRefs(useOfflineStore());
const cachedAt = ref<number | null>(null);
const cacheStale = ref(false);
// A cache paint says when it was saved, in place of the chip: always offline
// (#568), and online when the cache is past its 24 h TTL (#570).
const savedBadge = computed(() => {
  if (dataSource.value !== 'cache' || (!appOffline.value && !cacheStale.value)) return null;
  const date = cachedAt.value
    ? new Date(cachedAt.value).toLocaleDateString([], {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      })
    : null;
  const saved = date ? `Saved ${date}` : 'Saved';
  return appOffline.value ? `${saved}, offline` : saved;
});

let loadGeneration = 0;
let disposed = false;

let unsubFileEpisodesChanged: Unsubscribe | null = null;
let unsubSkipDetectorProgress: Unsubscribe | null = null;
let unsubSkipDetectorSignatureUpdated: Unsubscribe | null = null;
let unsubChapterInjectProgress: Unsubscribe | null = null;

const isStarred = ref(false);
const isPrioritized = ref(false);
const autoDlSubscription = ref<AutoDownloadSubscription | null>(null);
const autoDlSaving = ref(false);
const isDownloaded = ref(false);
const cleanupModalOpen = ref(false);
// "Export…" to a Shared Library, with this title preselected (#574).
const exportOpen = ref(false);

const episodeMeta = ref<Record<string, EpisodeMeta[]>>({});
const fileStatus = ref<Record<string, EpisodeFileEntry[]>>({});
const downloadGroups = ref<Map<string, EpisodeGroup>>(new Map());
const watchProgress = ref<Record<string, WatchProgressEntry>>({});

const episodeList = useEpisodeList({
  anime,
  getAnimeId: () => props.animeId,
  getInitialAuthor: () => props.initialPrefs?.author,
  translationType,
  selectedAuthor,
  episodeMeta,
  fileStatus,
  downloadGroups,
  watchProgress,
  libraryStore,
  checkFileStatus: () => checkFileStatus()
});
provide(EpisodeListKey, episodeList);

const {
  episodes,
  currentPage,
  focusApplied,
  loadingEpisodes,
  episodesLoadError,
  filteredEpisodes,
  episodeRows,
  isPaginated,
  translationTypeCounts,
  availableAuthors,
  getRealHeight,
  goToPage,
  loadPageEpisodes,
  probeSelectedQualities,
  applyFocusEpisode,
  resetEpisodeOverrides
} = episodeList;

// Announced titles, or every episode inactive (#781): a note in place of the
// list. Keyed on the list, not series `isActive`, so a title whose episodes
// were all pulled reads the same.
const noEpisodes = computed(() => !loadingEpisodes.value && filteredEpisodes.value.length === 0);

const trackerRate = useTrackerRate({ anime, shikimoriStore, trackersStore });
provide(TrackerKey, trackerRate);
const { resumeProgress, friendsRates, friendsLoading, friendsCollapsed } = trackerRate;
// The Friends block (#712): a connected friends source, as the sidebar's
// Friends item; shown until the accounts are known, like TrackerPanel.
const friendsSourceConnected = computed(() =>
  anyConnectedSource('friends', trackersStore.connected)
);

const skipDetection = useSkipDetection({
  getAnimeId: () => props.animeId,
  filteredEpisodes,
  fileStatus
});
provide(SkipDetectionKey, skipDetection);
const {
  subscribeSkipDetectorProgress,
  subscribeSkipDetectorSignatureUpdated,
  subscribeChapterInjectProgress,
  loadSkipDetections,
  hydrateSkipStatus
} = skipDetection;

const playerEngine = usePlayerEngineStore();
const { mode: playerMode } = storeToRefs(playerEngine);

const downloads = useEpisodeDownloads({
  anime,
  getAnimeId: () => props.animeId,
  getFileTitle: () => fileTitle(),
  episodeMeta,
  fileStatus,
  downloadGroups,
  watchProgress,
  filteredEpisodes,
  episodes,
  episodeRows,
  getRealHeight,
  currentPage,
  isPaginated,
  goToPage,
  loadingEpisodes,
  resumeProgress,
  downloadsStore,
  playerStore,
  playerMode,
  pageSize: PAGE_SIZE,
  isOffline: appOffline
});
provide(EpisodeDownloadsKey, downloads);

const {
  downloading,
  errorMessage,
  systemOpenFailed,
  openFailedInBuiltin,
  downloadBlockedReason,
  continueReady,
  continueLabel,
  hasActiveDownloads,
  loadWatchProgress,
  checkFileStatus,
  updateDownloadGroups,
  downloadAll,
  cancelAllDownloads,
  continueWatching,
  subscribeFileEpisodesChanged
} = downloads;

// Back/Forward (#805). The header Back is never disabled: with nothing behind
// it, it goes to the view's root. One scroll root for all three page forms.
const backTitle = `Back (${navShortcutLabel('back')})`;
const forwardTitle = `Forward (${navShortcutLabel('forward')})`;
const scrollRoot = ref<HTMLElement | null>(null);
useScrollRestoration(scrollRoot, () => `${libraryStore.currentView}:${props.animeId}`);

onMounted(async () => {
  // A failed settings read keeps the default rather than hanging on "Loading…" (#781).
  await playerEngine.load();
  await prefs.loadInitialTranslationType(props.initialPrefs?.translationType);

  window.api
    .libraryHas(props.animeId)
    .then((v) => {
      isStarred.value = v;
    })
    .catch(() => {});
  window.api
    .libraryGetPriority()
    .then((ids) => {
      isPrioritized.value = ids.includes(String(props.animeId));
    })
    .catch(() => {});
  window.api
    .autoDlGetSubscription(props.animeId)
    .then((s) => {
      autoDlSubscription.value = s;
    })
    .catch(() => {});
  window.api
    .libraryIsDownloaded(props.animeId)
    .then((v) => {
      isDownloaded.value = v;
    })
    .catch(() => {});

  await loadDriveTitles().catch(() => {});
  if (
    driveTitles.value.length > 0 &&
    !(await window.api.libraryIsDownloaded(props.animeId).catch(() => false))
  ) {
    attachedOnly.value = true;
    loading.value = false;
    recordViewOnce(attachedAnime.value, driveTitles.value[0]?.meta?.malId ?? null);
    return;
  }

  if (!(await loadDetail())) return;

  // Render the queue snapshot the store already holds, then watch for any
  // future updates — the store owns the onDownloadProgress subscription.
  updateDownloadGroups(downloadsStore.groups);

  // Subscribe to background file rescan updates (component-local — keyed off
  // the currently displayed anime name).
  unsubFileEpisodesChanged = subscribeFileEpisodesChanged();

  // Load the tracker data (non-blocking — don't hold up the episode list)
  void trackerRate.loadTrackerData(chronology.loadRelated);

  // Load watch progress for episode indicators
  loadWatchProgress();
  window.addEventListener('watch-progress-updated', loadWatchProgress);

  // Hydrate the primary's store-owned sync-status + offline-queue length on
  // mount; later updates arrive via the store's broadcasts.
  trackerRate.hydrateSyncState();

  // Skip-detector + chapter-inject progress are anime-specific, so they stay
  // as component-local subscriptions (filtered by props.animeId).
  unsubSkipDetectorProgress = subscribeSkipDetectorProgress();
  unsubSkipDetectorSignatureUpdated = subscribeSkipDetectorSignatureUpdated();
  unsubChapterInjectProgress = subscribeChapterInjectProgress();
  void loadSkipDetections();
  void hydrateSkipStatus();
});

// Back online: a cache paint refreshes once, as a reopen would; with nothing
// painted (the offline no-cache notice) the page loads once.
watch(appOffline, (offline) => {
  if (offline || disposed || attachedOnly.value) return;
  if (anime.value) {
    if (dataSource.value === 'cache') void refreshAnimeInBackground(loadGeneration);
    return;
  }
  if (loading.value) return;
  // As before #781: the online edge shows "Loading…", not the online error.
  loadError.value = null;
  reloadDetail();
});

// Loads a page that painted nothing: the back-online edge above, and Retry on
// the fallback page (#781). `loadError` stays set until the load settles, so a
// Retry keeps the fallback (Back, "Retrying…") on screen instead of "Loading…".
function reloadDetail(): void {
  if (loading.value || disposed) return;
  loading.value = true;
  void loadDetail().then((current) => {
    if (!current || !anime.value) return;
    // The mount tail matched the queue against a page with no title.
    updateDownloadGroups(downloadsStore.groups);
    void trackerRate.loadTrackerData(chronology.loadRelated);
  });
}

// Cache paint, then the network (#196). False when the mount was superseded.
async function loadDetail(): Promise<boolean> {
  const gen = ++loadGeneration;
  let renderedFromCache = false;
  try {
    // The poster ids land with the cache, so a cached poster is the hero's first src.
    const [cached] = await Promise.all([
      window.api.getAnimeCache(props.animeId),
      libraryStore.loadPosterIds()
    ]);
    if (cached && !disposed && gen === loadGeneration) {
      anime.value = cached.data;
      dataSource.value = 'cache';
      cachedAt.value = cached.cachedAt;
      cacheStale.value = cached.stale;
      loading.value = false;
      loadError.value = null;
      renderedFromCache = true;
      recordViewOnce(strippedAnime(), cached.data.myAnimeListId ?? null);
      libraryStore.clearOpenedSnapshot(props.animeId);
      // Single file scan per open (#196) — the background getAnime refresh below
      // does NOT re-run it.
      applyTranslationDefaultOnLoad(await settlePageLoad());
    }
  } catch (err) {
    console.error('Failed to read anime cache:', err);
  }

  if (renderedFromCache) {
    // Background, non-blocking refresh (#196): patch anime.value when getAnime
    // returns, but never block the mount-tail (watch-progress / Shikimori) on it.
    // A FAILING refresh keeps dataSource at 'cache' so the offline chip never
    // flips after a successful cache paint.
    void refreshAnimeInBackground(gen);
  } else {
    // Cold open (no cache, e.g. non-library): fetch the detail, then run the
    // episode batch + file scan concurrently so the user waits on one round-trip
    // instead of two stacked.
    try {
      const res = await window.api.getAnime(props.animeId);
      if (disposed || gen !== loadGeneration) return false;
      anime.value = res.data;
      dataSource.value = res.source;
      // Also the back-online load of a page that painted nothing offline.
      recordViewOnce(strippedAnime(), res.data?.myAnimeListId ?? null);
      libraryStore.clearOpenedSnapshot(props.animeId);
      // No setAnimeCache here: the get-anime handler already persisted the
      // fresh detail on an 'api' response, so a renderer echo would only
      // rewrite the store file a second time.
      const episodesLoaded = await settlePageLoad();
      if (disposed || gen !== loadGeneration) return false;
      applyTranslationDefaultOnLoad(episodesLoaded);
    } catch (err) {
      console.error('Failed to load anime detail view:', err);
      // Nothing painted: the fallback page (Back, the error, Retry), not a blank one.
      if (!disposed && gen === loadGeneration && !anime.value) loadError.value = ipcErrorText(err);
    } finally {
      if (!disposed && gen === loadGeneration) {
        loading.value = false;
        if (anime.value) loadError.value = null;
      }
    }
  }
  return true;
}

// Mirror store-owned download progress into the local episode-row projection.
watch(
  () => downloadsStore.groups,
  (groups) => updateDownloadGroups(groups),
  { deep: false }
);

onUnmounted(() => {
  disposed = true;
  loadGeneration++;
  window.removeEventListener('watch-progress-updated', loadWatchProgress);
  unsubFileEpisodesChanged?.();
  unsubSkipDetectorProgress?.();
  unsubSkipDetectorSignatureUpdated?.();
  unsubChapterInjectProgress?.();
});

// Background getAnime refresh after a cache paint (#196). Patches anime.value
// (guarded by the per-mount generation + disposed flags) and picks up any newly
// aired episodes via loadPageEpisodes, which is itself cache-first +
// background-patch. On failure we keep dataSource at 'cache' and stay quiet — the
// renderedFromCache guard means the offline chip never flips after a good paint.
async function refreshAnimeInBackground(gen: number): Promise<void> {
  try {
    const res = await window.api.getAnime(props.animeId);
    if (disposed || gen !== loadGeneration) return;
    anime.value = res.data;
    dataSource.value = res.source;
    if (res.source === 'api') {
      // Cache write already happened in the get-anime handler.
      await loadPageEpisodes();
    }
  } catch {
    // Offline / refresh failed — the cache paint stands; leave dataSource='cache'.
  }
}

// The page's translations and its file scan, settled together on both the
// cache paint and the cold open (#781): a failed translations fetch skips
// neither the scan that marks downloaded episodes nor the translation default.
// True when the translations loaded.
async function settlePageLoad(): Promise<boolean> {
  const [episodesResult, filesResult] = await Promise.allSettled([
    loadPageEpisodes(),
    checkFileStatus()
  ]);
  if (episodesResult.status === 'rejected') {
    console.error('Failed to load the episode translations:', episodesResult.reason);
  }
  if (filesResult.status === 'rejected') {
    console.error('Failed to scan the episode files:', filesResult.reason);
  }
  return episodesResult.status === 'fulfilled';
}

// The downloaded-translation default needs the translations for its author:
// after a failed fetch it is applied again once a later one lands (the list's
// Retry, a page change).
let translationDefaultPending = false;

function applyTranslationDefaultOnLoad(episodesLoaded: boolean): void {
  if (props.initialPrefs?.translationType) return;
  applyDownloadedTranslationDefault();
  translationDefaultPending = !episodesLoaded;
}

// A pick from either select (a user `change`, never the default's own write)
// wins over the pending default, so a Retry doesn't put it back.
function keepManualTranslationPick(): void {
  translationDefaultPending = false;
}

watch(loadingEpisodes, (busy) => {
  if (busy || !translationDefaultPending || episodesLoadError.value) return;
  translationDefaultPending = false;
  applyDownloadedTranslationDefault();
});

// Wraps the prefs composable's helper so call sites stay terse.
function applyDownloadedTranslationDefault(): void {
  prefs.applyDownloadedTranslationDefault({
    episodeMeta: episodeMeta.value,
    availableAuthors: availableAuthors.value
  });
}

// The library snapshot is deliberately a trimmed `AnimeSearchResult` — the full
// detail payload carries fields the grids never render.
function strippedAnime(): AnimeSearchResult | null {
  if (!anime.value) return null;
  return {
    id: anime.value.id,
    title: anime.value.title,
    titles: anime.value.titles,
    posterUrlSmall: anime.value.posterUrlSmall,
    numberOfEpisodes: anime.value.numberOfEpisodes,
    type: anime.value.type,
    typeTitle: anime.value.typeTitle,
    year: anime.value.year,
    season: anime.value.season
  };
}

// Recently viewed (#771): the first paint of a fresh open records what it
// painted. `takePendingRecord` is true only once per `openAnime`, so a later
// paint (the background refresh) and a remount (back, a view switch) are no-ops.
function recordViewOnce(snapshot: AnimeSearchResult | null, malId: number | null): void {
  if (!snapshot) return;
  if (libraryStore.takePendingRecord(props.animeId)) void recentlyViewed.record(snapshot, malId);
}

async function toggleStar(): Promise<void> {
  const stripped = strippedAnime();
  if (!stripped) return;
  isStarred.value = await window.api.libraryToggle(JSON.parse(JSON.stringify(stripped)));
  // Un-starring drops the id from the priority list main-side; mirror it here
  // so the two buttons cannot disagree without a reload.
  if (!isStarred.value) isPrioritized.value = false;
}

async function togglePriority(): Promise<void> {
  const stripped = strippedAnime();
  if (!stripped) return;
  const next = await window.api.librarySetPriority(
    JSON.parse(JSON.stringify(stripped)),
    !isPrioritized.value
  );
  isPrioritized.value = next.includes(String(stripped.id));
  // Prioritizing an unstarred title stars it too (priority ⊆ library), so the
  // star must fill in the same tick rather than after the next mount.
  if (isPrioritized.value) isStarred.value = true;
}

// The tracker auto-download reads (#706): Shikimori for a Shikimori-only user.
const airingSource = computed(() => trackersStore.featureSource('airing'));

// From the `airing` source's details: Shikimori's for Shikimori (or no
// source), that tracker's otherwise. An unknown status counts as not finished.
const isShowFinished = computed<boolean>(() => {
  const source = airingSource.value;
  if (source && source !== 'shikimori') {
    return trackerRate.trackerDetailsFor(source)?.status === 'released';
  }
  return trackerRate.shikiDetails.value?.status === 'released';
});

const canAutoDl = computed<boolean>(() => {
  if (!anime.value?.myAnimeListId) return false;
  if (!trackersStore.canAutoDl) return false;
  if (isShowFinished.value) return false;
  return true;
});

// An account is connected, but none can be the `airing` source: MyAnimeList
// only (#706). The button shows disabled with a hint, except on a finished show.
const airingUnavailable = computed(() => trackersStore.anyAccount && !trackersStore.canAutoDl);
const showAutoDlUnavailable = computed(
  () => !!anime.value?.myAnimeListId && airingUnavailable.value && !isShowFinished.value
);

const autoDlTooltip = computed<string>(() => {
  if (!anime.value?.myAnimeListId) return 'Auto-download requires a Shikimori entry';
  if (airingUnavailable.value) return AIRING_UNAVAILABLE_HINT;
  if (!trackersStore.canAutoDl) return 'Connect AniList or Shikimori to enable auto-download';
  if (isShowFinished.value) return 'Show is fully aired — no new episodes to auto-download';
  if (autoDlSubscription.value) {
    const next = autoDlSubscription.value.lastEnqueuedEpisodeInt + 1;
    return `Will auto-download new episodes from Ep ${next} onward`;
  }
  return 'Auto-download new episodes as they air';
});

async function toggleAutoDl(): Promise<void> {
  if (!anime.value || autoDlSaving.value) return;
  if (!canAutoDl.value && !autoDlSubscription.value) return;
  autoDlSaving.value = true;
  try {
    const enable = !autoDlSubscription.value;
    const result = await window.api.autoDlSetSubscription(
      anime.value.id,
      enable,
      enable && anime.value.myAnimeListId
        ? { malId: anime.value.myAnimeListId, animeName: fileTitle() }
        : undefined
    );
    if (enable && !result) {
      const source = TRACKER_LABELS[airingSource.value ?? 'shikimori'];
      alert(`Couldn't read this show's airing data from ${source}. Please try again in a moment.`);
      return;
    }
    autoDlSubscription.value = result;
  } catch (err) {
    console.error('Failed to toggle auto-download:', err);
  } finally {
    autoDlSaving.value = false;
  }
}

async function onCleanupDeleted(): Promise<void> {
  isDownloaded.value = false;
  episodeMeta.value = {};
  await checkFileStatus();
}

watch(
  [() => props.focusEpisodeInt, filteredEpisodes, loadingEpisodes],
  async () => {
    const target = props.focusEpisodeInt;
    if (!target || focusApplied.value) return;
    if (loadingEpisodes.value) return;
    if (filteredEpisodes.value.length === 0) return;
    await applyFocusEpisode(target);
  },
  { immediate: true }
);

/** The key for this title's files; the heading shows `shownTitle` (#859). */
function fileTitle(): string {
  return anime.value ? fileTitleOf(anime.value) : '';
}

watch([translationType, selectedAuthor], () => {
  resetEpisodeOverrides();
  playerStore.saveAnimePrefs(props.animeId, translationType.value, selectedAuthor.value);
  void probeSelectedQualities();
});

const posterSrc = ref('');
const posterFallbackAttempted = ref(false);

function remotePoster(val: AnimeDetail): string {
  return val.posterUrl || val.posterUrlSmall;
}

// The cached poster first (#570), then the remote one, then `getCachedPoster`.
watch(
  [anime, () => libraryStore.posterIds],
  ([val]) => {
    if (val) {
      posterSrc.value = getPosterSrc(val.id, remotePoster(val), libraryStore.posterIds);
      posterFallbackAttempted.value = false;
    }
  },
  { immediate: true }
);

async function onPosterError(): Promise<void> {
  if (anime.value && posterSrc.value.startsWith(POSTER_SCHEME)) {
    posterSrc.value = remotePoster(anime.value);
    return;
  }
  if (posterFallbackAttempted.value) return;
  posterFallbackAttempted.value = true;
  const cached = await window.api.getCachedPoster(props.animeId);
  if (cached) posterSrc.value = cached;
}

// The hero owns the synopsis + genres. Prefer the smotret-anime data and fall
// back to the `details` source's details so titles without a smotret description/genres
// still show them (the Shikimori panel no longer renders its own copy).
const SYNOPSIS_CLAMP = 320;
const synopsisExpanded = ref(false);

// The `details` source (#706): today's Shikimori path for Shikimori (or no
// source), that tracker's cached details otherwise.
const detailsSource = computed(() => trackersStore.featureSource('details'));
const sourceDetails = computed(() => trackerRate.trackerDetailsFor(detailsSource.value));
const usesShikimoriDetails = computed(
  () => !detailsSource.value || detailsSource.value === 'shikimori'
);

const synopsisText = computed<string>(() => {
  const local = anime.value?.descriptions?.[0]?.value?.trim();
  if (local) return local;
  if (!usesShikimoriDetails.value) return sourceDetails.value?.description?.trim() || '';
  return trackerRate.shikiDetailsDescription.value || '';
});

const genreTags = computed<{ key: string; label: string }[]>(() => {
  const local = anime.value?.genres;
  if (local?.length) return local.map((g) => ({ key: `a${g.id}`, label: g.title }));
  if (!usesShikimoriDetails.value) {
    return (sourceDetails.value?.genres ?? []).map((g) => ({ key: `t${g}`, label: g }));
  }
  const shiki = trackerRate.shikiDetails.value?.genres;
  if (shiki?.length) return shiki.map((g) => ({ key: `s${g.id}`, label: g.russian || g.name }));
  return [];
});

// Every source's community score (#772), under the facts row.
const ratings = computed(() =>
  buildTitleRatings({
    anime: anime.value,
    shikiDetails: trackerRate.shikiDetails.value,
    trackerDetails: {
      anilist: trackerRate.trackerDetailsFor('anilist'),
      mal: trackerRate.trackerDetailsFor('mal')
    }
  })
);
</script>

<template>
  <main class="detail-view">
    <div v-if="loading && !loadError" class="status-text">Loading…</div>

    <div v-else-if="anime" ref="scrollRoot" class="body">
      <div class="detail-hero">
        <div class="detail-backdrop">
          <div class="bd-fill" :style="{ backgroundImage: `url(${posterSrc})` }"></div>
        </div>
        <div class="detail-top">
          <div class="detail-poster">
            <img :src="posterSrc" :alt="shownTitle(anime)" @error="onPosterError" />
          </div>
          <div class="detail-meta">
            <button
              class="btn btn-ghost btn-sm back-btn"
              :title="backTitle"
              @click="libraryStore.goBackOrRoot()"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                width="15"
                height="15"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18"
                />
              </svg>
              Back
            </button>
            <button
              class="btn btn-ghost btn-sm forward-btn"
              data-testid="detail-forward"
              aria-label="Forward"
              :title="forwardTitle"
              :disabled="!libraryStore.canGoForward"
              @click="libraryStore.goForward()"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                width="15"
                height="15"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3"
                />
              </svg>
            </button>
            <h1>{{ shownTitle(anime) }}</h1>
            <button
              v-if="sharedStore.canSyncTitle(animeId)"
              class="btn btn-ghost btn-sm"
              data-testid="detail-sync-now"
              :disabled="sharedStore.syncing.includes(`title:${animeId}`)"
              title="Merge this title's watch state with its Shared Libraries, then Shikimori"
              @click="sharedStore.syncNow(animeId)"
            >
              {{ sharedStore.syncing.includes(`title:${animeId}`) ? 'Syncing…' : 'Sync now' }}
            </button>
            <div
              v-for="name in otherNames(anime)"
              :key="name"
              class="detail-other-name"
              data-testid="detail-other-name"
            >
              {{ name }}
            </div>
            <div class="detail-tags">
              <span v-if="savedBadge" class="chip saved" data-testid="saved-offline-badge">{{
                savedBadge
              }}</span>
              <span v-else-if="isOffline" class="chip offline">OFFLINE</span>
              <span v-if="anime.typeTitle" class="chip neutral">{{ anime.typeTitle }}</span>
              <span v-for="g in genreTags" :key="g.key" class="chip outline">{{ g.label }}</span>
            </div>
            <div class="detail-facts">
              <div v-if="anime.year" class="fact">
                <span class="f-label">Year</span><span class="f-value">{{ anime.year }}</span>
              </div>
              <div v-if="anime.numberOfEpisodes" class="fact">
                <span class="f-label">Episodes</span
                ><span class="f-value">{{ anime.numberOfEpisodes }}</span>
              </div>
              <div v-if="anime.season" class="fact">
                <span class="f-label">Season</span
                ><span class="f-value" style="font-family: var(--font-ui)">{{ anime.season }}</span>
              </div>
            </div>
            <div v-if="ratings.length" class="detail-ratings" data-testid="detail-ratings">
              <div
                v-for="r in ratings"
                :key="r.source"
                class="fact"
                :data-source="r.source"
                :title="r.tooltip"
              >
                <span class="f-label">{{ r.label }}</span
                ><span class="f-value">{{ r.display }}</span>
              </div>
            </div>
            <template v-if="synopsisText">
              <p class="detail-synopsis" :class="{ clamped: !synopsisExpanded }">
                {{ synopsisText }}
              </p>
              <button
                v-if="synopsisText.length > SYNOPSIS_CLAMP"
                type="button"
                class="synopsis-toggle"
                @click="synopsisExpanded = !synopsisExpanded"
              >
                {{ synopsisExpanded ? 'Show less' : 'Show more' }}
              </button>
            </template>
            <div class="detail-actions">
              <button
                class="btn btn-primary"
                :disabled="!continueReady"
                :title="continueReady ? 'Continue watching' : 'Loading…'"
                @click="continueWatching"
              >
                <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
                  <path d="M8 5v14l11-7z" />
                </svg>
                {{ continueLabel }}
              </button>
              <button class="btn btn-outline" :class="{ active: isStarred }" @click="toggleStar">
                <svg
                  viewBox="0 0 24 24"
                  :fill="isStarred ? 'currentColor' : 'none'"
                  stroke="currentColor"
                  stroke-width="1.5"
                  width="16"
                  height="16"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.563.563 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z"
                  />
                </svg>
                {{ isStarred ? 'In library' : 'Add to library' }}
              </button>
              <button
                class="btn priority-toggle"
                :class="isPrioritized ? 'btn-primary' : 'btn-outline'"
                :title="
                  isPrioritized
                    ? 'Remove from the Priority list'
                    : 'Add to the Priority list (also adds to your library)'
                "
                @click="togglePriority"
              >
                <svg
                  viewBox="0 0 24 24"
                  :fill="isPrioritized ? 'currentColor' : 'none'"
                  stroke="currentColor"
                  stroke-width="1.5"
                  width="16"
                  height="16"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M3 21V4.5l2.77-.693a9 9 0 016.208.682l.108.054a9 9 0 006.086.71l3.114-.732a48.524 48.524 0 00-.005 10.499l-3.11.732a9 9 0 01-6.085-.711l-.108-.054a9 9 0 00-6.208-.682L3 15"
                  />
                </svg>
                {{ isPrioritized ? 'Prioritized' : 'Prioritize' }}
              </button>
              <button
                v-if="canAutoDl || autoDlSubscription || showAutoDlUnavailable"
                data-testid="detail-auto-dl"
                class="btn"
                :class="autoDlSubscription ? 'btn-primary' : 'btn-outline'"
                :disabled="autoDlSaving || (!canAutoDl && !autoDlSubscription)"
                :title="autoDlTooltip"
                @click="toggleAutoDl"
              >
                <svg
                  viewBox="0 0 24 24"
                  :fill="autoDlSubscription ? 'currentColor' : 'none'"
                  stroke="currentColor"
                  stroke-width="1.5"
                  width="16"
                  height="16"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M19.5 12c0 4.142-3.358 7.5-7.5 7.5S4.5 16.142 4.5 12 7.858 4.5 12 4.5c1.747 0 3.354.6 4.625 1.604M19.5 4.5v3.75h-3.75"
                  />
                </svg>
                {{ autoDlSubscription ? 'Auto-download on' : 'Auto-download' }}
              </button>
              <button v-if="isDownloaded" class="btn btn-ghost" @click="cleanupModalOpen = true">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  width="16"
                  height="16"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0"
                  />
                </svg>
                Cleanup files…
              </button>
              <button
                v-if="isDownloaded"
                class="btn btn-ghost"
                data-testid="detail-export"
                title="Copy this title's episodes to a Shared Library"
                @click="exportOpen = true"
              >
                Export…
              </button>
            </div>
            <div v-if="autoDlSubscription" class="autodl-note">
              <svg viewBox="0 0 24 24" fill="currentColor" width="13" height="13">
                <path
                  d="M19.5 12c0 4.142-3.358 7.5-7.5 7.5S4.5 16.142 4.5 12 7.858 4.5 12 4.5c1.747 0 3.354.6 4.625 1.604M19.5 4.5v3.75h-3.75"
                />
              </svg>
              <span>{{ autoDlTooltip }}</span>
            </div>
          </div>
        </div>
      </div>

      <div class="detail-cols">
        <div class="ep-section">
          <div class="ep-toolbar">
            <div v-if="!noEpisodes">
              <span class="select-label">Translation type</span>
              <div class="select-wrap">
                <select v-model="translationType" @change="keepManualTranslationPick">
                  <option v-for="t in TRANSLATION_TYPES" :key="t.value" :value="t.value">
                    {{ t.label }} ({{ translationTypeCounts.get(t.value) || 0 }}/{{
                      filteredEpisodes.length
                    }})
                  </option>
                </select>
                <svg
                  class="caret"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6" />
                </svg>
              </div>
            </div>
            <div v-if="!noEpisodes">
              <span class="select-label">Author</span>
              <div class="select-wrap">
                <select v-model="selectedAuthor" @change="keepManualTranslationPick">
                  <option v-for="[author, count] in availableAuthors" :key="author" :value="author">
                    {{ author }} ({{ count }}/{{ filteredEpisodes.length }})
                  </option>
                </select>
                <svg
                  class="caret"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6" />
                </svg>
              </div>
            </div>
            <div class="grow"></div>
            <button
              class="btn btn-primary"
              data-testid="download-all"
              @click="downloadAll"
              :disabled="
                episodeRows.every((r) => !r.selectedTr) || downloading || !!downloadBlockedReason
              "
              :title="downloadBlockedReason ?? (noEpisodes ? 'No episodes yet' : undefined)"
            >
              {{
                downloading
                  ? 'Enqueuing…'
                  : isPaginated
                    ? `Download page ${currentPage + 1}`
                    : 'Download all'
              }}
            </button>
            <button
              v-if="hasActiveDownloads"
              class="btn btn-outline danger"
              @click="cancelAllDownloads"
            >
              Cancel all
            </button>
          </div>

          <SystemOpenFailedNotice
            v-if="systemOpenFailed"
            class="error-banner"
            :message="errorMessage"
            @play-builtin="openFailedInBuiltin"
          />
          <div v-else-if="errorMessage" class="error-banner">{{ errorMessage }}</div>

          <div class="section-head">
            <h3>Episodes</h3>
            <span class="muted">{{ filteredEpisodes.length }} total</span>
          </div>

          <div v-if="noEpisodes" class="empty-state no-episodes" data-testid="detail-no-episodes">
            <p class="no-episodes-head">No episodes yet</p>
            <p>
              smotret-anime lists this title but no episodes for it yet. Announced titles get their
              episodes here once they air.
            </p>
          </div>
          <EpisodeList
            v-else
            :player-mode="playerMode"
            :translation-type="translationType"
            :poster-url="posterSrc"
          />

          <DriveEpisodes
            v-for="t in driveTitles"
            :key="t.libraryId"
            :title="t"
            :exclude="localEpisodeInts"
          />

          <SkipDetectionPanel v-if="!noEpisodes" :filtered-episodes="filteredEpisodes" />
        </div>

        <aside class="detail-side">
          <TrackerPanel
            v-if="anime.myAnimeListId && (anyAccount || !accountsLoaded)"
            :anime="anime"
          />

          <FriendsPanel
            v-if="anime.myAnimeListId && (friendsSourceConnected || !accountsLoaded)"
            v-model:collapsed="friendsCollapsed"
            :friends-rates="friendsRates"
            :friends-loading="friendsLoading"
            :number-of-episodes="anime.numberOfEpisodes"
          />

          <ChronologyPanel
            v-if="
              anime.myAnimeListId && (relatedLoading || relatedDeferred || shikiRelated.length > 0)
            "
            v-model:collapsed="relatedCollapsed"
            :shiki-related="shikiRelated"
            :related-loading="relatedLoading"
          />
        </aside>
      </div>
    </div>
    <div
      v-else-if="attachedOnly && attachedAnime"
      ref="scrollRoot"
      class="body attached-form"
      :class="{ unplugged: attachedUnplugged }"
      data-testid="attached-detail"
      :data-unplugged="attachedUnplugged || undefined"
    >
      <div class="detail-hero">
        <div class="detail-top">
          <div class="detail-poster">
            <img :src="attachedAnime.posterUrlSmall" :alt="shownTitle(attachedAnime)" />
          </div>
          <div class="detail-meta">
            <button
              class="btn btn-ghost btn-sm back-btn"
              :title="backTitle"
              @click="libraryStore.goBackOrRoot()"
            >
              Back
            </button>
            <button
              class="btn btn-ghost btn-sm forward-btn"
              data-testid="detail-forward"
              aria-label="Forward"
              :title="forwardTitle"
              :disabled="!libraryStore.canGoForward"
              @click="libraryStore.goForward()"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                width="15"
                height="15"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3"
                />
              </svg>
            </button>
            <h1>{{ shownTitle(attachedAnime) }}</h1>
            <button
              v-if="sharedStore.canSyncTitle(animeId)"
              class="btn btn-ghost btn-sm"
              data-testid="detail-sync-now"
              :disabled="sharedStore.syncing.includes(`title:${animeId}`)"
              title="Merge this title's watch state with its Shared Libraries, then Shikimori"
              @click="sharedStore.syncNow(animeId)"
            >
              {{ sharedStore.syncing.includes(`title:${animeId}`) ? 'Syncing…' : 'Sync now' }}
            </button>
            <div
              v-for="name in otherNames(attachedAnime)"
              :key="name"
              class="detail-other-name"
              data-testid="detail-other-name"
            >
              {{ name }}
            </div>
            <div class="detail-tags">
              <span class="chip neutral">On a Shared Library</span>
              <span v-if="attachedUnplugged" class="chip neutral" data-testid="detail-unplugged"
                >Drive not connected</span
              >
              <span v-if="attachedAnime.typeTitle" class="chip neutral">{{
                attachedAnime.typeTitle
              }}</span>
            </div>
            <div class="detail-facts">
              <div v-if="attachedAnime.year" class="fact">
                <span class="f-label">Year</span
                ><span class="f-value">{{ attachedAnime.year }}</span>
              </div>
              <div v-if="attachedRate" class="fact" data-testid="detail-rate">
                <span class="f-label">My rate</span
                ><span class="f-value">{{ rateText(attachedRate) }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="detail-cols">
        <div class="ep-section">
          <DriveEpisodes v-for="t in driveTitles" :key="t.libraryId" :title="t" />
        </div>
      </div>
    </div>
    <div
      v-else-if="appOffline || loadError"
      ref="scrollRoot"
      class="body load-fallback"
      :data-testid="appOffline ? 'detail-offline' : 'detail-load-error'"
    >
      <div class="detail-hero">
        <div class="detail-top">
          <div v-if="fallbackPoster" class="detail-poster">
            <img :src="fallbackPoster" :alt="fallbackTitle" />
          </div>
          <div class="detail-meta">
            <button
              class="btn btn-ghost btn-sm back-btn"
              :title="backTitle"
              @click="libraryStore.goBackOrRoot()"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                width="15"
                height="15"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18"
                />
              </svg>
              Back
            </button>
            <button
              class="btn btn-ghost btn-sm forward-btn"
              data-testid="detail-forward"
              aria-label="Forward"
              :title="forwardTitle"
              :disabled="!libraryStore.canGoForward"
              @click="libraryStore.goForward()"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                width="15"
                height="15"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3"
                />
              </svg>
            </button>
            <h2 class="fallback-title" data-testid="detail-fallback-title">
              {{ fallbackTitle }}
            </h2>
          </div>
        </div>
      </div>
      <OfflineNotice v-if="appOffline" reason="This title needs an internet connection" />
      <div v-else class="empty-state">
        <div class="es-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"
            />
          </svg>
        </div>
        <p>Couldn't load this title from smotret-anime.</p>
        <p class="load-error-text">{{ loadError }}</p>
        <button
          type="button"
          class="retry-btn"
          data-testid="detail-load-retry"
          :disabled="loading"
          @click="reloadDetail"
        >
          {{ loading ? 'Retrying…' : 'Retry' }}
        </button>
      </div>
    </div>
    <CleanupModal
      v-if="cleanupModalOpen && anime"
      :anime-id="props.animeId"
      :anime-name="fileTitle()"
      :names="anime.titles"
      @closed="cleanupModalOpen = false"
      @deleted="onCleanupDeleted"
    />
    <ExportDialog
      v-if="exportOpen"
      :anime-ids="[props.animeId]"
      preselect
      @close="exportOpen = false"
    />
  </main>
</template>

<style scoped>
.detail-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-width: 0;
}

.body {
  flex: 1;
  overflow-y: auto;
  padding: 0 0 48px;
}

/* hero */
.detail-hero {
  position: relative;
  padding: 0 var(--pad-x);
}

.detail-backdrop {
  position: absolute;
  inset: 0 0 auto 0;
  height: 320px;
  overflow: hidden;
}

.detail-backdrop .bd-fill {
  position: absolute;
  inset: -40px;
  background-size: cover;
  background-position: center;
  filter: saturate(0.9) blur(34px);
  opacity: 0.55;
}

.detail-backdrop::after {
  content: '';
  position: absolute;
  inset: 0;
  background: var(--hero-overlay);
}

.detail-top {
  position: relative;
  display: flex;
  gap: 28px;
  padding-top: 40px;
  align-items: flex-start;
}

.detail-poster {
  width: 196px;
  min-width: 196px;
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-card);
  overflow: hidden;
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-card);
}

.detail-poster img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.detail-meta {
  flex: 1;
  min-width: 0;
  padding-top: 8px;
}

.back-btn,
.forward-btn {
  margin-bottom: 14px;
}

.forward-btn {
  margin-left: 4px;
}

.detail-meta h1 {
  font-family: var(--font-display);
  font-size: 2.1rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.08;
}

.detail-other-name {
  user-select: text;
  color: var(--text-3);
  font-size: 0.95rem;
  margin-top: 6px;
}

.detail-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 16px;
}

.detail-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 22px;
  margin-top: 18px;
}

.detail-ratings {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 22px;
  margin-top: 12px;
}

.fact {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.fact .f-label {
  font-size: 0.66rem;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-faint);
}

.fact .f-value {
  font-size: 0.95rem;
  font-weight: 600;
  color: var(--text);
  font-family: var(--font-data);
}

.detail-synopsis {
  margin-top: 18px;
  max-width: 720px;
  color: var(--text-2);
  font-size: 0.95rem;
  line-height: 1.6;
  white-space: pre-line;
}

.detail-synopsis.clamped {
  display: -webkit-box;
  -webkit-line-clamp: 5;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.synopsis-toggle {
  margin-top: 8px;
  background: none;
  border: none;
  padding: 0;
  color: var(--accent);
  font-size: 0.84rem;
  font-weight: 600;
  cursor: pointer;
}

.synopsis-toggle:hover {
  text-decoration: underline;
}

.detail-actions {
  display: flex;
  gap: 10px;
  margin-top: 22px;
  flex-wrap: wrap;
}

.autodl-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 14px;
  padding: 10px 14px;
  max-width: 640px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  border-radius: var(--radius-btn);
  font-size: 0.82rem;
  color: var(--text-2);
  line-height: 1.45;
}

.autodl-note svg {
  color: var(--accent);
  flex-shrink: 0;
  margin-top: 2px;
}

/* chips */
.chip {
  display: inline-flex;
  align-items: center;
  font-size: 0.74rem;
  font-weight: 600;
  padding: 3px 11px;
  border-radius: var(--radius-chip);
  line-height: 1.4;
}

.chip.neutral {
  background: var(--surface-3);
  color: var(--text-2);
}

.chip.outline {
  background: none;
  border: 1px solid var(--border-strong);
  color: var(--text-3);
}

.chip.saved {
  background: var(--surface-2);
  color: var(--text-3);
}

.chip.offline {
  background: color-mix(in srgb, var(--st-orange) 16%, transparent);
  color: var(--st-orange);
  font-weight: 800;
  letter-spacing: 0.06em;
}

/* buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 10px 16px;
  border-radius: var(--radius-btn);
  border: 1px solid transparent;
  font-family: inherit;
  font-size: 0.86rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s var(--ease);
  white-space: nowrap;
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-sm {
  padding: 6px 11px;
  font-size: 0.8rem;
}

.btn-primary {
  background: var(--accent);
  color: var(--accent-ink);
  border-color: var(--accent);
}

.btn-primary:hover:not(:disabled) {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
}

.btn-ghost {
  background: var(--surface);
  color: var(--text-2);
  border-color: var(--border);
}

.btn-ghost:hover:not(:disabled) {
  color: var(--text);
  border-color: var(--border-strong);
}

.btn-outline {
  background: none;
  color: var(--text-2);
  border-color: var(--border-strong);
}

.btn-outline:hover:not(:disabled) {
  color: var(--text);
  border-color: var(--accent);
}

.btn-outline.active {
  color: var(--accent);
  border-color: var(--accent-line);
}

.btn-outline.danger:hover:not(:disabled) {
  color: var(--st-red);
  border-color: var(--st-red);
}

/* columns */
.detail-cols {
  position: relative;
  display: grid;
  grid-template-columns: 1fr 304px;
  gap: 28px;
  padding: 32px var(--pad-x) 0;
  align-items: start;
}

@media (max-width: 1100px) {
  .detail-cols {
    grid-template-columns: 1fr;
  }
}

.ep-section {
  min-width: 0;
}

.detail-side {
  min-width: 0;
}

/* episode toolbar */
.ep-toolbar {
  display: flex;
  align-items: flex-end;
  gap: 14px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}

.ep-toolbar .grow {
  flex: 1;
}

.select-label {
  font-size: 0.66rem;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-faint);
  display: block;
  margin-bottom: 6px;
}

.select-wrap select {
  min-width: 200px;
}

.section-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 14px;
}

.section-head h3 {
  font-family: var(--font-display);
  font-size: 1.1rem;
  font-weight: 700;
}

.section-head .muted {
  font-size: 0.82rem;
  color: var(--text-3);
  font-family: var(--font-data);
}

.error-banner {
  padding: 10px 16px;
  background: color-mix(in srgb, var(--st-red) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--st-red) 38%, transparent);
  border-radius: var(--radius-btn);
  color: var(--st-red);
  font-size: 0.85rem;
  margin-bottom: 16px;
}

.status-text {
  text-align: center;
  color: var(--text-faint);
  font-size: 1.05rem;
  padding-top: 100px;
}

.attached-form.unplugged .detail-poster img {
  opacity: 0.45;
  filter: grayscale(0.8);
}

/* No episodes yet (#781): a small note, not a page-sized empty state. */
.empty-state.no-episodes {
  padding: 28px 20px 32px;
}

.no-episodes .no-episodes-head {
  color: var(--text);
  font-weight: 600;
  margin-bottom: 6px;
}

/* The fallback page (#781): the hero's h1 look, on an h2 (no title painted). */
.detail-meta .fallback-title {
  font-family: var(--font-display);
  font-size: 2.1rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.08;
}

.load-fallback .empty-state {
  padding: 48px 20px;
}

.load-fallback .empty-state p {
  margin-bottom: 8px;
}

.load-fallback .load-error-text {
  color: var(--text-faint);
  font-size: 0.85rem;
  margin-bottom: 18px;
  overflow-wrap: anywhere;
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
</style>
