// Trackers store (#697, epic #688): every connected tracker's account, rates
// and sync state, from the `tracker:*` channels. `docs/renderer.md` and
// `docs/trackers.md` § The renderer store describe it.
//
// - "Connected" means the account's `user` is set. An expired session keeps
//   its user (credentials cleared), so it stays connected and aggregated.
// - Reads overlay each tracker's cache with its last queued `after`, like
//   main's `projectRate`, so a pending change shows before its queue drains.
// - Feature sources resolve through `src/shared/trackers/feature-source.ts`,
//   the resolver main uses too (#706).
// - Subscriptions are eager and lifetime-scoped (Pinia singleton); the
//   disposers are discarded.

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  resolveFeatureSource,
  TRACKER_ORDER,
  type FeatureKey
} from '@shared/trackers/feature-source'

export type TrackerSyncSummaryState =
  | 'session-expired'
  | 'needs-setup'
  | 'syncing'
  | 'pending'
  | 'synced'

export interface TrackerSyncBreakdownRow {
  trackerId: TrackerId
  state: TrackerSyncSummaryState
  queueLength: number
  sessionExpired: boolean
  needsSetup: boolean
}

export interface AggregateSyncState {
  state: TrackerSyncSummaryState
  label: string
  queueLength: number
  trackers: TrackerSyncBreakdownRow[]
}

// Worst first.
const SEVERITY: TrackerSyncSummaryState[] = [
  'session-expired',
  'needs-setup',
  'syncing',
  'pending',
  'synced'
]

const EMPTY_SYNC_STATUS: TrackerSyncStatus = {
  state: 'idle',
  queueLength: 0,
  lastSyncAt: 0,
  lastSyncError: null,
  sessionExpired: false,
  needsSetup: false
}

type PerTracker<T> = Partial<Record<TrackerId, T>>

/** A row's pick in the reconcile sheet (#708): a choice main holds once applied, or a skip. */
export type TrackerReconcilePick = TrackerReconcileChoice | 'skip'

/** The least time between the starts of two reconcile gets for one tracker (#773). */
export const RECONCILE_REFRESH_MIN_MS = 1000

/** Retries of a background review's summary get after it fails (#774). */
export const RECONCILE_FINISH_RETRIES = 2

/**
 * A title's status on the primary's list, for a grid card's pill (#783).
 * `total` is the tracker's episode count, null for a queued-only title.
 */
export interface CardListRate {
  trackerId: TrackerId
  status: ShikiUserRateStatus
  episodes: number
  total: number | null
}

/** The Auto-download hint when an account is connected but nothing can be the `airing` source (#706). */
export const AIRING_UNAVAILABLE_HINT =
  'MyAnimeList has no airing data — connect AniList or Shikimori to auto-download'

function sameValues(a: TrackerRateValues | undefined, b: TrackerRateValues | undefined): boolean {
  if (!a || !b) return a === b
  return (
    a.episodes === b.episodes &&
    a.status === b.status &&
    a.score === b.score &&
    a.rewatches === b.rewatches
  )
}

function without<T>(map: PerTracker<T>, id: TrackerId): PerTracker<T> {
  const next = { ...map }
  delete next[id]
  return next
}

function summaryOf(status: TrackerSyncStatus, queueLength: number): TrackerSyncSummaryState {
  if (status.sessionExpired) return 'session-expired'
  if (status.needsSetup) return 'needs-setup'
  if (status.state === 'syncing') return 'syncing'
  if (queueLength > 0) return 'pending'
  return 'synced'
}

/**
 * `reviewLeft` is set only while a reconcile review has a target that isn't
 * `final` (#774): the titles still to send, the live queues included.
 */
export function labelOf(
  state: TrackerSyncSummaryState,
  queueLength: number,
  reviewLeft?: number
): string {
  switch (state) {
    case 'session-expired':
      return 'Session expired'
    case 'needs-setup':
      return 'Needs setup'
    case 'syncing':
      return reviewLeft === undefined ? 'Syncing…' : `Syncing… ${reviewLeft} left`
    case 'pending':
      return `${queueLength} pending`
    case 'synced':
      return 'Synced'
  }
}

/** One target of a review as its `apply` events and the review's replies leave it (#774). */
export interface ReconcileTargetProgress {
  sent: number
  failed: number
  /** Winners in the live queue, not settled yet. */
  queued: number
  total: number
  etaMs: number | null
  /** Main's last event of a run, or a reply's `settled`: nothing changes until a new Apply. */
  final: boolean
}

/** A background review's end (#774). `notSent` counts the titles a rejected run left out too. */
export interface ReconcileSummary {
  sent: number
  notSent: number
  chooseAgain: number
}

/** "N of M sent · K not sent · about X min left": the sheet's line and the sidebar's (#774). */
export function reconcileSentText(t: {
  sent: number
  failed?: number
  total: number
  etaMs: number | null
}): string {
  const failed = t.failed ?? 0
  const base = `${t.sent} of ${t.total} sent${failed > 0 ? ` · ${failed} not sent` : ''}`
  if (t.etaMs === null || t.sent + failed >= t.total) return base
  return `${base} · about ${Math.max(1, Math.round(t.etaMs / 60_000))} min left`
}

