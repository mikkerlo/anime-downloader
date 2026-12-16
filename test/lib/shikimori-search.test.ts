// Search's Shikimori path (#798 S2): the `/api/animes` params each filter
// builds, the MAL-id → smotret mapping and its hidden count, the page cache,
// and the error split, replayed from probed fixtures through a fake `fetch`.
import { describe, it, expect, afterEach, vi, type Mock } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as shikimori from '../../src/main/shikimori'
import { SmotretApi } from '../../src/main/smotret-api'
import { setOfflineCheck } from '../../src/main/lib/net'
import { SEARCH_FIELDS } from '../../src/main/lib/smotret-search'
import {
  SHIKIMORI_CACHE_TTL_MS,
  buildShikimoriSearchParams,
  createShikimoriSearch,
  shikimoriGenreId
} from '../../src/main/lib/shikimori-search'
import { SMOTRET_GENRES, SMOTRET_TOKEN_GENRES } from '../../src/shared/smotret-genres'

interface Wrapped<T> {
  _request: string
  status?: number
  body: T
}
type ShikiRow = { id: number; score: string; name: string }
type ShikiGenre = { id: number; name: string; russian: string }

function shiki<T = ShikiRow[]>(name: string): Wrapped<T> {
  return JSON.parse(
    readFileSync(resolve(__dirname, '../fixtures/shikimori', `${name}.json`), 'utf8')
  )
}

function lookup(name: string): AdvancedSearchResult[] {
  return JSON.parse(
    readFileSync(resolve(__dirname, '../fixtures/smotret', `series-lookup-${name}.json`), 'utf8')
  ).data
}

const NOW = new Date('2026-12-16T12:00:00Z')

/** The probe's own query string. */
function probed(name: string): Record<string, string> {
  const query = shiki(name)
    ._request.replace(/^GET \/api\/animes\?/, '')
    .replace(/ \(.*\)$/, '')
  return Object.fromEntries(new URLSearchParams(query))
}

const built = (filters: AdvancedSearchFilters, page = 1): Record<string, string> =>
  Object.fromEntries(buildShikimoriSearchParams(filters, page, NOW))

describe('buildShikimoriSearchParams', () => {
  it('age ratings and the popularity sort: the probed request', () => {
    expect(built({ ageRatings: ['pg_13', 'r'], sort: 'popularity' })).toEqual(
      probed('animes-search-rating-popularity')
    )
  })

  it("Announced is status=anons, and no sort is Shikimori's score order (ranked)", () => {
    expect(built({ status: 'announced' })).toEqual(probed('animes-search-anons'))
  })

  it('a genre goes as its genre_v2 id: Isekai (MAL 62) is 130', () => {
    const p = built({ genres: [62], ageRatings: ['pg_13'], sort: 'popularity' })
    expect(p.genre_v2).toBe('130')
    expect({ ...p, limit: '5' }).toEqual(probed('animes-search-isekai-pg13'))
  })

  it('the legacy genre param would match nothing for a newer genre (the probe)', () => {
    const probes = shiki<{ param: string; rows: unknown[] }[]>('animes-search-genre-probes').body
    const rows = Object.fromEntries(probes.map((p) => [p.param, p.rows.length]))
    expect(rows).toMatchObject({ 'genre=62': 0, 'genre=130': 0, 'genre_v2=62': 0 })
    expect(rows['genre_v2=130']).toBeGreaterThan(0)
    expect(rows['genre_v2=117']).toBeGreaterThan(0) // Suspense, smotret's Thriller (41)
    expect(rows['genre_v2=41']).toBe(0)
  })

  it('all-of genres join, excludes are !id, and any of several goes unsent', () => {
    expect(built({ genres: [1, 62], excludeGenres: [41], sort: 'name' }).genre_v2).toBe(
      '1,130,!117'
    )
    expect(
      built({ genres: [1, 62], genreMatch: 'any', excludeGenres: [2], sort: 'name' }).genre_v2
    ).toBe('!2')
    expect(built({ genres: [62], genreMatch: 'any', sort: 'name' }).genre_v2).toBe('130')
  })

  it('autumn is fall (autumn is a 422), and a year range is Y1_Y2 with open ends filled', () => {
    expect(shiki<string[]>('animes-search-bad-season-422').status).toBe(422)
    expect(built({ season: { name: 'autumn', year: 2023 }, sort: 'name' }).season).toBe('fall_2023')
    expect(built({ season: { name: 'winter', year: 2020 }, sort: 'name' }).season).toBe(
      'winter_2020'
    )
    expect(built({ yearFrom: 2010, yearTo: 2012, sort: 'name' }).season).toBe('2010_2012')
    expect(built({ yearFrom: 2010, sort: 'name' }).season).toBe('2010_2028')
    expect(built({ yearTo: 2005, sort: 'name' }).season).toBe('1917_2005')
  })

  it('query, types, status, score and the sorts', () => {
    const p = built({
      query: ' frieren ',
      types: ['tv', 'movie'],
      status: 'finished',
      minScore: 7.5,
      sort: 'newest'
    })
    expect(p).toMatchObject({
      search: 'frieren',
      kind: 'tv,movie',
      status: 'released',
      score: '7',
      order: 'aired_on'
    })
    expect(built({ status: 'ongoing', minScore: 0.5, sort: 'name' })).toMatchObject({
      status: 'ongoing',
      order: 'name'
    })
    expect(built({ minScore: 0.5, sort: 'name' }).score).toBeUndefined()
    expect(built({ sort: 'popularity' }, 3).page).toBe('3')
  })
})

