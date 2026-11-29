import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { isProxy, reactive } from 'vue'
import { useLibraryStore } from '../../src/renderer/src/stores/library'

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('useLibraryStore', () => {
  it('opens an anime on the current view and tracks active', () => {
    const store = useLibraryStore()
    store.navigate('library')
    store.openAnime(42)
    expect(store.animeByView.library).toBe(42)
    expect(store.activeAnimeId).toBe(42)
  })

  it('pushes the previous selection onto the history stack', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.openAnime(2)
    expect(store.animeByView.search).toBe(2)
    expect(store.animeHistoryByView.search).toEqual([1])
  })

  it('does not push onto history when reopening the same anime', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(7)
    store.openAnime(7)
    expect(store.animeHistoryByView.home).toEqual([])
  })

  it('keeps per-view stacks isolated', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(10)
    store.navigate('library')
    store.openAnime(20)
    expect(store.animeByView.home).toBe(10)
    expect(store.animeByView.library).toBe(20)
    expect(store.activeAnimeId).toBe(20)
    store.navigate('home')
    expect(store.activeAnimeId).toBe(10)
  })

  // #707: the list page's id is 'tracker-list', a stacked view like the others.
  it("navigate('tracker-list') keeps a back-stack like the other stacked views", () => {
    const store = useLibraryStore()
    store.navigate('tracker-list')
    store.openAnime(1)
    store.openAnime(2)
    expect(store.activeAnimeId).toBe(2)
    expect(store.animeHistoryByView['tracker-list']).toEqual([1])
    store.navigate('home')
    expect(store.activeAnimeId).toBe(null)
    store.navigate('tracker-list')
    expect(store.activeAnimeId).toBe(2)
    store.closeAnime()
    expect(store.animeByView['tracker-list']).toBe(1)
  })

  it('pops history on closeAnime; nulls out when stack is empty', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.openAnime(2)
    store.closeAnime()
    expect(store.animeByView.search).toBe(1)
    store.closeAnime()
    expect(store.animeByView.search).toBe(null)
  })

  it('stores focusEpisodeInt per anime and clears on demand', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(11, '5')
    expect(store.focusEpisodeIntForAnime[11]).toBe('5')
    expect(store.activeFocusEpisodeInt).toBe('5')
    store.clearFocusEpisode(11)
    expect(store.focusEpisodeIntForAnime[11]).toBeUndefined()
    expect(store.activeFocusEpisodeInt).toBeUndefined()
  })

  it('treats non-stacked views (downloads/settings) as having no active anime', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(3)
    store.navigate('settings')
    expect(store.activeAnimeId).toBe(null)
    store.openAnime(99) // no-op on a non-stacked view
    expect(store.animeByView.home).toBe(3)
  })
})

// #771: a fresh open arms one Recently viewed record, which the page takes at
// its first paint; back, view switches and a re-click arm nothing.
describe('useLibraryStore — pending Recently viewed record', () => {
  it('openAnime(5) arms 5, and takePendingRecord(5) is true once, then false', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    expect(store.pendingRecordId).toBe(5)
    expect(store.takePendingRecord(5)).toBe(true)
    expect(store.pendingRecordId).toBe(null)
    expect(store.takePendingRecord(5)).toBe(false)
  })

  it('takePendingRecord(6) after openAnime(5) is false and keeps 5 pending', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    expect(store.takePendingRecord(6)).toBe(false)
    expect(store.pendingRecordId).toBe(5)
    expect(store.takePendingRecord(5)).toBe(true)
  })

  it('re-opening the current id does not re-arm it once taken', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(5)
    expect(store.takePendingRecord(5)).toBe(true)
    store.openAnime(5)
    expect(store.pendingRecordId).toBe(null)
    expect(store.takePendingRecord(5)).toBe(false)
  })

  it('a newer open overwrites the pending id', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    store.openAnime(6)
    expect(store.pendingRecordId).toBe(6)
  })

  it('closeAnime and navigate never arm it', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.openAnime(2)
    expect(store.takePendingRecord(2)).toBe(true)
    store.closeAnime()
    expect(store.animeByView.search).toBe(1)
    expect(store.pendingRecordId).toBe(null)
    store.navigate('home')
    store.navigate('search')
    expect(store.pendingRecordId).toBe(null)
    store.closeAnime()
    expect(store.pendingRecordId).toBe(null)
  })

  it('closeAnime clears a pending id that is the title being closed', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    store.closeAnime()
    expect(store.pendingRecordId).toBe(null)
    // A later mount of 5 on another stack (a view switch) is not a fresh open.
    expect(store.takePendingRecord(5)).toBe(false)
  })

  it('closeAnime keeps a pending id that belongs to another title', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    store.navigate('home')
    store.openAnime(7)
    store.openAnime(8)
    expect(store.takePendingRecord(8)).toBe(true)
    store.navigate('search')
    store.openAnime(9)
    store.navigate('home')
    store.closeAnime()
    expect(store.animeByView.home).toBe(7)
    expect(store.pendingRecordId).toBe(9)
  })

  it('a non-stacked view arms nothing', () => {
    const store = useLibraryStore()
    store.navigate('settings')
    store.openAnime(99)
    expect(store.pendingRecordId).toBe(null)
  })
})

