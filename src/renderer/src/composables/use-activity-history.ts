// What the Activity history page has loaded (#864), per tracker, and every
// read it makes. The page is mounted at launch and kept with `v-show`, so each
// automatic read asks `shown` first: a hidden page reads nothing.

import { computed, shallowReactive, watch, type Ref } from 'vue'
import { MAX_HISTORY_PAGES } from '@shared/trackers/history'
import { appendPage, applyFirstPage } from '../lib/history-timeline'
import { ipcErrorText } from '../lib/ipc-error'

/** Coming back to the page re-reads page 1 once the last fresh one is older. */
export const HISTORY_FRESH_MS = 2 * 60 * 1000

export interface HistoryState {
  /** The account the rows belong to. */
  userId: number
  /** In the tracker's order (`lib/history-timeline.ts`). */
  rows: TrackerHistoryEntry[]
  /** Page 1 has been answered at least once, be it with nothing. */
  loaded: boolean
  loading: boolean
  loadingMore: boolean
  nextPage: number
  hasMore: boolean
  /** Page 1 is a snapshot: what follows it is unknown. */
  stale: boolean
  fetchedAt: number | null
  /** When a fresh page 1 last arrived; 0 when the last read gave none. */
  freshAt: number
  error: string
  sessionExpired: boolean
  moreError: string
  /** Moves when the paging position does, so a page read before it is dropped. */
  paging: number
}

function emptyState(userId: number): HistoryState {
  return {
    userId,
    rows: [],
    loaded: false,
    loading: false,
    loadingMore: false,
    nextPage: 2,
    hasMore: false,
    stale: false,
    fetchedAt: null,
    freshAt: 0,
    error: '',
    sessionExpired: false,
    moreError: '',
    paging: 0
  }
}

export function useActivityHistory(opts: {
  source: Readonly<Ref<TrackerId | null>>
  userIdOf: (id: TrackerId) => number | undefined
  /** The page is on screen. */
  shown: Readonly<Ref<boolean>>
  isOffline: Readonly<Ref<boolean>>
}) {
  const { source, userIdOf, shown, isOffline } = opts
  const states = shallowReactive(new Map<TrackerId, HistoryState>())

  const userId = computed(() => (source.value ? userIdOf(source.value) : undefined))
  const state = computed<HistoryState | null>(() => {
    const s = source.value ? states.get(source.value) : undefined
    return s && s.userId === userId.value ? s : null
  })

  const current = (id: TrackerId, s: HistoryState): boolean =>
    states.get(id) === s && userIdOf(id) === s.userId

  function applyFresh(s: HistoryState, res: TrackerHistoryResult): void {
    const { rows, restarted, removed } = applyFirstPage(s.rows, res.data, res.hasMore)
    s.rows = rows
    if (restarted) {
      s.nextPage = 2
      s.hasMore = res.hasMore
      s.paging++
    } else {
      // Rows gone from page 1 pulled the later ones up: the last page read
      // is read again, or the rows that moved into it would be skipped.
      if (removed > 0 && s.nextPage > 2) {
        s.nextPage--
        s.paging++
      }
      if (s.nextPage === 2) s.hasMore = res.hasMore
    }
    s.moreError = ''
    s.freshAt = Date.now()
  }

  async function loadFirst(): Promise<void> {
    const id = source.value
    const user = userId.value
    if (!id || user === undefined) return
    let s = states.get(id)
    if (!s || s.userId !== user) {
      s = shallowReactive(emptyState(user))
      states.set(id, s)
    }
    if (s.loading) return
    s.loading = true
    try {
      const res = await window.api.trackerGetHistory(id, 1)
      if (!current(id, s)) return
      s.error = res.status === 'error' ? (res.error ?? 'Failed to load') : ''
      s.sessionExpired = res.sessionExpired === true
      if (res.stale) {
        // The snapshot is no newer than rows already here.
        if (s.rows.length === 0) s.rows = res.data
        s.freshAt = 0
      } else {
        applyFresh(s, res)
      }
      s.stale = res.stale
      s.fetchedAt = res.fetchedAt
      s.loaded = true
    } catch (err) {
      if (!current(id, s)) return
      s.error = ipcErrorText(err)
      s.freshAt = 0
      s.loaded = true
    } finally {
      s.loading = false
    }
  }

  const canLoadMore = computed(() => {
    const s = state.value
    return (
      !!s &&
      s.loaded &&
      !isOffline.value &&
      !s.stale &&
      s.hasMore &&
      s.nextPage <= MAX_HISTORY_PAGES
    )
  })

  async function loadMore(): Promise<void> {
    const id = source.value
    const s = state.value
    if (!id || !s || !canLoadMore.value || s.loading || s.loadingMore) return
    const { nextPage: page, paging } = s
    s.loadingMore = true
    s.moreError = ''
    try {
      const res = await window.api.trackerGetHistory(id, page)
      if (!current(id, s) || s.paging !== paging) return
      if (res.status === 'error' && res.data.length === 0) {
        s.moreError = res.error ?? 'Failed to load'
        return
      }
      s.rows = appendPage(s.rows, res.data)
      s.hasMore = res.hasMore
      s.nextPage = page + 1
    } catch (err) {
      if (current(id, s) && s.paging === paging) s.moreError = ipcErrorText(err)
    } finally {
      s.loadingMore = false
    }
  }

  // The first open, another account or tracker, coming back to the page, and
  // the connection coming back.
  function ensure(): void {
    for (const [id, s] of [...states]) if (userIdOf(id) !== s.userId) states.delete(id)
    if (!shown.value || !source.value || userId.value === undefined) return
    const s = state.value
    if (!s?.loaded) void loadFirst()
    else if (!isOffline.value && Date.now() - s.freshAt > HISTORY_FRESH_MS) void loadFirst()
  }
  watch([shown, source, userId, isOffline], ensure, { immediate: true })

  return { state, canLoadMore, loadFirst, loadMore }
}
