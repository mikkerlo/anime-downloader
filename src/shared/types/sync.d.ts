// Shared domain types — mergeable watch state (#572, epic #563).
// Ambient globals (see anime.ts header).

// When and where a field last changed. `origin` is this install's `installId`,
// `'shikimori'` for a value observed on the server, or `'legacy'` for a clock
// projected from a row written before clocks existed.
interface SyncClock {
  at: number
  origin: string
}

// A `starred` / `priority` clock. `deleted: true` is the tombstone an unstar or
// unprioritise leaves behind.
interface SyncMembershipClock extends SyncClock {
  deleted?: true
}

type SyncRateField = 'episodes' | 'status' | 'score' | 'rewatches'

interface SyncRateFieldClock extends SyncClock {
  value: number | string
}

// `watchProgress[key].sync`. Absent on a legacy row; present (possibly `{}`) on
// every row written since #572.
interface WatchProgressSync {
  position?: SyncClock
  watched?: SyncClock
}

// What a `watch-progress:save` was made for. Only `'playback'` moves
// `sync.position`.
type WatchProgressSaveSource = 'playback' | 'choice' | 'mark'

// The `syncMeta` store key.
interface SyncMeta {
  // Keyed by smotret `animeId`.
  titles: Record<string, { starred?: SyncMembershipClock; priority?: SyncMembershipClock }>
  priorityOrder?: SyncClock
  // Keyed `"<shikimoriUserId>:<malId>"`.
  rates: Record<string, Partial<Record<SyncRateField, SyncRateFieldClock>>>
  // Fields of a newer writer's `SyncDoc` that this version doesn't know,
  // kept so the next projection writes them back verbatim (#572).
  unknown?: {
    doc?: Record<string, unknown>
    titles?: Record<string, Record<string, unknown>>
  }
}

// --- SyncDoc v1: the projection of local watch state that a Shared Library
// carries (S5 #573 serializes it, S9 #584 merges it). Frozen by #572; a change
// follows the version rule: `stateMinor` for an added optional field whose
// absence has a defined meaning and whose rule is silent, `stateVersion` for
// anything else.

// A field and the clock of its last change.
interface SyncField<T> {
  value: T
  at: number
  origin: string
}

// An unstar or unprioritise of a title, in `SyncDoc.tombstones`.
interface SyncTombstone {
  deleted: true
  at: number
  origin: string
}

// Rule 1's value: the resume point and the translation it belongs to.
interface SyncWatchPosition {
  position: number
  duration: number
  translationId?: number
}

interface SyncWatchEntry {
  position: SyncField<SyncWatchPosition>
  watched: SyncField<boolean>
  // Rule 3: earliest non-null wins; it needs no clock.
  watchedAt: number | null
}

interface SyncRateState {
  malId: number
  episodes: SyncField<number>
  status: SyncField<string>
  score: SyncField<number>
  rewatches: SyncField<number>
}

// One episode's detection, without the local `filePath`: `file` is the
// identity this PC matches against its own file before taking the entry.
interface SyncSkipEpisode {
  file: { translationId: number; fileSize: number }
  episodeLabel: string
  durationSec: number
  hashesPerSec: number
  op: SkipRange | null
  ed: SkipRange | null
}

interface SyncSkipState {
  algorithm: ShowSkipDetections['algorithm']
  analyzedAt: number
  episodeCount: number
  perEpisode: Record<string, SyncSkipEpisode>
}

// One title's state. Keys this version doesn't know are kept verbatim.
interface SyncTitleState {
  // Keyed by `episodeInt`, an opaque string (`"12.5"` included).
  watch?: Record<string, SyncWatchEntry>
  starred?: SyncField<true>
  priority?: SyncField<true>
  rate?: SyncRateState
  // Rule 11: the dismissed continue-watching `episodeInt`s, sorted. A 3-way
  // set merge, so it carries no clock.
  dismissed?: string[]
  // Rule 12: a cache, merged per episode by file identity; no clock.
  skip?: SyncSkipState
  [unknownField: string]: unknown
}

interface SyncDoc {
  stateVersion: 1
  stateMinor: number
  installId: string
  // In-scope titles only, keyed by smotret `animeId`.
  titles: Record<string, SyncTitleState>
  // In-scope ids only, in the local priority order.
  priorityOrder: SyncField<string[]>
  // Unstar / unprioritise tombstones of in-scope titles.
  tombstones: Record<string, { starred?: SyncTombstone; priority?: SyncTombstone }>
  [unknownField: string]: unknown
}

// A clock moved back to now on import because it was too far in the future.
interface SyncClampReport {
  path: string
  at: number
  clampedTo: number
}

// --- The merge runner (S9 #584) -------------------------------------------------

// Where a Shikimori-bound merge value came from: a library leg (or a raise its
// flips caused), or an S10 (#585) resolution of a conflict those libraries
// were parties to.
type SyncProvenance = { libraryId: string } | { resolution: string; libraryIds: string[] }

// `export`: S6e's (#586) state step for a With metadata export.
type SyncTrigger = 'attach' | 'plug' | 'online' | 'login' | 'manual' | 'prepare' | 'export'

