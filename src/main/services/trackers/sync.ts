// The generic tracker sync service (#691, epic #688): the offline queue, its
// drain, the sync timer, the error policy, parking and the rate cache, for one
// tracker. There is one instance per tracker whose provider has landed, each
// with its own keys (`trackers/keys.ts`) and its own closure state, so a
// failure on one tracker never blocks another. `docs/trackers.md` § The sync
// service describes it; Shikimori's instance is built by
// `services/shikimori-sync`, which adds the Shikimori-only extras.

import { createListenerSet } from '../../lib/listener-set'
import {
  consolidateQueue,
  dropFromParked,
  intendedFields,
  isConsumedEntry,
  recordServerError,
  recordServerErrorInParked,
  type ConsolidatedWorkItem,
  type ParkedQueues,
  type QueuedTrackerUpdate,
  type QueueVia
} from '../../lib/shikimori-queue'
import { keepQueuedRows } from '../../lib/shikimori-rate-cache'
import { STATUS_ORDER, type RateValues } from '../../lib/shikimori-rate'
import type { StorageService } from '../../store/types'
import { TRACKER_ERROR_POLICY } from '../../trackers/errors'
import type { TrackerStoreKeys } from '../../trackers/keys'
import {
  TRACKER_LABELS,
  type TrackerCallOptions,
  type TrackerEntry,
  type TrackerListOptions,
  type TrackerRateEntry,
  type TrackerRateField,
  type TrackerSyncProvider,
  type TrackerUnkeyedEntry
} from '../../trackers/types'

const SYNC_TIMER_MS = 60_000
const SYNC_ITEM_DELAY_MS = 250
const RECONCILE_CALL: TrackerCallOptions = { priority: 'reconcile' }

/** The status every tracker's instance reports: Shikimori's `ShikiSyncStatus`. */
export interface TrackerDrainStatus {
  state: 'idle' | 'syncing'
  queueLength: number
  lastSyncAt: number
  lastSyncError: string | null
  /** The stored refresh token was rejected; the user must sign in again. */
  sessionExpired: boolean
}

/**
 * One consumed drain item (#584). `fieldsApplied` hold the entry's value on
 * the server now; `fieldsKeptByServer` kept the server's. `dropped` is an
 * `item`-class error (or a `server` one past its window): nothing applied.
 * `ownerId` is the tracker's numeric user id; `rate` is the provider's own.
 */
export interface TrackerItemSettled<TRate> {
  ownerId: number
  malId: number
  consumedQueuedAts: number[]
  outcome: 'applied' | 'created' | 'partial' | 'server-won' | 'dropped'
  rate: TRate | null
  fieldsApplied: SyncRateField[]
  fieldsKeptByServer: SyncRateField[]
  after: QueuedTrackerUpdate['after']
  provenance?: Partial<Record<SyncRateField, SyncProvenance>>
  /** The item's `via` (#692), when its entries carry one. */
  via?: QueueVia
  error?: string
  /**
   * The provider's `readbackFields` the server returned different from what
   * was sent (#765), with `error` naming them. None is in `fieldsApplied`; the
   * outcome can still be `applied` when none was intended.
   */
  adjustedByServer?: ServerAdjustment[]
}

/** One field the server rewrote after a write (#765): the value sent and the one returned. */
export interface ServerAdjustment {
  field: SyncRateField
  sent: number | string
  got: number | string
}

/** `fetchAndCacheRates`'s options: `keepQueued`, and what the list read takes (#708). */
export interface TrackerFetchOptions extends Pick<
  TrackerListOptions,
  'status' | 'priority' | 'onUnkeyed'
> {
  keepQueued?: boolean
}

export interface TrackerRatesResult<TRow> {
  entries: TRow[]
  /** MAL ids whose cached entry was kept for a queued edit (`keepQueued`). */
  waitingMalIds: number[]
}

/** What joined list reads share (#767); everything after the read stays per caller. */
interface SharedListRead<TSession, TNative> {
  session: TSession
  listed: TrackerRateEntry<TNative>[]
  /** The rows `onUnkeyed` reported, or null when the provider never called it. */
  unkeyed: TrackerUnkeyedEntry[] | null
}

