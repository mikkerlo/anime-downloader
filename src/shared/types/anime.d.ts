// Shared domain types — anime catalog, episodes, translations.
//
// Declared as ambient globals (no import/export) so existing call sites keep
// referencing them by bare name. Part of the structure refactor epic (#84),
// Phase 1 slice 1a: pure type relocation, behavior-identical.

interface ApiResponse<T> {
  data: T
  source: 'api' | 'cache'
}

/**
 * `get-anime-cache`. An entry past the 24 h TTL is returned with `stale: true`
 * offline (#568), and online for a cachable title (#570); online, any other
 * title's expired entry reads as null.
 */
interface AnimeCacheResult {
  data: AnimeDetail
  cachedAt: number
  stale: boolean
}

/**
 * A title's names by language (#859): smotret-anime's, with what it lacks from
 * the tracker. The screen picks one (`displayTitle`, `src/shared/anime-title.ts`).
 */
interface TitleNames {
  ru?: string
  romaji?: string
  en?: string
}

interface AnimeSearchResult {
  id: number
  title: string
  titles: { ru?: string; romaji?: string; ja?: string; en?: string }
  posterUrlSmall: string
  numberOfEpisodes: number
  type: string
  typeTitle: string
  year: number
  season: string
}

/** smotret-anime's `type` values `/api/series` filters on with `type[]=` (#798). */
type SmotretSeriesType =
  | 'tv'
  | 'movie'
  | 'ova'
  | 'ona'
  | 'special'
  | 'tv_special'
  | 'music'
  | 'cm'
  | 'pv'

type SmotretSeasonName = 'winter' | 'spring' | 'summer' | 'autumn'

/** Shikimori's `rating` values the age-rating filter offers (#798 S2); `rx` is never offered. */
type SearchAgeRating = 'g' | 'pg' | 'pg_13' | 'r' | 'r_plus'

/** The Shikimori-backed sorts (#798 S2); absent is smotret's MAL-score order. */
type SearchSort = 'popularity' | 'newest' | 'name'

/**
 * `search:advanced` (#798). Every key is optional and an absent key is no
 * filter; main drops unknown keys and invalid values. `genres` and
 * `excludeGenres` are MAL genre ids (`src/shared/smotret-genres.ts`); `season`
 * and the year range are exclusive, and `season` wins. `ageRatings`,
 * `status: 'announced'` and `sort` are Shikimori-only: any of them sends the
 * search to Shikimori (`src/shared/search-filters.ts`).
 */
interface AdvancedSearchFilters {
  query?: string
  genres?: number[]
  /** How `genres` combine: `all` (the default) or `any`. */
  genreMatch?: 'all' | 'any'
  excludeGenres?: number[]
  types?: SmotretSeriesType[]
  yearFrom?: number
  yearTo?: number
  season?: { name: SmotretSeasonName; year: number }
  status?: 'ongoing' | 'finished' | 'announced'
  /** Above 0, up to 10: titles with a known MAL score at least this. */
  minScore?: number
  /** Only titles smotret-anime has episodes for (`isActive=1`). */
  onlyWithEpisodes?: boolean
  /** Any of these age ratings. */
  ageRatings?: SearchAgeRating[]
  sort?: SearchSort
}

/**
 * Where the next `search:advanced` page starts. Opaque to the renderer: it
 * sends back the `next` it was given. `all` is the one unfiltered pass; a
 * minimum score splits the scan into `active` (`isActive=1`), then `inactive`.
 * `shikimori` is a Shikimori-backed search's row offset, a multiple of 50.
 */
interface AdvancedSearchCursor {
  phase: 'all' | 'active' | 'inactive' | 'shikimori'
  offset: number
}

/** A `search:advanced` row: the search card plus the fields the filters read. */
type AdvancedSearchResult = AnimeSearchResult & {
  /** smotret-anime's mirror of MAL's score, 0–10; -1 is unknown. */
  myAnimeListScore?: number
  /** 0 on a title smotret-anime has no MAL entry for. */
  myAnimeListId?: number
  genres?: { id: number; title: string }[]
  isAiring?: number
  /** 1 when smotret-anime has episodes for it. */
  isActive?: number
}

