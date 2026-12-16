// @vitest-environment happy-dom
// The remote Search store (#798): the typed filter object it sends, the
// generation drop, paging with the opaque cursor, and failures that keep what
// loaded.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useSearchStore } from '../../../src/renderer/src/stores/search'

function row(id: number): AdvancedSearchResult {
  return {
    id,
    title: `Anime ${id}`,
    titles: {},
    posterUrlSmall: `https://example.invalid/${id}.jpg`,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV',
    year: 2020,
    season: 'Весна 2020',
    myAnimeListScore: 8,
    genres: [{ id: 2, title: 'Приключения' }]
  }
}

function page(ids: number[], next: AdvancedSearchCursor | null = null): AdvancedSearchResponse {
  return { data: ids.map(row), next, source: 'smotret' }
}

type Fn = ReturnType<typeof vi.fn>

function stubApi(searchAdvanced: Fn): Fn {
  ;(window as unknown as { api: unknown }).api = { searchAdvanced }
  return searchAdvanced
}

/** A promise the test settles by hand. */
function deferred<T>(): {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
} {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('useSearchStore', () => {
  it('setFilter → run sends the typed filter object, as a plain copy', async () => {
    const api = stubApi(vi.fn().mockResolvedValue(page([1, 2])))
    const s = useSearchStore()
    s.setQuery('  naruto ')
    s.setFilter('genres', [2, 10])
    s.setFilter('genreMatch', 'any')
    s.setFilter('excludeGenres', [27])
    s.setFilter('types', ['movie'])
    s.setFilter('yearFrom', 2010)
    s.setFilter('yearTo', 2012)
    s.setFilter('status', 'ongoing')
    s.setFilter('minScore', 7.5)
    s.setFilter('onlyWithEpisodes', true)
    expect(await s.run()).toBe(true)

    expect(api).toHaveBeenCalledTimes(1)
    const [sent, cursor] = api.mock.calls[0]
    expect(sent).toEqual({
      query: 'naruto',
      genres: [2, 10],
      genreMatch: 'any',
      excludeGenres: [27],
      types: ['movie'],
      yearFrom: 2010,
      yearTo: 2012,
      status: 'ongoing',
      minScore: 7.5,
      onlyWithEpisodes: true
    })
    expect(cursor).toBeUndefined()
    // IPC structured-clones its arguments; a reactive proxy would throw here.
    expect(() => structuredClone(sent)).not.toThrow()
    expect(s.results.map((r) => r.id)).toEqual([1, 2])
    expect(s.isActive).toBe(true)
  })

  it('an empty query with a filter sends no query key; no filter is not active', async () => {
    const api = stubApi(vi.fn().mockResolvedValue(page([])))
    const s = useSearchStore()
    expect(s.isActive).toBe(false)
    s.setFilter('genres', [2])
    await s.run()
    expect(api.mock.calls[0][0]).toEqual({ genres: [2] })
  })

  it('a season and a year range are exclusive; empty values clear their key', () => {
    stubApi(vi.fn())
    const s = useSearchStore()
    s.setFilter('yearFrom', 2010)
    s.setFilter('season', { name: 'autumn', year: 2023 })
    expect(s.filters).toEqual({ season: { name: 'autumn', year: 2023 } })
    s.setFilter('yearTo', 2012)
    expect(s.filters).toEqual({ yearTo: 2012 })
    s.setFilter('yearTo', undefined)
    s.setFilter('types', [])
    s.setFilter('onlyWithEpisodes', false)
    s.setFilter('minScore', 0)
    expect(s.filters).toEqual({})
  })

  // PR #799 review: the match mode is kept without included genres.
  it('genreMatch set before any genre, or kept past the last one, stays; it makes no chip', async () => {
    const api = stubApi(vi.fn().mockResolvedValue(page([])))
    const s = useSearchStore()
    s.setFilter('genreMatch', 'any')
    expect(s.filters).toEqual({ genreMatch: 'any' })
    expect(s.activeChips).toEqual([])
    expect(s.isActive).toBe(false)
    s.setFilter('genres', [2])
    await s.run()
    expect(api.mock.calls[0][0]).toEqual({ genreMatch: 'any', genres: [2] })
    s.clearFilter('genre:2')
    expect(s.filters).toEqual({ genreMatch: 'any' })
  })

  it('clearFilter and clearAll reset the chips, and the next run sends what is left', async () => {
    const api = stubApi(vi.fn().mockResolvedValue(page([])))
    const s = useSearchStore()
    s.setFilter('genres', [2, 10])
    s.setFilter('excludeGenres', [27])
    s.setFilter('types', ['movie', 'ova'])
    s.setFilter('yearFrom', 2010)
    s.setFilter('status', 'finished')
    s.setFilter('minScore', 8)
    expect(s.activeChips.map((c) => c.id)).toEqual([
      'genre:2',
      'genre:10',
      'exclude:27',
      'type:movie',
      'type:ova',
      'year',
      'status',
      'minScore'
    ])

    s.clearFilter('genre:10')
    s.clearFilter('type:movie')
    s.clearFilter('year')
    s.clearFilter('minScore')
    expect(s.activeChips.map((c) => c.id)).toEqual(['genre:2', 'exclude:27', 'type:ova', 'status'])
    await s.run()
    expect(api.mock.calls[0][0]).toEqual({
      genres: [2],
      excludeGenres: [27],
      types: ['ova'],
      status: 'finished'
    })

    s.clearAll()
    expect(s.activeChips).toEqual([])
    expect(s.isActive).toBe(false)
    s.setQuery('frieren')
    await s.run()
    expect(api.mock.calls[1][0]).toEqual({ query: 'frieren' })
  })

  it('chips label a genre with the bundled English name and the Russian title as tooltip', () => {
    stubApi(vi.fn())
    const s = useSearchStore()
    s.setFilter('genres', [2])
    s.setFilter('excludeGenres', [14])
    s.setFilter('season', { name: 'autumn', year: 2023 })
    s.setFilter('minScore', 7.5)
    expect(s.activeChips).toEqual([
      { id: 'genre:2', label: 'Adventure', title: 'Приключения' },
      { id: 'exclude:14', label: 'Not Horror', title: 'Ужасы' },
      { id: 'season', label: 'Autumn 2023' },
      { id: 'minScore', label: 'Score 7.5+' }
    ])
  })

  it('drops a stale generation’s reply: a slower earlier search can’t overwrite a newer one', async () => {
    const first = deferred<AdvancedSearchResponse>()
    const api = stubApi(
      vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(page([20, 21]))
    )
    const s = useSearchStore()
    s.setQuery('old')
    const older = s.run()
    s.setQuery('new')
    expect(await s.run()).toBe(true)
    expect(s.results.map((r) => r.id)).toEqual([20, 21])

    first.resolve(page([10, 11], { phase: 'all', offset: 50 }))
    expect(await older).toBe(false)
    expect(api).toHaveBeenCalledTimes(2)
    expect(s.results.map((r) => r.id)).toEqual([20, 21])
    expect(s.next).toBeNull()
    expect(s.loading).toBe(false)
  })

  it('a stale failure doesn’t set the error over a newer search', async () => {
    const first = deferred<AdvancedSearchResponse>()
    stubApi(
      vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(page([20]))
    )
    const s = useSearchStore()
    const older = s.run()
    await s.run()
    first.reject(new Error('late'))
    await older
    expect(s.error).toBeNull()
    expect(s.results.map((r) => r.id)).toEqual([20])
  })

  it('loadMore appends with the cursor it was handed, and answers the appended rows', async () => {
    const cursor: AdvancedSearchCursor = { phase: 'active', offset: 50 }
    const api = stubApi(
      vi
        .fn()
        .mockResolvedValueOnce(page([1, 2], cursor))
        .mockResolvedValueOnce(page([2, 3, 4], null))
    )
    const s = useSearchStore()
    s.setFilter('minScore', 7)
    await s.run()
    const added = await s.loadMore()

    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1]).toEqual([{ minScore: 7 }, cursor])
    // A row the scan saw twice is kept once.
    expect(added.map((r) => r.id)).toEqual([3, 4])
    expect(s.results.map((r) => r.id)).toEqual([1, 2, 3, 4])
    expect(s.next).toBeNull()
    expect(await s.loadMore()).toEqual([])
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('a loadMore failure keeps the results and sets moreError, not error', async () => {
    stubApi(
      vi
        .fn()
        .mockResolvedValueOnce(page([1, 2], { phase: 'all', offset: 50 }))
        .mockRejectedValueOnce(
          new Error("Error invoking remote method 'search:advanced': Error: HTTP 502")
        )
    )
    const s = useSearchStore()
    s.setFilter('genres', [2])
    await s.run()
    expect(await s.loadMore()).toEqual([])

    expect(s.results.map((r) => r.id)).toEqual([1, 2])
    expect(s.moreError).toBe('HTTP 502')
    expect(s.error).toBeNull()
    expect(s.next).toEqual({ phase: 'all', offset: 50 })
    expect(s.loadingMore).toBe(false)
  })

  it('retry() re-sends the same filters for a failed first page', async () => {
    const api = stubApi(
      vi
        .fn()
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce(page([5]))
    )
    const s = useSearchStore()
    s.setQuery('frieren')
    s.setFilter('types', ['tv'])
    await s.run()
    expect(s.error).toBe('down')
    expect(s.results).toEqual([])

    expect((await s.retry()).map((r) => r.id)).toEqual([5])
    expect(api.mock.calls[1]).toEqual([{ query: 'frieren', types: ['tv'] }])
    expect(s.error).toBeNull()
  })

  it('retry() re-sends the same filters and cursor for a failed Load more', async () => {
    const cursor: AdvancedSearchCursor = { phase: 'all', offset: 50 }
    const api = stubApi(
      vi
        .fn()
        .mockResolvedValueOnce(page([1], cursor))
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce(page([2]))
    )
    const s = useSearchStore()
    s.setFilter('genres', [2])
    await s.run()
    await s.loadMore()
    expect(s.moreError).toBe('down')

    expect((await s.retry()).map((r) => r.id)).toEqual([2])
    expect(api.mock.calls[2]).toEqual([{ genres: [2] }, cursor])
    expect(api.mock.calls[2]).toEqual(api.mock.calls[1])
    expect(s.results.map((r) => r.id)).toEqual([1, 2])
    expect(s.moreError).toBeNull()
  })

  it('a new run drops an in-flight Load more’s reply', async () => {
    const more = deferred<AdvancedSearchResponse>()
    stubApi(
      vi
        .fn()
        .mockResolvedValueOnce(page([1], { phase: 'all', offset: 50 }))
        .mockReturnValueOnce(more.promise)
        .mockResolvedValueOnce(page([9]))
    )
    const s = useSearchStore()
    s.setFilter('genres', [2])
    await s.run()
    const pending = s.loadMore()
    await s.run()
    more.resolve(page([2, 3]))
    expect(await pending).toEqual([])
    expect(s.results.map((r) => r.id)).toEqual([9])
  })
})
