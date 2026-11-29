// Library/navigation store (Phase 4 slice 4b, #111).
//
// Owns the per-view anime selection stacks, the current top-level view, and the
// focus-episode-per-anime map that AnimeDetailView reads on mount. Previously
// these lived as refs on App.vue and were prop-drilled / event-emitted to every
// view; the store collapses that into direct action calls.

import { defineStore } from 'pinia'
import { ref, computed, markRaw } from 'vue'

export type LibraryView =
  | 'home'
  | 'search'
  | 'library'
  | 'tracker-list'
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
// view, keep a back-stack per view). `downloads`/`watch-together`/`settings`
// are top-level only.
const STACKED_VIEWS = [
  'home',
  'search',
  'library',
  'tracker-list',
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
    friends: null,
    calendar: null,
    recommendations: null
  }
}

function emptyHistory(): Record<StackedView, number[]> {
  return {
    home: [],
    search: [],
    library: [],
    'tracker-list': [],
    friends: [],
    calendar: [],
    recommendations: []
  }
}

export const useLibraryStore = defineStore('library', () => {
  const currentView = ref<LibraryView>('home')
  const animeByView = ref<Record<StackedView, number | null>>(emptyStacks())
  const animeHistoryByView = ref<Record<StackedView, number[]>>(emptyHistory())
  const focusEpisodeIntForAnime = ref<Record<number, string | undefined>>({})
  const pendingSettingsTab = ref<SettingsTab | null>(null)
  // Its own ref: the shell consumes `pendingSettingsTab` before the Trackers
  // tab exists, so an id parked beside it would be lost (#700).
  const pendingSettingsTrackerId = ref<TrackerId | null>(null)
  // Ids with a poster in main's disk cache (#570): one request per view load,
  // not one per card. A poster cached since then falls back to its remote URL.
  const posterIds = ref<ReadonlySet<number>>(new Set())
  let posterIdsInFlight: Promise<void> | null = null
  // The title a fresh `openAnime` armed for Recently viewed (#771). The detail
  // page takes it at its first paint, so back, a view switch (a remount) and a
  // re-click of the title shown record nothing.
  const pendingRecordId = ref<number | null>(null)
  // The card a title was opened from (#781), as a plain, raw copy: the detail
  // page's fallback hero when `get-anime` fails before anything painted. The
  // page clears it at its first paint, and `closeAnime` for the closed title.
  const openedSnapshotForAnime = ref<Record<number, AnimeSearchResult>>({})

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

  const activeFocusEpisodeInt = computed<string | undefined>(() =>
    activeAnimeId.value != null ? focusEpisodeIntForAnime.value[activeAnimeId.value] : undefined
  )

  function navigate(view: LibraryView): void {
    currentView.value = view
  }

  // Deep-link target for the Settings view's tab strip. SettingsShell owns
  // `activeTab` locally, so a caller that needs a specific tab (the Shikimori
  // "sign in again" affordance, #244) parks it here and the shell consumes it.
  // A `trackerId` is for the Trackers tab, which scrolls to that card.
  function navigateToSettingsTab(tab: SettingsTab, trackerId?: TrackerId): void {
    pendingSettingsTab.value = tab
    pendingSettingsTrackerId.value = trackerId ?? null
    currentView.value = 'settings'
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

  function openAnime(id: number, focusEpisodeInt?: string, snapshot?: AnimeSearchResult): void {
    const view = currentView.value
    if (!isStackedView(view)) return
    const current = animeByView.value[view]
    if (current != null && current !== id) {
      animeHistoryByView.value[view].push(current)
    }
    if (focusEpisodeInt) {
      focusEpisodeIntForAnime.value[id] = focusEpisodeInt
    }
    if (snapshot) {
      openedSnapshotForAnime.value[id] = markRaw(JSON.parse(JSON.stringify(snapshot)))
    }
    animeByView.value[view] = id
    if (current !== id) pendingRecordId.value = id
  }

  /** True once, for the page whose title `openAnime` armed. */
  function takePendingRecord(id: number): boolean {
    if (pendingRecordId.value !== id) return false
    pendingRecordId.value = null
    return true
  }

  function closeAnime(): void {
    const view = currentView.value
    if (!isStackedView(view)) return
    const stack = animeHistoryByView.value[view]
    // A title closed before it painted (offline, no cache) was not viewed, and
    // a later mount of it on another stack is not a fresh open.
    if (pendingRecordId.value === animeByView.value[view]) pendingRecordId.value = null
    const closing = animeByView.value[view]
    if (closing != null) clearOpenedSnapshot(closing)
    animeByView.value[view] = stack.length > 0 ? stack.pop()! : null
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

  return {
    currentView,
    animeByView,
    animeHistoryByView,
    focusEpisodeIntForAnime,
    pendingSettingsTab,
    pendingSettingsTrackerId,
    posterIds,
    loadPosterIds,
    pendingRecordId,
    takePendingRecord,
    activeAnimeId,
    activeFocusEpisodeInt,
    navigate,
    navigateToSettingsTab,
    consumePendingSettingsTab,
    consumePendingSettingsTrackerId,
    openAnime,
    closeAnime,
    clearFocusEpisode,
    openedSnapshotForAnime,
    openedSnapshot,
    clearOpenedSnapshot
  }
})
