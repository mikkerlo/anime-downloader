// The filtered catalogue search (#798): the `/series/` URL each filter builds,
// and the minimum-score phases and fill loop, replayed from probed fixtures
// through a fake `fetch`.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { SmotretApi } from '../../src/main/smotret-api'
import {
  SEARCH_FIELDS,
  applyClientFilters,
  buildSeriesSearchPath,
  sanitizeAdvancedFilters,
  sanitizeCursor,
  searchAdvanced
} from '../../src/main/lib/smotret-search'
import { SMOTRET_GENRES } from '../../src/shared/smotret-genres'

interface Fixture {
  _request?: string
  data: AdvancedSearchResult[]
}

function fixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(resolve(__dirname, '../fixtures/smotret', `series-filter-${name}.json`), 'utf8')
  )
}

const NOW = new Date('2026-12-16T12:00:00Z')

function params(filters: AdvancedSearchFilters, cursor?: AdvancedSearchCursor): URLSearchParams {
  const path = buildSeriesSearchPath(filters, cursor, NOW)
  expect(path.startsWith('/series/?')).toBe(true)
  return new URLSearchParams(path.slice('/series/?'.length))
}

/** The probe's own query string, `fields=…` left off. */
function probed(name: string): URLSearchParams {
  const req = fixture(name)._request ?? ''
  return new URLSearchParams(req.replace(/^GET \/api\/series\/\?/, '').replace(/&fields=…$/, ''))
}

describe('buildSeriesSearchPath — no text query: `chips`', () => {
  it('genres all-of → genre@=2,10, the probe’s own form', () => {
    expect(params({ genres: [2, 10] }).get('chips')).toBe('genre@=2,10')
    expect(params({ genres: [2, 10], genreMatch: 'all' }).get('chips')).toBe('genre@=2,10')
  })

  it('genres any-of → genre=2,10', () => {
    const p = params({ genres: [2, 10], genreMatch: 'any' })
    expect(p.get('chips')).toBe('genre=2,10')
    expect(p.get('chips')).toBe(probed('chips-genre-any').get('chips'))
  })

  it('exclude → genre!=27, joined with ; after the includes', () => {
    const p = params({ genres: [2, 10], excludeGenres: [27] })
    expect(p.get('chips')).toBe('genre@=2,10;genre!=27')
    expect(p.get('chips')).toBe(probed('chips-genre-and-exclude').get('chips'))
    expect(params({ excludeGenres: [27] }).get('chips')).toBe('genre!=27')
  })

  it('a year range → yearseason=2010-2012, and the open-ended forms', () => {
    expect(params({ yearFrom: 2010, yearTo: 2012 }).get('chips')).toBe('yearseason=2010-2012')
    expect(params({ yearFrom: 2024 }).get('chips')).toBe('yearseason=2024-')
    expect(params({ yearTo: 2000 }).get('chips')).toBe('yearseason=-2000')
  })

  it('one season → yearseason=autumn_2023, never fall (a 500)', () => {
    const p = params({ season: { name: 'autumn', year: 2023 }, status: 'ongoing' })
    expect(p.get('chips')).toBe('yearseason=autumn_2023')
    expect(p.get('chips')).toBe(probed('chips-season-airing').get('chips'))
    expect(p.get('isAiring')).toBe('1')
    expect(fixture('chips-bad-season-500')).toEqual({ error: { code: 500 } })
  })

  it('a season wins over a year range', () => {
    const p = params({ season: { name: 'winter', year: 2015 }, yearFrom: 2010, yearTo: 2012 })
    expect(p.get('chips')).toBe('yearseason=winter_2015')
  })

  it('the whole chips value is percent-encoded, as probed', () => {
    const path = buildSeriesSearchPath(
      { genres: [2, 10], excludeGenres: [27], yearFrom: 2010, yearTo: 2020 },
      undefined,
      NOW
    )
    expect(path).toContain('chips=genre%40%3D2%2C10%3Bgenre!%3D27%3Byearseason%3D2010-2020')
  })
})