describe("the genre_v2 table, against Shikimori's genre lists", () => {
  const legacy = new Map(shiki<ShikiGenre[]>('genres').body.map((g) => [g.id, g]))
  const v2 = new Map(shiki<ShikiGenre[]>('genres-v2').body.map((g) => [g.id, g]))

  it('every smotret genre but Magic maps to a Shikimori genre_v2 of the same name', () => {
    for (const g of SMOTRET_GENRES) {
      const id = shikimoriGenreId(g.id)
      if (g.id === 16) {
        expect(id).toBeUndefined()
        continue
      }
      expect(id, g.en).toBeDefined()
      const target = v2.get(id!)
      expect(target, `${g.en} → ${id}`).toBeDefined()
      if (id === g.id) {
        // Same id: Shikimori's legacy list names it as smotret does (MAL's old names).
        expect(legacy.get(g.id)?.name, g.en).toBe(g.en)
      } else {
        expect(target!.name === g.en || target!.russian === g.ru, `${g.en} → ${target!.name}`).toBe(
          true
        )
      }
    }
  })

  it('the signed-in-only genres map too: Shoujo Ai 26 → 129, Magical Sex Shift 65 → 135, Crossdressing 81 → 144', () => {
    expect(SMOTRET_TOKEN_GENRES.map((g) => [g.id, shikimoriGenreId(g.id)])).toEqual([
      [12, 12],
      [26, 129],
      [28, 133],
      [33, 33],
      [34, 34],
      [65, 135],
      [81, 144]
    ])
    for (const g of SMOTRET_TOKEN_GENRES) {
      const target = v2.get(shikimoriGenreId(g.id)!)
      expect(target, g.en).toBeDefined()
      // Shikimori's title is the bundled `ru`; 26 and 28 are its renamed Girls / Boys Love.
      expect(target!.russian, g.en).toBe(g.ru)
      if (shikimoriGenreId(g.id) === g.id) expect(legacy.get(g.id)?.name).toBe(g.en)
    }
  })

  it('Magic has no genre_v2: Shikimori dropped it', () => {
    expect([...v2.values()].some((g) => g.name === 'Magic')).toBe(false)
  })
})

// --- the page, through the real clients and a fake fetch --------------------

const realFetch = global.fetch
let fetchSpy: Mock

afterEach(() => {
  global.fetch = realFetch
  setOfflineCheck(null)
  vi.useRealTimers()
})

type Answer = { status?: number; body: unknown; headers?: Record<string, string> }

