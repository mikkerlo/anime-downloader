// Library/navigation store (Phase 4 slice 4b, #111).
//
// Owns the current top-level view, the title last open in each view, the
// browser-style Back/Forward history (#805), and the focus-episode-per-anime map
// that AnimeDetailView reads on mount. Previously these lived as refs on App.vue
// and were prop-drilled / event-emitted to every view; the store collapses that
// into direct action calls.

import { defineStore } from 'pinia'
import { ref, computed, markRaw } from 'vue'
import {
  createNavHistory,
  locationKey as keyOf,
  sameLocation,
  type NavEntry,
  type NavLocation
} from '../lib/nav-history'

export type LibraryView =
  | 'home'
  | 'search'
  | 'library'
  | 'tracker-list'
  | 'activity-history'
  | 'friends'
  | 'calendar'
  | 'recommendations'
  | 'downloads'
  | 'watch-together'
  | 'settings'

/** Tab ids of the Settings view's strip — mirrored by `SettingsShell.vue`. */
export type SettingsTab =
  | 'general'
  | 'storage'
  | 'player'
  | 'connectors'
  | 'trackers'
  | 'merging'
  | 'shortcuts'
  | 'watch-together'
  | 'debug'

// Views that have an inline AnimeDetailView overlay (open an anime within the
// view, and remember the title last open there). `downloads`/`watch-together`/
// `settings` are top-level only.
const STACKED_VIEWS = [
  'home',
  'search',
  'library',
  'tracker-list',
  'activity-history',
  'friends',
  'calendar',
  'recommendations'
] as const
type StackedView = (typeof STACKED_VIEWS)[number]

function emptyStacks(): Record<StackedView, number | null> {
  return {
    home: null,
    search: null,
    library: null,
    'tracker-list': null,
    'activity-history': null,
    friends: null,
    calendar: null,
    recommendations: null
  }
}

