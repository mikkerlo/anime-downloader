// The connect-time reconcile's diff engine (#708, epic #688): two trackers'
// projections in, a categorized diff out, and the page-enqueue recompute of a
// held decision. Pure: the service (`services/trackers/reconcile.ts`) reads
// the projections, the id map and the list, and writes through the queues.
// `docs/trackers.md` § The reconcile review has the rules.
//
// - "Is this a difference?" is T8b's one rule (`trackers/rate-diff.ts`): score
//   rounding and a score at the AniList user's scale step are no difference,
//   and `rewatches` is compared as-is (the adapters already deliver it in the
//   app's count-at-start semantics), so no rewatch shift is applied here.
// - A title on one side only lands in "only on" that side when the other side
//   can hold it, in "can't be matched" when a successful id-map lookup said it
//   can't, and in "pending lookup" while the lookup hasn't succeeded: a failed
//   lookup never reads as "can't be matched".

import { rateDiff } from '../trackers/rate-diff'
import type { AnilistScoreFormat } from '../trackers/scores'
import { RATE_FIELDS } from './shikimori-queue'
import type { RateValues } from './shikimori-rate'

export type ReconcileCategory =
  | 'differs'
  | 'only-primary'
  | 'only-other'
  | 'unmatched'
  | 'pending-lookup'

/**
 * Whether the side that lacks a title can hold it: `mapped` (it can),
 * `unmapped` (a successful lookup omitted it), or `pending` (not looked up
 * yet, or the last lookup failed with `error`).
 */
export type ReconcileMapping =
  | { state: 'mapped' }
  | { state: 'unmapped' }
  | { state: 'pending'; error: string | null }

export interface ReconcileDiffInput {
  primary: TrackerId
  /** The tracker under review: the one just connected, or the mirror switched back on. */
  other: TrackerId
  /** The AniList user's, read only when one side is AniList. */
  scoreFormat: AnilistScoreFormat
  /** Every MAL id either side projects. */
  malIds: Iterable<number>
  primaryValues(malId: number): RateValues | null
  otherValues(malId: number): RateValues | null
  /** For a title on one side only: whether `missingOn` can hold it. Absent, every title can. */
  mapping?(malId: number, missingOn: TrackerId): ReconcileMapping
}

export interface ReconcileDiffRow {
  malId: number
  category: ReconcileCategory
  primary: RateValues | null
  other: RateValues | null
  /** `differs`: the fields that differ. Empty for every other category. */
  fields: SyncRateField[]
  /** `unmatched`: the tracker that can't hold the title. */
  missingOn?: TrackerId
  /** `pending-lookup`: the last lookup's failure, null when none ran yet. */
  error?: string | null
}

/** The rows, in MAL id order. Equal pairs and titles neither side has are left out. */
export function reconcileDiff(input: ReconcileDiffInput): ReconcileDiffRow[] {
  const rows: ReconcileDiffRow[] = []
  const ids = [...new Set(input.malIds)].sort((a, b) => a - b)
  for (const malId of ids) {
    const primary = input.primaryValues(malId)
    const other = input.otherValues(malId)
    if (primary && other) {
      const fields = rateDiff(
        { trackerId: input.primary, values: primary },
        { trackerId: input.other, values: other },
        input.scoreFormat
      )
      if (fields.length > 0) rows.push({ malId, category: 'differs', primary, other, fields })
      continue
    }
    if (!primary && !other) continue
    const missingOn = primary ? input.other : input.primary
    const mapping = input.mapping?.(malId, missingOn) ?? { state: 'mapped' }
    const base = { malId, primary, other, fields: [] as SyncRateField[] }
    if (mapping.state === 'unmapped') rows.push({ ...base, category: 'unmatched', missingOn })
    else if (mapping.state === 'pending')
      rows.push({ ...base, category: 'pending-lookup', error: mapping.error })
    else rows.push({ ...base, category: primary ? 'only-primary' : 'only-other' })
  }
  return rows
}

