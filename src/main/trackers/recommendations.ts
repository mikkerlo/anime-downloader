// For You from the resolved `forYou` source (#711, epic #688). Shikimori's
// feed stays its own build (`ipc/shikimori.ipc.ts`, 6.x's
// `shikimori:get-recommendations`), which its router hands in as a reader. AniList and MyAnimeList share the
// builder here, over a per-provider `RecommendationSource`, and the pure scorer
// in `recommendations.ts`:
//
// - seeds: the top `RECS_SEED_LIMIT` titles with a score and a seed status,
//   from the source tracker's own rate cache; the taste profile from the same
//   list, with that tracker's own genres (vocabularies never mix);
// - candidates: each seed's recommendations; the exclusion set is every MAL id
//   on any connected tracker's list (the union, applied explicitly, since
//   `rankRecommendations` only checks the source's own) plus each seed's direct
//   edges whose canonical relation is in `CANONICAL_RELATIONS`; a candidate
//   whose `PREQUEL` / `PARENT` edge points at a rated title is dropped too;
// - the airing pool, under the same guards, degrading to the seeded pool;
// - the source's enrichment (MyAnimeList), then rank, split and resolve.
//
// One build per tracker and session generation at a time. The source tracker's
// session generation is read at the start and again before the write: a logout
// or a switch while a build is in flight drops its result, and a read after a
// re-login starts its own build. `docs/trackers.md` § For You.

import { mergeNames } from '@shared/anime-title'
import {
  buildTasteProfile,
  filterOutRated,
  rankRecommendations,
  splitAiringRow,
  type RankedRecommendation,
  type RecommendationCandidate,
  type TasteRate
} from '../recommendations'
import type { ShikiUserRateStatus } from '../shikimori'
import { TRACKER_IDS } from '../services/trackers/rates'
import type { StorageService } from '../store/types'
import type { AnimeSearchResult } from '../smotret-api'
import { storedFeatureSource } from './feature-source'
import { TRACKER_KEYS } from './keys'
import { isConnected } from './primary'
import type { TrackerRateCacheCodec, TrackerRateEntryPayload } from './types'

/** The same seed, result, enrichment and airing sizes as Shikimori's build. */
export const RECS_SEED_LIMIT = 8
export const RECS_RESULT_LIMIT = 40
export const RECS_ENRICH_LIMIT = 25
export const RECS_AIRING_FETCH_LIMIT = 30
export const RECS_AIRING_ROW_LIMIT = 10
export const SEED_STATUSES: readonly ShikiUserRateStatus[] = ['completed', 'watching', 'rewatching']

/** The trackers this builder serves. Shikimori keeps its own. */
export type RecommendationsTracker = Exclude<TrackerId, 'shikimori'>

/** Each tracker's cached feed (`RecommendationEntry[]`). */
export const RECOMMENDATIONS_KEYS = {
  anilist: 'anilistRecommendations',
  mal: 'myanimelistRecommendations'
} as const satisfies Record<RecommendationsTracker, string>

/** A synchronous build the open view waits on, or a background rebuild. */
export type RecommendationsPriority = 'interactive' | 'prefetch'

export interface RecommendationSeed {
  malId: number
  /** The source tracker's normalized `anime.title`. */
  title: string
  names?: TitleNames
  score: number
}

/** A candidate as a source reads it, before the seeds are merged in. */
export type SourceCandidate = Omit<RecommendationCandidate, 'seeds' | 'airing'> & {
  /** MAL ids its `PREQUEL` / `PARENT` edges point at; absent when the read carries none (MAL). */
  continues?: readonly number[]
}

/** One seed's read: its direct franchise edges and its candidates. */
export interface SeedRead {
  seedMalId: number
  /** MAL ids of the seed's direct edges whose canonical relation excludes them. */
  franchise: readonly number[]
  candidates: readonly SourceCandidate[]
}

export type RecommendationRate = Pick<TrackerRateEntryPayload, 'malId' | 'values' | 'anime'>

/** What a provider brings to the builder. */
export interface RecommendationSource {
  readonly trackerId: RecommendationsTracker
  /**
   * A cache hit refreshes in the background (AniList, at `prefetch`), or
   * relies on invalidation and Refresh's `force` (MyAnimeList, whose limiter
   * has no priority classes).
   */
  readonly rebuildOnHit: boolean
  /** The tracker's rate cache, normalized. */
  rates(): RecommendationRate[]
  /** A listed title's genres from the tracker's own details cache; [] on a miss. */
  genresOf(malId: number): string[]
  /** The seeds' reads, sent one request at a time. */
  readSeeds(
    seeds: readonly RecommendationSeed[],
    opts: { priority: RecommendationsPriority }
  ): Promise<SeedRead[]>
  readAiring(opts: { priority: RecommendationsPriority }): Promise<SourceCandidate[]>
  /** Fills in genres (and the rest) of the given genre-less candidates, in place. */
  enrich?(candidates: readonly RecommendationCandidate[]): Promise<void>
}