export const useTrackersStore = defineStore('trackers', () => {
  const accounts = ref<TrackerAccount[]>([])
  const primary = ref<TrackerId | null>(null)
  // True from the first accounts payload on (or a failed first read), set in
  // the same step as `accounts` and `primary`, so the three settle together
  // (#704). It never goes back to false.
  const accountsLoaded = ref(false)
  const mirror = ref<TrackerAccountsState['mirror']>({})
  // The stored overrides only; `featureSource` resolves them.
  const featureSources = ref<TrackerAccountsState['featureSources']>({})
  // `tracker:details-updated` entries per tracker, by MAL id (#706).
  const detailsByTracker = ref<PerTracker<Record<number, TrackerDetails>>>({})
  // The AniList and MyAnimeList cards (#703/#702): false until a payload says true.
  const newTrackerCardsEnabled = ref(false)
  // Connecting a second tracker (#701): false until a payload says true.
  const secondTrackerEnabled = ref(false)
  // The trackers main has a primary write path for: the primary picker's options.
  const primaryCapable = ref<TrackerId[]>([])
  // The mirror-on "Review differences" action (#701). #708 sets it below to
  // `openReconcileSheet`; while null, T5b's offer stays hidden.
  const openReconcile = ref<((trackerId: TrackerId) => void) | null>(null)
  const ratesByTracker = ref<PerTracker<TrackerRateEntry[]>>({})
  const queuedAfterByTracker = ref<PerTracker<Record<number, TrackerRateValues>>>({})
  const syncByTracker = ref<PerTracker<TrackerSyncStatus>>({})
  // Moved by the status and by the queue-changed `length`, as the Shikimori
  // store's `offlineQueueLength` is.
  const queueLengthByTracker = ref<PerTracker<number>>({})
  // `tracker:get-rate` results per held title, per connected tracker.
  const rateStates = ref<Record<number, PerTracker<TrackerRateResult | null>>>({})
  // The Friends page's cards per source (#712), and each source's last state.
  const friendsByTracker = ref<PerTracker<TrackerFriendCard[]>>({})
  const friendsSources = ref<PerTracker<TrackerFriendsSourceState>>({})

  const connected = computed<TrackerId[]>(() =>
    accounts.value.filter((a) => a.user !== null).map((a) => a.trackerId)
  )
  const isConnected = (id: TrackerId): boolean => connected.value.includes(id)

  // A user is present on any tracker: the UI gates.
  const anyAccount = computed(() => accounts.value.some((a) => a.user !== null))
  // Credentials are present on any tracker: the tick's gate. Never merged with
  // `anyAccount`, which an expired session keeps true.
  const anyActiveSession = computed(() => accounts.value.some((a) => a.hasCredentials))

  // ---- Feature sources (#706) -----------------------------------------------
  // The shared resolver over this store's state, with the default matrix, so
  // it answers what main's `storedFeatureSource` answers.
  function featureSource(feature: FeatureKey): TrackerId | null {
    return resolveFeatureSource(feature, {
      connected: connected.value,
      primary: primary.value,
      overrides: featureSources.value
    })
  }

  // What `feature` resolves to with no override: the "Default (‹tracker›)"
  // option. The same resolver call with that feature's override left out.
  function defaultFeatureSource(feature: FeatureKey): TrackerId | null {
    const overrides = { ...featureSources.value }
    delete overrides[feature]
    return resolveFeatureSource(feature, {
      connected: connected.value,
      primary: primary.value,
      overrides
    })
  }

  // ---- Multi-account controls (#701) ----------------------------------------
  // Shown only with two or more connected accounts, an expired one included.
  const multiAccount = computed(() => connected.value.length >= 2)

  // A missing entry means on (`trackerMirror`).
  const mirrorOn = (id: TrackerId): boolean => mirror.value[id] !== false

  // The setters write through main (#696), never `set-setting`, which refuses
  // these keys. The state follows the `tracker:accounts-changed` they emit.
  async function setPrimary(id: TrackerId): Promise<void> {
    await window.api.trackerSetPrimary(id)
  }

  /** Off without `confirm` only counts (`pendingMirrorChanges`); with it, main discards. */
  function setMirror(
    id: TrackerId,
    enabled: boolean,
    opts?: TrackerSetMirrorOptions
  ): Promise<TrackerSetMirrorResult> {
    return opts
      ? window.api.trackerSetMirror(id, enabled, opts)
      : window.api.trackerSetMirror(id, enabled)
  }

  /** `null` clears the override (the Default option). */
  async function setFeatureSource(feature: FeatureKey, id: TrackerId | null): Promise<void> {
    await window.api.trackerSetFeatureSource(feature, id)
  }

  // "Copy from primary" (#705): main builds the values from the primary's
  // projection. The held title's refetch follows the queue event it emits.
  function copyFromPrimary(id: TrackerId, malId: number): Promise<TrackerRateValues | null> {
    return window.api.trackerCopyFromPrimary(id, malId)
  }

  // ---- The reconcile review (#708) ------------------------------------------
  // Main holds the review per reviewed tracker; the sheet's picks (skips
  // included) live here for the session, so closing the sheet and opening it
  // again resumes. Nothing is stored: a skipped row comes back on the next review.
  const reconcileOpenFor = ref<TrackerId | null>(null)
  const reconcileStates = ref<PerTracker<TrackerReconcileState>>({})
  const reconcileErrors = ref<PerTracker<string>>({})
  const reconcileReadProgress = ref<PerTracker<TrackerReconcileProgressEvent>>({})
  const reconcilePicks = ref<PerTracker<Record<string, TrackerReconcilePick>>>({})

  // Each review's targets as their `apply` events leave them, the sheet open
  // or not (#774): the background row, the chip and the summary read these,
  // never a get. A `start` or `apply` reply seeds a target from its `settled`;
  // events win after that, and a reply never takes a `final` back.
  const reconcileTargets = ref<PerTracker<PerTracker<ReconcileTargetProgress>>>({})
  // A background review that finished, until it's dismissed or reopened.
  const reconcileFinished = ref<PerTracker<ReconcileSummary>>({})
  // Bumped by whatever ends a review's background state: a completion get
  // answered after it is dropped.
  const reconcileFinishGen = new Map<TrackerId, number>()
  const reconcileFinishing = new Set<TrackerId>()

  const reconcileUnfinished = (id: TrackerId): boolean =>
    Object.values(reconcileTargets.value[id] ?? {}).some((t) => !t.final)

  /** The reviews whose sheet is closed while one of their targets isn't `final`. */
  const reconcileBackground = computed<TrackerId[]>(() =>
    (Object.keys(reconcileTargets.value) as TrackerId[]).filter(
      (id) => reconcileOpenFor.value !== id && reconcileUnfinished(id)
    )
  )
  const anyReconcileFinished = computed(() => Object.keys(reconcileFinished.value).length > 0)

  function seedReconcileTargets(id: TrackerId, state: TrackerReconcileState): void {
    const prev = reconcileTargets.value[id] ?? {}
    const next = { ...prev }
    for (const t of state.targets) {
      const had = prev[t.trackerId]
      // A `final` event that overtook this reply is newer than it.
      if (had?.final && !t.settled) continue
      next[t.trackerId] = {
        sent: t.sent,
        failed: t.failed,
        queued: t.settled ? 0 : (had?.queued ?? 0),
        total: t.total,
        etaMs: t.etaMs,
        final: t.settled
      }
    }
    reconcileTargets.value = { ...reconcileTargets.value, [id]: next }
  }

  function clearReconcileBackground(id: TrackerId): void {
    reconcileTargets.value = without(reconcileTargets.value, id)
    reconcileFinished.value = without(reconcileFinished.value, id)
    reconcileFinishGen.set(id, (reconcileFinishGen.get(id) ?? 0) + 1)
    reconcileFinishing.delete(id)
  }

  function onReconcileApplied(e: TrackerReconcileProgressEvent): void {
    const id = e.trackerId
    // A review the store has let go of (ended, or gone in main) gets no target back.
    if (!e.target || !reconcileStates.value[id]) return
    reconcileTargets.value = {
      ...reconcileTargets.value,
      [id]: {
        ...reconcileTargets.value[id],
        [e.target]: {
          sent: e.done,
          failed: e.failed ?? 0,
          queued: e.queued ?? 0,
          total: e.total,
          etaMs: e.etaMs,
          final: e.final === true
        }
      }
    }
    if (e.final) finishReconcileInBackground(id)
  }

  function summaryOfReview(state: TrackerReconcileState): ReconcileSummary {
    let sent = 0
    let notSent = 0
    for (const t of state.targets) {
      sent += t.sent
      // A rejected run's titles left the held list unsent and unfailed.
      notSent += t.failed + Math.max(0, t.total - t.sent - t.failed)
    }
    // A dropped winner's row has an error too: it is counted in `failed` already.
    const chooseAgain = state.rows.filter((r) => r.returned && r.error === undefined).length
    return { sent, notSent, chooseAgain }
  }

  // The one get a closed sheet makes (#773's rule, #774): once every target
  // of a background review is `final`, never on its counts. Every target is
  // already `final`, so no later event asks again: a get that fails is retried
  // here, a second apart, before the summary is given up on.
  function finishReconcileInBackground(id: TrackerId, attempt = 0): void {
    const targets = Object.values(reconcileTargets.value[id] ?? {})
    if (reconcileOpenFor.value === id || targets.length === 0) return
    if (targets.some((t) => !t.final)) return
    if (reconcileFinished.value[id] || reconcileFinishing.has(id)) return
    const gen = reconcileFinishGen.get(id) ?? 0
    // Open, End review or a drop since: the answer belongs to a state that's gone.
    const current = (): boolean => (reconcileFinishGen.get(id) ?? 0) === gen
    reconcileFinishing.add(id)
    window.api
      .trackerReconcileGet(id)
      .then((state) => {
        if (!current()) return
        reconcileFinishing.delete(id)
        if (!state) {
          reconcileStates.value = without(reconcileStates.value, id)
          clearReconcileBackground(id)
          return
        }
        setReconcileState(id, state)
        reconcileFinished.value = { ...reconcileFinished.value, [id]: summaryOfReview(state) }
      })
      .catch((err) => {
        if (!current()) return
        if (attempt >= RECONCILE_FINISH_RETRIES) {
          reconcileFinishing.delete(id)
          console.warn(`[trackers] no summary for the ${id} review: its get failed`, err)
          return
        }
        console.warn(`[trackers] the ${id} review's summary get failed; retrying`, err)
        setTimeout(() => {
          if (!current()) return
          reconcileFinishing.delete(id)
          finishReconcileInBackground(id, attempt + 1)
        }, RECONCILE_REFRESH_MIN_MS)
      })
  }

  function dismissReconcileFinished(id: TrackerId): void {
    reconcileFinished.value = without(reconcileFinished.value, id)
  }

  function setReconcileState(id: TrackerId, state: TrackerReconcileState): void {
    reconcileStates.value = { ...reconcileStates.value, [id]: state }
    // A row main put back to undecided is decided again on its fresh values.
    const picks = { ...(reconcilePicks.value[id] ?? {}) }
    let changed = false
    for (const row of state.rows) {
      if (row.returned && picks[row.key] !== undefined) {
        delete picks[row.key]
        changed = true
      }
    }
    if (changed) reconcilePicks.value = { ...reconcilePicks.value, [id]: picks }
  }

  // The `start` calls in flight per tracker: only then can a read event be a
  // re-read in progress. Its reply can overtake the read's last broadcasts.
  const reconcileStarting = new Map<TrackerId, number>()

  async function openReconcileSheet(id: TrackerId): Promise<void> {
    // `start` answers with the current state: an older get's answer is dropped.
    resetReconcileRefresh(id)
    // An open sheet is in the foreground: `start` seeds its targets afresh.
    clearReconcileBackground(id)
    reconcileOpenFor.value = id
    reconcileErrors.value = without(reconcileErrors.value, id)
    reconcileStarting.set(id, (reconcileStarting.get(id) ?? 0) + 1)
    try {
      const state = await window.api.trackerReconcileStart(id)
      setReconcileState(id, state)
      seedReconcileTargets(id, state)
    } catch (err) {
      reconcileErrors.value = {
        ...reconcileErrors.value,
        [id]: err instanceof Error ? err.message : String(err)
      }
    } finally {
      reconcileStarting.set(id, (reconcileStarting.get(id) ?? 1) - 1)
    }
  }
  openReconcile.value = (id) => void openReconcileSheet(id)

  /** Closes the sheet; main keeps the review and this store keeps the picks. */
  function closeReconcile(): void {
    if (reconcileOpenFor.value) resetReconcileRefresh(reconcileOpenFor.value)
    reconcileOpenFor.value = null
  }

  async function refreshReconcile(id: TrackerId): Promise<void> {
    const state = await window.api.trackerReconcileGet(id)
    if (state) setReconcileState(id, state)
    else reconcileStates.value = without(reconcileStates.value, id)
  }

  function setReconcilePick(id: TrackerId, key: string, pick: TrackerReconcilePick | null): void {
    const picks = { ...(reconcilePicks.value[id] ?? {}) }
    if (pick === null) delete picks[key]
    else picks[key] = pick
    reconcilePicks.value = { ...reconcilePicks.value, [id]: picks }
  }

  /** Sends the picked decisions; their picks leave the store, now that main holds them. */
  async function applyReconcile(
    id: TrackerId,
    decisions: TrackerReconcileDecision[]
  ): Promise<void> {
    resetReconcileRefresh(id)
    const state = await window.api.trackerReconcileApply(id, decisions)
    const sent = new Set(decisions.map((d) => `mal:${d.malId}`))
    const picks = Object.fromEntries(
      Object.entries(reconcilePicks.value[id] ?? {}).filter(([key]) => !sent.has(key))
    )
    reconcilePicks.value = { ...reconcilePicks.value, [id]: picks }
    setReconcileState(id, state)
    seedReconcileTargets(id, state)
  }

  /** Ends the review: main drops it (queued winners stay queued) and the picks go. */
  async function cancelReconcile(id: TrackerId): Promise<void> {
    resetReconcileRefresh(id)
    clearReconcileBackground(id)
    await window.api.trackerReconcileCancel(id)
    // An event sent before the cancel can land after it was asked for.
    clearReconcileBackground(id)
    reconcileStates.value = without(reconcileStates.value, id)
    reconcilePicks.value = without(reconcilePicks.value, id)
    reconcileReadProgress.value = without(reconcileReadProgress.value, id)
    if (reconcileOpenFor.value === id) reconcileOpenFor.value = null
  }

  /**
   * After a sign-in's successful auth result (#708 § 5): with 2+ trackers
   * connected once that account is in, the review opens for it. The count
   * comes from a fresh accounts read, since the broadcast may not have landed;
   * a reconnect of the same account opens nothing.
   */
  async function reviewAfterConnect(id: TrackerId, previousUserId?: number): Promise<void> {
    let next: TrackerAccountsState
    try {
      next = await window.api.trackerListAccounts()
    } catch {
      return
    }
    const user = next.accounts.find((a) => a.trackerId === id)?.user
    if (!user || user.id === previousUserId) return
    const count = next.accounts.filter((a) => a.user !== null).length
    if (count >= 2 && next.primary !== id) await openReconcileSheet(id)
  }

  // A page settling emits per item, and each get is a whole snapshot in main
  // (#773): only the open sheet refreshes, one get at a time, at most one a
  // second, with one trailing get for the events that landed in between.
  interface ReconcileRefresh {
    inFlight: boolean
    dirty: boolean
    timer: ReturnType<typeof setTimeout> | null
    lastStart: number
    /** Bumped by open, apply, close and cancel: a get answered after it is dropped. */
    seq: number
  }
  const reconcileRefresh = new Map<TrackerId, ReconcileRefresh>()

  function refreshSlot(id: TrackerId): ReconcileRefresh {
    let s = reconcileRefresh.get(id)
    if (!s) {
      s = { inFlight: false, dirty: false, timer: null, lastStart: -Infinity, seq: 0 }
      reconcileRefresh.set(id, s)
    }
    return s
  }

  const reconcileRefreshable = (id: TrackerId): boolean =>
    reconcileOpenFor.value === id && !!reconcileStates.value[id]

  function resetReconcileRefresh(id: TrackerId): void {
    const s = refreshSlot(id)
    if (s.timer) clearTimeout(s.timer)
    s.timer = null
    s.dirty = false
    s.seq++
  }

  function scheduleReconcileRefresh(id: TrackerId): void {
    if (!reconcileRefreshable(id)) return
    refreshSlot(id).dirty = true
    pumpReconcileRefresh(id)
  }

  function pumpReconcileRefresh(id: TrackerId): void {
    const s = refreshSlot(id)
    if (s.inFlight || s.timer || !s.dirty) return
    const wait = s.lastStart + RECONCILE_REFRESH_MIN_MS - Date.now()
    if (wait > 0) {
      s.timer = setTimeout(() => {
        s.timer = null
        pumpReconcileRefresh(id)
      }, wait)
      return
    }
    s.dirty = false
    // Checked again when a trailing get fires: the sheet may have closed since.
    if (!reconcileRefreshable(id)) return
    s.inFlight = true
    s.lastStart = Date.now()
    const seq = s.seq
    window.api
      .trackerReconcileGet(id)
      .then((state) => {
        if (seq !== s.seq || reconcileOpenFor.value !== id) return
        if (state) setReconcileState(id, state)
        else reconcileStates.value = without(reconcileStates.value, id)
      })
      .catch(() => {})
      .finally(() => {
        s.inFlight = false
        pumpReconcileRefresh(id)
      })
  }

  // The account half of the Auto-download gate: the `airing` source resolves,
  // and it resolves only to a tracker with a user. The per-title half (a MAL
  // id, a show not finished) stays in the view.
  const canAutoDl = computed(() => featureSource('airing') !== null)

  function detailsFor(id: TrackerId, malId: number): TrackerDetails | null {
    return detailsByTracker.value[id]?.[malId] ?? null
  }

  function overlaid(id: TrackerId, e: TrackerRateEntry): TrackerRateEntry {
    const queued = queuedAfterByTracker.value[id]?.[e.malId]
    return queued ? { ...e, values: { ...queued } } : e
  }

  function rateFor(id: TrackerId, malId: number): TrackerRateValues | null {
    const queued = queuedAfterByTracker.value[id]?.[malId]
    if (queued) return { ...queued }
    const cached = ratesByTracker.value[id]?.find((e) => e.malId === malId)
    return cached ? cached.values : null
  }

  // A tracker's cache rows, overlaid. A title only in the queue has no
  // `anime` block to render, so it isn't a row here; `rateFor` reaches it.
  function ratesFor(id: TrackerId): TrackerRateEntry[] {
    return (ratesByTracker.value[id] ?? []).map((e) => overlaid(id, e))
  }

  const primaryRates = computed<TrackerRateEntry[]>(() => {
    const id = primary.value
    return id ? ratesFor(id) : []
  })

  // The grids' card pills (#783): one pass per rates, queue or primary change.
  // Cards look up the stored objects, so a re-render passes the same prop.
  // Two rows on one smotret id: the later `updatedAt` wins (null loses), and
  // a tie keeps the first row.
  const cardIndex = computed(() => {
    const bySmotret = new Map<number, CardListRate>()
    const byMal = new Map<number, CardListRate>()
    const id = primary.value
    if (!id) return { bySmotret, byMal }
    const smotretAt = new Map<number, number>()
    for (const e of primaryRates.value) {
      const rate: CardListRate = {
        trackerId: id,
        status: e.values.status,
        episodes: e.values.episodes,
        total: e.anime.episodes
      }
      byMal.set(e.malId, rate)
      const smotretId = e.smotretAnime?.id
      if (smotretId === undefined) continue
      const at = e.updatedAt ?? -Infinity
      const held = smotretAt.get(smotretId)
      if (held !== undefined && at <= held) continue
      smotretAt.set(smotretId, at)
      bySmotret.set(smotretId, rate)
    }
    for (const [key, v] of Object.entries(queuedAfterByTracker.value[id] ?? {})) {
      const malId = Number(key)
      if (byMal.has(malId)) continue
      byMal.set(malId, { trackerId: id, status: v.status, episodes: v.episodes, total: null })
    }
    return { bySmotret, byMal }
  })

  // The MAL id first, which also reaches a queued-only title; then the smotret id.
  function cardRateFor(smotretId: number, malId?: number | null): CardListRate | null {
    const { bySmotret, byMal } = cardIndex.value
    if (malId != null) {
      const byId = byMal.get(malId)
      if (byId) return byId
    }
    return bySmotret.get(smotretId) ?? null
  }

  // The titles every review's unfinished targets have yet to queue, null with
  // none (#774). A queued winner is in its tracker's queue length already.
  const reconcileLeft = computed<number | null>(() => {
    let left: number | null = null
    for (const targets of Object.values(reconcileTargets.value)) {
      for (const t of Object.values(targets ?? {})) {
        if (t.final) continue
        left = (left ?? 0) + Math.max(0, t.total - t.sent - t.failed - t.queued)
      }
    }
    return left
  })

  const aggregateSyncState = computed<AggregateSyncState>(() => {
    const trackers = connected.value.map((id): TrackerSyncBreakdownRow => {
      const status = syncByTracker.value[id] ?? EMPTY_SYNC_STATUS
      const queueLength = queueLengthByTracker.value[id] ?? status.queueLength
      return {
        trackerId: id,
        state: summaryOf(status, queueLength),
        queueLength,
        sessionExpired: status.sessionExpired,
        needsSetup: status.needsSetup
      }
    })
    const queueLength = trackers.reduce((n, r) => n + r.queueLength, 0)
    let state = trackers.reduce<TrackerSyncSummaryState>(
      (worst, r) => (SEVERITY.indexOf(r.state) < SEVERITY.indexOf(worst) ? r.state : worst),
      'synced'
    )
    const left = reconcileLeft.value
    if (left === null) return { state, label: labelOf(state, queueLength), queueLength, trackers }
    // A review still sending reads as syncing, even between pages when its
    // queue is empty; an expired session or "Needs setup" still wins.
    if (state === 'synced' || state === 'pending') state = 'syncing'
    return { state, label: labelOf(state, queueLength, queueLength + left), queueLength, trackers }
  })

  // ---- Per-tracker loads -----------------------------------------------------
  // `epoch` moves when a tracker's state is dropped (disconnect, account
  // switch): a reply sent before it is discarded whole. `queueGen` also moves
  // on every queue event: a snapshot sent before one keeps its entries but not
  // its older `queuedAfter`.
  const epoch = new Map<TrackerId, number>()
  const queueGen = new Map<TrackerId, number>()
  const inflight = new Map<TrackerId, Promise<void>>()
  const bump = (m: Map<TrackerId, number>, id: TrackerId): void => {
    m.set(id, (m.get(id) ?? 0) + 1)
  }

  function refreshRates(id: TrackerId): Promise<void> {
    const pending = inflight.get(id)
    if (pending) return pending
    const e = epoch.get(id) ?? 0
    const q = queueGen.get(id) ?? 0
    // No `status`: a filtered snapshot would leave the tracker's rates partial.
    const load: Promise<void> = window.api
      .trackerGetRates(id)
      .then((snap) => {
        if ((epoch.get(id) ?? 0) !== e || !isConnected(id)) return
        ratesByTracker.value = { ...ratesByTracker.value, [id]: snap.entries }
        if ((queueGen.get(id) ?? 0) === q) {
          queuedAfterByTracker.value = { ...queuedAfterByTracker.value, [id]: snap.queuedAfter }
        }
      })
      .finally(() => {
        if (inflight.get(id) === load) inflight.delete(id)
      })
    inflight.set(id, load)
    return load
  }

  async function refreshSyncStatus(id: TrackerId): Promise<void> {
    const e = epoch.get(id) ?? 0
    const status = await window.api.trackerGetSyncStatus(id)
    if ((epoch.get(id) ?? 0) !== e || !isConnected(id)) return
    applySyncStatus(id, status)
  }

  async function refreshOfflineQueueLength(id: TrackerId): Promise<void> {
    const e = epoch.get(id) ?? 0
    const length = await window.api.trackerGetOfflineQueueLength(id)
    if ((epoch.get(id) ?? 0) !== e || !isConnected(id)) return
    queueLengthByTracker.value = { ...queueLengthByTracker.value, [id]: length }
  }

  // ---- Friends (#712) --------------------------------------------------------
  // Merged in `TRACKER_ORDER`: Shikimori's cards, then AniList's. A refresh
  // broadcast replaces only its own source's cards; a `tracker:get-friends`
  // reply that a broadcast overtook keeps that source's newer cards.
  const friends = computed<TrackerFriendCard[]>(() =>
    TRACKER_ORDER.flatMap((id) => friendsByTracker.value[id] ?? [])
  )
  const friendsGen = new Map<TrackerId, number>()

  async function refreshFriends(): Promise<void> {
    const gens = new Map(TRACKER_ORDER.map((id) => [id, friendsGen.get(id) ?? 0] as const))
    const epochs = new Map(TRACKER_ORDER.map((id) => [id, epoch.get(id) ?? 0] as const))
    const res = await window.api.trackerGetFriends()
    const cards: PerTracker<TrackerFriendCard[]> = {}
    for (const id of Object.keys(res.sources) as TrackerId[]) cards[id] = []
    for (const card of res.cards) (cards[card.source] ??= []).push(card)
    const next: PerTracker<TrackerFriendCard[]> = {}
    for (const id of Object.keys(cards) as TrackerId[]) {
      if ((epoch.get(id) ?? 0) !== epochs.get(id) || !isConnected(id)) continue
      const overtaken = (friendsGen.get(id) ?? 0) !== gens.get(id)
      next[id] = overtaken ? (friendsByTracker.value[id] ?? []) : cards[id]
    }
    friendsByTracker.value = next
    friendsSources.value = res.sources
  }

  // ---- For You (#711) ---------------------------------------------------------
  // The resolved `forYou` source's feed, from `tracker:get-recommendations`
  // and `tracker:recommendations-refreshed`. A refreshed event for any other
  // tracker leaves it alone, and a feed whose tracker is no longer the source
  // reads as empty. Before the first accounts payload, the reply stands.
  const recommendationsFeed = ref<{ trackerId: TrackerId; entries: RecommendationEntry[] } | null>(
    null
  )
  const recommendationsTrackerId = computed<TrackerId | null>(() => {
    const feed = recommendationsFeed.value
    if (!feed) return null
    return !accountsLoaded.value || feed.trackerId === featureSource('forYou')
      ? feed.trackerId
      : null
  })
  const recommendations = computed<RecommendationEntry[]>(() =>
    recommendationsTrackerId.value ? recommendationsFeed.value!.entries : []
  )

  // Mount reads without `force`; Refresh passes `force: true`.
  async function refreshRecommendations(
    opts: TrackerGetRecommendationsOptions = {}
  ): Promise<TrackerRecommendationsResult> {
    const res = await window.api.trackerGetRecommendations(opts)
    if (res.trackerId === null) recommendationsFeed.value = null
    // A failed or dropped build (null) keeps the feed already shown for that tracker.
    else if (res.entries !== null || recommendationsFeed.value?.trackerId !== res.trackerId)
      recommendationsFeed.value = { trackerId: res.trackerId, entries: res.entries ?? [] }
    return res
  }

  function syncStatusFor(id: TrackerId | null): TrackerSyncStatus {
    return (id && syncByTracker.value[id]) || EMPTY_SYNC_STATUS
  }

  function queueLengthFor(id: TrackerId | null): number {
    if (!id) return 0
    return queueLengthByTracker.value[id] ?? syncByTracker.value[id]?.queueLength ?? 0
  }

  function triggerSync(id: TrackerId): Promise<void> {
    return window.api.trackerTriggerSync(id)
  }

  function applySyncStatus(id: TrackerId, status: TrackerSyncStatus): void {
    syncByTracker.value = { ...syncByTracker.value, [id]: status }
    queueLengthByTracker.value = { ...queueLengthByTracker.value, [id]: status.queueLength }
  }

  function load(id: TrackerId): void {
    void refreshRates(id).catch(() => {})
    // Eager: a persisted `sessionExpired` must reach the UI at launch.
    void refreshSyncStatus(id).catch(() => {})
  }

  function drop(id: TrackerId): void {
    bump(epoch, id)
    bump(queueGen, id)
    inflight.delete(id)
    ratesByTracker.value = without(ratesByTracker.value, id)
    queuedAfterByTracker.value = without(queuedAfterByTracker.value, id)
    syncByTracker.value = without(syncByTracker.value, id)
    queueLengthByTracker.value = without(queueLengthByTracker.value, id)
    friendsByTracker.value = without(friendsByTracker.value, id)
    friendsSources.value = without(friendsSources.value, id)
    if (recommendationsFeed.value?.trackerId === id) recommendationsFeed.value = null
    // Main ends a review whose account went away; so does the sheet.
    clearReconcileBackground(id)
    reconcileStates.value = without(reconcileStates.value, id)
    reconcilePicks.value = without(reconcilePicks.value, id)
    if (reconcileOpenFor.value === id) reconcileOpenFor.value = null
    const states: typeof rateStates.value = {}
    for (const [malId, byTracker] of Object.entries(rateStates.value)) {
      states[Number(malId)] = without(byTracker, id)
    }
    rateStates.value = states
  }

  // ---- Held titles ----------------------------------------------------------
  // Only titles a view holds keep a `tracker:get-rate` result, so a long drain
  // never turns into one live read per item per tracker. `differs` is measured
  // against the primary, so any event for a held title refetches every
  // connected tracker. Refetches are coalesced per title, and the latest round
  // wins.
  const holds = new Map<number, number>()
  const titleGen = new Map<number, number>()
  const scheduled = new Set<number>()

  function scheduleRefetch(malId: number): void {
    if (!holds.has(malId) || scheduled.has(malId)) return
    scheduled.add(malId)
    queueMicrotask(() => {
      scheduled.delete(malId)
      void refetchTitle(malId)
    })
  }

  function refetchHeld(): void {
    for (const malId of holds.keys()) scheduleRefetch(malId)
  }

  async function refetchTitle(malId: number): Promise<void> {
    if (!holds.has(malId)) return
    const gen = (titleGen.get(malId) ?? 0) + 1
    titleGen.set(malId, gen)
    const reads = connected.value.map(async (id) => {
      const e = epoch.get(id) ?? 0
      try {
        return { id, e, ok: true as const, result: await window.api.trackerGetRate(id, malId) }
      } catch {
        return { id, e, ok: false as const, result: null }
      }
    })
    const results = await Promise.all(reads)
    if (titleGen.get(malId) !== gen || !holds.has(malId)) return
    const next = { ...(rateStates.value[malId] ?? {}) }
    for (const r of results) {
      if (!r.ok || (epoch.get(r.id) ?? 0) !== r.e || !isConnected(r.id)) continue
      next[r.id] = r.result
    }
    rateStates.value = { ...rateStates.value, [malId]: next }
  }

  /** Keep `malId`'s per-tracker rate state live; call the returned function on unmount. */
  function holdTitle(malId: number): () => void {
    holds.set(malId, (holds.get(malId) ?? 0) + 1)
    if (holds.get(malId) === 1) scheduleRefetch(malId)
    let released = false
    return () => {
      if (released) return
      released = true
      const n = (holds.get(malId) ?? 1) - 1
      if (n > 0) {
        holds.set(malId, n)
        return
      }
      holds.delete(malId)
      titleGen.set(malId, (titleGen.get(malId) ?? 0) + 1)
      const states = { ...rateStates.value }
      delete states[malId]
      rateStates.value = states
    }
  }

  function rateStateFor(id: TrackerId, malId: number): TrackerRateResult | null {
    return rateStates.value[malId]?.[id] ?? null
  }

  // ---- Accounts --------------------------------------------------------------
  // The one payload → state step for both `tracker:list-accounts` and
  // `tracker:accounts-changed`. Fields that ride on the same payload join it.
  function applyAccountsPayload(next: TrackerAccountsState): void {
    accounts.value = next.accounts
    primary.value = next.primary
    mirror.value = next.mirror
    featureSources.value = next.featureSources
    newTrackerCardsEnabled.value = next.newTrackerCardsEnabled === true
    secondTrackerEnabled.value = next.secondTrackerEnabled === true
    primaryCapable.value = next.primaryCapable ?? []
    accountsLoaded.value = true
  }

  function applyAccounts(next: TrackerAccountsState): void {
    const before = new Map(
      accounts.value.flatMap((a) => (a.user ? [[a.trackerId, a.user.id] as const] : []))
    )
    const prevPrimary = primary.value
    const prevPrimaryUser = prevPrimary ? before.get(prevPrimary) : undefined
    const wasLoaded = accountsLoaded.value
    applyAccountsPayload(next)
    // Main ends every review on a primary change, or a logout or switch on the
    // primary (#774): their background rows and summaries go with them.
    const primaryUser = next.accounts.find((a) => a.trackerId === primary.value)?.user?.id
    if (wasLoaded && (primary.value !== prevPrimary || primaryUser !== prevPrimaryUser)) {
      const ids = new Set([
        ...Object.keys(reconcileTargets.value),
        ...Object.keys(reconcileFinished.value)
      ]) as Set<TrackerId>
      for (const id of ids) clearReconcileBackground(id)
    }

    let changed = false
    for (const id of before.keys()) {
      if (!isConnected(id)) {
        drop(id)
        changed = true
      }
    }
    for (const a of next.accounts) {
      if (a.user === null) continue
      const prevUser = before.get(a.trackerId)
      if (prevUser === a.user.id) continue
      // A switch on a tracker that stays connected is a drop, then a reload.
      if (prevUser !== undefined) drop(a.trackerId)
      load(a.trackerId)
      changed = true
    }
    if (changed || primary.value !== prevPrimary) refetchHeld()
  }

  // ---- Broadcasts ------------------------------------------------------------
  void window.api.onTrackerRateUpdated(({ trackerId, entry }) => {
    if (!isConnected(trackerId)) return
    const list = ratesByTracker.value[trackerId] ?? []
    const idx = list.findIndex((e) => e.malId === entry.malId)
    const nextList = idx >= 0 ? list.map((e, i) => (i === idx ? entry : e)) : [...list, entry]
    ratesByTracker.value = { ...ratesByTracker.value, [trackerId]: nextList }
    scheduleRefetch(entry.malId)
  })
  void window.api.onTrackerRatesRefreshed(({ trackerId, entries }) => {
    if (!isConnected(trackerId)) return
    ratesByTracker.value = { ...ratesByTracker.value, [trackerId]: entries }
    // A wholesale refresh can move a held title's values, and so its
    // `differs`, with no rate update.
    refetchHeld()
  })
  void window.api.onTrackerOfflineQueueChanged(({ trackerId, length, queuedAfter }) => {
    if (!isConnected(trackerId)) return
    bump(queueGen, trackerId)
    const prev = queuedAfterByTracker.value[trackerId] ?? {}
    queuedAfterByTracker.value = { ...queuedAfterByTracker.value, [trackerId]: queuedAfter }
    queueLengthByTracker.value = { ...queueLengthByTracker.value, [trackerId]: length }
    // A queued-only change (a drain settling an item, a discard, a copy) emits
    // no rate update, so the held result would never refresh otherwise.
    for (const malId of holds.keys()) {
      if (!sameValues(prev[malId], queuedAfter[malId])) scheduleRefetch(malId)
    }
  })
  void window.api.onTrackerSyncStatus(({ trackerId, status }) => {
    if (!isConnected(trackerId)) return
    applySyncStatus(trackerId, status)
  })
  // One source's cards: the other source's stay as they are.
  void window.api.onTrackerFriendsRefreshed(({ trackerId, cards }) => {
    if (!isConnected(trackerId)) return
    friendsGen.set(trackerId, (friendsGen.get(trackerId) ?? 0) + 1)
    friendsByTracker.value = { ...friendsByTracker.value, [trackerId]: cards }
  })
  // Only the current `forYou` source's rebuild replaces the feed.
  void window.api.onTrackerRecommendationsRefreshed(({ trackerId, entries }) => {
    if (trackerId !== featureSource('forYou')) return
    recommendationsFeed.value = { trackerId, entries }
  })
  // The review's read and apply progress (#708): the read phase's counts are
  // kept for the sheet's bar, and `start` answers with its rows once the read
  // ends. A re-read of a loaded review shows as reading from its first event
  // while its `start` is in flight; a read event that lands after `start`
  // answered is stale (#773). An apply event refreshes the open sheet's rows,
  // and moves its target's progress, the sheet open or not (#774).
  void window.api.onTrackerReconcileProgress((e) => {
    if (e.phase === 'read') {
      reconcileReadProgress.value = { ...reconcileReadProgress.value, [e.trackerId]: e }
      const state = reconcileStates.value[e.trackerId]
      if (state && state.phase !== 'reading' && (reconcileStarting.get(e.trackerId) ?? 0) > 0) {
        reconcileStates.value = {
          ...reconcileStates.value,
          [e.trackerId]: { ...state, phase: 'reading' }
        }
      }
      return
    }
    onReconcileApplied(e)
    scheduleReconcileRefresh(e.trackerId)
  })
  // Details aren't the account's, so they land whether or not it is connected.
  void window.api.onTrackerDetailsUpdated(({ trackerId, malId, details }) => {
    detailsByTracker.value = {
      ...detailsByTracker.value,
      [trackerId]: { ...detailsByTracker.value[trackerId], [malId]: details }
    }
  })

  // A broadcast that lands while the first read is pending is newer than it.
  let accountsSeq = 0
  void window.api.onTrackerAccountsChanged((next) => {
    accountsSeq++
    applyAccounts(next)
  })

  const initSeq = accountsSeq
  void window.api
    .trackerListAccounts()
    .then((next) => {
      if (accountsSeq === initSeq) applyAccounts(next)
    })
    // No accounts to wait for: the detail panel stays hidden and Continue
    // uses local progress, as a failed Shikimori user read did.
    .catch(() => {
      accountsLoaded.value = true
    })

  return {
    accounts,
    primary,
    accountsLoaded,
    mirror,
    featureSources,
    detailsByTracker,
    newTrackerCardsEnabled,
    secondTrackerEnabled,
    primaryCapable,
    openReconcile,
    reconcileOpenFor,
    reconcileStates,
    reconcileErrors,
    reconcileReadProgress,
    reconcilePicks,
    reconcileTargets,
    reconcileBackground,
    reconcileFinished,
    anyReconcileFinished,
    dismissReconcileFinished,
    openReconcileSheet,
    closeReconcile,
    refreshReconcile,
    setReconcilePick,
    applyReconcile,
    cancelReconcile,
    reviewAfterConnect,
    multiAccount,
    mirrorOn,
    setPrimary,
    setMirror,
    setFeatureSource,
    copyFromPrimary,
    defaultFeatureSource,
    ratesByTracker,
    queuedAfterByTracker,
    syncByTracker,
    connected,
    anyAccount,
    anyActiveSession,
    primaryRates,
    cardRateFor,
    aggregateSyncState,
    featureSource,
    canAutoDl,
    detailsFor,
    ratesFor,
    rateFor,
    rateStateFor,
    holdTitle,
    refreshRates,
    refreshSyncStatus,
    refreshOfflineQueueLength,
    syncStatusFor,
    queueLengthFor,
    triggerSync,
    friendsByTracker,
    friendsSources,
    friends,
    refreshFriends,
    recommendations,
    recommendationsTrackerId,
    refreshRecommendations
  }
})
