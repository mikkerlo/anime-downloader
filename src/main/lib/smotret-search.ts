// Filtered catalogue search on smotret-anime's `/api/series` (#798). The rules
// were learned by probing (docs/smotret-api.md, "Search filters"):
//
// - `chips` silently drops `query`, so a text query never sends it. Its year
//   range becomes `year[]=`, its season the Russian `season=` label, and its
//   genre filters run here, over each page's `genres`.
// - `yearseason` takes `autumn`; `fall` answers `{"error":{"code":500}}`.
// - Rows come back `isActive` desc, then `myAnimeListScore` desc, with `-1`
//   (unknown) last in each tier. There is no score filter, so a minimum score
//   scans the `isActive=1` tier, then the `isActive=0` one, and each phase
//   ends at its first row below the minimum.

import {
  SEARCH_MIN_YEAR,
  SEASON_NAMES,
  SMOTRET_GENRE_BY_ID,
  SMOTRET_TOKEN_GENRE_IDS,
  SMOTRET_SERIES_TYPES,
  searchMaxYear
} from '@shared/smotret-genres'
import { SEARCH_AGE_RATINGS, SEARCH_SORTS, needsShikimori } from '@shared/search-filters'

export const SEARCH_PAGE_SIZE = 50
/** smotret requests one `search:advanced` call makes at most. */
export const SEARCH_MAX_REQUESTS = 4
export const SEARCH_FIELDS =
  'id,title,titles,posterUrlSmall,numberOfEpisodes,type,typeTitle,year,season,myAnimeListScore,isAiring,isActive,myAnimeListId,genres'

/** `season=` with a text query takes smotret's Russian label, e.g. `Осень 2023`. */
export const SEASON_LABEL_RU: Record<SmotretSeasonName, string> = {
  winter: 'Зима',
  spring: 'Весна',
  summer: 'Лето',
  autumn: 'Осень'
}

export interface SeriesSearchApi {
  searchSeries(path: string): Promise<{ data: AdvancedSearchResult[] }>
}

const enc = encodeURIComponent

function queryOf(filters: AdvancedSearchFilters): string {
  return filters.query?.trim() ?? ''
}

function hasMinScore(filters: AdvancedSearchFilters): boolean {
  return (filters.minScore ?? 0) > 0
}

export function firstCursor(filters: AdvancedSearchFilters): AdvancedSearchCursor {
  return { phase: hasMinScore(filters) ? 'active' : 'all', offset: 0 }
}

function nextPhase(
  filters: AdvancedSearchFilters,
  phase: AdvancedSearchCursor['phase']
): AdvancedSearchCursor | null {
  if (phase === 'active' && !filters.onlyWithEpisodes) return { phase: 'inactive', offset: 0 }
  return null
}

function yearRange(filters: AdvancedSearchFilters, now: Date): [number, number] | null {
  if (filters.yearFrom === undefined && filters.yearTo === undefined) return null
  return [filters.yearFrom ?? SEARCH_MIN_YEAR, filters.yearTo ?? searchMaxYear(now)]
}

