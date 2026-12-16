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

/** The sent params minus the paging and fields every page carries. */
function filterParams(): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [k, v] of sent()) {
    if (k === 'limit' || k === 'offset' || k === 'fields') continue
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
      ageRatings: ['pg_13'],
      sort: 'popularity'
    })
    // 999 is no genre and 12 never reaches anonymous callers; the strings, the
    // unknown type and status, the years out of range and the score > 10 go.
    expect(filterParams()).toEqual({ chips: ['genre@=2,10;genre!=27'], 'type[]': ['movie'] })
    expect(res.data).toEqual([])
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