/**
 * A held decision: the choice and what the sheet showed for it. `fields` are
 * the fields it decided (a `differs` row's differing fields); `values` are the
 * winner's values as shown, so `values[f]` is the value decided on per field.
 * An add or a remove decides the whole row.
 */
export interface ReconcileDecision {
  malId: number
  choice: TrackerReconcileChoice
  fields: readonly SyncRateField[]
  values: RateValues
  /**
   * A `differs` choice's losing side as shown (#758 review): a later edit
   * there returns the row rather than being rolled back. Null for an add or
   * a remove, which already bail when the target has an entry.
   */
  loser: RateValues | null
}

/** Which tracker a choice writes: the reviewed one, or the primary. */
export function targetSide(choice: TrackerReconcileChoice): 'primary' | 'other' {
  return choice === 'other' || choice === 'add-to-primary' ? 'primary' : 'other'
}

/** What a decision still writes when its page is queued. */
export interface ReconcileWrite {
  target: 'primary' | 'other'
  /** The winner's projected values now; only `fields` are written. */
  values: RateValues
  fields: SyncRateField[]
}

export interface Recomputed {
  write: ReconcileWrite | null
  /** A remove that still holds: the reviewed tracker's entry is deleted. */
  remove: boolean
  /** The row goes back to undecided, shown again with the fresh values. */
  returned: boolean
}

function sameValues(a: RateValues, b: RateValues): boolean {
  return RATE_FIELDS.every((f) => a[f] === b[f])
}

/**
 * The page-enqueue recompute (#708 § 3), on both projections read again now.
 *
 * - A field whose winner value no longer equals the decided value, or whose
 *   loser value no longer equals the one shown, is dropped, and the row
 *   returns to undecided: the newer edit is never rolled back.
 * - A field whose pair no longer differs is dropped; the decision's other
 *   fields are still written.
 * - An add (and a remove) is all or nothing: if the target now has an entry
 *   (the primary, for a remove), or the winner's entry changed, the row
 *   returns to undecided.
 */
export function recomputeDecision(
  d: ReconcileDecision,
  now: {
    primaryId: TrackerId
    otherId: TrackerId
    primary: RateValues | null
    other: RateValues | null
    scoreFormat: AnilistScoreFormat
  }
): Recomputed {
  const none: Recomputed = { write: null, remove: false, returned: true }
  const { primary, other } = now
  if (d.choice === 'add-to-other' || d.choice === 'add-to-primary') {
    const winner = d.choice === 'add-to-other' ? primary : other
    const target = d.choice === 'add-to-other' ? other : primary
    if (target || !winner || !sameValues(winner, d.values)) return none
    return {
      write: { target: targetSide(d.choice), values: winner, fields: [...RATE_FIELDS] },
      remove: false,
      returned: false
    }
  }
  if (d.choice === 'remove') {
    if (primary || !other || !sameValues(other, d.values)) return none
    return { write: null, remove: true, returned: false }
  }
  const winner = d.choice === 'primary' ? primary : other
  const loser = d.choice === 'primary' ? other : primary
  if (!primary || !other || !winner || !loser) return none
  const differing = rateDiff(
    { trackerId: now.primaryId, values: primary },
    { trackerId: now.otherId, values: other },
    now.scoreFormat
  )
  let returned = false
  const fields: SyncRateField[] = []
  for (const f of RATE_FIELDS) {
    if (!d.fields.includes(f)) continue
    // Either side moved since it was shown: a newer edit, never rolled back.
    if (winner[f] !== d.values[f] || (d.loser !== null && loser[f] !== d.loser[f])) {
      returned = true
      continue
    }
    if (differing.includes(f)) fields.push(f)
  }
  return {
    write: fields.length > 0 ? { target: targetSide(d.choice), values: winner, fields } : null,
    remove: false,
    returned
  }
}