/** The `/series/?…` path for one page of `filters`, starting at `cursor`. */
export function buildSeriesSearchPath(
  filters: AdvancedSearchFilters,
  cursor: AdvancedSearchCursor = firstCursor(filters),
  now: Date = new Date()
): string {
  const parts: string[] = []
  const query = queryOf(filters)
  if (query) {
    parts.push(`query=${enc(query)}`)
  } else {
    const chips: string[] = []
    if (filters.genres?.length) {
      const op = filters.genreMatch === 'any' ? '=' : '@='
      chips.push(`genre${op}${filters.genres.join(',')}`)
    }
    if (filters.excludeGenres?.length) chips.push(`genre!=${filters.excludeGenres.join(',')}`)
    if (filters.season) {
      chips.push(`yearseason=${filters.season.name}_${filters.season.year}`)
    } else if (filters.yearFrom !== undefined || filters.yearTo !== undefined) {
      chips.push(`yearseason=${filters.yearFrom ?? ''}-${filters.yearTo ?? ''}`)
    }
    if (chips.length) parts.push(`chips=${enc(chips.join(';'))}`)
  }
  for (const type of filters.types ?? []) parts.push(`type[]=${enc(type)}`)
  if (query) {
    if (filters.season) {
      parts.push(`season=${enc(`${SEASON_LABEL_RU[filters.season.name]} ${filters.season.year}`)}`)
    } else {
      const range = yearRange(filters, now)
      if (range) {
        const from = Math.max(SEARCH_MIN_YEAR, range[0])
        const to = Math.min(searchMaxYear(now), range[1])
        for (let y = from; y <= to; y++) parts.push(`year[]=${y}`)
      }
    }
  }
  // `announced` never gets here: it routes to Shikimori (`needsShikimori`).
  if (filters.status === 'ongoing') parts.push('isAiring=1')
  else if (filters.status === 'finished') parts.push('isAiring=0')
  if (cursor.phase === 'active') parts.push('isActive=1')
  else if (cursor.phase === 'inactive') parts.push('isActive=0')
  else if (filters.onlyWithEpisodes) parts.push('isActive=1')
  parts.push(`limit=${SEARCH_PAGE_SIZE}`, `offset=${cursor.offset}`, `fields=${SEARCH_FIELDS}`)
  return `/series/?${parts.join('&')}`
}

function genreIds(row: AdvancedSearchResult): Set<number> {
  return new Set((row.genres ?? []).map((g) => g.id))
}

function meetsScore(row: AdvancedSearchResult, min: number): boolean {
  return typeof row.myAnimeListScore === 'number' && row.myAnimeListScore >= min
}

/**
 * The filters smotret can't apply: genres when a text query is set (`chips`
 * would drop the query), and the minimum score, which drops `-1` too.
 */
export function applyClientFilters(
  rows: AdvancedSearchResult[],
  filters: AdvancedSearchFilters
): AdvancedSearchResult[] {
  const query = queryOf(filters)
  const include = query ? (filters.genres ?? []) : []
  const exclude = query ? (filters.excludeGenres ?? []) : []
  const min = filters.minScore ?? 0
  return rows.filter((row) => {
    if (min > 0 && !meetsScore(row, min)) return false
    if (include.length === 0 && exclude.length === 0) return true
    const ids = genreIds(row)
    if (exclude.some((id) => ids.has(id))) return false
    if (include.length === 0) return true
    return filters.genreMatch === 'any'
      ? include.some((id) => ids.has(id))
      : include.every((id) => ids.has(id))
  })
}

/**
 * One `search:advanced` page: smotret pages from `cursor` until 50 rows
 * survive the client-side filters, the scan runs out, or 4 requests are spent.
 * `next` resumes where it stopped.
 */
export async function searchAdvanced(
  api: SeriesSearchApi,
  filters: AdvancedSearchFilters,
  cursor: AdvancedSearchCursor = firstCursor(filters)
): Promise<AdvancedSearchResponse> {
  const min = filters.minScore ?? 0
  const data: AdvancedSearchResult[] = []
  let next: AdvancedSearchCursor | null = cursor
  let requests = 0
  while (next && requests < SEARCH_MAX_REQUESTS && data.length < SEARCH_PAGE_SIZE) {
    const at: AdvancedSearchCursor = next
    const response = await api.searchSeries(buildSeriesSearchPath(filters, at))
    requests++
    const rows = response.data ?? []
    let kept = rows
    let phaseDone = rows.length < SEARCH_PAGE_SIZE
    if (min > 0) {
      // The tier is score-ordered with `-1` last, so the first row below the
      // minimum (or unknown) is the end of what this phase can still match.
      const cut = rows.findIndex((row) => !meetsScore(row, min))
      if (cut >= 0) {
        kept = rows.slice(0, cut)
        phaseDone = true
      }
    }
    data.push(...applyClientFilters(kept, filters))
    next = phaseDone
      ? nextPhase(filters, at.phase)
      : { phase: at.phase, offset: at.offset + rows.length }
  }
  return { data, next, source: 'smotret' }
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v)

function idList(raw: unknown, known: (id: number) => boolean): number[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids = [...new Set(raw.filter((v): v is number => isInt(v) && known(v)))]
  return ids.length ? ids : undefined
}

