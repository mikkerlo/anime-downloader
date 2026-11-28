// The reconcile review's diff engine (#708): categories from synthetic
// projections, T8b's score rules (rounding and the lossy-scale read-back are no
// difference), rewatch counts compared as-is, the id-map states, and the
// page-enqueue recompute of a held decision.
import { describe, it, expect } from 'vitest'
import {
  reconcileDiff,
  recomputeDecision,
  targetSide,
  type ReconcileDecision,
  type ReconcileDiffInput,
  type ReconcileMapping
} from '../../src/main/lib/tracker-reconcile-diff'
import {
  ANILIST_SCORE_FORMATS,
  appScoreFromAnilistRaw,
  type AnilistScoreFormat
} from '../../src/main/trackers/scores'
import type { RateValues } from '../../src/main/lib/shikimori-rate'

const rv = (over: Partial<RateValues> = {}): RateValues => ({
  episodes: 5,
  status: 'watching',
  score: 8,
  rewatches: 0,
  ...over
})

function diffOf(
  primary: Record<number, RateValues>,
  other: Record<number, RateValues>,
  opts: Partial<ReconcileDiffInput> = {}
) {
  return reconcileDiff({
    primary: 'shikimori',
    other: 'anilist',
    scoreFormat: 'POINT_100',
    malIds: [...Object.keys(primary), ...Object.keys(other)].map(Number),
    primaryValues: (m) => primary[m] ?? null,
    otherValues: (m) => other[m] ?? null,
    ...opts
  })
}

describe('categories', () => {
  it('differs (with its fields), only on the primary, only on the other; an equal pair is left out', () => {
    const rows = diffOf(
      { 1: rv(), 2: rv({ status: 'completed' }), 4: rv() },
      { 1: rv({ episodes: 3 }), 3: rv({ status: 'dropped' }), 4: rv() }
    )
    expect(rows.map((r) => [r.malId, r.category, r.fields])).toEqual([
      [1, 'differs', ['episodes']],
      [2, 'only-primary', []],
      [3, 'only-other', []]
    ])
    expect(rows[0]).toMatchObject({ primary: rv(), other: rv({ episodes: 3 }) })
  })

  it('rows come out in MAL id order, once each, whatever order the ids came in', () => {
    const rows = reconcileDiff({
      primary: 'shikimori',
      other: 'mal',
      scoreFormat: 'POINT_10',
      malIds: [9, 2, 9, 5, 2],
      primaryValues: (m) => (m === 5 ? null : rv()),
      otherValues: (m) => (m === 9 ? rv({ score: 3 }) : m === 5 ? rv() : null)
    })
    expect(rows.map((r) => [r.malId, r.category])).toEqual([
      [2, 'only-primary'],
      [5, 'only-other'],
      [9, 'differs']
    ])
  })

  it('a title neither side has is no row', () => {
    expect(diffOf({}, {}, { malIds: [7] })).toEqual([])
  })

  it('a title whose winner is queued reads equal in both projections, so it is no difference', () => {
    // The other side's cache says 3; its queue lays the winner's 5 over it.
    const cache = rv({ episodes: 3 })
    const queuedAfter = { episodes: 5 }
    const projected = { ...cache, ...queuedAfter }
    expect(diffOf({ 1: rv() }, { 1: cache })).toHaveLength(1)
    expect(diffOf({ 1: rv() }, { 1: projected })).toEqual([])
  })
})

describe('scores: rounding under the AniList scoreFormat is no difference (#705 helper)', () => {
  // A raw AniList score that reads as the primary's app score on that scale.
  const ROUNDING: Record<AnilistScoreFormat, { primary: number; raw: number }> = {
    POINT_100: { primary: 8, raw: 84 },
    POINT_10_DECIMAL: { primary: 8, raw: 82 },
    POINT_10: { primary: 8, raw: 80 },
    POINT_5: { primary: 8, raw: 80 },
    POINT_3: { primary: 9, raw: 85 }
  }

  it.each(ANILIST_SCORE_FORMATS)('%s: a rounding-only pair is no diff; a real change is', (f) => {
    const { primary, raw } = ROUNDING[f]
    const other = appScoreFromAnilistRaw(raw)
    expect(
      diffOf({ 1: rv({ score: primary }) }, { 1: rv({ score: other }) }, { scoreFormat: f })
    ).toEqual([])
    const changed = diffOf(
      { 1: rv({ score: primary }) },
      { 1: rv({ score: appScoreFromAnilistRaw(35) }) },
      { scoreFormat: f }
    )
    expect(changed.map((r) => r.fields)).toEqual([['score']])
  })
})

