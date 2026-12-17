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

  it('an open from a title is a history entry: Back returns to the previous title', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.openAnime(2)
    expect(store.animeByView.search).toBe(2)
    expect(store.goBack()).toBe(true)
    expect(store.activeAnimeId).toBe(1)
    expect(store.goBack()).toBe(true)
    expect(store.activeAnimeId).toBe(null)
    expect(store.currentView).toBe('search')
  })

  it('reopening the same anime adds no history entry', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(7)
    store.openAnime(7)
    store.goBack()
    expect(store.activeAnimeId).toBe(null)
    expect(store.canGoBack).toBe(false)
  })

  it('keeps the per-view title memory (#111)', () => {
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
  it("navigate('tracker-list') remembers its title like the other stacked views", () => {
    const store = useLibraryStore()
    store.navigate('tracker-list')
    store.openAnime(1)
    store.openAnime(2)
    expect(store.activeAnimeId).toBe(2)
    store.navigate('home')
    expect(store.activeAnimeId).toBe(null)
    store.navigate('tracker-list')
    expect(store.activeAnimeId).toBe(2)
    // Back follows history: Home, then 2, then 1.
    store.goBack()
    expect(store.currentView).toBe('home')
    store.goBack()
    store.goBack()
    expect(store.currentView).toBe('tracker-list')
    expect(store.animeByView['tracker-list']).toBe(1)
  })

  it('goBackOrRoot: history when there is any, else the view root', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.goBackOrRoot()
    expect(store.activeAnimeId).toBe(null)
    expect(store.currentView).toBe('search')
    // Only reachable after the cap trimmed it: a title with nothing behind it.
    for (let i = 0; i < 60; i++) store.openAnime(100 + i)
    while (store.canGoBack) store.goBack()
    expect(store.activeAnimeId).not.toBe(null)
    expect(store.goBack()).toBe(false)
    store.goBackOrRoot()
    expect(store.activeAnimeId).toBe(null)
    expect(store.currentView).toBe('search')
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

  it('Back, Forward and navigate never arm it', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    expect(store.takePendingRecord(1)).toBe(true)
    store.openAnime(2)
    expect(store.takePendingRecord(2)).toBe(true)
    store.goBack()
    expect(store.animeByView.search).toBe(1)
    expect(store.pendingRecordId).toBe(null)
    store.goForward()
    expect(store.pendingRecordId).toBe(null)
    store.navigate('home')
    store.navigate('search')
    expect(store.pendingRecordId).toBe(null)
    store.goBack()
    expect(store.pendingRecordId).toBe(null)
  })

  it('leaving a title disarms its pending id', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    store.goBack()
    expect(store.pendingRecordId).toBe(null)
    // A later mount of 5 in another view (a view switch) is not a fresh open.
    expect(store.takePendingRecord(5)).toBe(false)
  })

  it('leaving by a sidebar click disarms it; the sidebar memory re-arms an open that never painted', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    store.navigate('home')
    expect(store.pendingRecordId).toBe(null)
    store.navigate('search')
    expect(store.activeAnimeId).toBe(5)
    expect(store.pendingRecordId).toBe(5)
  })

  it('the sidebar memory does not re-arm an open that painted', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    expect(store.takePendingRecord(5)).toBe(true)
    store.navigate('home')
    store.navigate('search')
    expect(store.activeAnimeId).toBe(5)
    expect(store.pendingRecordId).toBe(null)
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

  it('leaving a title clears its snapshot; a history move to it parks the entry copy again', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5, undefined, card(5))
    store.openAnime(6, undefined, card(6))
    expect(store.openedSnapshot(5)).toBeUndefined()
    store.goBack()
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

// #805: one linear Back/Forward history across views, as in a browser.
describe('useLibraryStore — Back/Forward history (#805)', () => {
  const card = (id: number): AnimeSearchResult =>
    ({ id, title: `Card ${id}`, posterUrlSmall: `p${id}.jpg` }) as unknown as AnimeSearchResult

  it("the user's scenario: Search → title → Back → Forward is the title again", () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.goBack()
    expect(store.activeAnimeId).toBe(null)
    expect(store.canGoForward).toBe(true)
    store.goForward()
    expect(store.activeAnimeId).toBe(1)
    expect(store.currentView).toBe('search')
    expect(store.canGoForward).toBe(false)
  })

  it('Back crosses views: Search → title → Library → Back is the title in Search', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.navigate('library')
    store.goBack()
    expect(store.currentView).toBe('search')
    expect(store.activeAnimeId).toBe(1)
  })

  it('the browser round trip: Search → A → Library → Search (A shown) → Back is Library', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    store.navigate('library')
    store.navigate('search')
    expect(store.activeAnimeId).toBe(1)
    store.goBack()
    expect(store.currentView).toBe('library')
  })

  it("navigateToRoot (the sidebar's re-click) shows the view root, and Back returns to the title", () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    // navigate() itself has no re-click rule: the programmatic callers keep it.
    store.navigate('search')
    expect(store.activeAnimeId).toBe(1)
    store.navigateToRoot('search')
    expect(store.currentView).toBe('search')
    expect(store.activeAnimeId).toBe(null)
    store.goBack()
    expect(store.activeAnimeId).toBe(1)
  })

  it('a pushed view with no title memory is { view, null }', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(1)
    for (const view of ['downloads', 'watch-together', 'settings'] as const) {
      store.navigate(view)
      expect(store.currentView).toBe(view)
      expect(store.activeAnimeId).toBe(null)
      expect(store.locationKey).toBe(`${view}:`)
    }
    store.goBack()
    store.goBack()
    store.goBack()
    expect(store.locationKey).toBe('search:1')
  })

  it('a restore re-arms only an open left before it painted', () => {
    const store = useLibraryStore()
    store.navigate('search')
    store.openAnime(5)
    store.goBack()
    store.goForward()
    expect(store.takePendingRecord(5)).toBe(true)
    expect(store.takePendingRecord(5)).toBe(false)

    store.openAnime(6)
    expect(store.takePendingRecord(6)).toBe(true)
    store.goBack()
    store.goForward()
    expect(store.takePendingRecord(6)).toBe(false)
  })

  // mikkerlo's follow-up on the plan: the #111 memory push keeps the card.
  it('the sidebar memory carries the snapshot: A, Library, Search shows A with its card', () => {
    const store = useLibraryStore()
    store.navigate('search')
    const snap = card(1)
    store.openAnime(1, undefined, snap)
    store.navigate('library')
    expect(store.openedSnapshot(1)).toBeUndefined()
    store.navigate('search')
    expect(store.activeAnimeId).toBe(1)
    expect(store.openedSnapshot(1)).toEqual(snap)
    // The new entry has it too: leave and come back by history.
    store.navigate('home')
    store.goBack()
    expect(store.openedSnapshot(1)).toEqual(snap)
  })

  it('the snapshot: cleared on Back, parked again on Forward', () => {
    const store = useLibraryStore()
    store.navigate('search')
    const snap = card(1)
    store.openAnime(1, undefined, snap)
    store.goBack()
    expect(store.openedSnapshot(1)).toBeUndefined()
    store.goForward()
    expect(store.openedSnapshot(1)).toEqual(snap)
  })

  it('Settings: the tab it was left on by a push is parked again on Back', () => {
    const store = useLibraryStore()
    store.navigate('settings')
    store.registerSettingsTab(() => 'player')
    store.navigate('home')
    expect(store.pendingSettingsTab).toBe(null)
    store.goBack()
    expect(store.currentView).toBe('settings')
    expect(store.pendingSettingsTab).toBe('player')
  })

  it('a scroll position left by a push is parked for the page on Back, once', () => {
    const store = useLibraryStore()
    store.navigate('library')
    store.registerScrollRoot('library:', () => 800)
    store.openAnime(1)
    // A fresh navigation parks nothing.
    expect(store.takeArrivalScroll('search:1')).toBe(null)
    store.goBack()
    expect(store.takeArrivalScroll('search:')).toBe(null)
    expect(store.takeArrivalScroll('library:')).toBe(800)
    expect(store.takeArrivalScroll('library:')).toBe(null)
  })

  it('a non-zero saved scroll wins over a focus episode still pending for the title', () => {
    const store = useLibraryStore()
    store.navigate('home')
    store.openAnime(11, '5')
    const off = store.registerScrollRoot('home:11', () => 640)
    store.goBack()
    off()
    expect(store.focusEpisodeIntForAnime[11]).toBe('5')
    store.goForward()
    expect(store.focusEpisodeIntForAnime[11]).toBeUndefined()
    expect(store.activeFocusEpisodeInt).toBeUndefined()
  })

  it('openAnimeIn is one entry: Back from it is the page it was opened from', () => {
    const store = useLibraryStore()
    store.navigate('library')
    store.openAnime(3)
    store.navigate('search')
    store.openAnimeIn('library', 10)
    expect(store.currentView).toBe('library')
    expect(store.activeAnimeId).toBe(10)
    expect(store.pendingRecordId).toBe(10)
    store.goBack()
    expect(store.locationKey).toBe('search:')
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