/**
 * The renderer's filter object, keeping only known keys with valid values. An
 * unknown key or an invalid value (an unknown genre or type, a year out of
 * range, a minimum score outside 0–10) is dropped, never thrown on, so a
 * malformed filter can't reject the whole search. A genre smotret shows only
 * to a signed-in caller (`SMOTRET_TOKEN_GENRES`) counts only when `signedIn`:
 * anonymously smotret would ignore it and the results would come back
 * unfiltered.
 */
export function sanitizeAdvancedFilters(
  raw: unknown,
  now: Date = new Date(),
  { signedIn = false }: { signedIn?: boolean } = {}
): AdvancedSearchFilters {
  const out: AdvancedSearchFilters = {}
  if (!raw || typeof raw !== 'object') return out
  const r = raw as Record<string, unknown>
  const maxYear = searchMaxYear(now)
  const year = (v: unknown): number | undefined =>
    isInt(v) && v >= SEARCH_MIN_YEAR && v <= maxYear ? v : undefined
  const knownGenre = (id: number): boolean =>
    SMOTRET_GENRE_BY_ID.has(id) && (signedIn || !SMOTRET_TOKEN_GENRE_IDS.has(id))

  if (typeof r.query === 'string' && r.query.trim()) out.query = r.query.trim()
  const genres = idList(r.genres, knownGenre)
  if (genres) out.genres = genres
  if (r.genreMatch === 'all' || r.genreMatch === 'any') out.genreMatch = r.genreMatch
  const exclude = idList(r.excludeGenres, knownGenre)
  if (exclude) out.excludeGenres = exclude
  if (Array.isArray(r.types)) {
    const types = [
      ...new Set(
        r.types.filter((t): t is SmotretSeriesType =>
          (SMOTRET_SERIES_TYPES as readonly unknown[]).includes(t)
        )
      )
    ]
    if (types.length) out.types = types
  }
  const season = r.season as { name?: unknown; year?: unknown } | null | undefined
  const seasonYear = season && typeof season === 'object' ? year(season.year) : undefined
  if (
    season &&
    seasonYear !== undefined &&
    (SEASON_NAMES as readonly unknown[]).includes(season.name)
  ) {
    out.season = { name: season.name as SmotretSeasonName, year: seasonYear }
  } else {
    let from = year(r.yearFrom)
    let to = year(r.yearTo)
    if (from !== undefined && to !== undefined && from > to) [from, to] = [to, from]
    if (from !== undefined) out.yearFrom = from
    if (to !== undefined) out.yearTo = to
  }
  if (r.status === 'ongoing' || r.status === 'finished' || r.status === 'announced') {
    out.status = r.status
  }
  if (typeof r.minScore === 'number' && r.minScore > 0 && r.minScore <= 10) {
    out.minScore = r.minScore
  }
  if (r.onlyWithEpisodes === true) out.onlyWithEpisodes = true
  // Shikimori-only (S2). `rx` is not one of the offered ratings, so it drops.
  if (Array.isArray(r.ageRatings)) {
    const ratings = SEARCH_AGE_RATINGS.map((a) => a.id).filter((id) =>
      (r.ageRatings as unknown[]).includes(id)
    )
    if (ratings.length) out.ageRatings = ratings
  }
  const sort = SEARCH_SORTS.find((s) => s.id === r.sort)
  if (sort) out.sort = sort.id
  return out
}

/** A cursor the renderer sent back, if it fits `filters`; otherwise the start. */
export function sanitizeCursor(
  raw: unknown,
  filters: AdvancedSearchFilters
): AdvancedSearchCursor | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { phase, offset } = raw as Record<string, unknown>
  if (!isInt(offset) || offset < 0) return undefined
  if (needsShikimori(filters)) {
    // Shikimori pages by `page`, so its offset is a whole number of pages.
    return phase === 'shikimori' && offset % SEARCH_PAGE_SIZE === 0 ? { phase, offset } : undefined
  }
  const phases: AdvancedSearchCursor['phase'][] = hasMinScore(filters)
    ? filters.onlyWithEpisodes
      ? ['active']
      : ['active', 'inactive']
    : ['all']
  if (!phases.includes(phase as AdvancedSearchCursor['phase'])) return undefined
  return { phase: phase as AdvancedSearchCursor['phase'], offset }
}
