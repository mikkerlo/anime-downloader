// Forget a library with pending changes (owner decision 8, #584 §4), through
// S7c (#581)'s forget-hook contract. Forget forgets everything that makes
// sense after the warning: the library's unwritten changes, its pushes to the
// owner's tracker, and the unpushed review-screen choices for conflicts it was
// part of. It never touches the drive, and running it again is a no-op.
//
// Every owner is `(provider, userId)` (#715): the pending store lists both
// file forms, each owner reverts through its own tracker, and the library's
// party leaves every conflicts file.

import { FIELD_TABLE } from '../../lib/sync-state/field-table'
import type { SyncBaseStore } from '../../lib/sync-state/bases'
import { merge3 } from '../../lib/sync-merge/merge3'
import { dropLibraryParty } from '../../lib/sync-merge/conflicts'
import {
  keptByLaterVia,
  provenanceNames,
  revertAndRebase,
  stripProvenanceSlots,
  type ParkedQueues,
  type QueuedShikimoriUpdate
} from '../../lib/shikimori-queue'
import type { RateValues } from '../../lib/shikimori-rate'
import type { StorageService } from '../../store/types'
import type { AttachedLibraryService, ForgetHook } from '../attached-library'
import type { TrackerSyncService } from '../trackers/sync'
import type { ConflictStore } from './conflicts'
import type { PendingField, PendingOwner, PendingStore } from './pending'

export interface ForgetHookDeps {
  store: StorageService
  locked<T>(fn: () => Promise<T>): Promise<T>
  /**
   * Every tracker's queues are stripped, each under its own lock (#692 § 6).
   * With its cache read and patch, a stripped live mirror entry's fields go
   * back in its cache too (#716 § 5). A tracker whose live queue or parked
   * buckets Forget wrote broadcasts its queue change once, after its cache
   * reverts (#761).
   */
  trackers: (Pick<
    TrackerSyncService<unknown, unknown>,
    'trackerId' | 'keys' | 'withQueueLock' | 'broadcastQueueChanged'
  > &
    Partial<Pick<TrackerSyncService<unknown, unknown>, 'cachedRate' | 'patchCachedRate'>>)[]
  bases: SyncBaseStore
  pending: PendingStore
  conflicts: ConflictStore
  attached: Pick<AttachedLibraryService, 'get'>
  /** Reverts an owner's dropped fields through that owner's tracker (#715). */
  revertFields(
    owner: PendingOwner,
    dropped: { malId: number; field: SyncRateField; p: PendingField }[],
    opts?: { keep?: ReadonlySet<string> }
  ): Promise<void>
  /**
   * This PC's projection of `scope` through the library owner's tracker, with
   * its pending overlay while this PC is signed in as that owner (#715).
   */
  projectLibrary(libraryId: string, scope: string[]): Promise<SyncDoc>
  now?: () => number
}

const isResolution = (p: SyncProvenance): boolean => 'resolution' in p

