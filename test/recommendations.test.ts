import { describe, it, expect } from 'vitest'
import {
  buildTasteProfile,
  filterOutRated,
  rankRecommendations,
  rateSentiment,
  splitAiringRow,
  type RecommendationCandidate,
  type TasteRate
} from '../src/main/recommendations'
import { seedsOf, tasteRatesOf } from '../src/main/trackers/recommendations'
import {
  anilistCandidateOf,
  createAniListRecommendationSource
} from '../src/main/trackers/anilist/recommendations'
import { malAiringCandidateOf } from '../src/main/trackers/mal/recommendations'
import {
  createAniListProvider,
  type AniListListEntry,
  type AniListRecommendationMedia,
  type AniListUser
} from '../src/main/trackers/anilist/provider'
import {
  malRateCache,
  type MalListRow,
  type MalRankedNode
} from '../src/main/trackers/mal/provider'
import { ALICE, anilistFixture } from './helpers/anilist-server'
import { malFixture } from './helpers/fake-mal'
import { InMemoryStorage } from './helpers/in-memory-storage'

function candidate(over: Partial<RecommendationCandidate>): RecommendationCandidate {
  return {
    malId: 1,
    title: 'Candidate',
    posterUrl: 'http://img/poster.jpg',
    kind: 'tv',
    communityScore: 7,
    genres: [],
    seeds: [],
    ...over
  }
}

describe('rateSentiment', () => {
  it('does not penalize a dropped-but-unscored title (a drop is not a genre dislike)', () => {
    // The key behavior: dropping without scoring is neutral — the user may have
    // bailed for quality/pacing reasons unrelated to the genre.
    expect(rateSentiment({ malId: 1, status: 'dropped', score: 0, genres: [] })).toBe(0)
  })

  it('uses the explicit score regardless of status (dropped-low negative, dropped-high positive)', () => {
    // If the user *scored* a dropped title, that score is an honest signal.
    expect(rateSentiment({ malId: 1, status: 'dropped', score: 3, genres: [] })).toBeLessThan(0)
    expect(rateSentiment({ malId: 1, status: 'dropped', score: 8, genres: [] })).toBeGreaterThan(0)
  })

  it('centers scored titles on 6 (7+ positive, <=5 negative)', () => {
    expect(rateSentiment({ malId: 1, status: 'completed', score: 9, genres: [] })).toBeGreaterThan(
      0
    )
    expect(rateSentiment({ malId: 1, status: 'completed', score: 3, genres: [] })).toBeLessThan(0)
  })

  it('gives watched-but-unscored a mild positive and planned a neutral', () => {
    expect(rateSentiment({ malId: 1, status: 'watching', score: 0, genres: [] })).toBeGreaterThan(0)
    expect(rateSentiment({ malId: 1, status: 'planned', score: 0, genres: [] })).toBe(0)
  })
})

describe('buildTasteProfile', () => {
  it('weights liked genres positive, scored-low genres negative, and dropped-unscored neutral', () => {
    const rates: TasteRate[] = [
      { malId: 10, status: 'completed', score: 9, genres: ['Drama'] }, // liked → +
      { malId: 11, status: 'completed', score: 3, genres: ['Ecchi'] }, // disliked → -
      { malId: 12, status: 'dropped', score: 0, genres: ['Mecha'] } // dropped, no score → neutral
    ]
    const taste = buildTasteProfile(rates)
    expect(taste.genreWeights.get('Drama')!).toBeGreaterThan(0)
    expect(taste.genreWeights.get('Ecchi')!).toBeLessThan(0)
    // A merely-dropped genre is NOT dragged negative — that's the whole point.
    expect(taste.genreWeights.get('Mecha') ?? 0).toBe(0)
    expect(taste.ratedMalIds.has(10)).toBe(true)
    expect(taste.ratedMalIds.has(12)).toBe(true)
    expect(taste.topGenres).toContain('Drama')
    expect(taste.topGenres).not.toContain('Ecchi')
    expect(taste.topGenres).not.toContain('Mecha')
  })
})

