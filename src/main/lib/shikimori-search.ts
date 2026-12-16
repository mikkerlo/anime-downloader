// Search's Shikimori path (#798 S2): an age rating, the Announced status or a
// Shikimori sort sends `search:advanced` here instead of smotret-anime. One
// page is one public `GET /api/animes` (no token, whoever is signed in), then
// one smotret `myAnimeListId[]=` lookup maps it back, since Shikimori's anime
// id is the MAL id. That is two requests per page, through `shikiFetch`'s 429
// retry. A title smotret doesn't have can't be opened or downloaded, so it is
// hidden and counted. Pages are cached in memory only, never in the store.
//
// Probed on 2026-12-16 (test/fixtures/shikimori/animes-search-*.json):
// - Genres filter on `genre_v2`, whose ids are MAL's for 1–43 but Shikimori's
//   own for the newer genres and themes (`SHIKIMORI_GENRE_V2`). The legacy
//   `genre` param knows only the old list, so `genre=62` (Isekai) is empty.
// - Several `genre_v2` ids are all of; `!id` excludes.
// - `season` takes `fall`, never `autumn` (422), and `Y1_Y2` for a range.
// - `score` takes an integer minimum (`score=7.5` is a 422).

import { SEARCH_MIN_YEAR, searchMaxYear } from '@shared/smotret-genres'
import { SHIKIMORI_SEARCH_ERROR } from '@shared/search-filters'
import type { ShikiOngoingAnime } from '../shikimori'
import { OfflineError } from './net'
import { SEARCH_FIELDS, SEARCH_PAGE_SIZE } from './smotret-search'

/**
 * smotret's genre id (MAL's) → Shikimori's `genre_v2` id, where they differ.
 * Every other smotret genre keeps its id, except `UNMAPPED_GENRES`. Checked
 * against Shikimori's genre list (test/fixtures/shikimori/genres-v2.json).
 */
const GENRE_V2_REMAP: ReadonlyMap<number, number> = new Map([
  [26, 129], // Shoujo Ai → Girls Love (signed in only)
  [28, 133], // Shounen Ai → Boys Love (signed in only)
  [41, 117], // Thriller → Suspense
  [46, 114], // Award Winning
  [47, 543], // Gourmet
  [48, 139], // Workplace
  [49, 539], // Erotica
  [50, 104], // Adult Cast
  [51, 143], // Anthropomorphic
  [52, 119], // CGDCT
  [53, 134], // Childcare
  [54, 118], // Combat Sports
  [55, 131], // Delinquents
  [56, 149], // Educational
  [57, 112], // Gag Humor
  [58, 105], // Gore
  [59, 146], // High Stakes Game
  [60, 145], // Idols (Female)
  [61, 150], // Idols (Male)
  [62, 130], // Isekai
  [63, 140], // Iyashikei
  [64, 107], // Love Polygon
  [65, 135], // Magical Sex Shift (signed in only)
  [66, 124], // Mahou Shoujo
  [67, 147], // Medical
  [68, 138], // Organized Crime
  [69, 137], // Otaku Culture
  [70, 142], // Performing Arts
  [71, 148], // Pets
  [72, 106], // Reincarnation
  [73, 125], // Reverse Harem
  [74, 151], // Love Status Quo
  [75, 136], // Showbiz
  [76, 141], // Survival
  [77, 102], // Team Sports
  [78, 111], // Time Travel
  [79, 103], // Video Game
  [80, 108], // Visual Arts
  [81, 144], // Crossdressing (signed in only)
  [82, 197], // Urban Fantasy
  [83, 198] // Villainess
])

/** smotret genres Shikimori has no `genre_v2` for: filtered here, over smotret's `genres`. */
const UNMAPPED_GENRES: ReadonlySet<number> = new Set([16]) // Magic

/** The `genre_v2` id for a smotret (MAL) genre id, or `undefined` when Shikimori has none. */
export function shikimoriGenreId(malGenreId: number): number | undefined {
  if (UNMAPPED_GENRES.has(malGenreId)) return undefined
  return GENRE_V2_REMAP.get(malGenreId) ?? malGenreId
}

