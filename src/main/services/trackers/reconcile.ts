// The connect-time reconcile review (#708, epic #688): the reviewed tracker
// ("other": the one just connected, or the mirror switched back on) against
// the current primary. `docs/trackers.md` § The reconcile review describes it.
//
// - The read phase re-reads the reviewed tracker's list into its cache at the
//   `reconcile` class, then, when one side is AniList, looks up the other
//   side's unseeded titles in the id map in chunks of 50, also at `reconcile`.
//   A failed lookup leaves its titles pending, retried by the next start.
// - The diff is always computed from the two projections (`TrackerFanOut
//   .projection`), so a winner already queued no longer differs, and the
//   review resumes after a restart with nothing stored.
// - Winners go through `applyChange(…, { cause: 'reconcile' })`, field-scoped
//   with `via: 'reconcile'`, in pages of 25 per target: a target's next page
//   is queued only once the previous one settled, and each decision is
//   recomputed against fresh projections when its page is queued.
// - "Remove" is a direct `deleteEntry` on the reviewed tracker, online only,
//   never on Shikimori and never queued; success drops its cached row. The
//   primary's live read goes first (#866): a title it holds is never deleted.

import type { QueuedTrackerUpdate } from '../../lib/shikimori-queue'
import type { RateValues } from '../../lib/shikimori-rate'
import {
  reconcileDiff,
  recomputeDecision,
  targetSide,
  type ReconcileDecision,
  type ReconcileDiffRow,
  type ReconcileMapping
} from '../../lib/tracker-reconcile-diff'
import type { StorageService } from '../../store/types'
import { storedAnilistScoreFormat } from '../../trackers/anilist/provider'
import { TrackerApiError } from '../../trackers/errors'
import { TRACKER_KEYS } from '../../trackers/keys'
import {
  TRACKER_LABELS,
  type TrackerCallOptions,
  type TrackerRef,
  type TrackerUnkeyedEntry
} from '../../trackers/types'
import type { TrackerFanOut } from './fan-out'
import type { TrackerItemSettled, TrackerSyncService } from './sync'

/** Winners queued per page, per target (#708 § 3). */
export const RECONCILE_PAGE_SIZE = 25
/** `idMal_in` titles per lookup (#703 § 4). */
export const RECONCILE_LOOKUP_CHUNK = 50
/**
 * What the drain spends per item: one read and one write. An AniList winner
 * the server rewrites gets a corrective write (#765), so a finished rewatch
 * costs 3, and the ETA undercounts it.
 */
const REQUESTS_PER_ITEM = 2

type Instance = TrackerSyncService<unknown, unknown>

/** The id map of the tracker whose titles need a lookup (AniList's, #703 § 4). */
export interface ReconcileIdMap {
  trackerId: TrackerId
  /** The map's answer: the media id, null for a fresh negative, undefined when unknown. */
  known(malId: number): number | null | undefined
  /** One chunk's `idMal_in` lookup at the `reconcile` class. Rejects with its error. */
  resolve(malIds: readonly number[]): Promise<unknown>
}

export interface TrackerReconcileDeps {
  store: StorageService
  trackers: Pick<
    TrackerFanOut,
    'applyChange' | 'projection' | 'projectionReader' | 'primary' | 'syncServices'
  >
  broadcast: (channel: string, ...args: unknown[]) => void
  /** `tracker:reconcile-progress`, passed in from `index.ts`. */
  progressChannel: string
  isOffline?: () => boolean
  idMap?: ReconcileIdMap
  /** The reviewed tracker's delete at the `reconcile` class, per provider that has one. */
  removers?: Partial<Record<TrackerId, (ref: TrackerRef) => Promise<void>>>
  /** A target's limiter rate in requests per minute: its ETA. Absent, no ETA. */
  rateLimits?: Partial<Record<TrackerId, () => number>>
  pageSize?: number
  log?: Pick<Console, 'warn'>
}

export interface TrackerReconcile {
  /** Reads the reviewed list and returns the review, or resumes the held one. */
  start(trackerId: TrackerId): Promise<TrackerReconcileState>
  /** The held review, null with none. */
  get(trackerId: TrackerId): TrackerReconcileState | null
  /** Holds `decisions` and starts queuing their pages. */
  apply(trackerId: TrackerId, decisions: ReconcileDecision[]): TrackerReconcileState
  /** Drops the held review. Winners already queued stay queued. */
  cancel(trackerId: TrackerId): void
}

