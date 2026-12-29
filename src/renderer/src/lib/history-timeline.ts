// The Activity history page's rows (#864), pure: how pages join, how a fresh
// page 1 replaces what was loaded, the filters, and the day groups.
// `docs/trackers.md` § Activity history describes the rules.
//
// Loaded rows are kept in the tracker's own order. Shikimori's is by its last
// edit, which it doesn't send: a row folded after midnight comes above rows
// created after it. So the page sorts by `createdAt` before it groups by day.

export type HistoryFilter = 'all' | 'added' | 'episodes' | 'status' | 'scores' | 'removed'

export const HISTORY_FILTERS: readonly { id: HistoryFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'added', label: 'Recently added' },
  { id: 'episodes', label: 'Episodes' },
  { id: 'status', label: 'Status' },
  { id: 'scores', label: 'Scores' },
  { id: 'removed', label: 'Removed' }
]

/** AniList has no score and no removal activity, so it has no chip for them. */
export function filtersFor(source: TrackerId): readonly { id: HistoryFilter; label: string }[] {
  return source === 'anilist'
    ? HISTORY_FILTERS.filter((f) => f.id !== 'scores' && f.id !== 'removed')
    : HISTORY_FILTERS
}

/** A later page after the loaded rows. On a repeated id the newer read wins, at its place. */
export function appendPage(
  loaded: readonly TrackerHistoryEntry[],
  page: readonly TrackerHistoryEntry[]
): TrackerHistoryEntry[] {
  const ids = new Set(page.map((e) => e.id))
  return [...loaded.filter((e) => !ids.has(e.id)), ...page]
}

export interface RefreshedRows {
  rows: TrackerHistoryEntry[]
  /** Deeper rows are gone: paging starts again at page 2. */
  restarted: boolean
  /** Loaded rows inside page 1's span that the tracker no longer has. */
  removed: number
}

// An edit in place changes what the row says.
const sameAction = (a: TrackerHistoryEntry, b: TrackerHistoryEntry): boolean =>
  JSON.stringify(a.action) === JSON.stringify(b.action)

/**
 * A fresh page 1 over the loaded rows. Trackers edit and delete rows in place,
 * so page 1 is the truth for its span: it replaces rows by id, moves them, and
 * drops the loaded ones it no longer has. It joins them only at its last row,
 * loaded before and not edited since: any other shared row may be an old one
 * an edit moved up, with a gap below page 1. Without that join, with a page's
 * worth of rows gone, or with nothing after page 1, the list starts over.
 */
export function applyFirstPage(
  loaded: readonly TrackerHistoryEntry[],
  page: readonly TrackerHistoryEntry[],
  hasMore: boolean
): RefreshedRows {
  const position = new Map(loaded.map((e, i) => [e.id, i]))
  const startOver = { rows: [...page], restarted: true, removed: 0 }
  const last = page[page.length - 1]
  const end = last ? position.get(last.id) : undefined
  if (!hasMore || end === undefined || !sameAction(loaded[end], last)) return startOver
  const ids = new Set(page.map((e) => e.id))
  const missing = (e: TrackerHistoryEntry): boolean => !ids.has(e.id)
  const removed = loaded.slice(0, end).filter(missing).length
  if (removed >= page.length) return startOver
  return {
    rows: [...page, ...loaded.slice(end + 1).filter(missing)],
    restarted: false,
    removed
  }
}

const timeOf = (e: TrackerHistoryEntry): number => {
  const ms = Date.parse(e.createdAt)
  return Number.isNaN(ms) ? 0 : ms
}

/** Newest first by creation time, then by id. */
export function sortHistory(rows: readonly TrackerHistoryEntry[]): TrackerHistoryEntry[] {
  return [...rows].sort((a, b) => timeOf(b) - timeOf(a) || b.id - a.id)
}

function matches(action: TrackerHistoryAction, filter: HistoryFilter): boolean {
  switch (filter) {
    case 'all':
      return true
    case 'added':
      // AniList has no "added": a title added as Planning is `plans to watch`.
      return action.kind === 'added' || (action.kind === 'status' && action.status === 'planned')
    case 'episodes':
      return (
        action.kind === 'episodes' ||
        action.kind === 'episode-range' ||
        action.kind === 'episode-count' ||
        action.kind === 'completed-all' ||
        action.kind === 'episodes-reset'
      )
    case 'status':
      return (
        action.kind === 'status' ||
        action.kind === 'completed-all' ||
        action.kind === 'completed-rated'
      )
    case 'scores':
      return (
        action.kind === 'rated' ||
        action.kind === 'score-changed' ||
        action.kind === 'score-removed' ||
        action.kind === 'completed-rated'
      )
    case 'removed':
      return action.kind === 'removed'
  }
}

/**
 * The sorted rows under a filter. "Recently added" keeps each title once, at
 * its newest add; an AniList title with no MAL id is told apart by its page.
 */
export function filterHistory(
  sorted: readonly TrackerHistoryEntry[],
  filter: HistoryFilter
): TrackerHistoryEntry[] {
  const rows = sorted.filter((e) => matches(e.action, filter))
  if (filter !== 'added') return rows
  const seen = new Set<number | string>()
  return rows.filter((e) => {
    const title = e.malId ?? e.titleUrl ?? `row:${e.id}`
    if (seen.has(title)) return false
    seen.add(title)
    return true
  })
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
]

const dayKey = (d: Date): string => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`

/** "Today", "Yesterday", "Monday, 23 December", with the year outside the current one. */
export function dayLabel(day: Date, now: Date): string {
  if (dayKey(day) === dayKey(now)) return 'Today'
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (dayKey(day) === dayKey(yesterday)) return 'Yesterday'
  const label = `${WEEKDAYS[day.getDay()]}, ${day.getDate()} ${MONTHS[day.getMonth()]}`
  return day.getFullYear() === now.getFullYear() ? label : `${label} ${day.getFullYear()}`
}

export interface HistoryDay {
  key: string
  label: string
  entries: TrackerHistoryEntry[]
}

/** Sorted rows in groups of one local calendar day. */
export function groupByDay(sorted: readonly TrackerHistoryEntry[], now: Date): HistoryDay[] {
  const days: HistoryDay[] = []
  for (const entry of sorted) {
    const date = new Date(timeOf(entry))
    const key = dayKey(date)
    const open = days[days.length - 1]
    if (open?.key === key) open.entries.push(entry)
    else days.push({ key, label: dayLabel(date, now), entries: [entry] })
  }
  return days
}

/** The local time of a row, as `HH:mm`. */
export function clockTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':')
}