interface SyncLibraryResult {
  libraryId: string
  drive: 'ok' | 'skipped' | 'error'
  driveReason?:
    | 'unavailable'
    | 'read-only'
    | 'videos-only'
    | 'foreign'
    | 'write-failed-read-only'
    | 'io'
    | 'unreadable'
  // A non-Shikimori owner's library has `shikimori: 'skipped'` with no reason,
  // and its leg in `tracker` (#715).
  shikimori: 'ok' | 'skipped' | 'error'
  shikimoriReason?: 'offline' | 'logged-out' | 'claim' | 'foreign' | 'auth' | 'network' | 'api'
  /** The owner tracker's leg of a library a non-Shikimori account owns (#715). */
  tracker?: { id: TrackerId; status: SyncLegStatus; reason?: SyncLegReason }
  counts: { applied: number; conflicts: number; clamped: number }
  // §2 step 2: skipped while user edits are queued.
  waitingMalIds: number[]
  // Path F entries written in this run.
  rewatchesSuperseded: number
  /**
   * Set whenever the library leg's rollback check ran (#789): `behind` is the
   * in-scope fields whose drive value was older than this PC's base, and
   * `written` whether this run's drive write landed (it heals them).
   */
  olderReplica?: { behind: number; written: boolean }
  /**
   * The derived leg the renderer reads (#715): from `shikimori*` on a Shikimori
   * leg, from `tracker` otherwise. The runner adds it to what it hands out
   * (the run-finished broadcast, a run's result, `status`); never logged.
   */
  leg?: SyncLeg
}

type SyncLegStatus = 'ok' | 'skipped' | 'error'
/** `config`: the tracker needs setup (MyAnimeList's client ID, #702). */
type SyncLegReason =
  | 'offline'
  | 'logged-out'
  | 'claim'
  | 'foreign'
  | 'auth'
  | 'network'
  | 'api'
  | 'config'

interface SyncLeg {
  tracker: TrackerId
  status: SyncLegStatus
  reason?: SyncLegReason
}

interface SyncRunResult {
  runId: string
  trigger: SyncTrigger
  // Every attached library, in attach order.
  libraries: SyncLibraryResult[]
}

/** `shared-library:sync-now`: every library, or one title's libraries restricted to it. */
interface SyncNowRequest {
  libraryId?: string
  animeId?: number
}

/** `sync:get-status`: runs in flight, and each library's last result and held conflicts. */
interface SyncStatus {
  running: string[]
  libraries: Record<string, { last: SyncLibraryResult | null; needReview: number }>
}

type SyncConflictFieldPath =
  | `watch.${string}.watched`
  | 'rate.episodes'
  | 'rate.status'
  | 'rate.score'
  | 'rate.rewatches'

/**
 * One held conflict, keyed by (ownerScope, animeId, fieldPath): in
 * `userData/sync-state/conflicts.json` for a Shikimori owner, in
 * `conflicts-<provider>.json` for another tracker's (#715).
 */
interface SyncConflictRecord {
  id: string
  // A Shikimori owner's numeric id; another tracker's string `userId` (#715).
  ownerScope: number | string
  animeId: string
  fieldPath: SyncConflictFieldPath
  // `local`, `library:<id>`, `shikimori`.
  parties: Record<string, unknown>
  // Each leg's base value (`library:<id>` / `shikimori`).
  bases: Record<string, unknown>
  at: Record<string, SyncClock>
  // The party with the newest `at`, or null (equal or missing, and every "both rose" rewatch).
  suggestion: string | null
  reason: string
  firstSeenRunId: string
  lastSeenRunId: string
}

// --- The review sheet and the history (S10 #585) ---------------------------------

/**
 * A review-sheet choice: a party's value (`local` is Keep mine; a
 * `library:<id>` or `shikimori` party is Keep theirs), Combine (`rate.episodes`
 * and `watched` only), or the decision-6 answer to "one rewatch or two?".
 */
type SyncConflictChoice =
  | { kind: 'party'; party: string }
  | { kind: 'combine' }
  | { kind: 'rewatches'; count: 1 | 2 }

interface SyncConflictOption {
  choice: SyncConflictChoice
  value: unknown
}

/** One library a held conflict touches: a party to it, or holding its title in scope. */
interface SyncConflictLibrary {
  libraryId: string
  name: string
  // A party to the conflict (`library:<id>` in `parties`); otherwise it agrees with this PC.
  involved: boolean
  available: boolean
}

/** `sync:list-conflicts`: a held conflict and what the review sheet shows for it. */
interface SyncConflictItem extends SyncConflictRecord {
  /** The tracker whose file holds the record, and its party key; absent for Shikimori (#715). */
  tracker?: TrackerId
  title: { name: string; poster: string | null; episodes: number | null }
  libraries: SyncConflictLibrary[]
  options: SyncConflictOption[]
  // Owner decision 6: "Was this one rewatch or two?" (One / Two, no suggestion).
  rewatchQuestion: boolean
}

interface SyncResolveResult {
  resolved: string[]
  failed: { id: string; reason: string }[]
  // What a resolution couldn't write now, in plain words (an unplugged drive, a title out of scope).
  notes: { id: string; text: string }[]
}

/** `sync:list-history`: entries older than `before` (a log `at`), newest first. */
interface SyncHistoryRequest {
  before?: number
  limit?: number
  libraryId?: string
}

interface SyncHistoryEntry {
  key: string
  kind: 'run' | 'resolution' | 'rewatch-superseded' | 'shikimori-rejected' | 'tracker-rejected'
  at: number
  trigger?: SyncTrigger
  libraries: { libraryId: string; name: string }[]
  summary: string
  // The expandable lines: silent changes, raises, waiting MAL ids, clamps, conflicts resolved elsewhere.
  details: string[]
}

interface SyncHistoryPage {
  entries: SyncHistoryEntry[]
  // The `before` of the next page, or null at the end of the log.
  nextBefore: number | null
}

interface SyncApplyReport {
  // Field paths written to the local store.
  applied: string[]
  // Field paths left as they were, and why. The caller does not advance its
  // base for these, so they are retried.
  unapplied: { path: string; reason: string }[]
  clamped: SyncClampReport[]
}