describe('buildSeriesSearchPath — top-level params', () => {
  it('types → type[]=movie&type[]=ova; Ongoing → isAiring=1, Finished → isAiring=0', () => {
    const p = params({ types: ['movie', 'ova'], status: 'ongoing' })
    expect(p.getAll('type[]')).toEqual(['movie', 'ova'])
    expect(p.get('isAiring')).toBe('1')
    expect(params({ status: 'finished' }).get('isAiring')).toBe('0')
    expect(params({}).has('isAiring')).toBe(false)
  })

  it('always pages by 50 from the cursor and asks for the filter fields', () => {
    const p = params({ genres: [2] }, { phase: 'all', offset: 100 })
    expect(p.get('limit')).toBe('50')
    expect(p.get('offset')).toBe('100')
    expect(p.get('fields')).toBe(SEARCH_FIELDS)
    for (const f of ['myAnimeListScore', 'isActive', 'isAiring', 'myAnimeListId', 'genres']) {
      expect(SEARCH_FIELDS.split(',')).toContain(f)
    }
  })

  it('"only titles with episodes" → isActive=1; the score phases set isActive themselves', () => {
    expect(params({ onlyWithEpisodes: true }).get('isActive')).toBe('1')
    expect(params({}).has('isActive')).toBe(false)
    expect(params({ minScore: 7 }, { phase: 'active', offset: 0 }).get('isActive')).toBe('1')
    expect(params({ minScore: 7 }, { phase: 'inactive', offset: 0 }).get('isActive')).toBe('0')
    // The first page of a minimum score starts in the `isActive=1` tier.
    expect(params({ minScore: 7 }).get('isActive')).toBe('1')
  })
})

describe('buildSeriesSearchPath — with a text query', () => {
  it('{ query, genres, year range } → no chips, year[] expanded, genres left to the client', () => {
    // `?query=gintama&chips=type=movie` answers Chainsaw Man: chips drops query.
    expect(probed('query-chips-ignored').get('chips')).toBe('type=movie')
    expect(fixture('query-chips-ignored').data.map((r) => r.titles.romaji)).not.toContain(
      expect.stringMatching(/gintama/i)
    )
    const p = params({
      query: 'gintama',
      genres: [2],
      excludeGenres: [27],
      yearFrom: 2010,
      yearTo: 2012
    })
    expect(p.has('chips')).toBe(false)
    expect(p.get('query')).toBe('gintama')
    expect(p.getAll('year[]')).toEqual(['2010', '2011', '2012'])
    expect([...p.keys()].some((k) => k.startsWith('genre'))).toBe(false)
  })

  it('types still go top-level next to the query, as probed', () => {
    const p = params({ query: 'gintama', types: ['movie', 'tv'] })
    expect(p.getAll('type[]')).toEqual(probed('query-type-year').getAll('type[]'))
  })

  it('caps the expansion at 1917 and the current year + 2', () => {
    expect(params({ query: 'x', yearTo: 1919 }).getAll('year[]')).toEqual(['1917', '1918', '1919'])
    expect(params({ query: 'x', yearFrom: 2027 }).getAll('year[]')).toEqual(['2027', '2028'])
  })

  it('one season → season=Осень 2023, the Russian label, encoded as probed', () => {
    const path = buildSeriesSearchPath(
      { query: 'frieren', season: { name: 'autumn', year: 2023 } },
      undefined,
      NOW
    )
    expect(path).toContain('season=%D0%9E%D1%81%D0%B5%D0%BD%D1%8C%202023')
    expect(path).not.toContain('chips=')
    expect(path).not.toContain('year[]')
  })

  it('a query alone builds today’s search URL plus paging and the extra fields', () => {
    expect(buildSeriesSearchPath({ query: 'Steins;Gate 0' }, undefined, NOW)).toBe(
      `/series/?query=Steins%3BGate%200&limit=50&offset=0&fields=${SEARCH_FIELDS}`
    )
  })
})