// #781: the card a title was opened from, for the detail page's fallback hero
// when `get-anime` fails before anything painted.
describe('useLibraryStore — opened snapshot', () => {
  const card = (id: number, title = `Card ${id}`): AnimeSearchResult =>
    ({ id, title, posterUrlSmall: `p${id}.jpg` }) as unknown as AnimeSearchResult

  it('openAnime(id, undefined, snapshot) keeps a plain copy for openedSnapshot(id)', () => {
    const store = useLibraryStore()
    store.navigate('search')
    const source = reactive(card(5))
    store.openAnime(5, undefined, source)
    const got = store.openedSnapshot(5)
    expect(got).toEqual(card(5))
    expect(isProxy(got)).toBe(false)
    expect(got).not.toBe(source)
    expect(store.openedSnapshot(6)).toBeUndefined()
  })

  it('clearOpenedSnapshot(id), the first paint, clears only that id', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5, undefined, card(5))
    store.openAnime(6, undefined, card(6))
    store.clearOpenedSnapshot(5)
    expect(store.openedSnapshot(5)).toBeUndefined()
    expect(store.openedSnapshot(6)).toEqual(card(6))
  })

  it('closeAnime clears the snapshot of the title being closed, and only that one', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5, undefined, card(5))
    store.openAnime(6, undefined, card(6))
    store.closeAnime()
    expect(store.openedSnapshot(6)).toBeUndefined()
    expect(store.openedSnapshot(5)).toEqual(card(5))
    expect(store.activeAnimeId).toBe(5)
  })

  it('an open without a snapshot leaves an earlier one for that id', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(5, undefined, card(5, 'First'))
    store.openAnime(5)
    expect(store.openedSnapshot(5)?.title).toBe('First')
    store.openAnime(5, undefined, card(5, 'Second'))
    expect(store.openedSnapshot(5)?.title).toBe('Second')
  })
})

// #570: one request per view load for the ids with a cached poster.
describe('useLibraryStore — poster ids', () => {
  function stubApi(getCachedPosterIds: () => Promise<number[]>): void {
    ;(globalThis as { window?: unknown }).window = { api: { getCachedPosterIds } }
  }

  it('loads the id set from main', async () => {
    stubApi(vi.fn().mockResolvedValue([3, 5]))
    const store = useLibraryStore()
    expect(store.posterIds.size).toBe(0)
    await store.loadPosterIds()
    expect([...store.posterIds]).toEqual([3, 5])
  })

  it('shares one request between concurrent loads, and re-requests on the next load', async () => {
    const get = vi.fn().mockResolvedValue([1])
    stubApi(get)
    const store = useLibraryStore()
    await Promise.all([store.loadPosterIds(), store.loadPosterIds()])
    expect(get).toHaveBeenCalledTimes(1)
    get.mockResolvedValue([1, 2])
    await store.loadPosterIds()
    expect(get).toHaveBeenCalledTimes(2)
    expect([...store.posterIds]).toEqual([1, 2])
  })

  it('a failed load keeps the last set and never rejects', async () => {
    const get = vi.fn().mockResolvedValueOnce([9]).mockRejectedValueOnce(new Error('boom'))
    stubApi(get)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = useLibraryStore()
    await store.loadPosterIds()
    await expect(store.loadPosterIds()).resolves.toBeUndefined()
    expect([...store.posterIds]).toEqual([9])
    err.mockRestore()
  })
})
