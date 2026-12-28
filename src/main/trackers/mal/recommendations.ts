// MyAnimeList's For You source (#711): `createTrackerRecommendations`' MAL
// half. `docs/trackers.md` § For You.
//
// - Seeds come from `myanimelistUserRates`, one `GET /anime/{seed}` with
//   `recommendations,related_anime` each, every request awaited before the
//   next is queued on the one limiter, so a write waits behind at most one.
// - `related_anime`'s `relation_type` is already the canonical relation: an
//   edge in `CANONICAL_RELATIONS` excludes its node.
// - Recommendation nodes carry no genres or `mean` (T6's fixtures), so the
//   builder hands this source its top genre-less candidates, which are read
//   through T6's `getDetails` and so cached in `myanimelistAnimeDetails`. A
//   fresh cached entry fills a candidate in with no request; a stale one is
//   read again.
// - The airing pool is `GET /anime/ranking?ranking_type=airing` with genres
//   and `mean`: no enrichment.
// - A cache hit never rebuilds (`rebuildOnHit: false`): the limiter has no
//   priority classes, so a build would queue ahead of the user's next write.
// - The airing pool's nodes carry no relations, so a sequel of a rated title
//   that isn't a seed can reach the row (`docs/trackers.md`).

import type { StorageService } from '../../store/types'
import type { RecommendationCandidate } from '../../recommendations'
import { CANONICAL_RELATIONS } from '../chronology'
import {
  RECS_AIRING_FETCH_LIMIT,
  type RecommendationSource,
  type SeedRead,
  type SourceCandidate
} from '../recommendations'
import {
  malNames,
  malRateCache,
  type MalCachedDetails,
  type MalCachedRow,
  type MalProvider,
  type MalRankedNode,
  type MalRecommendationNode,
  type MalRecommendationsRead
} from './provider'

type Picture = { medium?: string; large?: string } | undefined

const posterOf = (p: Picture): string => p?.large ?? p?.medium ?? ''

/** The fields a details read (cached or fetched) gives a candidate. */
interface DetailsFields {
  genres?: { name?: string }[]
  mean?: number
  media_type?: string
  main_picture?: { medium?: string; large?: string }
}

const genreNames = (genres: DetailsFields['genres']): string[] =>
  (genres ?? []).map((g) => g?.name ?? '').filter(Boolean)

/** A seed's direct relations whose `relation_type` excludes them: their MAL ids. */
export function malFranchiseOf(read: Pick<MalRecommendationsRead, 'related'>): number[] {
  return read.related
    .filter(
      (e) =>
        typeof e?.node?.id === 'number' &&
        CANONICAL_RELATIONS.has(String(e.relation_type ?? '').toLowerCase())
    )
    .map((e) => e.node.id)
}

/** A recommendation node, normalized: no genres or score until enriched. */
export function malCandidateOf(n: MalRecommendationNode): SourceCandidate | null {
  if (typeof n?.node?.id !== 'number') return null
  return {
    malId: n.node.id,
    title: n.node.title ?? '',
    names: malNames(n.node),
    posterUrl: posterOf(n.node.main_picture),
    kind: null,
    communityScore: 0,
    genres: []
  }
}

/** An airing-ranking node, normalized: genres, `mean` and `media_type` inline. */
export function malAiringCandidateOf(n: MalRankedNode): SourceCandidate | null {
  if (typeof n?.id !== 'number') return null
  return {
    malId: n.id,
    title: n.title ?? '',
    names: malNames(n),
    posterUrl: posterOf(n.main_picture),
    kind: n.media_type ?? null,
    communityScore: typeof n.mean === 'number' ? n.mean : 0,
    genres: genreNames(n.genres)
  }
}

/** Lays a details read over a candidate: genres, the score, the kind, a missing poster. */
function fill(
  c: Pick<RecommendationCandidate, 'genres' | 'communityScore' | 'kind' | 'posterUrl'>,
  d: DetailsFields
): void {
  c.genres = genreNames(d.genres)
  if (typeof d.mean === 'number') c.communityScore = d.mean
  if (d.media_type) c.kind = d.media_type
  if (!c.posterUrl) c.posterUrl = posterOf(d.main_picture)
}

export interface MalRecommendationSourceDeps {
  store: Pick<StorageService, 'get'>
  provider: Pick<
    MalProvider,
    'getRecommendations' | 'getAiringRanking' | 'getDetails' | 'detailsStale'
  >
  log?: Pick<Console, 'warn'>
}

export function createMalRecommendationSource(
  deps: MalRecommendationSourceDeps
): RecommendationSource {
  const { store, provider } = deps
  const log = deps.log ?? console

  // A fresh `myanimelistAnimeDetails` entry, else null (a miss or stale).
  function cachedFields(malId: number): DetailsFields | null {
    const cache = store.get('myanimelistAnimeDetails') as
      | Record<string, MalCachedDetails>
      | null
      | undefined
    const entry = cache?.[String(malId)]
    if (!entry || provider.detailsStale?.(malId)) return null
    return (entry.details ?? {}) as DetailsFields
  }

  return {
    trackerId: 'mal',
    rebuildOnHit: false,
    rates() {
      const rows = (store.get('myanimelistUserRates') as MalCachedRow[] | undefined) ?? []
      return rows.filter((r) => typeof r?.node?.id === 'number').map(malRateCache.entryOf)
    },
    genresOf(malId) {
      const entry = (
        store.get('myanimelistAnimeDetails') as Record<string, MalCachedDetails> | null | undefined
      )?.[String(malId)]
      return entry ? genreNames((entry.details as DetailsFields | undefined)?.genres) : []
    },
    async readSeeds(seeds) {
      const out: SeedRead[] = []
      let lastError: unknown = null
      for (const seed of seeds) {
        let read: MalRecommendationsRead | undefined
        try {
          read = (await provider.getRecommendations([seed.malId]))[0]
        } catch (err) {
          log.warn('[mal] recommendations: the seed read failed for', seed.malId, err)
          lastError = err
          continue
        }
        if (!read) continue
        const candidates: SourceCandidate[] = []
        for (const node of read.recommendations) {
          const c = malCandidateOf(node)
          if (!c) continue
          const cached = cachedFields(c.malId)
          if (cached) fill(c, cached)
          candidates.push(c)
        }
        out.push({ seedMalId: seed.malId, franchise: malFranchiseOf(read), candidates })
      }
      // Every seed failed (offline, MAL down): the build fails rather than
      // storing an empty feed over the cached one.
      if (out.length === 0 && lastError !== null) throw lastError
      return out
    },
    async readAiring() {
      const nodes = await provider.getAiringRanking(RECS_AIRING_FETCH_LIMIT)
      return nodes.map(malAiringCandidateOf).filter((c): c is SourceCandidate => c !== null)
    },
    async enrich(candidates: readonly RecommendationCandidate[]) {
      for (const c of candidates) {
        // Filled from the cache at read time already, genres or not: no request.
        if (cachedFields(c.malId)) continue
        try {
          fill(c, ((await provider.getDetails!(c.malId)) ?? {}) as DetailsFields)
        } catch (err) {
          log.warn('[mal] recommendations: the details read failed for', c.malId, err)
        }
      }
    }
  }
}