export function createForgetHook(deps: ForgetHookDeps): ForgetHook {
  const { store } = deps
  const now = deps.now ?? Date.now

  async function pendingCount(libraryId: string): Promise<SharedLibraryPendingCount> {
    let libraryChanges = 0
    let resolutions = 0
    const resolutionMalFields = new Set<string>()
    for (const owner of await deps.pending.owners()) {
      const rates = await deps.pending.load(owner)
      for (const [malId, fields] of Object.entries(rates)) {
        for (const [f, p] of Object.entries(fields ?? {})) {
          if (!p || !provenanceNames(p.provenance, libraryId)) continue
          if (isResolution(p.provenance)) {
            resolutions++
            resolutionMalFields.add(`${malId}:${f}`)
          } else libraryChanges++
        }
      }
    }
    // The in-scope fields where this PC differs from the library base.
    const base = await deps.bases.read(`library-${libraryId}`)
    const lib = deps.attached.get(libraryId)
    if (base && lib) {
      const scope = lib.titles.map((t) => String(t.animeId))
      const local = await deps.projectLibrary(libraryId, scope)
      const diff = merge3(base.doc, local, base.doc, FIELD_TABLE, { now: now(), scope }).changesB
      for (const p of diff) {
        const m = /^titles\.([^.]+)\.rate\.(\w+)$/.exec(p)
        const malId = m ? base.doc.titles[m[1]]?.rate?.malId : undefined
        if (m && malId !== undefined && resolutionMalFields.has(`${malId}:${m[2]}`)) continue
        libraryChanges++
      }
    }
    // The library's party in every conflicts file (#715).
    const party = `library:${libraryId}`
    for (const { records } of await deps.conflicts.readAll()) {
      libraryChanges += records.filter((r) => party in r.parties).length
    }
    return { libraryChanges, resolutions }
  }

  // One tracker's live queue and parked buckets: stripped of the library's
  // fields, and every later `via` survivor rebased past what was stripped
  // (#692 § 6-7: owner-leg strips are passed for the rebase only). A stripped
  // live `via: 'mirror'` entry (#716's merge mirror) had patched the cache
  // when queued, so the helper's revert puts its fields back there, one patch
  // per row with the current row's other fields; parked buckets get no cache
  // write. Returns the live fields a later `via` survivor carries, for the
  // owner revert, and whether the live queue or a parked bucket was written,
  // for the queue broadcast (#761).
  function stripTracker(
    t: ForgetHookDeps['trackers'][number],
    libraryId: string
  ): { keep: Set<string>; changed: boolean } {
    const { keys } = t
    const live = store.get<QueuedShikimoriUpdate[] | undefined>(keys.updateQueue) ?? []
    const slots = stripProvenanceSlots(live, libraryId)
    const userId = store.get<{ id?: number } | null | undefined>(keys.user)?.id
    const canPatch = !!t.cachedRate && !!t.patchCachedRate && userId !== undefined
    const { queue: nextLive, reverts } = revertAndRebase(
      slots,
      canPatch
        ? {
            cache: (malId) =>
              (t.cachedRate!(malId)?.values as unknown as Record<SyncRateField, number | string>) ??
              null,
            revertCache: (s) => s.entry.via === 'mirror'
          }
        : {}
    )
    const liveChanged = JSON.stringify(nextLive) !== JSON.stringify(live)
    if (liveChanged) store.set(keys.updateQueue, nextLive)
    for (const [malId, fields] of reverts) {
      const cached = t.cachedRate!(malId)
      if (cached) t.patchCachedRate!(userId!, malId, { ...cached.values, ...fields } as RateValues)
    }
    const parked = store.get<ParkedQueues | undefined>(keys.parkedQueues) ?? {}
    const nextParked: ParkedQueues = {}
    for (const [owner, bucket] of Object.entries(parked)) {
      const entries = revertAndRebase(stripProvenanceSlots(bucket.entries, libraryId)).queue
      if (entries.length > 0) nextParked[owner] = { ...bucket, entries }
    }
    const parkedChanged = JSON.stringify(nextParked) !== JSON.stringify(parked)
    if (parkedChanged) store.set(keys.parkedQueues, nextParked)
    return { keep: keptByLaterVia(slots), changed: liveChanged || parkedChanged }
  }

  async function onForgotten(libraryId: string): Promise<void> {
    await deps.locked(async () => {
      for (const t of deps.trackers) {
        await t.withQueueLock(async () => {
          const { keep, changed } = stripTracker(t, libraryId)
          try {
            // Each tracker's own owners' pending fields revert through it (#715).
            await revertOwners(t.trackerId, libraryId, keep)
          } finally {
            // After every cache revert: the rate update before the queue change (#761).
            if (changed) t.broadcastQueueChanged()
          }
        })
      }
      await deps.bases.remove(`library-${libraryId}`)
      for (const { provider, records } of await deps.conflicts.readAll()) {
        const next = dropLibraryParty(records, libraryId)
        if (next.length !== records.length || JSON.stringify(next) !== JSON.stringify(records)) {
          await deps.conflicts.write(provider, next)
        }
      }
    })
  }

  async function revertOwners(
    tracker: TrackerId,
    libraryId: string,
    keep: ReadonlySet<string>
  ): Promise<void> {
    for (const owner of await deps.pending.owners()) {
      if (owner.provider !== tracker) continue
      const rates = await deps.pending.load(owner)
      const dropped: { malId: number; field: SyncRateField; p: PendingField }[] = []
      for (const [malId, fields] of Object.entries(rates)) {
        for (const [f, p] of Object.entries(fields ?? {}) as [SyncRateField, PendingField][]) {
          if (!provenanceNames(p.provenance, libraryId)) continue
          dropped.push({ malId: Number(malId), field: f, p })
          delete fields![f]
        }
      }
      if (dropped.length === 0) continue
      await deps.pending.save(owner, rates)
      await deps.revertFields(owner, dropped, { keep })
    }
  }

  return { pendingCount, onForgotten }
}