describe('scores: the lossy-scale read-back is no difference (POINT_5, POINT_3)', () => {
  // The app's 7 is stored at the scale's step: 80 on POINT_5 (8), 85 on POINT_3 (9).
  const STEP: Record<'POINT_5' | 'POINT_3', { atStep: number; oneAway: number }> = {
    POINT_5: { atStep: 8, oneAway: 6 },
    POINT_3: { atStep: 9, oneAway: 6 }
  }

  it.each(['POINT_5', 'POINT_3'] as const)(
    '%s: a primary 7 against the AniList score 7 takes at the step is no diff',
    (f) => {
      expect(
        diffOf({ 1: rv({ score: 7 }) }, { 1: rv({ score: STEP[f].atStep }) }, { scoreFormat: f })
      ).toEqual([])
    }
  )

  it.each(['POINT_5', 'POINT_3'] as const)('%s: an AniList score one step away is', (f) => {
    const rows = diffOf(
      { 1: rv({ score: 7 }) },
      { 1: rv({ score: STEP[f].oneAway }) },
      { scoreFormat: f }
    )
    expect(rows.map((r) => r.fields)).toEqual([['score']])
  })

  it('in both directions: AniList as the primary against a Shikimori 7', () => {
    const rows = reconcileDiff({
      primary: 'anilist',
      other: 'shikimori',
      scoreFormat: 'POINT_5',
      malIds: [1],
      primaryValues: () => rv({ score: 8 }),
      otherValues: () => rv({ score: 7 })
    })
    expect(rows).toEqual([])
  })
})

describe('rewatch counts are compared as-is (the adapters normalize them)', () => {
  it('a rewatching pair with equal counts is no diff; different counts are', () => {
    const rewatching = (rewatches: number) => rv({ status: 'rewatching', rewatches })
    expect(diffOf({ 1: rewatching(2) }, { 1: rewatching(2) })).toEqual([])
    expect(diffOf({ 1: rewatching(2) }, { 1: rewatching(1) }).map((r) => r.fields)).toEqual([
      ['rewatches']
    ])
  })
})

describe('the id map: matched, can’t be matched, pending lookup', () => {
  const mapping =
    (states: Record<number, ReconcileMapping>) =>
    (malId: number, missingOn: TrackerId): ReconcileMapping =>
      missingOn === 'anilist' ? (states[malId] ?? { state: 'mapped' }) : { state: 'mapped' }

  it('a primary title a successful lookup omitted is "can’t be matched", on AniList', () => {
    const rows = diffOf(
      { 1: rv(), 2: rv() },
      {},
      { mapping: mapping({ 2: { state: 'unmapped' } }) }
    )
    expect(rows.map((r) => [r.malId, r.category, r.missingOn])).toEqual([
      [1, 'only-primary', undefined],
      [2, 'unmatched', 'anilist']
    ])
  })

  it('a primary title whose lookup failed is pending, with its error, not "can’t be matched"', () => {
    const rows = diffOf(
      { 1: rv() },
      {},
      { mapping: mapping({ 1: { state: 'pending', error: 'fetch failed' } }) }
    )
    expect(rows).toEqual([
      expect.objectContaining({ malId: 1, category: 'pending-lookup', error: 'fetch failed' })
    ])
  })

  it('AniList as the primary: a title only on the other side that AniList lacks is matched by the same rule', () => {
    const rows = reconcileDiff({
      primary: 'anilist',
      other: 'mal',
      scoreFormat: 'POINT_10',
      malIds: [3],
      primaryValues: () => null,
      otherValues: () => rv(),
      mapping: mapping({ 3: { state: 'unmapped' } })
    })
    expect(rows.map((r) => [r.category, r.missingOn])).toEqual([['unmatched', 'anilist']])
  })

  it('with no mapping every title is matchable', () => {
    expect(diffOf({}, { 3: rv() }).map((r) => r.category)).toEqual(['only-other'])
  })
})

