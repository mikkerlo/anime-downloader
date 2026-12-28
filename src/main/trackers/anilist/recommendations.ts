// AniList's For You source (#711): `createTrackerRecommendations`' AniList
// half. `docs/trackers.md` § For You.
//
// - Seeds come from `anilistUserRates`; the provider's seed batch keys on the
//   AniList media ids positive `anilistIdMap` entries hold (list reads seed
//   them), one request for up to 8 seeds × 10 recommendations, at the
//   builder's class: `interactive` for a build the view waits on, `prefetch`
//   for a cache-hit rebuild.
// - A seed's direct edges exclude their node when the edge's canonical
//   relation (`ANILIST_RELATION_MAP`) is in `CANONICAL_RELATIONS`.
// - Candidates carry genres and `averageScore` inline, plus their own
//   `PREQUEL` / `PARENT` edges, which drop a sequel of a rated title that no
//   seed's edges reach. They are never written to `anilistAnimeDetails`: the
//   details cache holds list titles only (ToU).

import type { StorageService } from '../../store/types'
import { CANONICAL_RELATIONS } from '../chronology'
import type { RecommendationSource, SeedRead, SourceCandidate } from '../recommendations'
import { ANILIST_RELATION_MAP, anilistKind } from './related'
import {
  namesOf,
  titleOf,
  type AniListCachedRow,
  type AniListDetails,
  type AniListMedia,
  type AniListProvider,
  type AniListRecommendationEdge,
  type AniListRecommendationMedia
} from './provider'

/** The edges whose node a candidate continues: it is a sequel or a side story of that title. */
const CONTINUES: ReadonlySet<string> = new Set(['PREQUEL', 'PARENT'])

const animeEdge = (e: AniListRecommendationEdge): boolean =>
  e?.node?.type === 'ANIME' && typeof e.node.idMal === 'number'

/** A seed's direct edges whose canonical relation counts as franchise: their MAL ids. */
export function anilistFranchiseOf(edges: readonly AniListRecommendationEdge[]): number[] {
  return edges
    .filter(
      (e) => animeEdge(e) && CANONICAL_RELATIONS.has(ANILIST_RELATION_MAP[e.relationType ?? ''])
    )
    .map((e) => e.node!.idMal as number)
}

/** An AniList candidate, normalized; null without a MAL id (it can't be resolved). */
export function anilistCandidateOf(m: AniListRecommendationMedia): SourceCandidate | null {
  if (typeof m.idMal !== 'number') return null
  const average = m.averageScore
  return {
    malId: m.idMal,
    title: titleOf(m as AniListMedia),
    names: namesOf(m as AniListMedia),
    posterUrl: m.coverImage?.large ?? '',
    kind: anilistKind(m.format),
    communityScore: typeof average === 'number' && average > 0 ? average / 10 : 0,
    genres: (m.genres ?? []).filter((g): g is string => typeof g === 'string' && g !== ''),
    continues: (m.relations?.edges ?? [])
      .filter((e): e is AniListRecommendationEdge => !!e && animeEdge(e))
      .filter((e) => CONTINUES.has(e.relationType ?? ''))
      .map((e) => e.node!.idMal as number)
  }
}

export interface AniListRecommendationSourceDeps {
  store: Pick<StorageService, 'get'>
  provider: Pick<AniListProvider, 'rateCache' | 'getRecommendations' | 'getAiringPool'>
}

export function createAniListRecommendationSource(
  deps: AniListRecommendationSourceDeps
): RecommendationSource {
  const { store, provider } = deps
  const candidates = (media: readonly AniListRecommendationMedia[]): SourceCandidate[] =>
    media.map(anilistCandidateOf).filter((c): c is SourceCandidate => c !== null)

  return {
    trackerId: 'anilist',
    rebuildOnHit: true,
    rates() {
      const rows = (store.get('anilistUserRates') as AniListCachedRow[] | undefined) ?? []
      return rows
        .filter((row) => typeof row?.entry?.media?.idMal === 'number')
        .map((row) => provider.rateCache.entryOf(row))
    },
    genresOf(malId) {
      const details = store.get('anilistAnimeDetails') as Record<string, AniListDetails> | undefined
      return details?.[String(malId)]?.genres ?? []
    },
    async readSeeds(seeds, { priority }) {
      const read = await provider.getRecommendations(
        seeds.map((s) => s.malId),
        { priority }
      )
      return read
        .filter((seed) => typeof seed.idMal === 'number')
        .map(
          (seed): SeedRead => ({
            seedMalId: seed.idMal as number,
            franchise: anilistFranchiseOf(seed.edges),
            candidates: candidates(seed.recommendations)
          })
        )
    },
    async readAiring({ priority }) {
      return candidates(await provider.getAiringPool({ priority }))
    }
  }
}