describe('applyClientFilters', () => {
  const rows = fixture('chips-genre-and-exclude').data

  it('with a query: include all-of / any-of and exclude by the rows’ genre ids', () => {
    const ids = (f: AdvancedSearchFilters): number[] =>
      applyClientFilters(rows, { query: 'x', ...f }).map((r) => r.id)
    const has = (r: AdvancedSearchResult, g: number): boolean =>
      (r.genres ?? []).some((x) => x.id === g)
    expect(ids({ genres: [1, 17] })).toEqual(
      rows.filter((r) => has(r, 1) && has(r, 17)).map((r) => r.id)
    )
    expect(ids({ genres: [17, 22], genreMatch: 'any' })).toEqual(
      rows.filter((r) => has(r, 17) || has(r, 22)).map((r) => r.id)
    )
    expect(ids({ excludeGenres: [17] })).toEqual(rows.filter((r) => !has(r, 17)).map((r) => r.id))
    // The fixture really does split on these genres.
    expect(ids({ genres: [1, 17] }).length).toBeGreaterThan(0)
    expect(ids({ genres: [1, 17] }).length).toBeLessThan(rows.length)
  })

  it('without a query the genres are smotret’s job: nothing is dropped for them', () => {
    expect(applyClientFilters(rows, { genres: [99999] })).toHaveLength(rows.length)
  })

  it('a minimum score drops lower rows and the -1 (unknown) ones', () => {
    const season = fixture('chips-season-airing').data
    expect(season.map((r) => r.myAnimeListScore)).toEqual([8.48, 8.32, 6.83, -1, -1])
    expect(applyClientFilters(season, { minScore: 6.5 }).map((r) => r.id)).toEqual([
      34009, 34637, 34696
    ])
  })
})

type FetchMock = ReturnType<typeof vi.fn>

/** A fake `fetch` that answers each `/series/` URL with `answer(params)`. */
function fakeFetch(answer: (p: URLSearchParams) => unknown): FetchMock {
  const fn = vi.fn(async (url: string) => {
    const p = new URL(url).searchParams
    const body = answer(p)
    return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response
  })
  global.fetch = fn as unknown as typeof fetch
  return fn
}

const urlsOf = (fn: FetchMock): URLSearchParams[] =>
  fn.mock.calls.map(([u]) => new URL(u as string).searchParams)

const realFetch = global.fetch
afterEach(() => {
  global.fetch = realFetch
})