export const useLibraryStore = defineStore('library', () => {
  const currentView = ref<LibraryView>('home')
  const animeByView = ref<Record<StackedView, number | null>>(emptyStacks())
  const focusEpisodeIntForAnime = ref<Record<number, string | undefined>>({})
  const pendingSettingsTab = ref<SettingsTab | null>(null)
  // Its own ref: the shell consumes `pendingSettingsTab` before the Trackers
  // tab exists, so an id parked beside it would be lost (#700).
  const pendingSettingsTrackerId = ref<TrackerId | null>(null)
  // Ids with a poster in main's disk cache (#570): one request per view load,
  // not one per card. A poster cached since then falls back to its remote URL.
  const posterIds = ref<ReadonlySet<number>>(new Set())
  let posterIdsInFlight: Promise<void> | null = null
  // The title a fresh open armed for Recently viewed (#771). The detail page
  // takes it at its first paint. Leaving the page disarms it, so Back, Forward,
  // a view switch and a re-click of the title shown record nothing; a history
  // move re-arms it only for an open left before it painted (#805).
  const pendingRecordId = ref<number | null>(null)
  // The card a title was opened from (#781), as a plain, raw copy: the detail
  // page's fallback hero when `get-anime` fails before anything painted. The
  // page clears it at its first paint, and leaving the page clears it too; the
  // history entry keeps its own copy and a history move parks it again.
  const openedSnapshotForAnime = ref<Record<number, AnimeSearchResult>>({})

  // ---- History (#805) -------------------------------------------------------
  // The model is plain data; `navTick` makes `canGoBack`/`canGoForward` reactive.
  const history = createNavHistory({ view: 'home', animeId: null })
  const navTick = ref(0)
  const canGoBack = computed(() => navTick.value >= 0 && history.canGoBack)
  const canGoForward = computed(() => navTick.value >= 0 && history.canGoForward)
  // Each page's scroll root registers a getter under its location key while it
  // is mounted; leaving the page reads it before anything is hidden or unmounted.
  const scrollGetters = new Map<string, () => number | null>()
  let settingsTabGetter: (() => SettingsTab) | null = null
  // The scrollTop a history move parked for the page it arrived at.
  let arrival: { key: string; top: number } | null = null

  function loadPosterIds(): Promise<void> {
    posterIdsInFlight ??= Promise.resolve()
      .then(() => window.api.getCachedPosterIds())
      .then((ids) => {
        posterIds.value = new Set(ids)
      })
      .catch((err) => console.error('Failed to load cached poster ids:', err))
      .finally(() => {
        posterIdsInFlight = null
      })
    return posterIdsInFlight
  }

  function isStackedView(view: LibraryView): view is StackedView {
    return (STACKED_VIEWS as readonly string[]).includes(view)
  }

  const activeAnimeId = computed<number | null>(() => {
    const view = currentView.value
    if (!isStackedView(view)) return null
    return animeByView.value[view]
  })

  /** The page shown, as a history location key (`view:animeId`). */
  const locationKey = computed(() =>
    keyOf({ view: currentView.value, animeId: activeAnimeId.value })
  )

  const activeFocusEpisodeInt = computed<string | undefined>(() =>
    activeAnimeId.value != null ? focusEpisodeIntForAnime.value[activeAnimeId.value] : undefined
  )

  function here(): NavLocation {
    return { view: currentView.value, animeId: activeAnimeId.value }
  }

  function show(loc: NavLocation): void {
    currentView.value = loc.view
    if (isStackedView(loc.view)) animeByView.value[loc.view] = loc.animeId
  }

  // The start of every transition, while the page being left is still mounted:
  // capture its restore data into its entry, then disarm and clear what belongs
  // to the open it was. The entry keeps its own copy of both.
  function leaveCurrent(): void {
    const loc = here()
    const patch: Partial<NavEntry> = {}
    const top = scrollGetters.get(keyOf(loc))?.()
    if (top != null) patch.scrollTop = top
    if (loc.view === 'settings' && settingsTabGetter) patch.settingsTab = settingsTabGetter()
    if (loc.animeId != null) {
      patch.armed = pendingRecordId.value === loc.animeId
      if (patch.armed) pendingRecordId.value = null
      clearOpenedSnapshot(loc.animeId)
    }
    history.patchCurrent(patch)
    arrival = null
  }

  // A fresh navigation: parks nothing, so scroll stays as it is today.
  function pushLocation(loc: NavLocation, snapshot?: AnimeSearchResult): boolean {
    if (sameLocation(loc, here())) return false
    leaveCurrent()
    history.push(snapshot ? { ...loc, snapshot } : { ...loc })
    show(loc)
    navTick.value++
    return true
  }

  function applyEntry(entry: NavEntry): void {
    show(entry)
    const id = entry.animeId
    if (id != null) {
      if (entry.snapshot) openedSnapshotForAnime.value[id] = entry.snapshot
      if (entry.armed) pendingRecordId.value = id
      // A saved scroll position wins over a focus episode still pending for it.
      if (entry.scrollTop) clearFocusEpisode(id)
    }
    if (entry.view === 'settings' && entry.settingsTab) {
      pendingSettingsTrackerId.value = null
      pendingSettingsTab.value = entry.settingsTab
    }
    arrival = entry.scrollTop != null ? { key: keyOf(entry), top: entry.scrollTop } : null
  }

  function move(dir: NavDirection): boolean {
    if (!(dir === 'back' ? history.canGoBack : history.canGoForward)) return false
    leaveCurrent()
    applyEntry(dir === 'back' ? history.back()! : history.forward()!)
    navTick.value++
    return true
  }

  function goBack(): boolean {
    return move('back')
  }

  function goForward(): boolean {
    return move('forward')
  }

  /** The detail header's Back and Escape: history, else the view's root. */
  function goBackOrRoot(): void {
    if (!goBack()) navigateToRoot(currentView.value)
  }

  /**
   * A sidebar click: the title last open in that view (#111), else its root.
   * The remembered title's new entry carries the snapshot and the arming of its
   * newest entry, so an open that never painted keeps its fallback hero and
   * still records at its first paint, as before the history (#805).
   */
  function navigate(view: LibraryView): void {
    const loc = { view, animeId: isStackedView(view) ? animeByView.value[view] : null }
    const prev = loc.animeId != null ? history.latest(loc) : null
    if (!pushLocation(loc, prev?.snapshot) || loc.animeId == null || !prev) return
    if (prev.snapshot) openedSnapshotForAnime.value[loc.animeId] = prev.snapshot
    if (prev.armed) pendingRecordId.value = loc.animeId
  }

  /** Re-clicking the active view's item, and Ctrl+K: the view itself, no title. */
  function navigateToRoot(view: LibraryView): void {
    pushLocation({ view, animeId: null })
  }

  // Deep-link target for the Settings view's tab strip. SettingsShell owns
  // `activeTab` locally, so a caller that needs a specific tab (the Shikimori
  // "sign in again" affordance, #244) parks it here and the shell consumes it.
  // A `trackerId` is for the Trackers tab, which scrolls to that card.
  function navigateToSettingsTab(tab: SettingsTab, trackerId?: TrackerId): void {
    pushLocation({ view: 'settings', animeId: null })
    pendingSettingsTab.value = tab
    pendingSettingsTrackerId.value = trackerId ?? null
  }

  function consumePendingSettingsTab(): SettingsTab | null {
    const tab = pendingSettingsTab.value
    pendingSettingsTab.value = null
    return tab
  }

  function consumePendingSettingsTrackerId(): TrackerId | null {
    const id = pendingSettingsTrackerId.value
    pendingSettingsTrackerId.value = null
    return id
  }

  /** Opens `id` in `view` as one history entry. A no-op on a non-stacked view. */
  function openAnimeIn(
    view: LibraryView,
    id: number,
    focusEpisodeInt?: string,
    snapshot?: AnimeSearchResult
  ): void {
    if (!isStackedView(view)) return
    const fresh = animeByView.value[view] !== id
    if (focusEpisodeInt) {
      focusEpisodeIntForAnime.value[id] = focusEpisodeInt
    }
    const raw = snapshot
      ? (markRaw(JSON.parse(JSON.stringify(snapshot))) as AnimeSearchResult)
      : undefined
    if (!pushLocation({ view, animeId: id }, raw) && raw) history.patchCurrent({ snapshot: raw })
    if (raw) openedSnapshotForAnime.value[id] = raw
    if (fresh) pendingRecordId.value = id
  }

  function openAnime(id: number, focusEpisodeInt?: string, snapshot?: AnimeSearchResult): void {
    openAnimeIn(currentView.value, id, focusEpisodeInt, snapshot)
  }

  /** True once, for the page whose title a fresh open armed. */
  function takePendingRecord(id: number): boolean {
    if (pendingRecordId.value !== id) return false
    pendingRecordId.value = null
    return true
  }

  function clearFocusEpisode(id: number): void {
    if (focusEpisodeIntForAnime.value[id] !== undefined) {
      delete focusEpisodeIntForAnime.value[id]
    }
  }

  function openedSnapshot(id: number): AnimeSearchResult | undefined {
    return openedSnapshotForAnime.value[id]
  }

  function clearOpenedSnapshot(id: number): void {
    if (openedSnapshotForAnime.value[id] !== undefined) {
      delete openedSnapshotForAnime.value[id]
    }
  }

  /** `useScrollRestoration`: the page's scrollTop getter while it is mounted. */
  function registerScrollRoot(pageKey: string, getter: () => number | null): () => void {
    scrollGetters.set(pageKey, getter)
    return () => {
      if (scrollGetters.get(pageKey) === getter) scrollGetters.delete(pageKey)
    }
  }

  /** The scrollTop a history move parked for `pageKey`, once. */
  function takeArrivalScroll(pageKey: string): number | null {
    if (!arrival || arrival.key !== pageKey) return null
    const top = arrival.top
    arrival = null
    return top
  }

  /** SettingsShell: its active tab, read when Settings is left. */
  function registerSettingsTab(getter: () => SettingsTab): () => void {
    settingsTabGetter = getter
    return () => {
      if (settingsTabGetter === getter) settingsTabGetter = null
    }
  }

  return {
    currentView,
    animeByView,
    focusEpisodeIntForAnime,
    pendingSettingsTab,
    pendingSettingsTrackerId,
    posterIds,
    loadPosterIds,
    pendingRecordId,
    takePendingRecord,
    activeAnimeId,
    activeFocusEpisodeInt,
    locationKey,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    goBackOrRoot,
    navigate,
    navigateToRoot,
    navigateToSettingsTab,
    consumePendingSettingsTab,
    consumePendingSettingsTrackerId,
    openAnime,
    openAnimeIn,
    clearFocusEpisode,
    openedSnapshotForAnime,
    openedSnapshot,
    clearOpenedSnapshot,
    registerScrollRoot,
    takeArrivalScroll,
    registerSettingsTab
  }
})
