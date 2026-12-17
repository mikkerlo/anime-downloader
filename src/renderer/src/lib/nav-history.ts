// Browser-style navigation history (#805): one linear list of the pages the
// user visited. Back and Forward move along it, and a new navigation after a
// Back drops the entries ahead. In memory only; a restart starts at Home.

import type { LibraryView, SettingsTab } from '../stores/library'

export type NavLocation = { view: LibraryView; animeId: number | null }

export type NavEntry = NavLocation & {
  /** Captured when the entry is left. */
  scrollTop?: number
  /** Settings only: the tab it was left on. */
  settingsTab?: SettingsTab
  /** Recently viewed (#771): this open had not painted yet when it was left. */
  armed?: boolean
  /** The card it was opened from (#781), a raw copy. */
  snapshot?: AnimeSearchResult
}

export const NAV_HISTORY_CAP = 50

export function sameLocation(a: NavLocation, b: NavLocation): boolean {
  return a.view === b.view && a.animeId === b.animeId
}

/** One string per location, e.g. `search:` or `search:42`. */
export function locationKey(loc: NavLocation): string {
  return `${loc.view}:${loc.animeId ?? ''}`
}

export interface NavHistory {
  readonly entries: readonly NavEntry[]
  readonly index: number
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  current(): NavEntry
  /** False when `entry` is the current location: nothing changes, forward entries stay. */
  push(entry: NavEntry): boolean
  back(): NavEntry | null
  forward(): NavEntry | null
  patchCurrent(patch: Partial<Omit<NavEntry, 'view' | 'animeId'>>): void
  /** The newest entry, forward ones included, at `loc`; null when there is none. */
  latest(loc: NavLocation): NavEntry | null
}

export function createNavHistory(initial: NavLocation, cap = NAV_HISTORY_CAP): NavHistory {
  const entries: NavEntry[] = [{ view: initial.view, animeId: initial.animeId }]
  let index = 0

  return {
    get entries() {
      return entries
    },
    get index() {
      return index
    },
    get canGoBack() {
      return index > 0
    },
    get canGoForward() {
      return index < entries.length - 1
    },
    current: () => entries[index],
    push(entry) {
      if (sameLocation(entry, entries[index])) return false
      entries.splice(index + 1)
      entries.push(entry)
      if (entries.length > cap) entries.splice(0, entries.length - cap)
      index = entries.length - 1
      return true
    },
    back() {
      if (index === 0) return null
      index--
      return entries[index]
    },
    forward() {
      if (index >= entries.length - 1) return null
      index++
      return entries[index]
    },
    patchCurrent(patch) {
      Object.assign(entries[index], patch)
    },
    latest(loc) {
      for (let i = entries.length - 1; i >= 0; i--)
        if (sameLocation(entries[i], loc)) return entries[i]
      return null
    }
  }
}