const SORT_ORDER: Record<SearchSort, string> = {
  popularity: 'popularity',
  newest: 'aired_on',
  name: 'name'
}

const STATUS: Record<NonNullable<AdvancedSearchFilters['status']>, string> = {
  ongoing: 'ongoing',
  finished: 'released',
  announced: 'anons'
}

/** The genre filters Shikimori can apply, and the ones left to smotret's `genres`. */
interface GenreSplit {
  server: string[]
  include: number[]
  exclude: number[]
  match: 'all' | 'any'
}

function splitGenres(filters: AdvancedSearchFilters): GenreSplit {
  const out: GenreSplit = { server: [], include: [], exclude: [], match: 'all' }
  const include = filters.genres ?? []
  if (filters.genreMatch === 'any' && include.length > 1) {
    // Several `genre_v2` ids are all of; Shikimori has no any of.
    out.include = [...include]
    out.match = 'any'
  } else {
    for (const id of include) {
      const v2 = shikimoriGenreId(id)
      if (v2 === undefined) out.include.push(id)
      else out.server.push(String(v2))
    }
  }
  for (const id of filters.excludeGenres ?? []) {
    const v2 = shikimoriGenreId(id)
    if (v2 === undefined) out.exclude.push(id)
    else out.server.push(`!${v2}`)
  }
  return out
}

function seasonParam(filters: AdvancedSearchFilters, now: Date): string | undefined {
  if (filters.season) {
    const name = filters.season.name === 'autumn' ? 'fall' : filters.season.name
    return `${name}_${filters.season.year}`
  }
  if (filters.yearFrom === undefined && filters.yearTo === undefined) return undefined
  return `${filters.yearFrom ?? SEARCH_MIN_YEAR}_${filters.yearTo ?? searchMaxYear(now)}`
}

/** The `/api/animes` query for one page (1-based) of `filters`. */
export function buildShikimoriSearchParams(
  filters: AdvancedSearchFilters,
  page: number,
  now: Date = new Date()
): URLSearchParams {
  const params = new URLSearchParams()
  const query = filters.query?.trim()
  if (query) params.set('search', query)
  if (filters.types?.length) params.set('kind', filters.types.join(','))
  if (filters.status) params.set('status', STATUS[filters.status])
  const season = seasonParam(filters, now)
  if (season) params.set('season', season)
  const minScore = Math.floor(filters.minScore ?? 0)
  if (minScore >= 1) params.set('score', String(minScore))
  if (filters.ageRatings?.length) params.set('rating', filters.ageRatings.join(','))
  const genres = splitGenres(filters).server
  if (genres.length) params.set('genre_v2', genres.join(','))
  params.set('order', filters.sort ? SORT_ORDER[filters.sort] : 'ranked')
  params.set('censored', 'true')
  params.set('limit', String(SEARCH_PAGE_SIZE))
  params.set('page', String(page))
  return params
}

export interface ShikimoriSearchDeps {
  /** `shikimori.searchAnimesPublic`: the token-less `GET /api/animes`. */
  searchAnimes(params: URLSearchParams): Promise<ShikiOngoingAnime[]>
  /** `SmotretApi.lookupByMalIds`, the uncached one: it writes nothing. */
  lookupByMalIds(
    malIds: number[],
    opts: { fields: string; limit: number }
  ): Promise<AdvancedSearchResult[]>
  now?: () => number
  /**
   * Part of the cache key: the smotret token changes what the lookup returns,
   * so a page cached signed out isn't served signed in.
   */
  scope?: () => string
}

export const SHIKIMORI_CACHE_SIZE = 20
export const SHIKIMORI_CACHE_TTL_MS = 5 * 60_000

/** The Shikimori read failed: the renderer names Shikimori, not smotret-anime. */
export class ShikimoriSearchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = SHIKIMORI_SEARCH_ERROR
  }
}