describe('recomputeDecision: the page-enqueue recompute', () => {
  const now = (primary: RateValues | null, other: RateValues | null) => ({
    primaryId: 'shikimori' as TrackerId,
    otherId: 'anilist' as TrackerId,
    primary,
    other,
    scoreFormat: 'POINT_100' as AnilistScoreFormat
  })
  const decide = (
    choice: TrackerReconcileChoice,
    values: RateValues,
    fields: SyncRateField[] = [],
    loser: RateValues | null = null
  ): ReconcileDecision => ({ malId: 1, choice, fields, values, loser })

  it('targets: primary wins and add-to-other write the reviewed tracker; the rest the primary', () => {
    expect(targetSide('primary')).toBe('other')
    expect(targetSide('add-to-other')).toBe('other')
    expect(targetSide('remove')).toBe('other')
    expect(targetSide('other')).toBe('primary')
    expect(targetSide('add-to-primary')).toBe('primary')
  })

  it('unchanged: the decided fields are written with the winner’s values now', () => {
    const d = decide('primary', rv(), ['episodes'])
    expect(recomputeDecision(d, now(rv(), rv({ episodes: 3 })))).toEqual({
      write: { target: 'other', values: rv(), fields: ['episodes'] },
      remove: false,
      returned: false
    })
  })

  it('the winner moved since the decision: the field is dropped and the row returns to undecided', () => {
    const d = decide('primary', rv({ episodes: 5 }), ['episodes'])
    expect(recomputeDecision(d, now(rv({ episodes: 6 }), rv({ episodes: 3 })))).toEqual({
      write: null,
      remove: false,
      returned: true
    })
  })

  it('the loser moved since it was shown (a newer edit there): the field is dropped and the row returns (#758)', () => {
    // "AniList wins" at 5 over Shikimori's 3; the user then marks 6 on Shikimori.
    const d = decide('other', rv({ episodes: 5 }), ['episodes'], rv({ episodes: 3 }))
    expect(recomputeDecision(d, now(rv({ episodes: 6 }), rv({ episodes: 5 })))).toEqual({
      write: null,
      remove: false,
      returned: true
    })
    // Neither side moved: written.
    expect(recomputeDecision(d, now(rv({ episodes: 3 }), rv({ episodes: 5 }))).write).toEqual({
      target: 'primary',
      values: rv({ episodes: 5 }),
      fields: ['episodes']
    })
  })

  it('a loser change on a field that wasn’t decided doesn’t return the row', () => {
    const d = decide('primary', rv(), ['episodes'], rv({ episodes: 3 }))
    const rc = recomputeDecision(d, now(rv(), rv({ episodes: 3, score: 2 })))
    expect(rc).toMatchObject({ returned: false, write: { fields: ['episodes'] } })
  })

  it('a decided field whose pair no longer differs is dropped; the others are still written', () => {
    const d = decide('other', rv({ episodes: 3, score: 6 }), ['episodes', 'score'])
    const rc = recomputeDecision(d, now(rv({ episodes: 3 }), rv({ episodes: 3, score: 6 })))
    expect(rc).toEqual({
      write: { target: 'primary', values: rv({ episodes: 3, score: 6 }), fields: ['score'] },
      remove: false,
      returned: false
    })
  })

  it('a differs row that lost a side returns to undecided', () => {
    expect(recomputeDecision(decide('primary', rv(), ['episodes']), now(rv(), null)).returned).toBe(
      true
    )
  })

  it('an add writes every field while the target still has nothing and the winner is as decided', () => {
    expect(recomputeDecision(decide('add-to-other', rv()), now(rv(), null))).toEqual({
      write: {
        target: 'other',
        values: rv(),
        fields: ['episodes', 'status', 'score', 'rewatches']
      },
      remove: false,
      returned: false
    })
    expect(recomputeDecision(decide('add-to-primary', rv()), now(null, rv())).write?.target).toBe(
      'primary'
    )
  })

  it('an add returns to undecided once the target has an entry, or the winner changed', () => {
    expect(recomputeDecision(decide('add-to-other', rv()), now(rv(), rv())).returned).toBe(true)
    expect(
      recomputeDecision(decide('add-to-other', rv()), now(rv({ episodes: 6 }), null)).returned
    ).toBe(true)
  })

  it('a remove holds while the primary has nothing and the entry is as decided', () => {
    expect(recomputeDecision(decide('remove', rv()), now(null, rv()))).toEqual({
      write: null,
      remove: true,
      returned: false
    })
    expect(recomputeDecision(decide('remove', rv()), now(rv(), rv())).returned).toBe(true)
    expect(recomputeDecision(decide('remove', rv()), now(null, rv({ score: 2 }))).remove).toBe(
      false
    )
  })
})