export interface TrackerRecommendationsDeps {
  store: StorageService
  sources: Partial<Record<RecommendationsTracker, RecommendationSource>>
  /** The lifecycle's session generation per tracker (bumped on login and logout). */
  generation: (id: TrackerId) => number
  /** A tracker's rate-cache codec, for the union of rated MAL ids; null without an instance. */
  rateCache: (id: TrackerId) => Pick<TrackerRateCacheCodec<unknown, unknown>, 'malIdOf'> | null
  lookupByMalIds: (malIds: number[]) => Promise<Record<number, AnimeSearchResult>>
  broadcast?: (channel: string, payload: TrackerRecommendationsRefreshedEvent) => void
  /** `EVENT_CHANNELS.TRACKER_RECOMMENDATIONS_REFRESHED`, passed in by `index.ts`. */
  refreshedChannel?: string
  log?: Pick<Console, 'warn'>
}

export interface TrackerRecommendations {
  /**
   * `tracker:get-recommendations`: the resolved `forYou` source's feed.
   * Shikimori ignores `force`. For AniList and MyAnimeList a cache hit is
   * re-filtered against the union and served; an emptied or empty cache, or
   * `force`, builds synchronously at `interactive`.
   */
  get(opts?: { force?: boolean }): Promise<TrackerRecommendationsResult>
  /** Shikimori's branch: its router's feed reader, set by that router. */
  setShikimoriReader(read: () => Promise<RecommendationEntry[] | null>): void
  /**
   * Every MAL id on any connected tracker's list, any status (#711 § 3): the
   * "already rated" set every feed excludes, Shikimori's included (#717).
   */
  ratedMalIds(): Set<number>
  /** Clears the tracker's cached feed (a write to that tracker). */
  invalidate(id: RecommendationsTracker): void
  /**
   * The sync instance's hooks: a cache write clears the feed, and a rate
   * refresh clears it only when the list's `(malId, status, score)` set moved
   * since it was last seen, so an unchanged refresh keeps it.
   */
  syncHooks(id: RecommendationsTracker): CacheHooks
}

const isRecommendationsTracker = (id: TrackerId): id is RecommendationsTracker =>
  id === 'anilist' || id === 'mal'

/** The taste profile's input: every listed title, with the source's own genres. */
export function tasteRatesOf(
  rates: readonly RecommendationRate[],
  genresOf: (malId: number) => string[]
): TasteRate[] {
  return rates.map((r) => ({
    malId: r.malId,
    status: r.values.status,
    score: r.values.score ?? 0,
    genres: genresOf(r.malId)
  }))
}

/** The top `RECS_SEED_LIMIT` titles with a score and a seed status, best first. */
export function seedsOf(rates: readonly RecommendationRate[]): RecommendationSeed[] {
  return rates
    .filter((r) => r.values.score > 0 && SEED_STATUSES.includes(r.values.status))
    .sort((a, b) => b.values.score - a.values.score)
    .slice(0, RECS_SEED_LIMIT)
    .map((r) => ({
      malId: r.malId,
      title: r.anime?.title || 'a show you rated',
      names: r.anime?.names,
      score: r.values.score
    }))
}