export interface TrackerSyncServiceDeps extends TrackerDetailsDeps {
  store: StorageService
  broadcast: (channel: string, ...args: unknown[]) => void
  syncStatusChannel: string
  offlineQueueChangedChannel: string
  rateUpdatedChannel: string
  ratesRefreshedChannel: string
  /** While offline (#567) the drain returns before touching the network. */
  isOffline?: () => boolean
  /**
   * `lifecycle.generation(trackerId)`, read at call time; a list read joins
   * only one from the same generation (#767).
   */
  generation?: () => number
  /**
   * Called once per entry written into this instance's rate cache, after the
   * `store.set` and before the `rateUpdatedChannel` broadcast. Shikimori's
   * wrapper invalidates its calendar here.
   */
  onRateUpdated?: (trackerId: TrackerId, malId: number) => void
  /**
   * Called when `refreshRates` wrote a result, after the cache write and before
   * the `ratesRefreshedChannel` broadcast; never for a null result.
   */
  onRatesRefreshed?: (trackerId: TrackerId) => void
  /** Called on each "Needs setup" transition, after the flag changed. */
  onNeedsSetupChanged?: (trackerId: TrackerId) => void
}

export interface TrackerSyncService<TRate, TRow> extends TrackerSyncReads<TRate, TRow> {
  readonly trackerId: TrackerId
  /** This tracker's store keys: #692's fan-out reads its user, queue and parked queues. */
  readonly keys: TrackerStoreKeys
  getQueueLength(): number
  getSyncStatus(): TrackerDrainStatus
  broadcastSyncStatus(): void
  startSyncTimer(): void
  stopSyncTimer(): void
  adjustSyncTimer(): void
  /**
   * One drain run. Returns at once while a run is in flight, while offline,
   * while "Needs setup" is set, or (deferred) while `withQueueLock` holds.
   */
  syncQueue(): Promise<void>
  /** Waits for a drain in flight, then drains once (#584). Never rejects. */
  drainNow(): Promise<void>
  /**
   * Runs `fn` with no drain in flight: waits for one already running, and keeps
   * any new drain from starting until `fn` settles (#584's Forget).
   */
  withQueueLock<T>(fn: () => T | Promise<T>): Promise<T>
  /** Every consumed work item's outcome (#584). Multi-listener; returns an unsubscribe. */
  onItemSettled(listener: (e: TrackerItemSettled<TRate>) => void): () => void
  /**
   * Fetches the signed-in user's list (#592). Without `status` it replaces the
   * rate cache; with `keepQueued`, every MAL id with a live queue entry at the
   * moment of that write keeps its cached entry. Null when the account changed
   * while the list was in flight (#588).
   */
  fetchAndCacheRates(opts?: TrackerFetchOptions): Promise<TrackerRatesResult<TRow> | null>
  /** `fetchAndCacheRates` plus `onRatesRefreshed` and the `ratesRefreshedChannel` broadcast. */
  refreshRates(
    opts: { keepQueued: boolean } & Pick<TrackerListOptions, 'priority' | 'onUnkeyed'>
  ): Promise<TrackerRatesResult<TRow> | null>
  /**
   * Lays `values` over the cached row for `malId`: the cache `store.set`, then
   * `onRateUpdated`, then the `rateUpdatedChannel` broadcast. `remoteId`, when
   * given, becomes the row's id (a settled rate); an enqueue patch leaves it
   * out. Writes nothing, and calls neither, when `ownerId` isn't the signed-in
   * user (#588) or no row matches. Returns the written row. The caller sends
   * the queue broadcast.
   */
  patchCachedRate(
    ownerId: number,
    malId: number,
    values: RateValues,
    remoteId?: number
  ): TRow | null
  /**
   * Drops the cached row for `malId` (#708's "remove", after the tracker
   * deleted the entry): the cache `store.set`, then the `ratesRefreshedChannel`
   * broadcast with the rows left. False, with no write, when `ownerId` isn't
   * the signed-in user or no row matches.
   */
  removeCachedRate(ownerId: number, malId: number): boolean
  /** The cached row for `malId` as the codec reads it, or null. */
  cachedRate(malId: number): { remoteId: number | null; values: RateValues } | null
  /** False when the provider says the title isn't on this tracker (#692). */
  hasTitle(malId: number): boolean
  /**
   * #692's enqueue: appends `entry` to the live queue, then patches the
   * signed-in user's cached row with `entry.after` (`patchCachedRate`: the
   * cache `store.set`, `onRateUpdated`, `rateUpdatedChannel`), then broadcasts
   * `offlineQueueChangedChannel`, all in one synchronous step. No row, no patch.
   */
  enqueue(entry: QueuedTrackerUpdate): void
  /** `offlineQueueChangedChannel` with the live queue's length. */
  broadcastQueueChanged(): void
  /** The tracker's "Needs setup": a `config`-class error was seen; no drain runs while set. */
  needsSetup(): boolean
  /** Clears "Needs setup" (a client-config change, a successful Test) and kicks one drain. */
  clearNeedsSetup(): void
}

const RATE_FIELDS: readonly TrackerRateField[] = ['episodes', 'status', 'score', 'rewatches']

type RateFieldValues = QueuedTrackerUpdate['after']