describe('filterOutRated', () => {
  // Regression for the "completed title still recommended" report (#193): the
  // cached feed outlives rate changes, so serving it must re-exclude anything
  // the user has since rated/completed. A stale feed that still lists a now-
  // completed title (its id absent from the build-time exclusion because the
  // cache predates the completion) must be scrubbed on read.
  it('drops entries whose id is now on the user list, even from a stale feed', () => {
    const staleFeed = [
      { malId: 39535, title: 'Mushoku Tensei: Isekai Ittara Honki Dasu' },
      { malId: 200, title: 'Something New' }
    ]
    // The user has since completed Mushoku Tensei (39535).
    const ratedNow = new Set([39535])
    const result = filterOutRated(staleFeed, ratedNow)
    expect(result.map((r) => r.malId)).toEqual([200])
  })

  it('returns the feed unchanged when nothing overlaps', () => {
    const feed = [{ malId: 1 }, { malId: 2 }]
    expect(filterOutRated(feed, new Set([99]))).toEqual(feed)
  })
})

describe('rankRecommendations', () => {
  const taste = buildTasteProfile([
    { malId: 10, status: 'completed', score: 9, genres: ['Drama'] }, // liked → +
    { malId: 11, status: 'completed', score: 3, genres: ['Ecchi'] }, // scored low → -
    { malId: 12, status: 'dropped', score: 0, genres: ['Mecha'] } // dropped, unscored → 0
  ])

  it('penalizes scored-low genres but not merely-dropped ones (behavior difference)', () => {
    // All three candidates are otherwise identical (same community score, no
    // seeds), so only genre affinity differs. Order must be Drama (liked) >
    // Mecha (dropped-unscored, neutral) > Ecchi (scored-low). The Mecha-above-
    // Ecchi gap is the point: a drop alone must NOT push a genre down — that
    // only happens when the user actually scored the title low.
    const dramaPick = candidate({ malId: 100, title: 'Drama Pick', genres: ['Drama'] })
    const ecchiPick = candidate({ malId: 101, title: 'Ecchi Pick', genres: ['Ecchi'] })
    const mechaPick = candidate({ malId: 102, title: 'Mecha Pick', genres: ['Mecha'] })
    const ranked = rankRecommendations([ecchiPick, mechaPick, dramaPick], taste)
    expect(ranked.map((r) => r.malId)).toEqual([100, 102, 101])
  })

  it('excludes titles already on the user list', () => {
    const onList = candidate({ malId: 10, genres: ['Drama'] })
    const fresh = candidate({ malId: 200, genres: ['Drama'] })
    const ranked = rankRecommendations([onList, fresh], taste)
    expect(ranked.map((r) => r.malId)).toEqual([200])
  })

  it('breaks ties between equally-relevant candidates by community score', () => {
    const lower = candidate({ malId: 300, genres: ['Drama'], communityScore: 6 })
    const higher = candidate({ malId: 301, genres: ['Drama'], communityScore: 9 })
    const ranked = rankRecommendations([lower, higher], taste)
    expect(ranked.map((r) => r.malId)).toEqual([301, 300])
  })

  it('attaches a "Because you liked X" reason from the strongest seed', () => {
    const pick = candidate({
      malId: 400,
      genres: ['Drama'],
      seeds: [
        { title: 'Clannad', score: 8 },
        { title: 'Anohana', score: 10 }
      ]
    })
    const ranked = rankRecommendations([pick], taste)
    expect(ranked[0].reason).toBe('Because you liked «Anohana»')
  })

  it('honors the result limit', () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      candidate({ malId: 1000 + i, genres: ['Drama'] })
    )
    expect(rankRecommendations(many, taste, 10)).toHaveLength(10)
  })
})

