import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { useRecentlyViewedStore } from '../../../src/renderer/src/stores/recently-viewed'

function anime(id: number): AnimeSearchResult {
  return {
    id,
    title: `Anime ${id}`,
    titles: { romaji: `Anime ${id}` },
    posterUrlSmall: '',
    numberOfEpisodes: 1,
    type: 'tv',
    typeTitle: 'TV',
    year: 2024,
    season: 'spring'
  }
}

const row = (id: number, viewedAt = id): RecentlyViewedEntry => ({
  animeId: id,
  malId: null,
  anime: anime(id),
  viewedAt
})

type Api = Record<
  'recentlyViewedList' | 'recentlyViewedRecord' | 'recentlyViewedRemove' | 'recentlyViewedClear',
  ReturnType<typeof vi.fn>
>

function installApi(overrides: Partial<Api> = {}): Api {
  const api: Api = {
    recentlyViewedList: vi.fn().mockResolvedValue([row(2), row(1)]),
    recentlyViewedRecord: vi.fn().mockResolvedValue([row(3), row(2), row(1)]),
    recentlyViewedRemove: vi.fn().mockResolvedValue([row(1)]),
    recentlyViewedClear: vi.fn().mockResolvedValue([]),
    ...overrides
  }
  ;(globalThis as { window?: unknown }).window = { api }
  return api
}

const ids = (list: RecentlyViewedEntry[]): number[] => list.map((e) => e.animeId)

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('useRecentlyViewedStore', () => {
  it('load() assigns the entries and sets loaded', async () => {
    installApi()
    const store = useRecentlyViewedStore()
    expect(store.loaded).toBe(false)
    await store.load()
    expect(ids(store.entries)).toEqual([2, 1])
    expect(store.loaded).toBe(true)
  })

  it('two concurrent loads share one IPC call; the next load asks again', async () => {
    const api = installApi()
    const store = useRecentlyViewedStore()
    await Promise.all([store.load(), store.load()])
    expect(api.recentlyViewedList).toHaveBeenCalledTimes(1)
    await store.load()
    expect(api.recentlyViewedList).toHaveBeenCalledTimes(2)
  })

  it('record, remove and clear assign the returned list', async () => {
    const api = installApi()
    const store = useRecentlyViewedStore()
    await store.record(anime(3), 30)
    expect(api.recentlyViewedRecord).toHaveBeenCalledWith(anime(3), 30)
    expect(ids(store.entries)).toEqual([3, 2, 1])
    await store.remove(2)
    expect(api.recentlyViewedRemove).toHaveBeenCalledWith(2)
    expect(ids(store.entries)).toEqual([1])
    await store.clear()
    expect(api.recentlyViewedClear).toHaveBeenCalledTimes(1)
    expect(store.entries).toEqual([])
  })

  it('record sends plain data, not the reactive snapshot', async () => {
    const api = installApi()
    const store = useRecentlyViewedStore()
    const live = reactive(anime(3))
    await store.record(live, null)
    const sent = api.recentlyViewedRecord.mock.calls[0][0]
    expect(sent).toEqual(anime(3))
    expect(sent).not.toBe(live)
  })

  it('a rejected call keeps the previous entries and does not throw', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const boom = (): ReturnType<typeof vi.fn> => vi.fn().mockRejectedValue(new Error('boom'))
    installApi()
    const store = useRecentlyViewedStore()
    await store.load()
    installApi({
      recentlyViewedList: boom(),
      recentlyViewedRecord: boom(),
      recentlyViewedRemove: boom(),
      recentlyViewedClear: boom()
    })
    await expect(store.load()).resolves.toBeUndefined()
    await expect(store.record(anime(9), null)).resolves.toBeUndefined()
    await expect(store.remove(1)).resolves.toBeUndefined()
    await expect(store.clear()).resolves.toBeUndefined()
    expect(ids(store.entries)).toEqual([2, 1])
    expect(err).toHaveBeenCalledTimes(4)
    err.mockRestore()
  })

  it('a list read that a write overtook does not put the older list back', async () => {
    let answer!: (v: RecentlyViewedEntry[]) => void
    installApi({ recentlyViewedList: vi.fn(() => new Promise((res) => (answer = res))) })
    const store = useRecentlyViewedStore()
    const loading = store.load()
    await store.record(anime(3), null)
    answer([row(2), row(1)])
    await loading
    expect(ids(store.entries)).toEqual([3, 2, 1])
    expect(store.loaded).toBe(true)
  })
})
