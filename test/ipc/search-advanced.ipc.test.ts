// `search:advanced` (#798): the handler sanitizes the renderer's filter object
// before building the smotret URL. An unknown key and an invalid value are
// dropped, never thrown on, so a malformed filter can't reject the search.
import { describe, it, expect, afterEach, vi, type Mock } from 'vitest'
import { ipcMain } from 'electron'
import { CHANNELS } from '../../src/shared/ipc/channels'
import { register as registerAnime } from '../../src/main/ipc/anime.ipc'
import type { AppDeps } from '../../src/main/ipc/index'
import { SmotretApi } from '../../src/main/smotret-api'
import { setOfflineCheck } from '../../src/main/lib/net'
import { searchMaxYear } from '../../src/shared/smotret-genres'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { InMemoryStorage } from '../helpers/in-memory-storage'

const shikiFixture = (name: string): unknown =>
  JSON.parse(readFileSync(resolve(__dirname, '../fixtures/shikimori', `${name}.json`), 'utf8')).body
const smotretFixture = (name: string): unknown =>
  JSON.parse(readFileSync(resolve(__dirname, '../fixtures/smotret', `${name}.json`), 'utf8')).data

type Handler = (event: unknown, ...args: unknown[]) => Promise<AdvancedSearchResponse>

const realFetch = global.fetch
let fetchSpy: Mock

function harness(
  body: unknown = { data: [] }
): (...args: unknown[]) => Promise<AdvancedSearchResponse> {
  fetchSpy = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }))
  global.fetch = fetchSpy as unknown as typeof fetch
  ;(ipcMain.handle as Mock).mockClear()
  registerAnime({ smotretApi: new SmotretApi(() => '') } as unknown as AppDeps)
  const handler = (ipcMain.handle as Mock).mock.calls.find(
    ([channel]) => channel === CHANNELS.SEARCH_ADVANCED
  )![1] as Handler
  return (...args) => handler({}, ...args)
}

function sent(): URLSearchParams {
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  return new URL(String(fetchSpy.mock.calls[0][0])).searchParams
}

/** The sent params minus the paging, fields and token every page carries. */
function filterParams(): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [k, v] of sent()) {
    if (k === 'limit' || k === 'offset' || k === 'fields' || k === 'access_token') continue
    ;(out[k] ??= []).push(v)
  }
  return out
}

afterEach(() => {
  global.fetch = realFetch
  setOfflineCheck(null)
})