describe('splitAiringRow (#206)', () => {
  const taste = buildTasteProfile([
    { malId: 10, status: 'completed', score: 9, genres: ['Drama'] }, // liked → +
    { malId: 11, status: 'completed', score: 3, genres: ['Ecchi'] } // scored low → -
  ])

  it('puts an airing candidate with positive genre affinity in the row', () => {
    const ranked = rankRecommendations(
      [candidate({ malId: 100, genres: ['Drama'], airing: true })],
      taste,
      Infinity
    )
    const { airingRow, mainFeed } = splitAiringRow(ranked, 10, 40)
    expect(airingRow.map((r) => r.malId)).toEqual([100])
    expect(mainFeed).toEqual([])
  })

  it('gates zero-affinity (no genre data) and negative-affinity airing candidates into the main feed', () => {
    // Zero is the score for BOTH "no genre data" and "no overlap" — neither is
    // personalized, so `> 0` (not `>= 0`) is the row predicate. The gated-out
    // entries still compete for the main feed like any other candidate.
    const ranked = rankRecommendations(
      [
        candidate({ malId: 100, genres: [], airing: true }),
        candidate({ malId: 101, genres: ['Ecchi'], airing: true })
      ],
      taste,
      Infinity
    )
    const { airingRow, mainFeed } = splitAiringRow(ranked, 10, 40)
    expect(airingRow).toEqual([])
    expect(mainFeed.map((r) => r.malId).sort()).toEqual([100, 101])
  })

  it('places a seeded+airing candidate only in the airing row (no duplicate)', () => {
    const ranked = rankRecommendations(
      [
        candidate({
          malId: 100,
          genres: ['Drama'],
          seeds: [{ title: 'Seed', score: 9 }],
          airing: true
        })
      ],
      taste,
      Infinity
    )
    const { airingRow, mainFeed } = splitAiringRow(ranked, 10, 40)
    expect(airingRow.map((r) => r.malId)).toEqual([100])
    expect(mainFeed).toEqual([])
  })

  it('keeps airing entries when the mixed ranking exceeds the main-feed cap (behavior difference)', () => {
    // 45 seeded candidates outscore the seedless airing one, so under the old
    // "rank straight to RECS_RESULT_LIMIT=40 then partition" order the airing
    // entry would be truncated before the partition ever saw it. Ranking with
    // an explicit Infinity and partitioning first must preserve it.
    const seeded = Array.from({ length: 45 }, (_, i) =>
      candidate({ malId: 1000 + i, genres: ['Drama'], seeds: [{ title: 'Seed', score: 9 }] })
    )
    const airing = candidate({ malId: 100, genres: ['Drama'], airing: true })
    const ranked = rankRecommendations([...seeded, airing], taste, Infinity)
    const { airingRow, mainFeed } = splitAiringRow(ranked, 10, 40)
    expect(airingRow.map((r) => r.malId)).toEqual([100])
    expect(mainFeed).toHaveLength(40)
    expect(mainFeed.map((r) => r.malId)).not.toContain(100)
  })

  it('overflows the row cap into the main feed', () => {
    const airing = Array.from({ length: 4 }, (_, i) =>
      candidate({ malId: 100 + i, genres: ['Drama'], airing: true })
    )
    const ranked = rankRecommendations(airing, taste, Infinity)
    const { airingRow, mainFeed } = splitAiringRow(ranked, 3, 40)
    expect(airingRow).toHaveLength(3)
    expect(mainFeed).toHaveLength(1)
  })
})