interface Runner {
  target: TrackerId
  running: Promise<void> | null
  sent: number
  /** Decisions that will not be sent: a dropped item or a failed remove. */
  failed: number
  total: number
  /** Queued entries not settled yet: `${malId}:${queuedAt}`. */
  outstanding: Set<string>
  wake: (() => void) | null
  /** An add was queued since the target's list was last re-read. */
  added: boolean
  /** An item was dropped: the target's list is re-read once its page settles. */
  dropped: boolean
  /** The live check stopped a remove: the primary's list is re-read once its page settles. */
  stopped: boolean
}

interface Held {
  other: TrackerId
  primary: TrackerId
  owners: { primary: number | undefined; other: number | undefined }
  phase: 'reading' | 'ready'
  reading: Promise<void> | null
  readError: string | null
  unkeyed: TrackerUnkeyedEntry[]
  lookupErrors: Map<number, string>
  /** Held decisions, in the order they were made; a page takes the first. */
  decisions: Map<number, ReconcileDecision>
  /**
   * A page's decisions not queued yet: the page yields between them (#773),
   * and a snapshot in the gap still shows them as decided.
   */
  inPage: Map<number, ReconcileDecision>
  returned: Set<number>
  /**
   * Adds already queued. The drain's create has no cached row to patch, so the
   * target's projection is empty again once it settles; the target's list is
   * re-read after its last page, and until then these rows stay out.
   */
  added: Set<number>
  /**
   * Why a decided row wasn't written: a failed remove, or a dropped item's
   * error. `stopped`: a remove the primary's live check found there (#866).
   */
  rowErrors: Map<
    number,
    { error: string; target: TrackerId; decision?: ReconcileDecision; stopped?: boolean }
  >
  /** The decision behind each queued entry, by MAL id: a drop's row is rebuilt from it. */
  queued: Map<number, ReconcileDecision>
  runners: Map<TrackerId, Runner>
}

/**
 * Both sides of a review read once, for one synchronous `snapshot` or
 * `landed` (#773): never kept across an await, where it would answer from a
 * stale read.
 */