export function createTrackerRecommendations(
  deps: TrackerRecommendationsDeps
): TrackerRecommendations {
  const { store, sources } = deps
  const log = deps.log ?? console
  let shikimoriReader: (() => Promise<RecommendationEntry[] | null>) | null = null
  const builds = new Map<
    RecommendationsTracker,
    { generation: number; run: Promise<RecommendationEntry[] | null> }
  >()

  const cached = (id: RecommendationsTracker): RecommendationEntry[] =>
    (store.get(RECOMMENDATIONS_KEYS[id]) as RecommendationEntry[] | undefined) ?? []

  // Every MAL id on any connected tracker's list, any status (#711 § 3).
  function ratedUnion(): Set<number> {
    const out = new Set<number>()
    for (const id of TRACKER_IDS) {
      if (!isConnected(store, id)) continue
      const codec = deps.rateCache(id)
      if (!codec) continue
      for (const row of (store.get(TRACKER_KEYS[id].userRates) as unknown[] | undefined) ?? []) {
        const malId = codec.malIdOf(row)
        if (typeof malId === 'number') out.add(malId)
      }
    }
    return out
  }

  // What a rate refresh is compared against: the taste inputs last seen.
  const fingerprint = (source: RecommendationSource): string =>
    source
      .rates()
      .map((r) => `${r.malId}:${r.values.status}:${r.values.score}`)
      .sort()
      .join('|')
  const lastSeen = new Map<RecommendationsTracker, string>()
  for (const source of Object.values(sources)) {
    if (source) lastSeen.set(source.trackerId, fingerprint(source))
  }

  function invalidate(id: RecommendationsTracker): void {
    if (cached(id).length > 0) store.set(RECOMMENDATIONS_KEYS[id], [])
  }

  async function build(
    source: RecommendationSource,
    priority: RecommendationsPriority
  ): Promise<RecommendationEntry[] | null> {
    const id = source.trackerId
    const generation = deps.generation(id)
    if (!isConnected(store, id)) return null
    const commit = (entries: RecommendationEntry[]): RecommendationEntry[] | null => {
      // A logout or a switch meanwhile: the reset already cleared the cache.
      if (deps.generation(id) !== generation) {
        log.warn(`[recommendations] ${id}: the account changed during the build, result dropped`)
        return null
      }
      store.set(RECOMMENDATIONS_KEYS[id], entries)
      return entries
    }

    const rates = source.rates()
    lastSeen.set(id, fingerprint(source))
    const taste = buildTasteProfile(tasteRatesOf(rates, (malId) => source.genresOf(malId)))
    const seeds = seedsOf(rates)
    if (seeds.length === 0) return commit([])

    // Rated on any connected tracker, plus the source's own list.
    const rated = ratedUnion()
    for (const malId of taste.ratedMalIds) rated.add(malId)
    const reads = await source.readSeeds(seeds, { priority })
    const excludedIds = new Set<number>(rated)
    for (const read of reads) for (const malId of read.franchise) excludedIds.add(malId)
    const excluded = (c: SourceCandidate): boolean =>
      excludedIds.has(c.malId) || (c.continues ?? []).some((malId) => rated.has(malId))

    const candidatesByMal = new Map<number, RecommendationCandidate>()
    const readBySeed = new Map(reads.map((r) => [r.seedMalId, r]))
    for (const seed of seeds) {
      const read = readBySeed.get(seed.malId)
      if (!read) continue
      const provenance = { title: seed.title, names: seed.names, score: seed.score }
      for (const c of read.candidates) {
        if (excluded(c)) continue
        const existing = candidatesByMal.get(c.malId)
        if (existing) existing.seeds.push(provenance)
        else candidatesByMal.set(c.malId, { ...withoutContinues(c), seeds: [provenance] })
      }
    }

    try {
      for (const a of await source.readAiring({ priority })) {
        if (excluded(a)) continue
        const existing = candidatesByMal.get(a.malId)
        if (existing) {
          existing.airing = true
          // The airing read carries genres and the score inline (MAL's seed nodes don't).
          if (existing.genres.length === 0) existing.genres = [...a.genres]
          if (existing.communityScore === 0) existing.communityScore = a.communityScore
          existing.kind ??= a.kind
        } else {
          candidatesByMal.set(a.malId, { ...withoutContinues(a), seeds: [], airing: true })
        }
      }
    } catch (err) {
      log.warn(`[recommendations] ${id}: the airing pool failed`, err)
    }

    const allCandidates = [...candidatesByMal.values()]
    if (source.enrich) {
      // The top seeded candidates lacking genres; the airing pool brings its own.
      const seeded = allCandidates.filter((c) => c.seeds.length > 0)
      const prelim = rankRecommendations(seeded, taste, RECS_ENRICH_LIMIT)
      const wanted = prelim
        .map((r) => candidatesByMal.get(r.malId)!)
        .filter((c) => c.genres.length === 0)
      if (wanted.length > 0) await source.enrich(wanted)
    }

    const ranked = rankRecommendations(allCandidates, taste, Infinity)
    const { airingRow, mainFeed } = splitAiringRow(ranked, RECS_AIRING_ROW_LIMIT, RECS_RESULT_LIMIT)
    const malMap = await deps.lookupByMalIds([...airingRow, ...mainFeed].map((r) => r.malId))
    const toEntry = (r: RankedRecommendation, inAiringRow: boolean): RecommendationEntry => {
      const smotret = malMap[r.malId] ?? null
      return {
        malId: r.malId,
        animeId: smotret?.id ?? null,
        title: r.title,
        names: mergeNames(smotret?.titles, r.names),
        posterUrl: smotret?.posterUrlSmall || r.posterUrl,
        kind: r.kind,
        communityScore: r.communityScore,
        reason: inAiringRow ? `Airing now · ${r.reason}` : r.reason,
        ...(r.reasonSeed ? { reasonSeed: r.reasonSeed } : {}),
        ...(inAiringRow ? { airing: true } : {})
      }
    }
    return commit([
      ...airingRow.map((r) => toEntry(r, true)),
      ...mainFeed.map((r) => toEntry(r, false))
    ])
  }

  function buildOnce(
    id: RecommendationsTracker,
    priority: RecommendationsPriority
  ): Promise<RecommendationEntry[] | null> {
    // Keyed by the session generation: a read after a logout and re-login
    // starts its own build rather than join the old account's, whose result
    // the generation check drops.
    const generation = deps.generation(id)
    const running = builds.get(id)
    if (running && running.generation === generation) return running.run
    const source = sources[id]
    if (!source) return Promise.resolve(null)
    const run = build(source, priority).finally(() => {
      if (builds.get(id)?.run === run) builds.delete(id)
    })
    builds.set(id, { generation, run })
    return run
  }

  function refreshInBackground(id: RecommendationsTracker): void {
    buildOnce(id, 'prefetch')
      .then((entries) => {
        if (entries && deps.refreshedChannel) {
          deps.broadcast?.(deps.refreshedChannel, { trackerId: id, entries })
        }
      })
      .catch((err) => log.warn(`[recommendations] ${id}: background refresh failed:`, err))
  }

  async function read(
    source: RecommendationSource,
    force: boolean
  ): Promise<RecommendationEntry[] | null> {
    const id = source.trackerId
    const feed = cached(id)
    if (!force && feed.length > 0) {
      // The cache outlives rate changes: a title rated since, on any
      // connected tracker, never shows.
      const filtered = filterOutRated(feed, ratedUnion())
      if (filtered.length > 0) {
        if (filtered.length !== feed.length) store.set(RECOMMENDATIONS_KEYS[id], filtered)
        if (source.rebuildOnHit) refreshInBackground(id)
        return filtered
      }
      // Every entry was rated since: rebuild now rather than flash the empty state.
      store.set(RECOMMENDATIONS_KEYS[id], [])
    }
    try {
      return await buildOnce(id, 'interactive')
    } catch (err) {
      log.warn(`[recommendations] ${id}: build failed:`, err)
      // A forced rebuild that failed (offline, the tracker down) keeps the
      // cached feed on screen; the cache itself is untouched.
      const kept = filterOutRated(cached(id), ratedUnion())
      return kept.length > 0 ? kept : null
    }
  }

  return {
    async get(opts = {}) {
      const trackerId = storedFeatureSource(store, 'forYou')
      if (trackerId === null) return { trackerId: null, entries: null }
      if (!isRecommendationsTracker(trackerId)) {
        return { trackerId, entries: shikimoriReader ? await shikimoriReader() : null }
      }
      const source = sources[trackerId]
      return { trackerId, entries: source ? await read(source, opts.force === true) : null }
    },
    setShikimoriReader(fn) {
      shikimoriReader = fn
    },
    ratedMalIds: ratedUnion,
    invalidate,
    syncHooks(id) {
      const seen = (): void => {
        const source = sources[id]
        if (source) lastSeen.set(id, fingerprint(source))
      }
      return {
        onRateUpdated: () => {
          invalidate(id)
          seen()
        },
        onRatesRefreshed: () => {
          const source = sources[id]
          if (!source) return
          const now = fingerprint(source)
          if (now !== lastSeen.get(id)) invalidate(id)
          lastSeen.set(id, now)
        }
      }
    }
  }
}

type CacheHooks = {
  onRateUpdated: (trackerId: TrackerId, malId: number) => void
  onRatesRefreshed: (trackerId: TrackerId) => void
}

/** One sync instance's cache hooks from several owners, each called in order. */
export function chainSyncHooks(...hooks: readonly CacheHooks[]): CacheHooks {
  return {
    onRateUpdated: (trackerId, malId) => {
      for (const h of hooks) h.onRateUpdated(trackerId, malId)
    },
    onRatesRefreshed: (trackerId) => {
      for (const h of hooks) h.onRatesRefreshed(trackerId)
    }
  }
}

function withoutContinues(c: SourceCandidate): Omit<RecommendationCandidate, 'seeds'> {
  const { continues: _continues, ...rest } = c
  return { ...rest, genres: [...rest.genres] }
}