describe('search:advanced', () => {
  it('a query alone searches by title and pages by 50 from 0', async () => {
    const res = await harness({ data: [{ id: 1, title: 'A' }] })({ query: 'frieren' })
    expect(sent().get('query')).toBe('frieren')
    expect(sent().get('limit')).toBe('50')
    expect(sent().get('offset')).toBe('0')
    expect(res).toEqual({ data: [{ id: 1, title: 'A' }], next: null, source: 'smotret' })
  })

  it('drops unknown keys and invalid values, and searches with the rest', async () => {
    const tooLate = searchMaxYear() + 1
    const res = await harness()({
      genres: [2, 999, '10', 10, 2],
      excludeGenres: [12, 27],
      genreMatch: 'some',
      types: ['movie', 'anime', 7],
      yearFrom: 1800,
      yearTo: tooLate,
      status: 'paused',
      minScore: 11,
      onlyWithEpisodes: 'yes',
      ageRatings: ['rx', 'pg13', 7],
      sort: 'random',
      rating: 'pg_13'
    })
    // 999 is no genre and 12 never reaches anonymous callers; the strings, the
    // unknown type and status, the years out of range and the score > 10 go.
    // So do the age ratings (`rx` is never offered), the sort and the unknown
    // `rating` key, so nothing routes the search to Shikimori.
    expect(filterParams()).toEqual({ chips: ['genre@=2,10;genre!=27'], 'type[]': ['movie'] })
    expect(res.data).toEqual([])
  })

  it('the genres smotret shows only signed in count only with a smotret token', async () => {
    await harness()({ genres: [65, 2], excludeGenres: [12, 81] })
    expect(filterParams()).toEqual({ chips: ['genre@=2'] })

    fetchSpy = vi.fn(async () => new Response('{"data":[]}', { status: 200 }))
    global.fetch = fetchSpy as unknown as typeof fetch
    ;(ipcMain.handle as Mock).mockClear()
    registerAnime({ smotretApi: new SmotretApi(() => 'fake-token') } as unknown as AppDeps)
    const handler = (ipcMain.handle as Mock).mock.calls.find(
      ([channel]) => channel === CHANNELS.SEARCH_ADVANCED
    )![1] as Handler
    await handler({}, { genres: [65, 2], excludeGenres: [12, 81] })
    expect(filterParams()).toEqual({ chips: ['genre@=65,2;genre!=12,81'] })
  })

  it('a minimum score below 0, a non-number or NaN is no minimum: one unphased pass', async () => {
    for (const minScore of [-1, '7', Number.NaN]) {
      const invoke = harness()
      await invoke({ genres: [2], minScore })
      expect(sent().has('isActive')).toBe(false)
    }
  })

  it('a malformed season falls back to the valid year range; a malformed filter object is no filter', async () => {
    await harness()({ season: { name: 'fall', year: 2023 }, yearFrom: 2012, yearTo: 2010 })
    expect(filterParams()).toEqual({ chips: ['yearseason=2010-2012'] })

    for (const raw of [null, 'naruto', 42, []]) {
      const invoke = harness()
      await expect(invoke(raw)).resolves.toMatchObject({ source: 'smotret' })
      expect(filterParams()).toEqual({})
    }
  })

  it('a cursor that does not fit the filters starts over at the first page', async () => {
    await harness()({ genres: [2] }, { phase: 'all', offset: 100 })
    expect(sent().get('offset')).toBe('100')
    await harness()({ genres: [2] }, { phase: 'inactive', offset: 100 })
    expect(sent().get('offset')).toBe('0')
    await harness()({ genres: [2] }, { phase: 'all', offset: '100' })
    expect(sent().get('offset')).toBe('0')
  })

  it('offline it rejects with OfflineError and makes no request', async () => {
    const invoke = harness()
    setOfflineCheck(() => true)
    await expect(invoke({ query: 'steins' })).rejects.toMatchObject({ name: 'OfflineError' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

// S2: an age rating, Announced or a Shikimori sort reads Shikimori instead.
describe('search:advanced, the Shikimori path (#798 S2)', () => {
  const page = shikiFixture('animes-search-isekai-pg13')
  const lookup = smotretFixture('series-lookup-isekai-pg13')

  /** Shikimori answers its page, smotret its lookup; the store spies on writes. */
  function s2Harness(store = new InMemoryStorage()): {
    invoke: (...args: unknown[]) => Promise<AdvancedSearchResponse>
    store: InMemoryStorage
  } {
    fetchSpy = vi.fn(async (input: string | URL) =>
      new URL(String(input)).host === 'shikimori.io'
        ? new Response(JSON.stringify(page), { status: 200 })
        : new Response(JSON.stringify({ data: lookup }), { status: 200 })
    )
    global.fetch = fetchSpy as unknown as typeof fetch
    ;(ipcMain.handle as Mock).mockClear()
    vi.spyOn(store, 'set')
    registerAnime({
      store,
      smotretApi: new SmotretApi(() => ''),
      // The cached lookup writes `malIdMap`; the search must not use it.
      lookupByMalIds: vi.fn(async () => {
        store.set('malIdMap', {})
        return {}
      })
    } as unknown as AppDeps)
    const handler = (ipcMain.handle as Mock).mock.calls.find(
      ([channel]) => channel === CHANNELS.SEARCH_ADVANCED
    )![1] as Handler
    return { invoke: (...args) => handler({}, ...args), store }
  }

  const hosts = (): string[] => fetchSpy.mock.calls.map(([u]) => new URL(String(u)).host)

  it.each([
    ['an age rating', { ageRatings: ['pg_13'] }],
    ['Announced', { status: 'announced' }],
    ['a Shikimori sort', { sort: 'popularity' }]
  ])('%s routes to Shikimori, then one smotret lookup', async (_name, filters) => {
    const { invoke } = s2Harness()
    const res = await invoke({ genres: [62], ...filters })
    expect(hosts()).toEqual(['shikimori.io', 'smotret-anime.app'])
    expect(res.source).toBe('shikimori')
    expect(res.data).toHaveLength(5)
  })

  it('S1-only filters stay on smotret', async () => {
    const { invoke } = s2Harness()
    const res = await invoke({ genres: [62], status: 'finished', minScore: 7, types: ['tv'] })
    expect(new Set(hosts())).toEqual(new Set(['smotret-anime.app']))
    expect(res.source).toBe('smotret')
  })

  it('keeps the valid age ratings in panel order, Announced and a known sort', async () => {
    const { invoke } = s2Harness()
    await invoke({ ageRatings: ['r', 'g', 'rx', 'r', 'adult'], status: 'announced', sort: 'name' })
    const sent = new URL(String(fetchSpy.mock.calls[0][0])).searchParams
    expect(sent.get('rating')).toBe('g,r')
    expect(sent.get('status')).toBe('anons')
    expect(sent.get('order')).toBe('name')
  })

  it('a Shikimori cursor pages on; one that does not fit starts at page 1', async () => {
    const page2 = async (cursor: unknown): Promise<string | null> => {
      const { invoke } = s2Harness()
      await invoke({ ageRatings: ['pg_13'] }, cursor)
      return new URL(String(fetchSpy.mock.calls[0][0])).searchParams.get('page')
    }
    expect(await page2({ phase: 'shikimori', offset: 100 })).toBe('3')
    expect(await page2({ phase: 'shikimori', offset: 70 })).toBe('1')
    expect(await page2({ phase: 'all', offset: 50 })).toBe('1')
    // A Shikimori cursor on the smotret path starts over too.
    await harness()({ genres: [2] }, { phase: 'shikimori', offset: 50 })
    expect(sent().get('offset')).toBe('0')
  })

  it('sends no token and writes nothing to the store, even signed in to Shikimori', async () => {
    const { invoke, store } = s2Harness(
      new InMemoryStorage({
        shikimoriCredentials: {
          access_token: 'fake-access',
          refresh_token: 'fake-refresh',
          created_at: Math.floor(Date.now() / 1000),
          expires_in: 86_400
        }
      })
    )
    await invoke({ ageRatings: ['pg_13'], sort: 'popularity' })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchSpy.mock.calls) {
      const headers = new Headers((init as RequestInit | undefined)?.headers)
      expect(headers.has('Authorization')).toBe(false)
    }
    expect(store.set).not.toHaveBeenCalled()
  })

  it('offline it rejects with OfflineError and makes no request', async () => {
    const { invoke } = s2Harness()
    setOfflineCheck(() => true)
    await expect(invoke({ ageRatings: ['pg_13'] })).rejects.toMatchObject({ name: 'OfflineError' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