interface ReadScope {
  projection: Record<'primary' | 'other', (malId: number) => RateValues | null>
  /** Every MAL id either side projects. */
  malIds: number[]
  /** The first cached row per MAL id, the primary's before the reviewed tracker's: `display`'s. */
  rows: Map<number, { t: Instance; row: unknown }>
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const keyOf = (malId: number, queuedAt: number): string => `${malId}:${queuedAt}`
const RECONCILE_CALL: TrackerCallOptions = { priority: 'reconcile' }

// MyAnimeList's `getEntry` reads the title itself, so its 404 is a title gone
// from MyAnimeList: not on the list, for the remove's live check (#866).
const titleGone = (primary: TrackerId, err: unknown): boolean =>
  primary === 'mal' && err instanceof TrackerApiError && err.status === 404

export function createTrackerReconcile(deps: TrackerReconcileDeps): TrackerReconcile {
  const { store, trackers } = deps
  const log = deps.log ?? console
  const pageSize = deps.pageSize ?? RECONCILE_PAGE_SIZE
  const isOffline = (): boolean => deps.isOffline?.() ?? false
  const held = new Map<TrackerId, Held>()

  function instance(id: TrackerId): Instance {
    const t = trackers.syncServices().find((s) => s.trackerId === id)
    if (!t) throw new Error(`No ${TRACKER_LABELS[id]} sync service`)
    return t
  }

  const userId = (id: TrackerId): number | undefined =>
    (store.get(TRACKER_KEYS[id].user) as { id: number } | null | undefined)?.id

  const liveQueue = (id: TrackerId): QueuedTrackerUpdate[] =>
    (store.get(TRACKER_KEYS[id].updateQueue) as QueuedTrackerUpdate[] | undefined) ?? []

  const cachedRows = (id: TrackerId): unknown[] =>
    (store.get(TRACKER_KEYS[id].userRates) as unknown[] | undefined) ?? []

  /** Every MAL id the tracker projects: its cached rows and its live queue. */
  function projectedMalIds(id: TrackerId, rows: unknown[] = cachedRows(id)): number[] {
    const t = instance(id)
    const ids = new Set<number>()
    for (const row of rows) {
      const malId = t.rateCache.malIdOf(row)
      if (typeof malId === 'number') ids.add(malId)
    }
    for (const q of liveQueue(id)) ids.add(q.malId)
    return [...ids]
  }

  function readScope(h: Held): ReadScope {
    const rows = new Map<number, { t: Instance; row: unknown }>()
    const malIds: number[] = []
    for (const id of [h.primary, h.other]) {
      const t = instance(id)
      const cached = cachedRows(id)
      for (const row of cached) {
        const malId = t.rateCache.malIdOf(row)
        if (typeof malId === 'number' && !rows.has(malId)) rows.set(malId, { t, row })
      }
      malIds.push(...projectedMalIds(id, cached))
    }
    return {
      projection: {
        primary: trackers.projectionReader(h.primary),
        other: trackers.projectionReader(h.other)
      },
      malIds,
      rows
    }
  }

  function current(h: Held): boolean {
    return held.get(h.other) === h
  }

  // The review stands for one pair and two accounts: a primary change, or a
  // logout or switch on either side, ends it.
  function stillValid(h: Held): boolean {
    return (
      trackers.primary() === h.primary &&
      userId(h.primary) === h.owners.primary &&
      userId(h.other) === h.owners.other
    )
  }

  function drop(id: TrackerId): void {
    const h = held.get(id)
    if (!h) return
    held.delete(id)
    for (const r of h.runners.values()) {
      r.outstanding.clear()
      r.wake?.()
    }
  }

  function validHeld(id: TrackerId): Held | null {
    const h = held.get(id) ?? null
    if (h && !stillValid(h)) {
      drop(id)
      return null
    }
    return h
  }

  function assertReviewable(id: TrackerId): TrackerId {
    if (userId(id) === undefined) throw new Error(`${TRACKER_LABELS[id]} isn't connected`)
    const p = trackers.primary()
    if (p === null) throw new Error('No tracker is the primary')
    if (p === id) throw new Error(`${TRACKER_LABELS[id]} is the primary`)
    return p
  }

  // ---- Progress -------------------------------------------------------------

  const readProgress = new Map<TrackerId, { done: number; total: number }>()

  function emitRead(h: Held): void {
    const p = readProgress.get(h.other) ?? { done: 0, total: 1 }
    deps.broadcast(deps.progressChannel, {
      trackerId: h.other,
      phase: 'read',
      done: p.done,
      total: p.total,
      etaMs: null
    } satisfies TrackerReconcileProgressEvent)
  }

  function etaOf(r: Runner): number | null {
    const limit = deps.rateLimits?.[r.target]?.()
    if (!limit || limit <= 0) return null
    const remaining = Math.max(0, r.total - r.sent - r.failed)
    return Math.round(((remaining * REQUESTS_PER_ITEM) / limit) * 60_000)
  }

  // Nothing for a review main no longer holds (#774): End review and a primary
  // change wake a parked runner, which would report on a closed review. A
  // review a primary or account change ended, but that nothing has dropped
  // yet, reports nothing either.
  function emitApply(h: Held, r: Runner, final = false): void {
    if (!current(h) || !stillValid(h)) return
    deps.broadcast(deps.progressChannel, {
      trackerId: h.other,
      phase: 'apply',
      done: r.sent,
      total: r.total,
      etaMs: etaOf(r),
      target: r.target,
      failed: r.failed,
      queued: r.outstanding.size,
      ...(final ? { final: true as const } : {})
    } satisfies TrackerReconcileProgressEvent)
  }

  /**
   * No page running and nothing queued unsettled: the target's counts stay as
   * they are until a new Apply. A running page includes its `inPage` decisions.
   */
  const settled = (r: Runner): boolean => r.running === null && r.outstanding.size === 0

  /** The target's one `final` event, once it has settled (#774). */
  function finish(h: Held, r: Runner): void {
    if (settled(r)) emitApply(h, r, true)
  }

  // ---- The read phase -------------------------------------------------------

  function needsLookup(h: Held): { map: ReconcileIdMap; malIds: number[] } | null {
    const map = deps.idMap
    if (!map || (map.trackerId !== h.other && map.trackerId !== h.primary)) return null
    const side = map.trackerId === h.other ? h.primary : h.other
    const onMap = new Set(projectedMalIds(map.trackerId))
    const malIds = projectedMalIds(side).filter((m) => !onMap.has(m) && map.known(m) === undefined)
    return { map, malIds }
  }

  async function lookups(h: Held, progress: { done: number; total: number }): Promise<void> {
    const need = needsLookup(h)
    if (!need) return
    const chunks: number[][] = []
    for (let i = 0; i < need.malIds.length; i += RECONCILE_LOOKUP_CHUNK) {
      chunks.push(need.malIds.slice(i, i + RECONCILE_LOOKUP_CHUNK))
    }
    progress.total += chunks.length
    emitRead(h)
    for (const chunk of chunks) {
      try {
        await need.map.resolve(chunk)
        for (const m of chunk) h.lookupErrors.delete(m)
      } catch (err) {
        // Not "can't be matched": the titles stay pending and retryable.
        for (const m of chunk) h.lookupErrors.set(m, messageOf(err))
      }
      progress.done += 1
      emitRead(h)
    }
  }

  async function read(h: Held, opts: { list: boolean }): Promise<void> {
    const progress = { done: 0, total: opts.list ? 1 : 0 }
    readProgress.set(h.other, progress)
    h.phase = 'reading'
    emitRead(h)
    try {
      if (opts.list) {
        h.readError = null
        const result = await instance(h.other).refreshRates({
          keepQueued: true,
          priority: 'reconcile',
          onUnkeyed: (rows) => (h.unkeyed = rows)
        })
        if (!result) throw new Error(`The ${TRACKER_LABELS[h.other]} account changed`)
        progress.done += 1
        emitRead(h)
      }
      await lookups(h, progress)
    } catch (err) {
      h.readError = messageOf(err)
      log.warn(`[reconcile] reading ${TRACKER_LABELS[h.other]} failed:`, err)
    } finally {
      h.phase = 'ready'
      h.reading = null
    }
  }

  function begin(h: Held, opts: { list: boolean }): Promise<void> {
    const run = read(h, opts)
    h.reading = run
    return run
  }

  async function start(id: TrackerId): Promise<TrackerReconcileState> {
    const primary = assertReviewable(id)
    let h = validHeld(id)
    if (h) {
      if (h.reading) await h.reading
      // A resumed review re-reads only what failed: the list, or the lookups.
      else if (h.readError) await begin(h, { list: true })
      else if ((needsLookup(h)?.malIds.length ?? 0) > 0) await begin(h, { list: false })
      // A target whose re-read after a drop failed is re-read now.
      for (const r of h.runners.values()) {
        if (r.dropped && !r.running && (await reread(r.target))) landed(h, r)
        // So is the primary, when its re-read after a stopped remove failed (#866).
        if (r.stopped && !r.running && (await reread(h.primary))) primaryLanded(h, r)
      }
      return snapshot(h)
    }
    h = {
      other: id,
      primary,
      owners: { primary: userId(primary), other: userId(id) },
      phase: 'reading',
      reading: null,
      readError: null,
      unkeyed: [],
      lookupErrors: new Map(),
      decisions: new Map(),
      inPage: new Map(),
      returned: new Set(),
      added: new Set(),
      rowErrors: new Map(),
      queued: new Map(),
      runners: new Map()
    }
    held.set(id, h)
    await begin(h, { list: true })
    return snapshot(h)
  }

  // ---- The diff -------------------------------------------------------------

  function mapping(malId: number, missingOn: TrackerId, h: Held): ReconcileMapping {
    const map = deps.idMap
    if (!map || map.trackerId !== missingOn) return { state: 'mapped' }
    const k = map.known(malId)
    if (typeof k === 'number') return { state: 'mapped' }
    if (k === null) return { state: 'unmapped' }
    return { state: 'pending', error: h.lookupErrors.get(malId) ?? null }
  }

  function diff(h: Held, scope: ReadScope): ReconcileDiffRow[] {
    return reconcileDiff({
      primary: h.primary,
      other: h.other,
      scoreFormat: storedAnilistScoreFormat(store),
      malIds: scope.malIds,
      primaryValues: scope.projection.primary,
      otherValues: scope.projection.other,
      mapping: (m, missingOn) => mapping(m, missingOn, h)
    })
  }

  function display(
    scope: ReadScope,
    malId: number
  ): { title: string; names?: TitleNames; poster: string | null } {
    const found = scope.rows.get(malId)
    if (!found) return { title: `#${malId}`, poster: null }
    const e = found.t.rateCache.entryOf(found.row)
    return {
      title: e.anime.title || e.smotretAnime?.title || `#${malId}`,
      names: e.anime.names,
      poster: e.anime.poster ?? e.smotretAnime?.posterUrlSmall ?? null
    }
  }

  function targetError(target: TrackerId, r: Runner): string | null {
    if (r.total - r.sent - r.failed <= 0) return null
    const t = instance(target)
    const status = t.getSyncStatus()
    if (status.sessionExpired) return 'Session expired'
    if (t.needsSetup()) return 'Needs setup'
    if (isOffline()) return 'Offline: sends once you reconnect'
    return status.lastSyncError
  }

  // An add that settled: only its target's re-read can show it, so it isn't offered again.
  const settledAdd = (h: Held, d: ReconcileDiffRow): boolean =>
    h.added.has(d.malId) && (d.category === 'only-primary' || d.category === 'only-other')

  /** A decided row as the sheet showed it: the winner's values and the loser's. */
  function shownRow(
    d: ReconcileDecision
  ): Pick<TrackerReconcileRow, 'category' | 'primary' | 'other' | 'fields'> {
    switch (d.choice) {
      case 'primary':
        return { category: 'differs', primary: d.values, other: d.loser, fields: [...d.fields] }
      case 'other':
        return { category: 'differs', primary: d.loser, other: d.values, fields: [...d.fields] }
      case 'add-to-other':
        return { category: 'only-primary', primary: d.values, other: null, fields: [] }
      default:
        return { category: 'only-other', primary: null, other: d.values, fields: [] }
    }
  }

  function snapshot(h: Held): TrackerReconcileState {
    const scope = readScope(h)
    const rows: TrackerReconcileRow[] = diff(h, scope)
      .filter((d) => !settledAdd(h, d))
      .map((d) => {
        const decision = (h.decisions.get(d.malId) ?? h.inPage.get(d.malId))?.choice
        const error = d.category === 'pending-lookup' ? d.error : h.rowErrors.get(d.malId)?.error
        return {
          key: `mal:${d.malId}`,
          malId: d.malId,
          category: d.category,
          ...display(scope, d.malId),
          primary: d.primary,
          other: d.other,
          fields: d.fields,
          ...(d.missingOn ? { reason: `not-on-${d.missingOn}` } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(decision ? { decision } : {}),
          ...(h.returned.has(d.malId) ? { returned: true } : {})
        }
      })
    // A dropped item whose re-read hasn't landed: its enqueue patch still makes
    // the pair look equal, so the row is rebuilt from what the sheet showed.
    const listed = new Set(rows.map((x) => x.malId))
    for (const [malId, failure] of h.rowErrors) {
      const d = failure.decision
      if (!d || listed.has(malId) || !h.runners.get(failure.target)?.dropped) continue
      rows.push({
        key: `mal:${malId}`,
        malId,
        ...display(scope, malId),
        ...shownRow(d),
        error: failure.error,
        returned: true
      })
    }
    rows.sort((a, b) => (a.malId as number) - (b.malId as number))
    h.unkeyed.forEach((u, i) =>
      rows.push({
        key: `unkeyed:${i}`,
        malId: null,
        category: 'unmatched',
        title: u.title,
        names: u.names,
        poster: u.poster,
        primary: null,
        other: u.values,
        fields: [],
        reason: 'no-mal-id'
      })
    )
    return {
      trackerId: h.other,
      primary: h.primary,
      phase: h.phase,
      readError: h.readError,
      canRemove: canRemove(h.other),
      rows,
      targets: [...h.runners.values()].map((r) => ({
        trackerId: r.target,
        sent: r.sent,
        failed: r.failed,
        total: r.total,
        etaMs: etaOf(r),
        error: targetError(r.target, r),
        settled: settled(r)
      }))
    }
  }

  function get(id: TrackerId): TrackerReconcileState | null {
    const h = validHeld(id)
    return h ? snapshot(h) : null
  }

  // ---- Applying -------------------------------------------------------------

  const canRemove = (id: TrackerId): boolean => id !== 'shikimori' && !!deps.removers?.[id]

  const targetOf = (h: Held, d: ReconcileDecision): TrackerId =>
    targetSide(d.choice) === 'primary' ? h.primary : h.other

  function runnerFor(h: Held, target: TrackerId): Runner {
    let r = h.runners.get(target)
    if (!r) {
      r = {
        target,
        running: null,
        sent: 0,
        total: 0,
        outstanding: new Set(),
        wake: null,
        added: false,
        failed: 0,
        dropped: false,
        stopped: false
      }
      h.runners.set(target, r)
    }
    return r
  }

  function apply(id: TrackerId, decisions: ReconcileDecision[]): TrackerReconcileState {
    const h = validHeld(id)
    if (!h || h.phase !== 'ready') throw new Error(`No ${TRACKER_LABELS[id]} review is open`)
    if (decisions.some((d) => d.choice === 'remove') && !canRemove(id)) {
      throw new Error(`Removing titles from ${TRACKER_LABELS[id]} isn't available`)
    }
    for (const d of decisions) {
      const prev = h.decisions.get(d.malId)
      if (prev) runnerFor(h, targetOf(h, prev)).total -= 1
      h.decisions.delete(d.malId)
      h.decisions.set(d.malId, d)
      h.returned.delete(d.malId)
      // A retry: the earlier attempt leaves the not-sent count and the total.
      const failedOn = h.rowErrors.get(d.malId)?.target
      if (failedOn) {
        const fr = runnerFor(h, failedOn)
        fr.failed -= 1
        fr.total -= 1
      }
      h.rowErrors.delete(d.malId)
      runnerFor(h, targetOf(h, d)).total += 1
    }
    for (const r of h.runners.values()) kick(h, r)
    return snapshot(h)
  }

  function kick(h: Held, r: Runner): void {
    if (r.running) return
    const run: Promise<void> = runPages(h, r)
      .catch((err) => log.warn('[reconcile] a page failed:', err))
      .finally(() => {
        if (r.running === run) r.running = null
        // Decisions held while the last page settled: their runner had already looked.
        if (current(h) && [...h.decisions.values()].some((d) => targetOf(h, d) === r.target)) {
          kick(h, r)
          return
        }
        // After the drop's re-read and `landed()`, and the adds' re-read.
        finish(h, r)
      })
    r.running = run
  }

  /** The decisions of `r`'s next page, taken off the held list. */
  function nextPage(h: Held, r: Runner): ReconcileDecision[] {
    const page: ReconcileDecision[] = []
    for (const d of h.decisions.values()) {
      if (page.length >= pageSize) break
      if (targetOf(h, d) === r.target) page.push(d)
    }
    for (const d of page) {
      h.decisions.delete(d.malId)
      h.inPage.set(d.malId, d)
    }
    return page
  }

  async function runPages(h: Held, r: Runner): Promise<void> {
    while (current(h)) {
      if (!stillValid(h)) {
        drop(h.other)
        return
      }
      const page = nextPage(h, r)
      if (page.length === 0) break
      // Each decision leaves `inPage` once queued, and every one still there
      // leaves it when the page ends, an early return included.
      const leave = (d: ReconcileDecision): void => {
        if (h.inPage.get(d.malId) === d) h.inPage.delete(d.malId)
      }
      try {
        for (const [i, d] of page.entries()) {
          if (i > 0) {
            // A macrotask between decisions: each persists the queue, and IPC
            // is served in between (#773). A logout in the gap ends the review.
            await new Promise((resolve) => setTimeout(resolve, 0))
            if (!current(h)) return
            if (!stillValid(h)) {
              drop(h.other)
              return
            }
          }
          if (!current(h)) return
          try {
            await queueDecision(h, r, d)
          } finally {
            leave(d)
          }
        }
      } finally {
        for (const d of page) leave(d)
      }
      emitApply(h, r)
      if (r.outstanding.size > 0) {
        void instance(r.target).drainNow()
        await settledPage(r)
      }
      // A dropped item's enqueue patch is still in the target's cache: the
      // list shows what the server kept, so its row comes back in the diff.
      // Cleared only once the re-read lands: the next page or start retries it.
      if (r.dropped && current(h) && (await reread(r.target))) landed(h, r)
      // One primary re-read per page, however many removes it stopped (#866).
      if (r.stopped && current(h) && stillValid(h) && (await reread(h.primary)) && current(h)) {
        primaryLanded(h, r)
      }
      emitApply(h, r)
    }
    // The adds' created entries reach the target's cache through its list.
    if (r.added && current(h)) {
      r.added = false
      await reread(r.target)
    }
  }

  /**
   * A re-read after a drop landed. A dropped title the diff no longer lists
   * already holds the winner's value there (a 5xx write that landed, an edit
   * elsewhere): nothing is left to retry, so it counts as sent, not failed.
   */
  function landed(h: Held, r: Runner): void {
    r.dropped = false
    const listed = new Set(diff(h, readScope(h)).map((d) => d.malId))
    for (const [malId, failure] of [...h.rowErrors]) {
      if (!failure.decision || failure.target !== r.target || listed.has(malId)) continue
      h.rowErrors.delete(malId)
      h.returned.delete(malId)
      r.failed -= 1
      r.sent += 1
    }
  }

  /** Whether the tracker's list landed in its cache: the target's, or the primary's. */
  async function reread(id: TrackerId): Promise<boolean> {
    try {
      const t = instance(id)
      return (await t.refreshRates({ keepQueued: true, priority: 'reconcile' })) !== null
    } catch (err) {
      log.warn(`[reconcile] re-reading ${TRACKER_LABELS[id]} failed:`, err)
      return false
    }
  }

  const recomputeInput = (h: Held, malId: number): Parameters<typeof recomputeDecision>[1] => ({
    primaryId: h.primary,
    otherId: h.other,
    primary: trackers.projection(h.primary, malId),
    other: trackers.projection(h.other, malId),
    scoreFormat: storedAnilistScoreFormat(store)
  })

  async function queueDecision(h: Held, r: Runner, d: ReconcileDecision): Promise<void> {
    // Read again now: a decision can be minutes or hours older than its page.
    const rc = recomputeDecision(d, recomputeInput(h, d.malId))
    if (rc.returned) h.returned.add(d.malId)
    if (rc.remove) {
      const outcome = await remove(h, r, d)
      if (outcome === 'removed') r.sent += 1
      else if (outcome === 'failed') r.failed += 1
      else if (outcome === 'returned') {
        h.returned.add(d.malId)
        r.total -= 1
      }
      return
    }
    if (!rc.write) {
      if (rc.returned) r.total -= 1
      else r.sent += 1
      return
    }
    try {
      const outcome = await trackers.applyChange(
        d.malId,
        { kind: 'set', values: rc.write.values, fields: rc.write.fields },
        { target: r.target, cause: 'reconcile' }
      )
      const entry = outcome.kind === 'queued' ? outcome.entry : null
      if (entry) {
        r.outstanding.add(keyOf(entry.malId, entry.queuedAt))
        h.queued.set(d.malId, d)
      } else r.sent += 1
      if (entry && (d.choice === 'add-to-other' || d.choice === 'add-to-primary')) {
        h.added.add(d.malId)
        r.added = true
      }
    } catch (err) {
      log.warn(`[reconcile] queuing ${d.malId} to ${TRACKER_LABELS[r.target]} failed:`, err)
      h.returned.add(d.malId)
      r.total -= 1
    }
  }

  /**
   * A remove, after the primary's live read (#866): its list read can miss a
   * title it holds (Shikimori's `censored`, a cache older than a site edit),
   * so the projection alone never deletes. `ended`: the review ended, or its
   * pair changed, during that read; `returned`: the decision no longer holds.
   */
  async function remove(
    h: Held,
    r: Runner,
    d: ReconcileDecision
  ): Promise<'removed' | 'failed' | 'returned' | 'ended'> {
    const { malId } = d
    const remover = canRemove(h.other) ? deps.removers?.[h.other] : undefined
    const t = instance(h.other)
    const refused = (): string | null => {
      if (!remover) return `Removing titles from ${TRACKER_LABELS[h.other]} isn't available`
      if (isOffline()) return 'You’re offline. Connect to remove it.'
      if (!t.cachedRate(malId)) return `It isn't on your cached ${TRACKER_LABELS[h.other]} list yet`
      return null
    }
    const fail = (error: string, stopped = false): 'failed' => {
      h.rowErrors.set(malId, { error, target: h.other, ...(stopped ? { stopped } : {}) })
      return 'failed'
    }
    const before = refused()
    if (before !== null) return fail(before)
    const primary = TRACKER_LABELS[h.primary]
    let live: unknown = null
    let checkError: string | null = null
    try {
      live = await instance(h.primary).fetchEntry(malId, RECONCILE_CALL)
    } catch (err) {
      if (!titleGone(h.primary, err)) checkError = `Couldn't check ${primary}: ${messageOf(err)}`
    }
    if (!current(h) || !stillValid(h)) return 'ended'
    if (checkError !== null) return fail(checkError)
    if (live) {
      r.stopped = true
      return fail(
        `It's on your ${primary} list. The list read missed it, so nothing was deleted`,
        true
      )
    }
    if (!recomputeDecision(d, recomputeInput(h, malId)).remove) return 'returned'
    const after = refused()
    if (after !== null) return fail(after)
    try {
      // A 404 resolves: the provider counts an entry already gone as removed.
      await remover!({ malId, remoteId: t.cachedRate(malId)!.remoteId })
      const owner = h.owners.other
      if (owner !== undefined) t.removeCachedRate(owner, malId)
      return 'removed'
    } catch (err) {
      return fail(messageOf(err))
    }
  }

  /**
   * The primary's re-read after a page whose removes the live check stopped
   * landed: a stopped title the primary now lists is on both sides, so its
   * row is the diff's again and its remove leaves the counts.
   */
  function primaryLanded(h: Held, r: Runner): void {
    r.stopped = false
    const primary = trackers.projectionReader(h.primary)
    for (const [malId, failure] of [...h.rowErrors]) {
      if (!failure.stopped || failure.target !== r.target || !primary(malId)) continue
      h.rowErrors.delete(malId)
      r.failed -= 1
      r.total -= 1
    }
  }

  function settledPage(r: Runner): Promise<void> {
    if (r.outstanding.size === 0) return Promise.resolve()
    return new Promise((resolve) => {
      r.wake = () => {
        r.wake = null
        resolve()
      }
    })
  }

  // A settled item consumes its entries; an entry that left the live queue any
  // other way (parked by a logout) won't settle here either.
  function onSettled(trackerId: TrackerId, e: TrackerItemSettled<unknown>): void {
    for (const h of held.values()) {
      const r = h.runners.get(trackerId)
      if (!r || r.outstanding.size === 0) continue
      const before = r.outstanding.size
      // A dropped item (an `item`-class error, or 24 h of 5xx) wasn't sent: it
      // counts as not sent, and its row comes back with the error. So does a
      // winner the server rewrote after the write (#765), whatever its outcome.
      const rewritten = (e.adjustedByServer?.length ?? 0) > 0
      let dropped = 0
      if (e.via === 'reconcile') {
        for (const at of e.consumedQueuedAts) {
          if (r.outstanding.delete(keyOf(e.malId, at)) && (e.outcome === 'dropped' || rewritten))
            dropped += 1
        }
      }
      if (dropped > 0) {
        h.returned.add(e.malId)
        h.added.delete(e.malId)
        const decision = h.queued.get(e.malId)
        h.rowErrors.set(e.malId, {
          error: e.error ?? 'Not sent',
          target: trackerId,
          ...(decision ? { decision } : {})
        })
        // A rewritten entry is already in the cache as the server returned it,
        // so its row is in the diff without the list's re-read.
        if (!rewritten) r.dropped = true
      }
      const live = new Set(
        liveQueue(trackerId)
          .filter((q) => q.via === 'reconcile')
          .map((q) => keyOf(q.malId, q.queuedAt))
      )
      for (const k of [...r.outstanding]) if (!live.has(k)) r.outstanding.delete(k)
      r.failed += dropped
      r.sent += before - r.outstanding.size - dropped
      if (before !== r.outstanding.size) emitApply(h, r)
      if (r.outstanding.size === 0) {
        r.wake?.()
        // A page whose run rejected after queuing some of it: no runner is
        // left to report its end.
        finish(h, r)
      }
    }
  }

  for (const t of trackers.syncServices()) {
    t.onItemSettled((e) => onSettled(t.trackerId, e as TrackerItemSettled<unknown>))
  }

  return { start, get, apply, cancel: drop }
}