/** Shikimori's and smotret's answers, in order, each host its own queue. */
function serve(answers: { shikimori?: Answer[]; smotret?: Answer[] }): void {
  const queues = {
    shikimori: [...(answers.shikimori ?? [])],
    smotret: [...(answers.smotret ?? [])]
  }
  fetchSpy = vi.fn(async (input: string | URL) => {
    const host = new URL(String(input)).host.includes('shikimori') ? 'shikimori' : 'smotret'
    const a = queues[host].shift()
    if (!a) throw new Error(`unexpected ${host} request: ${String(input)}`)
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: a.headers })
  })
  global.fetch = fetchSpy as unknown as typeof fetch
}

const urls = (): URL[] => fetchSpy.mock.calls.map(([u]) => new URL(String(u)))

function search(now?: () => number) {
  const smotret = new SmotretApi(() => '')
  return createShikimoriSearch({
    searchAnimes: (params) => shikimori.searchAnimesPublic(params),
    lookupByMalIds: (ids, opts) => smotret.lookupByMalIds(ids, opts),
    now
  })
}

const AGE = { ageRatings: ['pg_13', 'r'], sort: 'popularity' } as AdvancedSearchFilters

describe('createShikimoriSearch', () => {
  it('maps a page to smotret by MAL id in Shikimori order, and hides and counts the missing titles', async () => {
    const page = shiki('animes-search-rating-popularity').body
    const missing = new Set([page[1].id, page[7].id, page[30].id])
    const rows = lookup('rating-popularity').filter((r) => !missing.has(r.myAnimeListId!))
    serve({ shikimori: [{ body: page }], smotret: [{ body: { data: rows } }] })

    const res = await search()(AGE)
    expect(res.source).toBe('shikimori')
    expect(res.hiddenCount).toBe(3)
    expect(res.data.map((r) => r.myAnimeListId)).toEqual(
      page.filter((p) => !missing.has(p.id)).map((p) => p.id)
    )
    expect(res.data[0]).toMatchObject({
      id: expect.any(Number),
      myAnimeListScore: expect.any(Number)
    })
    expect(res.next).toEqual({ phase: 'shikimori', offset: 50 })

    // Two requests: the Shikimori page, then one 50-id smotret lookup.
    const [s, m] = urls()
    expect(urls()).toHaveLength(2)
    expect(s.origin + s.pathname).toBe('https://shikimori.io/api/animes')
    expect(Object.fromEntries(s.searchParams)).toEqual(probed('animes-search-rating-popularity'))
    expect(m.pathname).toBe('/api/series/')
    expect(m.searchParams.getAll('myAnimeListId[]').map(Number)).toEqual(page.map((p) => p.id))
    expect(m.searchParams.get('limit')).toBe('100')
    expect(m.searchParams.get('fields')).toBe(SEARCH_FIELDS)
  })

  it('every title on smotret hides nothing; a short page ends the scan', async () => {
    serve({
      shikimori: [{ body: shiki('animes-search-isekai-pg13').body }],
      smotret: [{ body: { data: lookup('isekai-pg13') } }]
    })
    const res = await search()({ genres: [62], ageRatings: ['pg_13'] })
    expect(res).toMatchObject({ hiddenCount: 0, next: null, source: 'shikimori' })
    expect(res.data).toHaveLength(5)
  })

  it('the next page sends page=2', async () => {
    serve({ shikimori: [{ body: [] }] })
    const res = await search()(AGE, { phase: 'shikimori', offset: 50 })
    expect(urls()[0].searchParams.get('page')).toBe('2')
    // An empty page asks smotret nothing.
    expect(urls()).toHaveLength(1)
    expect(res).toEqual({ data: [], next: null, source: 'shikimori', hiddenCount: 0 })
  })

  it('two smotret entries for one MAL id give one card, the first', async () => {
    const page = shiki('animes-search-isekai-pg13').body
    const rows = lookup('isekai-pg13')
    const dupe = { ...rows[0], id: 999_999 }
    serve({ shikimori: [{ body: page }], smotret: [{ body: { data: [...rows, dupe] } }] })
    const res = await search()({ genres: [62], ageRatings: ['pg_13'] })
    const byMal = new Map(rows.map((r) => [r.myAnimeListId, r.id]))
    expect(res.data.map((r) => r.id)).toEqual(page.map((p) => byMal.get(p.id)))
    expect(res.data.some((r) => r.id === 999_999)).toBe(false)
  })

  it('a fractional minimum score drops the rows below it; with episodes drops isActive 0', async () => {
    const page = shiki('animes-search-anons').body.map((r, i) => ({
      ...r,
      score: ['8.6', '8.4'][i % 2]
    }))
    const rows = lookup('anons')
    serve({ shikimori: [{ body: page }], smotret: [{ body: { data: rows } }] })
    const res = await search()({ status: 'announced', minScore: 8.5 })
    expect(urls()[0].searchParams.get('score')).toBe('8')
    const kept = page.filter((_, i) => i % 2 === 0).map((r) => r.id)
    expect(urls()[1].searchParams.getAll('myAnimeListId[]').map(Number)).toEqual(kept)
    expect(res.data.map((r) => r.myAnimeListId)).toEqual(kept)
    expect(res.hiddenCount).toBe(0)

    const active = { ...rows[0], isActive: 1 }
    serve({
      shikimori: [{ body: page }],
      smotret: [{ body: { data: [active, ...rows.slice(1).map((r) => ({ ...r, isActive: 0 }))] } }]
    })
    const only = await search()({ status: 'announced', onlyWithEpisodes: true })
    expect(only.data.map((r) => r.id)).toEqual([active.id])
    expect(only.hiddenCount).toBe(0)
  })

  it("a genre Shikimori lacks (Magic) is filtered over smotret's genres", async () => {
    const page = shiki('animes-search-isekai-pg13').body
    const rows = lookup('isekai-pg13')
    const magic = { ...rows[2], genres: [...(rows[2].genres ?? []), { id: 16, title: 'Магия' }] }
    serve({
      shikimori: [{ body: page }],
      smotret: [{ body: { data: rows.map((r) => (r.id === magic.id ? magic : r)) } }]
    })
    const res = await search()({ genres: [62, 16], ageRatings: ['pg_13'] })
    expect(urls()[0].searchParams.get('genre_v2')).toBe('130')
    expect(res.data.map((r) => r.id)).toEqual([magic.id])
  })

  // PR #800 review: any of several genres is filtered here, over smotret's `genres`.
  it('any of two genres keeps a row with either one and drops a row with neither', async () => {
    const page = shiki('animes-search-isekai-pg13').body
    const rows = lookup('isekai-pg13').map((r, i) => ({
      ...r,
      genres: [
        [{ id: 62, title: 'Исекай' }],
        [{ id: 10, title: 'Фэнтези' }],
        [{ id: 1, title: 'Экшен' }],
        [],
        [{ id: 4, title: 'Комедия' }]
      ][i]
    }))
    serve({ shikimori: [{ body: page }], smotret: [{ body: { data: rows } }] })
    const res = await search()({ ageRatings: ['pg_13'], genres: [62, 10], genreMatch: 'any' })
    expect(urls()[0].searchParams.has('genre_v2')).toBe(false)
    // In Shikimori's order: the two rows with one genre each, not the others.
    const kept = new Set([rows[0].myAnimeListId, rows[1].myAnimeListId])
    expect(res.data.map((r) => r.myAnimeListId)).toEqual(
      page.map((p) => p.id).filter((id) => kept.has(id))
    )
    expect(res.data).toHaveLength(2)
  })

  // PR #800 review: a missing title only counts as "matching" when main
  // applies no filter of its own, since it can't be checked against one.
  describe('the hidden count, with filters main applies itself', () => {
    const page = shiki('animes-search-rating-popularity').body
    const missing = new Set([page[1].id, page[7].id, page[30].id])
    const rows = lookup('rating-popularity').filter((r) => !missing.has(r.myAnimeListId!))
    const hidden = async (extra: AdvancedSearchFilters): Promise<number | undefined> => {
      serve({ shikimori: [{ body: page }], smotret: [{ body: { data: rows } }] })
      return (await search()({ ...AGE, ...extra })).hiddenCount
    }

    it('"Only titles with episodes": a title smotret lacks has none, so none count', async () => {
      expect(await hidden({ onlyWithEpisodes: true })).toBe(0)
    })

    it('any of several genres: unchecked, so none count', async () => {
      expect(await hidden({ genres: [1, 10], genreMatch: 'any' })).toBe(0)
    })

    it('a genre Shikimori lacks (Magic), included or excluded: none count', async () => {
      expect(await hidden({ genres: [16] })).toBe(0)
      expect(await hidden({ excludeGenres: [16] })).toBe(0)
    })

    it('genres Shikimori filters itself still count (the control)', async () => {
      expect(await hidden({ genres: [1], excludeGenres: [62] })).toBe(3)
      expect(await hidden({})).toBe(3)
    })
  })

  it('a page cached under one sign-in scope is not served under another', async () => {
    let scope = 'anonymous'
    const smotret = new SmotretApi(() => '')
    const run = createShikimoriSearch({
      searchAnimes: (params) => shikimori.searchAnimesPublic(params),
      lookupByMalIds: (ids, opts) => smotret.lookupByMalIds(ids, opts),
      scope: () => scope
    })
    serve({ shikimori: [{ body: [] }, { body: [] }] })
    await run(AGE)
    scope = 'signed-in'
    await run(AGE)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('caches the last pages in memory for 5 minutes: a repeat makes no request', async () => {
    let t = 1_000_000
    const run = search(() => t)
    serve({
      shikimori: [{ body: [] }, { body: [] }, { body: [] }],
      smotret: []
    })
    await run(AGE)
    await run(AGE)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    await run({ ...AGE, sort: 'name' })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    t += SHIKIMORI_CACHE_TTL_MS
    await run(AGE)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
  })

  it('keeps 20 pages: the 21st evicts the least recently used', async () => {
    const run = search(() => 0)
    serve({ shikimori: Array.from({ length: 23 }, () => ({ body: [] })) })
    const f = (n: number): AdvancedSearchFilters => ({ ...AGE, query: `q${n}` })
    for (let n = 0; n < 20; n++) await run(f(n))
    await run(f(0)) // a hit: q0 is now the most recent
    expect(fetchSpy).toHaveBeenCalledTimes(20)
    await run(f(20)) // evicts q1
    await run(f(0))
    expect(fetchSpy).toHaveBeenCalledTimes(21)
    await run(f(1))
    expect(fetchSpy).toHaveBeenCalledTimes(22)
  })

  it('a failed Shikimori read is a ShikimoriSearchError, and nothing is cached', async () => {
    const bad = shiki<string[]>('animes-search-bad-season-422')
    serve({ shikimori: [{ status: 422, body: bad.body }, { body: [] }] })
    const run = search()
    const err = await run(AGE).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'ShikimoriSearchError' })
    expect(String((err as Error).message)).toContain('422')
    await expect(run(AGE)).resolves.toMatchObject({ source: 'shikimori' })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('a failed smotret lookup after a good Shikimori page stays a smotret error', async () => {
    serve({
      shikimori: [{ body: shiki('animes-search-isekai-pg13').body }],
      smotret: [{ body: { error: { code: 500 } } }]
    })
    const err = await search()({ ageRatings: ['pg_13'] }).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'SmotretApiError' })
  })

  it("a 429 goes through shikiFetch's retry", async () => {
    serve({
      shikimori: [{ status: 429, body: {}, headers: { 'retry-after': '0' } }, { body: [] }]
    })
    await expect(search()(AGE)).resolves.toMatchObject({ data: [] })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('offline it rejects with OfflineError, not a Shikimori error', async () => {
    serve({})
    setOfflineCheck(() => true)
    await expect(search()(AGE)).rejects.toMatchObject({ name: 'OfflineError' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