// For You from AniList and MyAnimeList (#711): the same scorer, fed the
// sources' normalized inputs, built from T7's and T6's fixtures.
describe('AniList and MyAnimeList inputs (#711)', () => {
  const anilistRows = () =>
    // The status lists only, as the list read keeps them (custom lists repeat entries).
    anilistFixture<{
      data: {
        MediaListCollection: { lists: { isCustomList: boolean; entries: AniListListEntry[] }[] }
      }
    }>('media-list-collection-1')
      .data.MediaListCollection.lists.filter((l) => !l.isCustomList)
      .flatMap((l) => l.entries.map((entry) => ({ entry, smotretAnime: null })))

  function anilistSource(user: Partial<AniListUser> = {}) {
    const store = new InMemoryStorage({
      anilistUser: { ...ALICE, scoreFormat: 'POINT_100', ...user },
      anilistUserRates: anilistRows(),
      anilistAnimeDetails: {}
    })
    const provider = createAniListProvider({
      store: store as never,
      vault: {} as never,
      client: { request: async () => ({}) as never }
    })
    return createAniListRecommendationSource({ store, provider })
  }

  it('an AniList POINT_100 85 seeds with the score T0 pins for it: 9', () => {
    const rates = anilistSource().rates()
    const taste = tasteRatesOf(rates, () => [])
    expect(taste.find((r) => r.malId === 1)?.score).toBe(9)
    const seed = seedsOf(rates).find((s) => s.malId === 1)
    expect(seed?.score).toBe(9)
    expect(seed?.title).toBe('Demon Slayer')
  })

  it('a REPEATING entry counts as rewatching for seeding', () => {
    const rates = anilistSource().rates()
    expect(rates.find((r) => r.malId === 3)?.values.status).toBe('rewatching')
    // ONE PIECE (REPEATING, 90) seeds beside Demon Slayer (CURRENT, 85): both
    // are app 9, in list order. The COMPLETED 70 follows; unscored ones never seed.
    expect(seedsOf(rates).map((s) => [s.malId, s.score])).toEqual([
      [1, 9],
      [3, 9],
      [2, 7]
    ])
  })

  it('a MAL rewatch (watching + is_rewatching) seeds too, at its own score', () => {
    const page = malFixture<{ data: MalListRow[] }>('animelist-page1.json').data
    const rates = page.map((row) => malRateCache.entryOf({ ...row, smotretAnime: null }))
    expect(rates.find((r) => r.malId === 1535)?.values.status).toBe('rewatching')
    expect(seedsOf(rates).map((s) => s.malId)).toEqual([5114, 1535, 21])
  })

  it('an English-genre taste profile ranks an English-genre AniList candidate up', () => {
    const seed = anilistFixture<{
      data: {
        Page: { media: { recommendations: { nodes: { mediaRecommendation: unknown }[] } }[] }
      }
    }>('recommendations').data.Page.media[0]
    const jjk = anilistCandidateOf(
      seed.recommendations.nodes[0].mediaRecommendation as AniListRecommendationMedia
    )!
    expect(jjk).toMatchObject({
      malId: 31,
      title: 'JUJUTSU KAISEN',
      kind: 'tv',
      communityScore: 8.6,
      genres: ['Action', 'Drama', 'Supernatural'],
      continues: [33]
    })
    const other = { ...jjk, malId: 99, title: 'Other', genres: ['Romance'] }
    const taste = buildTasteProfile([
      { malId: 1, status: 'completed', score: 9, genres: ['Action', 'Supernatural'] }
    ])
    const ranked = rankRecommendations(
      [other, jjk].map((c) => ({ ...c, seeds: [] })),
      taste,
      Infinity
    )
    expect(ranked.map((r) => r.malId)).toEqual([31, 99])
    expect(ranked[0].genreScore).toBeGreaterThan(0)
  })

  it('MAL airing candidates arrive with English genres and `mean`, and gate into the row', () => {
    const nodes = malFixture<{ data: { node: MalRankedNode }[] }>('ranking-airing.json').data
    const airing = nodes.map((n) => malAiringCandidateOf(n.node)!)
    expect(airing[0]).toMatchObject({
      malId: 52991,
      communityScore: 9.3,
      kind: 'tv',
      genres: ['Adventure', 'Drama', 'Fantasy']
    })
    const taste = buildTasteProfile([
      { malId: 1, status: 'completed', score: 9, genres: ['Drama'] }
    ])
    const ranked = rankRecommendations(
      airing.map((c) => ({ ...c, seeds: [], airing: true })),
      taste,
      Infinity
    )
    const { airingRow } = splitAiringRow(ranked, 10, 40)
    expect(airingRow.map((r) => r.malId)).toEqual([52991])
  })
})

// For You's reason names a seed (#859): the sentence stays for an older screen,
// and the seed's names let the screen say it in the chosen language.
describe('names', () => {
  it('a seed’s names reach the ranked entry with the candidate’s', () => {
    const names = { ru: 'Семя', romaji: 'Tane' }
    const [r] = rankRecommendations(
      [candidate({ names: { en: 'Candidate EN' }, seeds: [{ title: 'Семя', names, score: 9 }] })],
      buildTasteProfile([])
    )
    expect(r).toMatchObject({
      names: { en: 'Candidate EN' },
      reason: 'Because you liked «Семя»',
      reasonSeed: { title: 'Семя', names }
    })
  })

  it('no seed: no `reasonSeed`', () => {
    const [r] = rankRecommendations([candidate({})], buildTasteProfile([]))
    expect(r).not.toHaveProperty('reasonSeed')
  })
})