describe('searchAdvanced — the minimum-score phases (fixture replay)', () => {
  // `chips=genre@=2;yearseason=2010-2012`: 167 rows in the isActive=1 tier, 65
  // of them ≥ 7; the offset-50 page crosses 7 at its 16th row. The isActive=0
  // tier opens 7.37, 7.28, 6.85.
  const active50 = fixture('phase-active-offset50').data
  const inactive0 = fixture('phase-inactive-offset0').data
  const filters: AdvancedSearchFilters = { genres: [2], yearFrom: 2010, yearTo: 2012, minScore: 7 }

  function answer(p: URLSearchParams): unknown {
    if (p.get('isActive') === '1' && p.get('offset') === '50') return { data: active50 }
    if (p.get('isActive') === '0' && p.get('offset') === '0') return { data: inactive0 }
    return { data: [] }
  }

  it('drops phase A’s rows below 7, then requests phase B and keeps its rows ≥ 7', async () => {
    expect(active50).toHaveLength(50)
    expect(inactive0).toHaveLength(50)
    const fetch = fakeFetch(answer)
    const res = await searchAdvanced(new SmotretApi(() => ''), filters, {
      phase: 'active',
      offset: 50
    })

    const urls = urlsOf(fetch)
    expect(urls.map((p) => [p.get('isActive'), p.get('offset')])).toEqual([
      ['1', '50'],
      ['0', '0']
    ])
    const scores = res.data.map((r) => r.myAnimeListScore ?? -1)
    expect(scores.every((s) => s >= 7)).toBe(true)
    expect(res.data).toHaveLength(15 + 2)
    // Phase B's two qualifying titles.
    expect(res.data.slice(-2).map((r) => r.id)).toEqual(inactive0.slice(0, 2).map((r) => r.id))
    expect(res.next).toBeNull()
    expect(res.source).toBe('smotret')
  })

  it('"only titles with episodes" stays in phase A', async () => {
    const fetch = fakeFetch(answer)
    const res = await searchAdvanced(
      new SmotretApi(() => ''),
      { ...filters, onlyWithEpisodes: true },
      { phase: 'active', offset: 50 }
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(res.data).toHaveLength(15)
    expect(res.next).toBeNull()
  })
})

describe('searchAdvanced — the fill loop', () => {
  const page = fixture('phase-active-offset50').data

  it('a query plus a genre over thinned pages fetches the next page, and stops at 4 requests', async () => {
    // Every full page carries a few Isekai (62) rows; a short page at offset
    // 250 would end the scan, so only the cap stops it at 200 rows scanned.
    const isIsekai = (r: AdvancedSearchResult): boolean => (r.genres ?? []).some((g) => g.id === 62)
    const withIsekai = page.map((r, i) =>
      i === 0 ? { ...r, genres: [...(r.genres ?? []), { id: 62, title: 'Исекай' }] } : r
    )
    const perPage = withIsekai.filter(isIsekai).length
    expect(perPage * 4).toBeLessThan(50)
    const fetch = fakeFetch((p) => {
      const offset = Number(p.get('offset'))
      if (offset >= 250) return { data: [] }
      return { data: withIsekai.map((r) => ({ ...r, id: r.id * 1000 + offset })) }
    })
    const res = await searchAdvanced(new SmotretApi(() => ''), { query: 'a', genres: [62] })

    expect(fetch).toHaveBeenCalledTimes(4)
    expect(urlsOf(fetch).map((p) => p.get('offset'))).toEqual(['0', '50', '100', '150'])
    expect(res.data).toHaveLength(perPage * 4)
    expect(res.data.every(isIsekai)).toBe(true)
    expect(res.next).toEqual({ phase: 'all', offset: 200 })
  })

  it('an unfiltered page of 50 is one request, and `next` is the following page', async () => {
    const fetch = fakeFetch(() => ({ data: page }))
    const res = await searchAdvanced(new SmotretApi(() => ''), { genres: [2] })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(res.data).toHaveLength(50)
    expect(res.next).toEqual({ phase: 'all', offset: 50 })
  })

  it('`next` is null on a short last page of the last phase', async () => {
    const short = fixture('chips-genre-any').data
    expect(short.length).toBeLessThan(50)
    fakeFetch(() => ({ data: short }))
    const res = await searchAdvanced(new SmotretApi(() => ''), {
      genres: [2, 10],
      genreMatch: 'any'
    })
    expect(res.data.map((r) => r.id)).toEqual(short.map((r) => r.id))
    expect(res.next).toBeNull()
  })

  it('an empty answer (query + Ongoing, probed) is an empty page with no next', async () => {
    fakeFetch(() => fixture('query-airing-empty'))
    const res = await searchAdvanced(new SmotretApi(() => ''), {
      query: 'gintama',
      status: 'ongoing'
    })
    expect(res).toEqual({ data: [], next: null, source: 'smotret' })
  })
})

describe('sanitizeAdvancedFilters / sanitizeCursor', () => {
  it('keeps every valid key', () => {
    const f: AdvancedSearchFilters = {
      query: 'naruto',
      genres: [2, 10],
      genreMatch: 'any',
      excludeGenres: [27],
      types: ['movie', 'ova'],
      yearFrom: 2010,
      yearTo: 2012,
      status: 'finished',
      minScore: 7.5,
      onlyWithEpisodes: true
    }
    expect(sanitizeAdvancedFilters(f, NOW)).toEqual(f)
    expect(sanitizeAdvancedFilters({ season: { name: 'autumn', year: 2023 } }, NOW)).toEqual({
      season: { name: 'autumn', year: 2023 }
    })
  })

  it('the bundled genre list is the harvested one', () => {
    const harvested = (
      JSON.parse(
        readFileSync(
          resolve(__dirname, '../fixtures/smotret/series-filter-genres-harvested.json'),
          'utf8'
        )
      ) as { genres: { id: number; title: string }[] }
    ).genres
    expect(SMOTRET_GENRES.map((g) => [g.id, g.ru])).toEqual(harvested.map((g) => [g.id, g.title]))
  })

  it('a cursor must fit the filters’ phases', () => {
    expect(sanitizeCursor({ phase: 'all', offset: 50 }, {})).toEqual({ phase: 'all', offset: 50 })
    expect(sanitizeCursor({ phase: 'active', offset: 50 }, {})).toBeUndefined()
    expect(sanitizeCursor({ phase: 'inactive', offset: 0 }, { minScore: 7 })).toEqual({
      phase: 'inactive',
      offset: 0
    })
    expect(
      sanitizeCursor({ phase: 'inactive', offset: 0 }, { minScore: 7, onlyWithEpisodes: true })
    ).toBeUndefined()
    expect(sanitizeCursor({ phase: 'all', offset: -50 }, {})).toBeUndefined()
    expect(sanitizeCursor({ phase: 'all', offset: 1.5 }, {})).toBeUndefined()
    expect(sanitizeCursor('all', {})).toBeUndefined()
  })
})