function genresMatch(row: AdvancedSearchResult, split: GenreSplit): boolean {
  if (split.include.length === 0 && split.exclude.length === 0) return true
  const ids = new Set((row.genres ?? []).map((g) => g.id))
  if (split.exclude.some((id) => ids.has(id))) return false
  if (split.include.length === 0) return true
  return split.match === 'any'
    ? split.include.some((id) => ids.has(id))
    : split.include.every((id) => ids.has(id))
}

/**
 * `search:advanced`'s Shikimori path, with its page cache: the last 20
 * `(filters, cursor)` answers for 5 minutes, so toggling a chip back and
 * forth doesn't re-spend Shikimori's 90 requests a minute.
 */
export function createShikimoriSearch(
  deps: ShikimoriSearchDeps
): (
  filters: AdvancedSearchFilters,
  cursor?: AdvancedSearchCursor
) => Promise<AdvancedSearchResponse> {
  const now = deps.now ?? Date.now
  const cache = new Map<string, { at: number; response: AdvancedSearchResponse }>()

  async function fetchPage(
    filters: AdvancedSearchFilters,
    offset: number
  ): Promise<AdvancedSearchResponse> {
    const params = buildShikimoriSearchParams(
      filters,
      offset / SEARCH_PAGE_SIZE + 1,
      new Date(now())
    )
    let rows: ShikiOngoingAnime[]
    try {
      rows = await deps.searchAnimes(params)
    } catch (err) {
      if (err instanceof OfflineError) throw err
      throw new ShikimoriSearchError(err instanceof Error ? err.message : String(err))
    }
    const next: AdvancedSearchCursor | null =
      rows.length < SEARCH_PAGE_SIZE ? null : { phase: 'shikimori', offset: offset + rows.length }
    // `score` is an integer minimum, so 7.5 asks for 7 and drops the rest here.
    const min = filters.minScore ?? 0
    const matching = rows.filter((r) => !(min > 0) || Number(r.score) >= min)
    if (matching.length === 0) return { data: [], next, source: 'shikimori', hiddenCount: 0 }

    const found = await deps.lookupByMalIds(
      matching.map((r) => r.id),
      { fields: SEARCH_FIELDS, limit: 2 * SEARCH_PAGE_SIZE }
    )
    const byMal = new Map<number, AdvancedSearchResult>()
    for (const row of found) {
      if (row.myAnimeListId && !byMal.has(row.myAnimeListId)) byMal.set(row.myAnimeListId, row)
    }
    const split = splitGenres(filters)
    const data: AdvancedSearchResult[] = []
    let hiddenCount = 0
    // A missing title was never checked against the filters applied here (the
    // genres left to smotret's `genres`, or "only with episodes", which it
    // can't meet), so it only counts as "matching" when there are none.
    const countHidden =
      !filters.onlyWithEpisodes && split.include.length === 0 && split.exclude.length === 0
    for (const r of matching) {
      const row = byMal.get(r.id)
      if (!row) {
        if (countHidden) hiddenCount++
        continue
      }
      if (filters.onlyWithEpisodes && row.isActive !== 1) continue
      if (!genresMatch(row, split)) continue
      data.push(row)
    }
    return { data, next, source: 'shikimori', hiddenCount }
  }

  return async (filters, cursor) => {
    const offset = cursor?.phase === 'shikimori' ? cursor.offset : 0
    const key = JSON.stringify([deps.scope?.() ?? '', filters, offset])
    const hit = cache.get(key)
    if (hit && now() - hit.at < SHIKIMORI_CACHE_TTL_MS) {
      cache.delete(key)
      cache.set(key, hit)
      return hit.response
    }
    const response = await fetchPage(filters, offset)
    cache.delete(key)
    cache.set(key, { at: now(), response })
    while (cache.size > SHIKIMORI_CACHE_SIZE) cache.delete(cache.keys().next().value!)
    return response
  }
}