interface AdvancedSearchResponse {
  data: AdvancedSearchResult[]
  /** Null once the last phase ran out. */
  next: AdvancedSearchCursor | null
  source: 'smotret' | 'shikimori'
  /** Matching titles a Shikimori-backed page left out as not on smotret-anime. */
  hiddenCount?: number
}

/**
 * Why a title is on this PC (#571), or on an available attached Shared Library
 * (#583: `libraryId` is the manifest's uuid). Consumers switch on `kind`.
 */
type LocalSource =
  | { kind: 'starred' }
  | { kind: 'downloaded' }
  | { kind: 'watching' }
  | { kind: 'shared'; libraryId: string; libraryName: string }

/**
 * A `search:local` hit: a title this PC has. `genres` (titles) feeds the
 * view's genre chips; `listStatus` is the joined Shikimori list status;
 * `airingStatus` is Shikimori's (`anons` / `ongoing` / `released`) where cached.
 */
type LocalSearchResult = AnimeSearchResult & {
  localSources: LocalSource[]
  listStatus?: ShikiUserRateStatus
  genres: string[]
  airingStatus?: string
}

interface LocalSearchFilters {
  genre?: string
  status?: ShikiUserRateStatus
}

/** `search:local`. `corpusSize` 0 means this PC has no titles at all. */
interface LocalSearchResponse {
  results: LocalSearchResult[]
  corpusSize: number
}

interface AnimeDetail extends AnimeSearchResult {
  posterUrl: string
  descriptions: { source: string; value: string }[]
  episodes: EpisodeSummary[]
  genres: { id: number; title: string }[]
  myAnimeListId?: number
  /** smotret-anime's mirror of MAL's score, 0–10; -1 is unknown (#772). */
  myAnimeListScore?: number
  /** World Art's score as smotret-anime carries it, 0–10; -1 is unknown (#772). */
  worldArtScore?: number
}

interface EpisodeSummary {
  id: number
  episodeFull: string
  episodeInt: string
  episodeType: string
  isActive: number
}

interface EpisodeDetail {
  id: number
  episodeFull: string
  episodeInt: string
  episodeType: string
  translations: Translation[]
}

interface Translation {
  id: number
  type: string
  typeKind: string
  typeLang: string
  authorsSummary: string
  isActive: number
  width: number
  height: number
  duration: string
}

interface ContinueWatchingEntry {
  kind: 'resume' | 'next'
  animeId: number
  animeName: string
  names?: TitleNames
  posterUrl: string
  episodeInt: string
  episodeLabel: string
  position?: number
  duration?: number
  updatedAt: number
  malId?: number
}

/** One opened title page in the local Recently viewed list (#771), newest first. */
interface RecentlyViewedEntry {
  /** The smotret id, the dedupe key. */
  animeId: number
  /** `AnimeDetail.myAnimeListId`, or a drive snapshot's `meta.malId`; null when neither has one. */
  malId: number | null
  /** The trimmed snapshot the page painted from, as `library` stores it. */
  anime: AnimeSearchResult
  /** Stamped by main, in ms. */
  viewedAt: number
}

/** The smotret-anime address the app uses (#801): `smotret-anime.<id>`. */
type SmotretDomain = 'app' | 'co' | 'org'

/**
 * One row of `smotret:probe-domains` (#801). `offline` means no request was
 * sent; `offlineMode` says which offline state blocked it.
 */
interface SmotretDomainProbe {
  domain: SmotretDomain
  state: 'ok' | 'http-error' | 'unreachable' | 'offline'
  /** The HTTP status, for `ok` and `http-error`. */
  status?: number
  /** The round trip, for `ok` and `http-error`. */
  ms?: number
  /** The transport error, for `unreachable`. */
  error?: string
  /** `unreachable` because no answer came within the probe's deadline. */
  timedOut?: boolean
  offlineMode?: 'offline-auto' | 'offline-manual'
}