// An entry queued before `rewatches` was recorded has none: it means 0.
function beforeOf(item: Pick<ConsolidatedWorkItem, 'before'>, f: SyncRateField): number | string {
  return f === 'rewatches' ? (item.before.rewatches ?? 0) : item.before[f]
}

/**
 * What a drifted item sends (#584 §3). A scoped entry writes `after[f]` only
 * where the server still has `before[f]`; `resolvedFields` always take
 * `after`; everything else keeps the server's value. An unscoped (user) entry
 * keeps today's whole-rate policy, with its `resolvedFields` forced.
 */
export function driftPayload(
  item: Pick<ConsolidatedWorkItem, 'before' | 'after' | 'fields' | 'resolvedFields'>,
  current: RateFieldValues
): RateFieldValues {
  const resolved = new Set(item.resolvedFields ?? [])
  if (!item.fields && shouldApplyOnDrift(current, item.after)) return { ...item.after }
  const out = { ...current }
  for (const f of RATE_FIELDS) {
    const scopedOk = !!item.fields?.includes(f) && current[f] === beforeOf(item, f)
    if (resolved.has(f) || scopedOk) (out as Record<string, unknown>)[f] = item.after[f]
  }
  return out
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function shouldApplyOnDrift(
  current: Pick<RateValues, 'episodes' | 'status'>,
  after: Pick<RateValues, 'episodes' | 'status' | 'score'>
): boolean {
  if (after.episodes <= current.episodes) return false
  const currentRank = STATUS_ORDER[current.status]
  const afterRank = STATUS_ORDER[after.status]
  if (currentRank > afterRank) return false
  // Same rank but different value (watching ↔ rewatching) is a user-meaningful
  // side-grade, not pure episode progress — treat as drift and let the server win.
  if (currentRank === afterRank && current.status !== after.status) return false
  return true
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createTrackerSyncService<TSession extends { userId: number }, TNative, TRate, TRow>(
  provider: TrackerSyncProvider<TSession, TNative, TRate, TRow>,
  keys: TrackerStoreKeys,
  deps: TrackerSyncServiceDeps
): TrackerSyncService<TRate, TRow> {
  const { store, broadcast } = deps
  const trackerId = provider.id
  const label = TRACKER_LABELS[trackerId]
  const log = `[${trackerId} sync]`
  const codec = provider.rateCache
  const readback = provider.readbackFields ?? []

  let syncInProgress = false
  let syncTimer: NodeJS.Timeout | null = null
  let lastSyncAt = 0
  let lastSyncError: string | null = null
  let needsSetupFlag = false
  const listReads = new Map<string, Promise<SharedListRead<TSession, TNative>>>()

  function getQueueLength(): number {
    return (store.get(keys.updateQueue) as QueuedTrackerUpdate[]).length
  }

  function getSyncStatus(): TrackerDrainStatus {
    return {
      state: syncInProgress ? 'syncing' : 'idle',
      queueLength: getQueueLength(),
      lastSyncAt,
      lastSyncError,
      // Read from the store, not from closure state like every field above it:
      // expiry has to survive a restart. The reported case is an app *starting*
      // with two-month-dead credentials and showing "connected" (#244).
      // `Boolean(...)` because the test storage fake returns `undefined` for an
      // unset key rather than applying STORE_DEFAULTS.
      sessionExpired: Boolean(store.get(keys.sessionExpired))
    }
  }

  function broadcastSyncStatus(): void {
    broadcast(deps.syncStatusChannel, getSyncStatus())
  }

  function startSyncTimer(): void {
    if (syncTimer) return
    syncTimer = setInterval(() => {
      void syncQueue()
    }, SYNC_TIMER_MS)
  }

  function stopSyncTimer(): void {
    if (!syncTimer) return
    clearInterval(syncTimer)
    syncTimer = null
  }

  function adjustSyncTimer(): void {
    if (getQueueLength() > 0) startSyncTimer()
    else stopSyncTimer()
  }

  function currentUserId(): number | undefined {
    return (store.get(keys.user) as { id: number } | null)?.id
  }

  function setNeedsSetup(): void {
    if (needsSetupFlag) return
    needsSetupFlag = true
    deps.onNeedsSetupChanged?.(trackerId)
  }

  function clearNeedsSetup(): void {
    if (!needsSetupFlag) return
    needsSetupFlag = false
    deps.onNeedsSetupChanged?.(trackerId)
    void syncQueue()
  }

  // The drain's owner may have logged out or been switched away mid-item: its
  // entries are then parked, or gone after Discard, and never in the live queue
  // (#588). A missing bucket stays missing. Entries match on `(malId,
  // queuedAt, via)` (#692 § 4): items of two `via` values can share a `queuedAt`.
  function dropConsumedEntries(
    ownerId: number,
    malId: number,
    consumedQueuedAts: number[],
    via: QueueVia | undefined
  ): void {
    let queue = store.get(keys.updateQueue) as QueuedTrackerUpdate[]
    if (currentUserId() === ownerId) {
      const consumed = new Set(consumedQueuedAts)
      queue = queue.filter((q) => !isConsumedEntry(q, malId, consumed, via))
      store.set(keys.updateQueue, queue)
    } else {
      const parked = (store.get(keys.parkedQueues) as ParkedQueues | undefined) ?? {}
      const next = dropFromParked(parked, String(ownerId), malId, consumedQueuedAts, via)
      if (next !== parked) store.set(keys.parkedQueues, next)
    }
    broadcast(deps.offlineQueueChangedChannel, { length: queue.length })
  }

  // Routed like dropConsumedEntries, so a stamp never lands in the next owner's
  // queue. Returns whether the item's 5xx window has expired.
  function recordConsumedServerError(
    ownerId: number,
    malId: number,
    consumedQueuedAts: number[],
    via: QueueVia | undefined
  ): boolean {
    const now = Date.now()
    if (currentUserId() === ownerId) {
      const queue = store.get(keys.updateQueue) as QueuedTrackerUpdate[]
      const result = recordServerError(queue, malId, consumedQueuedAts, now, via)
      if (result.entries !== queue) store.set(keys.updateQueue, result.entries)
      return result.expired
    }
    const parked = (store.get(keys.parkedQueues) as ParkedQueues | undefined) ?? {}
    const result = recordServerErrorInParked(
      parked,
      String(ownerId),
      malId,
      consumedQueuedAts,
      now,
      via
    )
    if (result.parked !== parked) store.set(keys.parkedQueues, result.parked)
    return result.expired
  }

  // An item in flight across a switch lands on the old account; the cache is
  // the new one's by then (#588).
  function patchCachedRate(
    ownerId: number,
    malId: number,
    values: RateValues,
    remoteId?: number
  ): TRow | null {
    if (currentUserId() !== ownerId) return null
    const cached = store.get(keys.userRates) as TRow[]
    const idx = codec.indexOf(cached, malId)
    if (idx === -1) return null
    cached[idx] = codec.patch(cached[idx], values, remoteId)
    store.set(keys.userRates, cached)
    deps.onRateUpdated?.(trackerId, malId)
    broadcast(deps.rateUpdatedChannel, cached[idx])
    return cached[idx]
  }

  function reconcileCacheFromRate(ownerId: number, malId: number, rate: TrackerEntry<TRate>): void {
    patchCachedRate(ownerId, malId, rate.values, rate.remoteId ?? undefined)
  }

  function removeCachedRate(ownerId: number, malId: number): boolean {
    if (currentUserId() !== ownerId) return false
    const cached = (store.get(keys.userRates) as TRow[] | undefined) ?? []
    const idx = codec.indexOf(cached, malId)
    if (idx === -1) return false
    const rows = cached.filter((_, i) => i !== idx)
    store.set(keys.userRates, rows)
    broadcast(deps.ratesRefreshedChannel, rows)
    return true
  }

  function cachedRate(malId: number): { remoteId: number | null; values: RateValues } | null {
    const cached = (store.get(keys.userRates) as TRow[] | undefined) ?? []
    const idx = codec.indexOf(cached, malId)
    return idx === -1 ? null : codec.read(cached[idx])
  }

  function broadcastQueueChanged(): void {
    broadcast(deps.offlineQueueChangedChannel, { length: getQueueLength() })
  }

  function enqueue(entry: QueuedTrackerUpdate): void {
    const queue = store.get(keys.updateQueue) as QueuedTrackerUpdate[]
    queue.push(entry)
    store.set(keys.updateQueue, queue)
    const ownerId = currentUserId()
    if (ownerId !== undefined) patchCachedRate(ownerId, entry.malId, entry.after)
    broadcast(deps.offlineQueueChangedChannel, { length: queue.length })
  }

  const settled = createListenerSet<[TrackerItemSettled<TRate>]>(`${trackerId}-item-settled`)
  // The drain in flight, and Forget's queue lock (#584).
  let inFlight: Promise<void> | null = null
  let queueLock: Promise<void> | null = null
  let drainAfterLock = false

  function syncQueue(): Promise<void> {
    // "Needs setup": every run would fail the same way, so none starts (#702).
    if (syncInProgress || needsSetupFlag || deps.isOffline?.()) return Promise.resolve()
    if (queueLock) {
      drainAfterLock = true
      return Promise.resolve()
    }
    const run = drainOnce()
    inFlight = run
    void run
      .catch(() => {})
      .finally(() => {
        if (inFlight === run) inFlight = null
      })
    return run
  }

  async function drainNow(): Promise<void> {
    try {
      while (queueLock) await queueLock
      await inFlight?.catch(() => {})
      await syncQueue()
      // Another caller's drain started meanwhile: it covers every entry queued so far.
      await inFlight?.catch(() => {})
    } catch (err) {
      console.warn(`${log} drainNow failed:`, err)
    }
  }

  async function withQueueLock<T>(fn: () => T | Promise<T>): Promise<T> {
    while (queueLock) await queueLock
    let release!: () => void
    queueLock = new Promise<void>((resolve) => (release = resolve))
    try {
      await inFlight?.catch(() => {})
      return await fn()
    } finally {
      queueLock = null
      release()
      if (drainAfterLock) {
        drainAfterLock = false
        void syncQueue()
      }
    }
  }

  async function drainOnce(): Promise<void> {
    if (syncInProgress || deps.isOffline?.()) return
    const queue = store.get(keys.updateQueue) as QueuedTrackerUpdate[]
    if (queue.length === 0) {
      stopSyncTimer()
      return
    }
    // A blob's presence: the drain never reads the vault itself.
    const creds = store.get(keys.credentials)
    const user = store.get(keys.user) as { id: number } | null
    if (!creds || !user) return
    const ownerId = user.id

    syncInProgress = true
    broadcastSyncStatus()

    // One session for the whole run (#588): every data call below carries it,
    // so an item in flight across a switch stays on the old account.
    let session: TSession
    try {
      session = await provider.auth()
    } catch (err) {
      syncInProgress = false
      // The previous account's refresh failed after a switch: not this
      // session's error, and its timer is not this drain's to stop.
      if (currentUserId() !== ownerId) {
        broadcastSyncStatus()
        void syncQueue()
        return
      }
      const errorClass = provider.classifyError(err)
      if (errorClass !== 'network') {
        lastSyncError = messageOf(err)
        console.warn(`${log} auth refresh failed:`, err)
      }
      // The queue is kept: the token step never touches it.
      if (errorClass === 'config') setNeedsSetup()
      // A refresh that cleared the credentials leaves every later tick
      // returning at the `!creds` guard above without ever reaching
      // `adjustSyncTimer()` — a timer that can only spin. The queue is kept: it
      // replays once the user signs in again (#244).
      if (provider.isSessionGone(err)) stopSyncTimer()
      broadcastSyncStatus()
      return
    }
    // A session for another account is an owner change, as above.
    if (session.userId !== ownerId) {
      syncInProgress = false
      broadcastSyncStatus()
      if (currentUserId() !== ownerId) void syncQueue()
      return
    }

    const work = consolidateQueue(queue)
    let aborted = false
    let ownerChanged = false
    let hadServerError = false
    // The first server rewrite's message (#765): it outlives the drain's clear.
    let readbackError: string | null = null

    // The `readbackFields` among `checked` that `got` doesn't hold as sent.
    const readBack = (
      sent: RateFieldValues,
      got: RateFieldValues,
      checked: readonly SyncRateField[]
    ): ServerAdjustment[] =>
      checked
        .filter((f) => got[f] !== sent[f])
        .map((f) => ({ field: f, sent: sent[f], got: got[f] }))
    const reportAdjusted = (malId: number, adjusted: ServerAdjustment[]): string | undefined => {
      if (adjusted.length === 0) return undefined
      const moved = adjusted.map((a) => `${a.field} from ${a.sent} to ${a.got}`).join(' and ')
      const message = `${label} changed ${moved} after the write`
      console.warn(`${log} the server rewrote item`, malId, 'after the write:', adjusted)
      if (currentUserId() === ownerId) lastSyncError = message
      readbackError ??= message
      return message
    }

    for (const item of work) {
      // A logout or account switch since the drain started: the rest of this
      // work list is someone else's now, and this session is the old owner's.
      if (currentUserId() !== ownerId) {
        ownerChanged = true
        break
      }
      const intended = intendedFields(item)
      const settle = (
        outcome: TrackerItemSettled<TRate>['outcome'],
        rate: TRate | null,
        sent: RateFieldValues | null,
        error?: string,
        adjusted: ServerAdjustment[] = []
      ): void => {
        const moved = new Set(adjusted.map((a) => a.field))
        const applied = sent
          ? intended.filter((f) => sent[f] === item.after[f] && !moved.has(f))
          : []
        settled.emit({
          ownerId,
          malId: item.malId,
          consumedQueuedAts: [...item.consumedQueuedAts],
          outcome,
          rate,
          fieldsApplied: applied,
          fieldsKeptByServer: sent ? intended.filter((f) => !applied.includes(f)) : [],
          after: { ...item.after },
          ...(item.origin ? { provenance: { ...item.origin.provenance } } : {}),
          ...(item.via ? { via: item.via } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(adjusted.length > 0 ? { adjustedByServer: adjusted } : {})
        })
      }
      // A reconcile winner (#708) runs at the limiter's `reconcile` class, below
      // the user's own requests; every other item's calls are unchanged.
      const callOpts: [TrackerCallOptions] | [] = item.via === 'reconcile' ? [RECONCILE_CALL] : []
      try {
        const current = await provider.getEntry(
          session,
          { malId: item.malId, remoteId: item.rateId },
          ...callOpts
        )

        if (!current) {
          const created = await provider.upsertEntry(
            session,
            { malId: item.malId, remoteId: null },
            item.after,
            intended,
            ...callOpts
          )
          reconcileCacheFromRate(ownerId, item.malId, created)
          dropConsumedEntries(ownerId, item.malId, item.consumedQueuedAts, item.via)
          // Only what the create sent: the intended fields, and with a status
          // the readback fields it carries.
          const adjusted = readBack(
            item.after,
            created.values,
            readback.filter((f) => intended.includes(f) || intended.includes('status'))
          )
          settle(
            'created',
            created.native,
            item.after,
            reportAdjusted(item.malId, adjusted),
            adjusted
          )
        } else {
          const now = current.values
          // `rewatches` is part of the drift check (#584): a rewatches-only drift is drift.
          const driftMatches = RATE_FIELDS.every((f) => now[f] === beforeOf(item, f))
          const sent = driftMatches ? item.after : driftPayload(item, now)
          const changedFields = RATE_FIELDS.filter((f) => sent[f] !== now[f])
          let rate = current
          // A `via` item (#692) with nothing to change makes no call; every
          // other item keeps 6.x's PATCH on a drift match.
          if (changedFields.length > 0 || (driftMatches && !item.via)) {
            rate = await provider.upsertEntry(
              session,
              { malId: item.malId, remoteId: current.remoteId },
              sent,
              changedFields,
              ...callOpts
            )
          }
          reconcileCacheFromRate(ownerId, item.malId, rate)
          dropConsumedEntries(ownerId, item.malId, item.consumedQueuedAts, item.via)
          // The entry the write returned, not only what was sent (#765): a
          // field the server moved is its own, reported, and still consumed
          // (a retry would get the same rewrite).
          const adjusted = readBack(sent, rate.values, readback)
          const moved = new Set(adjusted.map((a) => a.field))
          const applied = intended.filter((f) => sent[f] === item.after[f] && !moved.has(f))
          settle(
            applied.length === intended.length
              ? 'applied'
              : applied.length === 0
                ? 'server-won'
                : 'partial',
            rate.native,
            sent,
            reportAdjusted(item.malId, adjusted),
            adjusted
          )
        }
      } catch (err) {
        // The class decides, by T0's table (`TRACKER_ERROR_POLICY`).
        const errorClass = provider.classifyError(err)
        const policy = TRACKER_ERROR_POLICY[errorClass]
        // After a switch mid-item the error is the previous account's, so it
        // must not reach the session that signed in meanwhile.
        const ownerCurrent = currentUserId() === ownerId
        if (policy.drain === 'abort') {
          aborted = true
          if (errorClass === 'auth') {
            if (ownerCurrent) lastSyncError = messageOf(err)
            console.warn(`${log} auth error, stopping drain:`, err)
          } else if (errorClass === 'rate-limit') {
            if (ownerCurrent) lastSyncError = `${label} rate limit — will retry`
            console.warn(`${log} rate limited, stopping drain:`, err)
          } else if (errorClass === 'config') {
            if (ownerCurrent) lastSyncError = messageOf(err)
            console.warn(`${log} needs setup, stopping drain:`, err)
          }
          // The client config is the app's, not the account's: set whoever owns the item.
          if (policy.needsSetup) setNeedsSetup()
          break
        }
        // Often specific to one item, so the drain moves on instead of stopping.
        if (policy.entry === 'drop-after-24h') {
          if (recordConsumedServerError(ownerId, item.malId, item.consumedQueuedAts, item.via)) {
            console.warn(
              `${log} dropping item`,
              item.malId,
              'after 24 h of server errors:',
              messageOf(err)
            )
            dropConsumedEntries(ownerId, item.malId, item.consumedQueuedAts, item.via)
            settle('dropped', null, null, messageOf(err))
          } else {
            hadServerError = true
            if (ownerCurrent) lastSyncError = `${label} server error — will retry`
            console.warn(
              `${log} server error, keeping item`,
              item.malId,
              (err as { status?: unknown }).status
            )
          }
        } else if (policy.entry === 'drop') {
          console.warn(`${log} dropping item`, item.malId, err)
          dropConsumedEntries(ownerId, item.malId, item.consumedQueuedAts, item.via)
          settle('dropped', null, null, messageOf(err))
        }
      }

      if (work.indexOf(item) < work.length - 1) await sleep(SYNC_ITEM_DELAY_MS)
    }

    // The owner may have changed while the last item was awaiting the network.
    if (currentUserId() !== ownerId) ownerChanged = true
    syncInProgress = false
    // An owner change is not a sync result, so it leaves the last one standing.
    // A kept 5xx item is not synced, so it keeps its retry message. A server
    // rewrite (#765) is synced, consumed, and still the drain's error.
    if (!aborted && !ownerChanged && !hadServerError) {
      lastSyncAt = Date.now()
      lastSyncError = readbackError
    }
    adjustSyncTimer()
    broadcastSyncStatus()
    // A restore that landed while this drain was mid-loop kicked a drain that
    // returned at `syncInProgress`; without this it would wait for the timer.
    if (ownerChanged) void syncQueue()
  }

  // The session and the list read, shared by concurrent callers of one
  // generation, account, status and request class (#767): the `buildOnce`
  // shape (`trackers/recommendations.ts`). A settled read, resolved or
  // rejected, is never reused.
  function sharedList(opts: TrackerFetchOptions): Promise<SharedListRead<TSession, TNative>> {
    const key = [
      deps.generation?.() ?? '-',
      currentUserId() ?? '-',
      opts.status ?? '*',
      opts.priority ?? 'interactive'
    ].join('|')
    const running = listReads.get(key)
    if (running) return running
    const read = (async (): Promise<SharedListRead<TSession, TNative>> => {
      // `auth()` throws `Not logged in to <tracker>` when no user is stored.
      const session = await provider.auth()
      let unkeyed: TrackerUnkeyedEntry[] | null = null
      const listed = await provider.listEntries(session, {
        status: opts.status,
        ...(opts.priority ? { priority: opts.priority } : {}),
        onUnkeyed: (rows) => (unkeyed = rows)
      })
      return { session, listed, unkeyed }
    })().finally(() => {
      if (listReads.get(key) === read) listReads.delete(key)
    })
    listReads.set(key, read)
    return read
  }

  async function fetchAndCacheRates(
    opts: TrackerFetchOptions = {}
  ): Promise<TrackerRatesResult<TRow> | null> {
    const { session, listed, unkeyed } = await sharedList(opts)
    // Only when the provider reported: AniList always does, even with `[]`.
    if (unkeyed) opts.onUnkeyed?.(unkeyed)
    if (currentUserId() !== session.userId) return null
    let entries = codec.fromEntries(listed)
    let waitingMalIds: number[] = []
    if (!opts.status) {
      // Read now, at the write, not before the request: an edit queued while
      // the list was in flight is kept as well.
      if (opts.keepQueued) {
        const queue = store.get(keys.updateQueue) as QueuedTrackerUpdate[]
        const queued = new Set(queue.map((q) => q.malId))
        const cached = (store.get(keys.userRates) as TRow[] | undefined) ?? []
        entries = keepQueuedRows(entries, cached, queued, codec.malIdOf)
        waitingMalIds = [...queued]
      }
      store.set(keys.userRates, entries)
    }
    return { entries, waitingMalIds }
  }

  async function refreshRates(
    opts: { keepQueued: boolean } & Pick<TrackerListOptions, 'priority' | 'onUnkeyed'>
  ): Promise<TrackerRatesResult<TRow> | null> {
    const result = await fetchAndCacheRates(opts)
    if (!result) return null
    deps.onRatesRefreshed?.(trackerId)
    broadcast(deps.ratesRefreshedChannel, result.entries)
    return result
  }

  function broadcastDetails(malId: number, details: TrackerDetails): void {
    if (!deps.detailsUpdatedChannel) return
    broadcast(deps.detailsUpdatedChannel, {
      trackerId,
      malId,
      details
    } satisfies TrackerDetailsUpdatedEvent)
  }

  function requestDetails(malId: number): void {
    if (deps.isOffline?.()) return
    deps.prefetchDetails?.(malId)
  }

  async function fetchEntry(
    malId: number,
    opts?: TrackerCallOptions
  ): Promise<TrackerEntry<TRate> | null> {
    const session = await provider.auth()
    const ref = { malId, remoteId: cachedRate(malId)?.remoteId ?? null }
    return opts ? provider.getEntry(session, ref, opts) : provider.getEntry(session, ref)
  }

  // `patchCachedRate`'s guards and emit order, with the server-sourced codec patch (#752).
  function patchCachedRateFromRead(
    ownerId: number,
    malId: number,
    entry: TrackerEntry<TRate>
  ): TRow | null {
    if (currentUserId() !== ownerId) return null
    const cached = store.get(keys.userRates) as TRow[]
    const idx = codec.indexOf(cached, malId)
    if (idx === -1) return null
    cached[idx] = codec.patchFromRead(cached[idx], entry)
    store.set(keys.userRates, cached)
    deps.onRateUpdated?.(trackerId, malId)
    broadcast(deps.rateUpdatedChannel, cached[idx])
    return cached[idx]
  }

  return {
    trackerId,
    keys,
    getQueueLength,
    getSyncStatus,
    broadcastSyncStatus,
    startSyncTimer,
    stopSyncTimer,
    adjustSyncTimer,
    syncQueue,
    drainNow,
    withQueueLock,
    onItemSettled: (listener) => settled.add(listener),
    fetchAndCacheRates,
    refreshRates,
    patchCachedRate,
    patchCachedRateFromRead,
    removeCachedRate,
    cachedRate,
    rateCache: codec,
    fetchEntry,
    isQueueableError: (err) =>
      provider.classifyError(err) === 'network' || provider.isSessionGone(err),
    hasTitle: (malId) => provider.hasTitle?.(malId) ?? true,
    enqueue,
    broadcastQueueChanged,
    needsSetup: () => needsSetupFlag,
    clearNeedsSetup,
    cachedDetails: (malId) => provider.cachedDetails?.(malId) ?? null,
    detailsStale: (malId) => provider.detailsStale?.(malId) ?? false,
    broadcastDetails,
    requestDetails
  }
}

/** The reads the `tracker:*` handlers (#694) make through an instance. */
export interface TrackerSyncReads<TRate, TRow> extends TrackerDetailsCache {
  /** The codec's reads. */
  readonly rateCache: Pick<
    import('../../trackers/types').TrackerRateCacheCodec<unknown, TRow>,
    'malIdOf' | 'read' | 'entryOf'
  >
  /**
   * The signed-in user's live entry for `malId` (get-rate): one `auth()`, then
   * `getEntry` with that session. Null when the user has none. `opts` goes to
   * `getEntry` as given: the reconcile review's remove check (#866) sends it.
   */
  fetchEntry(malId: number, opts?: TrackerCallOptions): Promise<TrackerEntry<TRate> | null>
  /**
   * A live `fetchEntry` answer written into the cached row for `malId` (#752):
   * `patchCachedRate`'s owner guard, no-row no-op and `store.set` →
   * `onRateUpdated` → `rateUpdatedChannel` sequence, with the codec's
   * server-sourced `patchFromRead`, so the row carries the server's update
   * time. Queues nothing and stamps no rate clock. Returns the written row.
   */
  patchCachedRateFromRead(ownerId: number, malId: number, entry: TrackerEntry<TRate>): TRow | null
  /**
   * A failure a queued write would survive: a `network`-class error, or the
   * session is gone (`isSessionGone`). Get-rate answers from the cache on one;
   * for Shikimori this is its rate funnels' `isQueueableRateError`.
   */
  isQueueableError(err: unknown): boolean
}

/** The details deps (#706), declared here so the deps above keep their lines. */
export interface TrackerDetailsDeps {
  /**
   * `tracker:details-updated`: `broadcastDetails` sends every details-cache
   * write on it. AniList's and MyAnimeList's constructions pass it; Shikimori's
   * doesn't, since its details stay on `shikimori:anime-details-updated`.
   */
  detailsUpdatedChannel?: string
  /**
   * Kicks this tracker's details prefetch for a `tracker:get-details` miss:
   * AniList's batched list prefetch (#703), MyAnimeList's on-demand fetch
   * (#702). Absent, a miss stays a miss.
   */
  prefetchDetails?: (malId: number) => void
}

/** An instance's details cache (#706): `tracker:get-details` and #702's / #703's writers. */
export interface TrackerDetailsCache {
  /**
   * The provider's `cachedDetails`: its own details cache entry for `malId`,
   * normalized, or null. Never the network. AniList and MyAnimeList only:
   * Shikimori's details stay on `shikimori:get-anime-details`.
   */
  cachedDetails(malId: number): TrackerDetails | null
  /**
   * The provider's `detailsStale` (#744): its cache entry should be fetched
   * again (AniList's lacks the `averageScore` key, #772), so
   * `tracker:get-details` kicks `requestDetails` beside the stale answer.
   * False on a miss, and for a provider without one.
   */
  detailsStale(malId: number): boolean
  /**
   * The emit after a details-cache write: `{ trackerId, malId, details }` on
   * `detailsUpdatedChannel`. Each provider writes its cache in its own shape,
   * then calls this with the normalized entry (#702's and #703's writers).
   */
  broadcastDetails(malId: number, details: TrackerDetails): void
  /** A details-cache miss: kicks `prefetchDetails`, except while offline. */
  requestDetails(malId: number): void
}
