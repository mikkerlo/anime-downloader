import * as net from 'net'
import * as tls from 'tls'
import { createHash } from 'crypto'
import { EventEmitter } from 'events'
import * as applyRule from '../shared/syncplay-apply-rule'

// The version we claim on the outbound Hello (#233) — a wire-protocol claim,
// not our app version. Three constraints bind it, and `docs/syncplay.md`
// carries the server-side mechanism behind each:
//   1. >= the server's `RECENT_CLIENT_THRESHOLD`, which upstream bumps to the
//      release's own version every release — headroom is zero, so the nag
//      returns on the first server shipping 1.7.7 and the fix is this line.
//   2. Strictly numeric dotted (`N.N.N`); a suffixed value kills the handshake
//      rather than merely degrading the MOTD.
//   3. *String*-compares >= '1.5.0' (`CHAT_MIN_VERSION`), a different
//      comparator from the MOTD gate's tuple compare — a future '1.10.0'
//      passes that one and silently fails this one.
// Never add `realversion`: the server prefers it over `version` when present.
const SYNCPLAY_WIRE_VERSION = '1.7.6'
const HEARTBEAT_MS = 1000
// How long `applyInFlight` may withhold our pause claim (#513). One heartbeat:
// the renderer's own push after an apply normally retires the marker within an
// IPC hop, so this only bounds the case where the snapshot never catches up
// (a `play()` refused by autoplay policy, a renderer that died mid-apply).
const APPLY_IN_FLIGHT_TTL_MS = HEARTBEAT_MS
// Room-list poll (#221). The `List` reply is the only refresh path we have for
// membership: `Set: {user}` broadcasts cover changes that happen while we are
// connected, but a frame lost to a mid-reconnect gap, a peer that died without
// a clean disconnect, and a peer moved into our room by `RoomManager.moveWatcher`
// (which re-broadcasts nothing) all leave the roster wrong until the next
// reconnect. 15 s rather than something tighter because the reply is *not*
// room-scoped: the default `RoomManager` builds it from every watcher on the
// server, so a busy public server answers with tens of KB of which we keep one
// room. A separate interval rather than a modulo counter inside the heartbeat —
// the heartbeat is latency-sensitive at 1 s, and coupling the two would make the
// poll cadence drift with it.
const LIST_POLL_MS = 15000
const MAX_RECONNECT_ATTEMPTS = 5
const RECONNECT_BASE_MS = 1000
// Pre-ready protocol garbage detection (#215): a handshake that has produced
// this many JSON parse failures, or received this many bytes without a single
// valid message, is not talking to a Syncplay server. The threshold is >1 so a
// benign malformed MOTD line can't abort a working handshake; post-ready a
// corrupt line keeps today's skip-and-log behavior (a live session shouldn't
// die on one bad frame).
const GARBAGE_PARSE_FAILURE_LIMIT = 5
const GARBAGE_BYTE_CAP = 64 * 1024
const GARBAGE_REASON = 'Server sent data that is not Syncplay protocol — is this a Syncplay server?'
// Handshake watchdog (#215): 8 s, deliberately strictly below the Settings
// test button's 10 s renderer timer — equal intervals would make the visible
// message depend on an IPC race, and the renderer's copy is the uninformative
// "Timed out after 10s". Still an order of magnitude above a real
// three-round-trip handshake. Also always beats the OS SYN timeout (~130 s),
// so `connect ETIMEDOUT` is unreachable pre-ready — deliberate: the
// `connecting` wording below is faster and clearer.
const WATCHDOG_MS = 8000
// A local player pushes a snapshot every second (`syncplay:local-snapshot`).
// Older than this and nothing is driving playback here — the Watch Together
// view joins a room with no player at all, and closing the player stops the
// pushes — so our `snapshot` is not a playstate we may assert. 5× the push
// cadence: long enough that a stuttering renderer never flips us to spectator
// mid-playback.
//
// It is *five* heartbeats, not "one or two" as this comment claimed until #288
// — and that arithmetic was the whole of the bug: for five seconds after a
// close the heartbeat kept asserting a frozen position, which won
// `Room.getPosition()`'s min() and dragged every peer back by up to 5 s in one
// step. This threshold stays what it always was — the **de-adoption /
// new-player-detection** horizon (`updateSnapshot()`'s stale gap,
// `maybeReassertSeek()`'s guard) — and asserting is now gated on the tighter
// `PLAYBACK_ASSERT_STALE_MS` below. See sendStateMessage().
const PLAYBACK_STALE_MS = 5000
// The horizon for *asserting* a playing snapshot, distinct from the de-adoption
// horizon above (#288). "Do not assert 'playing at P' when P has not moved
// since the last time we said it" — a claim that is impossible for a live
// player and is exactly what wins the election. Past this we fall through to
// the spectator mirror instead; `hasLivePlayback()` is deliberately untouched,
// so de-adoption and new-player detection still happen at 5 s.
//
// Both ends of 2000 are tight, so neither is a round number:
//
//  - **Ceiling ~2.5 s.** The worst frame a watching peer receives lands roughly
//    N + one election period + one one-way delay behind its own element, and
//    that must stay under the renderer's 3.0 s apply rule or the close still
//    produces the yank this exists to remove. Measured over a 50 ms/direction
//    link: at 3000 four frames cross the rule, at 2500 none do.
//  - **Floor ~1.5 s.** The push cadence is ~1 s in every *playing* case — a
//    playing element pushes off `timeupdate`, a media event that is not
//    timer-throttled, behind the renderer's 900 ms floor — plus IPC and timer
//    jitter. Below that a single dropped push demotes a live viewer.
//
// Why 2× the push cadence where PLAYBACK_STALE_MS picked 5× for the same class
// of concern: since #279 the cost of a *wrong* demotion changed. A live client
// demoted for one tick mirrors at a dead heat and moves the room by exactly
// 0.0000 against a forward-compensating server, where before it started a
// ratchet. The 5× margin was buying protection against a consequence #279
// removed.
//
// Freshness here is *push recency*, not playhead movement: a stalled-but-
// pushing element (buffering, MSE refill) still stamps `lastSnapshotAt` at
// 1 Hz and keeps asserting its frozen position exactly as it does today. That
// is #284's side of the boundary, deliberately.
export const PLAYBACK_ASSERT_STALE_MS = 2000
// How close to the room our local position must be before we start asserting
// it. The same 3 s the renderer's apply rule seeks past on an ordinary state: at
// or under it the renderer wouldn't move us anyway, so we have converged. A
// freshly mounted <video> starts at {0, paused} and the renderer pushes that
// snapshot before the first remote State has seeked it, so without this the
// player path re-creates the very bug the spectator rule fixes.
export const ADOPT_TOLERANCE_S = applyRule.APPLY_TOLERANCE_S
// The tolerance of the echo guard in sendLocalState(): a local "seek" this close
// to the position we last handed the renderer is the element finishing that
// apply, not the user. Since #524 it is also the pause edge's tolerance in the
// apply rule itself. Both values live in src/shared/syncplay-apply-rule.ts,
// beside the rule both processes call, so main's echo-target arming and the
// renderer's apply cannot drift apart; re-exported here so main's importers
// keep their path. The reasoning for each value is written there.
export const ECHO_SEEK_EPSILON_S = applyRule.ECHO_SEEK_EPSILON_S
// Ceiling on the one-way delay `handleState()` will back-date the room's
// arrival stamp by (#279). `serverRtt / 2` is the only clock-offset-free
// estimate of that delay we have, and it is a *measurement*: the rig produces
// `serverRtt = 1.05 s` on a 100 ms link the moment the server echoes our
// `clientLatencyCalculation` verbatim instead of correcting for its own hold —
// the mirror image of the phantom forward delay `consumeServerLatencyEcho()`
// exists to spare the server, and precisely what a `#223`-class server does. An
// unclamped half of that back-dates the anchor by 0.525 s and puts our mirror
// that far *above* the room, where it cannot win min() but can defeat
// `isAdopted()`'s drift test.
//
// 0.25 s is chosen against two things at once. It is one twelfth of
// ADOPT_TOLERANCE_S, so a fully saturated clamp moves the two drift tests that
// read this anchor by under 9 % of their tolerance and can never be the term
// that flips one; and 0.25 s one-way is 0.5 s round trip, past which a 1 Hz
// protocol with a 3 s apply rule has larger problems than its anchor. The
// inflation sample sits 2.1x outside it, which is the point: the clamp has to
// bind on that sample or it is decorative.
//
// Clamped *at the use site*, deliberately. The tempting one-liner is to narrow
// the inbound acceptance window (`rtt > 0 && rtt < 5`), but `serverRtt` is also
// the `+ serverRtt / 2` in `compensated`, hence `lastRemoteRoomState`, hence
// the ffmpeg `-ss` seed (#275) — and the `clientRtt` we advertise to the
// server. `serverRtt` itself is untouched by #279.
export const MAX_ROOM_ANCHOR_LAG_S = 0.25
// How long a non-self room state may be projected forward before
// `getRoomPosition()` stops trusting it (#262 review). Unlike `lastRoomState`,
// which every periodic refreshes, `lastRemoteRoomState` is refreshed only by a
// state that clears handleState()'s guards — so "nothing has refreshed it" is
// the normal steady state of a room nobody else is driving, and the projection
// would otherwise walk a frozen value forward for the life of the session. A
// peer that is driving produces one such state per second (the server's own
// `SERVER_STATE_INTERVAL`, re-broadcast with `setBy` naming them), so 15 s is
// 15 missed refreshes: far past a lost frame or a re-election blip, far short
// of a spawn target that has drifted anywhere interesting. It also bounds the
// error of the one shape the roster test below cannot see — a room *we* paused,
// whose echo dies at the self-guard with `paused: false` still stored.
const ROOM_POSITION_MAX_AGE_MS = 15000
// How far the room has to be from us before a pending seek is re-asserted
// (#252). The reference uses SEEK_THRESHOLD = 1 s (constants.py:70), but ours
// has to survive our own measurement noise: `snapshot` refreshes on the
// renderer's 1 s push while `projectedRoomPosition()` advances by wall time, so
// a room that *has* adopted us still reads up to ~1 s of divergence — at 1 s we
// would re-assert forever against a room that already agrees. ADOPT_TOLERANCE_S
// is the number the rest of the system already calls "converged": under it
// `isAdopted()` latches and, off a pause edge, the apply rule moves nobody. A
// user seek shorter than that which a forced update crossed is lost, as upstream
// loses it: handleState() hands that frame over unrewritten, and on a pause the
// renderer snaps to it, so both peers end on the pauser's frame (#537).
export const SEEK_REASSERT_TOLERANCE_S = ADOPT_TOLERANCE_S
// Bounds on a pending seek intent (#252). Recovery normally lands on the first
// attempt — the frame right behind the ack that lifts the server's ignore flag
// — so three is "the first try plus two forced updates crossing us", and 5 s is
// five heartbeats, well past any RTT on which the deaf window exists at all.
// Both exist because an *unbounded* sticky doSeek is a permanent fight with the
// renderer's 3 s apply rule: a room that will never adopt us (a peer holding
// the min(), a paused controller) would otherwise get a doSeek every second for
// the rest of the session.
const SEEK_REASSERT_MAX_ATTEMPTS = 3
const SEEK_REASSERT_TTL_MS = 5000

function watchdogWording(phase: AttemptPhase): { long: string; short: string } {
  // In `connecting` nothing has been written to the socket yet (the probe goes
  // out inside the 'connect' handler), so "no reply received" would report a
  // missing reply to a message never sent. Neither form carries a "Connection
  // closed" prefix — that would be factually false here, *we* closed the
  // socket — and neither attributes the silence: a client-side hang produces
  // the same observation as a mute server.
  const secs = `${WATCHDOG_MS / 1000}s`
  if (phase === 'connecting') {
    return {
      long: `Could not establish a TCP connection within ${secs} — the host may be unreachable or the port filtered`,
      short: `could not establish a TCP connection within ${secs}`
    }
  }
  return {
    long: `No reply received in ${secs} while in ${phase}`,
    short: `no reply received in ${secs} while in ${phase}`
  }
}
const DEBUG = process.env.SYNCPLAY_DEBUG === '1' || process.env.SYNCPLAY_DEBUG === 'true'

function log(...args: unknown[]): void {
  if (DEBUG) console.log('[syncplay]', ...args)
}

export interface SyncplayConfig {
  host: string
  port: number
  room: string
  username: string
  password?: string
  autoReconnect: boolean
}

export type SyncplayState =
  | 'idle'
  | 'connecting'
  | 'tls-probing'
  | 'tls-handshake'
  | 'hello-sent'
  | 'ready'
  | 'reconnecting'
  | 'disconnected'

export interface SyncplayConnectionStatus {
  state: SyncplayState
  host?: string
  port?: number
  room?: string
  username?: string
  tls?: boolean
  error?: string
}

export interface SyncplaySnapshot {
  position: number
  paused: boolean
}

export interface SyncplayFileInfo extends FollowShortMarker {
  animeId: number
  malId: number | null
  episodeInt: string
  translationId: number | null
  canonicalName: string
  duration: number
  /** Set by the renderer on the **first** file push of each composable mount
   *  (#236). Main has no honest source for "this push comes from a new player":
   *  `canonicalName` is stable across a re-push, and snapshot staleness reads
   *  "live" for the whole of PLAYBACK_STALE_MS after the previous player
   *  closed. The renderer knows it exactly. Never reaches the wire —
   *  `sendSetFile()` builds the outbound `Set: {file}` field by field.
   *
   *  Since #307 a same-episode reopen *also* trips `identityChanged`, because
   *  `playerClosed()` nulls `currentFile` on the way out and `undefined !==
   *  name` is true. That is redundancy rather than a replacement: the two
   *  signals disagree on every path where the close never landed (a crash, a
   *  kill, a close whose session ID did not match), and `newPlayer` is the one
   *  that is right on all of them. */
  newPlayer?: boolean
  /** Identifies the `useSyncplayClient` mount that produced this announcement
   *  (#307). Generated once per mount, so every push from one player — the
   *  duration re-push, the in-player translation switch, the
   *  transition-into-ready re-announce on a reconnect — carries the same value
   *  and a new player carries a different one. Main stores it beside
   *  `currentFile` and `playerClosed()` clears the file **only** for a close
   *  quoting it back; see `playerClosed()` for why the rest of that handler
   *  stays unconditional. Renderer→main only — like `newPlayer`, it never
   *  reaches the wire, because `sendSetFile()` builds the `Set: {file}` object
   *  field by field. */
  playerSessionId?: string
  /** Set only on the push that follows an in-player episode change (#486): `'local'` when this
   *  user pressed next/prev, `'auto-advance'` when the end-of-episode countdown fired (#512),
   *  `'follow'` when the player is walking to a peer's episode. One-shot: the renderer consumes it
   *  on the watcher push, so a later re-push of the same file never carries it. `setFile()` acts
   *  on it only when `canonicalName` changed, drops the snapshot for every value, and sends the
   *  file-change seek for `'local'` and `'auto-advance'`. Never stored in `currentFile` and never
   *  on the wire. */
  episodeSwitch?: SyncplayEpisodeSwitch
}

export interface SyncplayRemoteState {
  paused: boolean
  position: number
  setBy: string | null
  doSeek: boolean
  crossedOurChange?: boolean // #544: only ever `true`; see src/shared/types/syncplay.d.ts
}

export interface SyncplayRoomUser {
  username: string
  file: { name: string; duration: number; size?: number } | null
  isReady?: boolean
  animeDlAppMeta?: {
    animeId: number
    malId: number | null
    episodeInt: string
    translationId: number | null
  } & FollowShortMarker
}

export interface SyncplayRemoteEpisode extends FollowShortMarker {
  animeId: number
  malId: number | null
  episodeInt: string
  translationId: number | null
  canonicalName: string
  fromUser: string
}

export interface SyncplayRoomEvent {
  level: 'info' | 'warn' | 'error' | 'chat'
  text: string
}

type JsonObject = Record<string, unknown>

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function md5Hex(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex')
}

// Field-wise comparisons for handleList()'s emit gate (#221). Both sub-objects
// are rebuilt on every reply, so a reference compare is `false` every time and
// would silently reinstate emit-always with a green test.
function sameRosterFile(a: SyncplayRoomUser['file'], b: SyncplayRoomUser['file']): boolean {
  if (!a || !b) return a === b
  return a.name === b.name && a.duration === b.duration && a.size === b.size
}

// `extractAppMeta()` is the single writer on both assemblers, so this could be a
// stringify — spelled out because the enclosing user object is *not* safe that
// way. The optional `followShortOf` (#506) is checked in the first arm: two metas
// that differ there take `a === b`, false, so a marker flip is a roster change.
function sameAppMeta(
  a: SyncplayRoomUser['animeDlAppMeta'],
  b: SyncplayRoomUser['animeDlAppMeta']
): boolean {
  if (!a || !b || a.followShortOf !== b.followShortOf) return a === b
  return (
    a.animeId === b.animeId &&
    a.malId === b.malId &&
    a.episodeInt === b.episodeInt &&
    a.translationId === b.translationId
  )
}

// The five phases a single connection attempt walks through. `lastAttemptPhase`
// tracks the furthest one the *current* attempt reached — `status.state` can't
// be used for close reasons because on the default auto-reconnect config the
// close that produces the final disconnected status belongs to a retry, whose
// state has already been overwritten to 'reconnecting' (#215).
const ATTEMPT_PHASES = [
  'connecting',
  'tls-probing',
  'tls-handshake',
  'hello-sent',
  'ready'
] as const satisfies readonly SyncplayState[]
type AttemptPhase = (typeof ATTEMPT_PHASES)[number]

// Long form fills status.error on its own; the short form goes after the
// "Max reconnect attempts reached — " prefix so the message stays one sentence.
const PHASE_CLOSE_REASON: Record<AttemptPhase, { long: string; short: string }> = {
  connecting: {
    long: 'Connection closed before it was established',
    short: 'never established'
  },
  'tls-probing': {
    long: 'Server closed the connection during the TLS probe — it may not be a Syncplay server, or may not support TLS (Syncplay 1.6.3+ required)',
    short: 'no reply to TLS probe'
  },
  'tls-handshake': {
    long: 'Server closed the connection during the TLS handshake',
    short: 'TLS handshake incomplete'
  },
  'hello-sent': {
    long: 'Server closed the connection during login without a reply',
    short: 'no reply to login'
  },
  ready: {
    long: 'Connection to the server was lost',
    short: 'connection lost'
  }
}

export class SyncplayClient extends EventEmitter {
  private config: SyncplayConfig | null = null
  private socket: net.Socket | tls.TLSSocket | null = null
  private rxBuffer = ''
  private status: SyncplayConnectionStatus = { state: 'idle' }

  private heartbeatTimer: NodeJS.Timeout | null = null
  private listPollTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectAttempts = 0

  private snapshot: SyncplaySnapshot = { position: 0, paused: true }
  // When the renderer last pushed a real playback snapshot. 0 = never, i.e. no
  // player has ever driven this session (joined from the Watch Together view).
  // Guards every outbound playstate assertion — see sendStateMessage().
  private lastSnapshotAt = 0
  // The room's own playstate as the server last reported it, kept raw (no RTT
  // compensation — this goes back out on the wire). Lets a spectator echo the
  // room instead of asserting a position it doesn't have.
  private lastRoomState: { position: number; paused: boolean; at: number } | null = null
  // The last room state that made it *past* the echo guards in handleState() —
  // the same frame we hand the renderer as a `remote-state`, carrying the same
  // RTT compensation. Deliberately a second field rather than a read of
  // `lastRoomState` above: that one is recorded above the guards on purpose, so
  // a user alone in a room has one (their own reported position echoed back),
  // and seeding a spawn from it would re-break the solo-room case
  // `roomOwnsPlayhead()` exists to protect. Session-scoped like `lastRoomState`,
  // plus **keyed** to the file it was reported for — the room's position belongs
  // to that file and to no other (#262, #276).
  //
  // The key replaces a blind clear in `setFile()`, which was the same idea in a
  // mechanism that destroyed the value instead of scoping it: on a *first* open
  // `currentFile` is `null`, so the identity check fired unconditionally and the
  // single push that makes the read legal was the push that wiped the field. The
  // seed was dead on exactly the path it exists for. Keying it says the same
  // thing without the destruction — episode 2 cannot read episode 1's position
  // because the key does not match, not because something raced to null it.
  //
  // `canonicalName: null` means "this state arrived while no player had
  // announced anything" — a state that describes the **room**, not any file of
  // ours. `setFile()` adopts that one, once, gated on the roster.
  private lastRemoteRoomState: {
    canonicalName: string | null
    position: number
    paused: boolean
    at: number
  } | null = null
  // Whether local playback has converged with the room. False for a freshly
  // opened file — its <video> reports {0, paused} until the first remote State
  // seeks it — so that startup state is never asserted at the room.
  private playbackAdopted = false
  // Whether the server has told us who is in *our* room on this socket (#236).
  // Deliberately not "a List frame arrived": handleList() returns early on a
  // payload it cannot key to our room (#223), and an unkeyable reply seats us
  // alone — as a positive adoption signal that would assert our position over
  // a populated room. Set only past that guard. Per socket, not per session:
  // roomUsers survives a reconnect on purpose (it is the member list), but a
  // roster minted before an outage cannot list a peer who joined during it, so
  // its *freshness* is cleared in resetTransportState() and re-earned from the
  // reply to finishHandshake()'s {List: null}.
  private rosterReceived = false
  // The last position we emitted to the renderer as a remote state, i.e. the
  // value it seeks the element to. The element reports exactly this back once
  // the seek completes — that's the echo, and it's the only reliable way to
  // tell it apart from a user seek.
  private lastAppliedRemotePosition: number | null = null
  // "We just handed the renderer a pause flip it has not reported back yet" (#513).
  //
  // Set by `armApplyInFlight()` for a `remote-state` whose `paused` differs from
  // `snapshot.paused`. Until the renderer applies it and pushes a fresh snapshot,
  // `snapshot.paused` is the *pre-apply* value, and a heartbeat or re-assert in
  // that gap asserts it — the server, no longer ignoring us once `sendAck()` has
  // gone out, takes it as a pause change and undoes the room's pause (or
  // resume), `setBy` us. While set, `buildPlaystate()` sends position only, the
  // no-claim shape the mirror uses.
  //
  // Two clear rules, and neither is "any `updateSnapshot()`":
  //  - `sendLocalState()` clears it — a real local press replaces whatever the room
  //    told us and carries its `paused` — except through a contradicting seek (#544).
  //  - `updateSnapshot()` clears it only when the pushed `paused` equals the
  //    emitted one. Renderer pushes are unordered relative to `remote-state`, so a
  //    `timeupdate` or 1 s interval push sent *before* the renderer handled the
  //    frame carries the old `paused`; clearing on it would re-open the race one
  //    IPC hop later.
  // Plus `APPLY_IN_FLIGHT_TTL_MS`, read in `buildPlaystate()` and measured from
  // the first emit of the flip, not the latest.
  private applyInFlight: { paused: boolean; at: number } | null = null
  // An unresolved user seek (#252): the user moved the playhead and the room
  // has not come with us yet. Session-scoped, like `playbackAdopted` — a seek
  // is *more* likely to be unresolved after a reconnect, not less, so
  // resetTransportState() deliberately does not touch it.
  //
  // Deliberately holds no position. The re-assert reads the live snapshot at
  // send time, exactly as the reference does (client.py:261, :331 both pass
  // getPlayerPosition()): by the time recovery fires the user has played on
  // from the seek target, and replaying the target would seek the room — and,
  // through the broadcast, the user — backwards by the elapsed playback, with
  // Room.getPosition()'s min() over watchers amplifying the stale value into
  // the room's own position.
  private seekIntent: { at: number; attempts: number } | null = null
  private currentFile: SyncplayFileInfo | null = null
  // Which `useSyncplayClient` mount `currentFile` belongs to (#307). Written
  // and cleared in lockstep with it, and for the same reason it is not
  // session-scoped: a reconnect re-announces the *same* player's file
  // (finishHandshake()), so the pairing has to outlive the socket. `null` means
  // "the file on record predates the ID" — an announcement from a renderer that
  // has not been updated, or none at all — and `playerClosed()` treats that as
  // unmatchable rather than as a wildcard.
  private currentPlayerSessionId: string | null = null
  private serverMotd = ''
  private tlsUpgraded = false
  // Garbage-detection counters: per-attempt (reset in resetTransportState(),
  // so attempts 1–4 can't accumulate onto a healthy attempt 5) but deliberately
  // NOT reset by the TLS upgrade — plaintext-phase garbage counts toward the
  // same attempt's verdict even though upgradeToTls() swaps rxBuffer/sockets.
  private garbageParseFailures = 0
  private garbageBytes = 0
  private sawValidMessage = false
  private roomUsers: SyncplayRoomUser[] = []
  private ownIsReady = true

  private clientIgnoreCounter = 0
  private pendingClientAck = 0
  private pendingServerAck = 0
  // What a peer's forced update handed the renderer when it crossed our own
  // unacked change (#494): set at the remote-state emit for a frame that was
  // foreign and counter-bearing while `pendingClientAck !== 0`, and spent by the
  // next counter-bearing *self* frame. That frame is the server's verdict on our
  // own change, ordered after the peer's, and past the crossing it is no longer
  // a no-op echo: the element now holds the peer's state, so dropping our echo
  // leaves us on a state the server has already replaced (the flap of #494).
  // The pair, not `this.snapshot`, is the comparand: the renderer pushes at most
  // every SNAPSHOT_MIN_INTERVAL_MS, so in the same slice the snapshot still
  // reads our own pre-crossing change. Cleared in resetTransportState() and by
  // every new discrete change (sendLocalState(), sendFileChangeSeek()), so it
  // can never let the echo of a *later* own `doSeek` through (#220).
  private crossedByForeign: { position: number; paused: boolean; at: number } | null = null
  private lastAppliedRoomEpisode: string | null = null

  private serverRtt = 0
  // The server's own `ping.latencyCalculation` from the last inbound State, and
  // the wall-clock moment it arrived (#231). We echo it back so the server can
  // measure its round trip to us — but because our sends are timer-driven we
  // hold it for up to a heartbeat, so the echo carries `ts + hold` rather than
  // `ts` (see consumeServerLatencyEcho). The two are written as a pair and
  // consumed as a pair; a timestamp paired with a stale arrival time reports the
  // wrong hold. Per-socket: a timestamp minted by the previous socket would
  // report the outage duration as the RTT, so both reset in
  // resetTransportState() alongside serverRtt.
  private lastServerLatencyCalculation: number | null = null
  private lastServerLatencyArrivalMs = 0
  // Per-attempt detail slots for the disconnect reason (#213/#215). All three
  // reset in openSocket() — never in resetTransportState(), which runs at the
  // top of onSocketClose() before the reason is composed — so the surfaced
  // detail always belongs to the *last* attempt, whatever kind it is. The
  // errorless close always has a phase reason to fall back on, which is what
  // allows lastSocketError to be per-attempt instead of #213's session scope.
  private lastSocketError: string | null = null
  // Text of a non-escalated server Error frame, recorded only pre-ready: it
  // exists to explain login-phase closes ("Room name is invalid" then FIN must
  // not read "without a reply"). Post-ready frames stay room-events only.
  private lastServerError: string | null = null
  private lastAttemptPhase: AttemptPhase = 'connecting'
  // Watchdog state. The timer is per-socket (cleared in resetTransportState()
  // like the other timers, so attempt N's watchdog can never fire into attempt
  // N+1); the detail and fired flag are per-attempt detail slots (reset in
  // openSocket() — resetTransportState() runs at the top of onSocketClose(),
  // before the reason is composed, and would erase them).
  private watchdogTimer: NodeJS.Timeout | null = null
  private watchdogDetail: { long: string; short: string } | null = null
  private watchdogFired = false
  // What the last emitted `connection-status` carried for the projected fields
  // (#228, #281) — the detector's reference, and the reason it costs at most
  // one extra emit per real flip rather than one per heartbeat.
  private lastEmittedProjection: {
    playbackAdopted: boolean
    roomPaused: boolean
    outOfFile: boolean
  } | null = null
  // Re-entry guard: `setStatus()` is called from the detector, and anything
  // that reached back into the detector from there would recurse.
  private emittingProjection = false

  connect(config: SyncplayConfig): void {
    this.disconnectInternal(false)
    this.config = config
    this.reconnectAttempts = 0
    this.lastAppliedRoomEpisode = null
    this.openSocket()
  }

  disconnect(): void {
    this.disconnectInternal(true)
  }

  getStatus(): SyncplayConnectionStatus & ReturnType<SyncplayClient['statusProjection']> {
    return { ...this.status, ...this.statusProjection() }
  }

  // The renderer-visible facts that live in fields of their own rather than in
  // `status` (#228, #281), overlaid on every emit and every read:
  //
  //  - `playbackAdopted` scopes the renderer's pending-pause hold to the window
  //    where main's own ack protection is off (`sendLocalState()` returns
  //    pre-adoption, so nothing bumps `pendingClientAck` and `handleState()`
  //    drops nothing).
  //  - `roomPaused` is `lastRoomState.paused`, recorded *above* handleState()'s
  //    `setBy`-null / self-`setBy` / unacked guards. The renderer almost never
  //    sees the echo of its own pause — during a hold we are the lagging
  //    watcher by construction, so the server's min() re-election keeps `setBy`
  //    ours and the state is dropped as self — so this projection is the only
  //    deterministic way it learns its pause reached the room.
  //  - `outOfFile` is *which* de-adoption this is (#281, slice B).
  //    `playbackAdopted: false` alone cannot tell "converging" from "the room
  //    is somewhere I cannot go", and the renderer needs the second answer for
  //    both halves of its pause rule: the arming condition for the pending
  //    pause, and the resume it now refuses.
  //
  // Projections, never stored fields. `tearDown()` clears all three underlying
  // values with no `setStatus()` call anywhere on that path, so a mirrored copy
  // would keep announcing session 1's `true` through the whole of session 2's
  // pre-adoption window — the exact window the renderer's arming condition
  // reads.
  //
  // `outOfFile` is therefore **recomputed here** rather than storing the
  // boolean handleState()'s predicate decided on — same rule, and the other
  // obvious source is worse: `isAdopted()` is a *mutator* (its roster latch and
  // its drift latch both write the flag), which is why `isRoomVoice()` reads the
  // raw flag rather than going through it, and a status read that silently
  // latches adoption would be a new bug class.
  //
  // The `!playbackAdopted` conjunct is what lets this skip handleState()'s
  // drift test rather than duplicate it: at the ordinary end of an episode the
  // drift conjunct kept us adopted, so this is inert there for free — no second
  // calibration, and no dependence on `snapshot.position`, which keeps moving
  // under a level read while the de-adoption is a decision taken once on a tick.
  //
  // `!rosterSaysAlone()` is the same conjunct the de-adoption itself carries,
  // and it is here for the same reason plus one: this is a *level* read, so
  // without it a solo client reports the divergence for the whole window
  // between its first inbound `State` and the heartbeat that latches adoption
  // on the roster-alone branch — a flip the renderer would act on in a room
  // where nobody can override anything. Keeping the two in step is also what
  // makes this projection mean "the state the de-adoption creates" rather than
  // an independently-derived predicate that happens to agree most of the time.
  private statusProjection(): {
    playbackAdopted: boolean
    roomPaused: boolean
    outOfFile: boolean
  } {
    const room = this.lastRoomState
    return {
      playbackAdopted: this.playbackAdopted,
      roomPaused: room?.paused === true,
      outOfFile:
        !this.playbackAdopted && !this.rosterSaysAlone() && this.roomPastEndOfOwnFile(room) !== null
    }
  }

  // No projection has a setter to hook: `playbackAdopted` is written at seven
  // sites — `setFile()`'s new-player reset, `updateSnapshot()`'s stale-gap
  // reset, `playerClosed()` (#288), `tearDown()`, `handleState()`'s out-of-file
  // de-adoption, and `isAdopted()`'s two latching writes — and `lastRoomState`
  // inside handleState(), none of which is a status transition, so without this
  // the renderer would only learn about a flip on the next unrelated
  // `setStatus()` — which in a steady session never comes.
  // Compare against what was last *emitted* and re-emit on a difference.
  //
  // Called from the heartbeat tick **after** `sendStateMessage()`, so the latch
  // that call's own `buildPlaystate()` → `isAdopted()` just flipped announces on
  // the same tick rather than a second later, and from `handleState()` right
  // after the `lastRoomState` write.
  private emitStatusIfProjectionChanged(): void {
    if (this.emittingProjection) return
    const next = this.statusProjection()
    const last = this.lastEmittedProjection
    // `outOfFile` is compared here too, and it is not decoration (#281, slice
    // B): the join-mid-episode shape is a client that is *already* de-adopted
    // when the out-of-range room state lands, so `playbackAdopted` does not
    // flip and `roomPaused` does not move. A third field nothing else moves
    // would never trigger a `setStatus({})`, and the renderer's pause rule would
    // never engage on the primary case.
    if (
      last &&
      last.playbackAdopted === next.playbackAdopted &&
      last.roomPaused === next.roomPaused &&
      last.outOfFile === next.outOfFile
    ) {
      return
    }
    this.emittingProjection = true
    try {
      // Empty patch: `setStatus` merges, so `state`/`error`/room identity are
      // preserved and only the overlay changes.
      this.setStatus({})
    } finally {
      this.emittingProjection = false
    }
  }

  getRoomUsers(): SyncplayRoomUser[] {
    return this.roomUsers.map((u) => ({ ...u }))
  }

  // Where the room is *right now*, or null when the room does not own the
  // playhead: no live session, or no non-self state seen for the current file
  // (#262). The MKV/MSE open reads this to seed the ffmpeg spawn, which is a
  // decision the renderer cannot make — `useSyncplayClient` is player-scoped
  // and subscribes to `remote-state` behind two IPC round-trips, while
  // `prepareMkvForPlayback` runs behind one, so on the dominant path (join a
  // room, open a local .mkv) the renderer has nothing parked yet.
  //
  // Projected, not raw: a spawn is corrected only by another spawn — the very
  // respawn this exists to remove — where an *apply* is corrected by the next
  // 1 Hz state. The renderer never holds the value long enough to go stale
  // either, since main computes it at reply time.
  // Bounded on two axes, because the field this projects is refreshed only by a
  // state that reaches handleState()'s emit (#262 review) — a non-self state,
  // or since #277 a pre-adoption mirror-sourced one. It therefore stops being
  // refreshed the moment the last peer leaves the room, and its `paused` flag
  // stops tracking the room whenever the server elects *us* as the `setBy` and
  // we are adopted — our own pause comes back self-`setBy` and dies at
  // handleState()'s guard, leaving `paused: false` stored for a room that is
  // standing still. (Adopted is the production shape for that one: the user who
  // paused the room has a player and has converged, by construction.) Unbounded, the
  // projection walked both forward with wall time for as long as the session
  // lived (a room at 600 answered 2400 after half an hour alone, and 900 after
  // five minutes paused), and that number reaches ffmpeg's `-ss`. Since #275
  // main refuses a target at or past the probed duration and opens at 0, but
  // that is a floor, not a reason to hand it garbage: unbounded, such a target
  // does not fail — ffmpeg's Matroska demuxer clamps the input seek to the last
  // keyframe and emits the final GOP, so the session opens parked at the last
  // frame and auto-advances to the next episode. `null` is the safe answer: it
  // is only the saved position, i.e. the pre-#262 behaviour.
  //
  // The roster test is `isAdopted()`'s idiom, *including* its `rosterReceived`
  // guard: "the roster is empty" and "the roster has not arrived" are different
  // answers (#236), and on a server whose `List` reply we cannot key to our room
  // (#223) the second one is permanent. Reading an unknown roster as "alone"
  // would disable this outright there, so the age cap carries that case alone —
  // no longer on the grounds that "only a peer can set a non-self state", which
  // #277 ends: a pre-adoption mirror-sourced state refreshes this field too, and
  // the server elected *us* onto it. It still carries it because that class is
  // itself gated on `rosterReceived && peers > 0` (`isRoomVoice()`), so on
  // exactly the #223 server nothing but a genuinely foreign state ever reaches
  // the emit — and a *fresh* foreign state is still its own proof that a peer
  // exists.
  //
  // Scoped to the caller's file rather than merely ordered against it (#272
  // review), and since #276 that scoping is a **conjunction of two guards
  // pointing in opposite directions**, not one guard plus a clear:
  //
  //  - the caller-scope guard refuses a read naming a file main is not on. It
  //    is the one that covers a read for a file we have **left** — peer state
  //    stored under ep 1, `setFile(ep 2)`, then a read naming ep 1: the key
  //    below matches there, and without this line the answer is ep 1's stale
  //    room position instead of `null`.
  //  - the key match refuses a *state* reported for a different file. It is the
  //    one that covers the switch — main on ep 2, state stored under ep 1.
  //
  // Neither subsumes the other and neither is belt. Before #276 the second job
  // was done by `setFile()`'s blind clear, which made the property one of
  // *ordering*: on a fresh mount for a different episode it rested on
  // `useSyncplayClient`'s `onMounted` push landing ahead of `PlayerView`'s own
  // `onMounted`, which it does today only by the two `getSetting` awaits in
  // front of this read. Removing one of those inverted it silently — and worse,
  // the clear also fired on a *first* open, where it destroyed the very value
  // the seed exists for. The key makes both structural.
  getRoomPosition(canonicalName: string): number | null {
    if (this.status.state !== 'ready') return null
    if (!this.currentFile || this.currentFile.canonicalName !== canonicalName) return null
    const room = this.lastRemoteRoomState
    if (!room) return null
    if (room.canonicalName !== canonicalName) return null
    if (this.rosterReceived) {
      const alone = this.roomUsers.filter((u) => u.username !== this.config?.username).length === 0
      if (alone) return null
    }
    if (Date.now() - room.at > ROOM_POSITION_MAX_AGE_MS) return null
    return this.projectedRoomPosition(room)
  }

  setFile(file: SyncplayFileInfo): void {
    // Both resets below mean one thing — "a *new player* is announcing itself"
    // — and neither signal says it alone (#236). File identity catches an
    // episode switch but not, on its own, a same-episode reopen: `canonicalName`
    // is `"{animeName} - {episode}"` with no translation component, so closing
    // the player and picking another translation from the detail view re-pushes
    // a byte-identical name at a brand-new <video> sitting at 0. `newPlayer`
    // says it exactly, and its *absence* is what tells a re-push apart — the
    // duration-known push (PlayerView's onDurationChange), the in-player
    // translation switch and the transition-into-ready push on a reconnect all
    // come from the same, still-live player.
    //
    // Since #307 the reopen usually trips `identityChanged` as well, because a
    // matching `playerClosed()` nulls `currentFile` and `undefined !== name`.
    // That is belt-and-braces, not a reason to retire `newPlayer`: the file
    // survives every close that does *not* match — a crash, a kill, a stale
    // mount's close whose session ID is a previous mount's — and on those the
    // reopen is back to a byte-identical name against a live-looking snapshot
    // clock, which is exactly the case `newPlayer` was added for.
    const identityChanged = this.currentFile?.canonicalName !== file.canonicalName
    const isNewPlayer = identityChanged || file.newPlayer === true
    // Nothing is dropped here any more (#276). The room's position is keyed to
    // the file it was reported for, so `getRoomPosition()` refuses episode 1's
    // state for an episode 2 read on its own — and the blind clear this replaces
    // was the bug: on a *first* open `currentFile` is `null`, so it fired
    // unconditionally and wiped the field in the same push that made the read
    // legal, leaving the join-time seed dead on the one path it exists for.
    //
    // What is left is the one key the read can never match by itself: `null`,
    // meaning the state arrived while no player had announced anything. That
    // state describes the **room**, and on a first open it is exactly the value
    // we want, so the announce adopts it — once, and only while it is still the
    // unkeyed one. Everything else is left alone; the key already answers it.
    //
    // Adoption is **checked, not assumed**. "The room was already on this
    // content" is the premise, and the flow it targets — join Watch Together
    // with no player, sit in the room, then open something — is also the flow
    // most likely to open content the room is *not* on. The roster already
    // carries what decides it. Compared on `animeId` + `episodeInt` only, never
    // `translationId`: `canonicalName` has no translation component, and two
    // peers on different translations of the same episode share a playhead
    // legitimately. Permissive where the roster is silent — no peer publishing
    // `animeDlAppMeta` (a vanilla Syncplay peer, or a `List` we could not key to
    // our room, #223) means "unknown", not "contradicted" — because refusing
    // without positive proof would disable the feature outright against
    // non-app peers, which is the worse default. A contradicted state is left
    // unkeyed rather than nulled: the read already refuses it, and a later
    // announce that *does* match may still adopt it inside the age cap.
    if (this.lastRemoteRoomState?.canonicalName === null) {
      const peerMetas = this.roomUsers
        .filter((u) => u.username !== this.config?.username)
        .map((u) => u.animeDlAppMeta)
        .filter((m): m is NonNullable<typeof m> => !!m)
      const contradicted =
        peerMetas.length > 0 &&
        !peerMetas.some((m) => m.animeId === file.animeId && m.episodeInt === file.episodeInt)
      if (!contradicted) {
        this.lastRemoteRoomState = {
          ...this.lastRemoteRoomState,
          canonicalName: file.canonicalName
        }
      }
    }
    if (isNewPlayer) this.remoteSeekInFlight = null
    // A different <video> is back at 0: it has to converge on the room again before it may assert,
    // or its startup play/pause/seeked events yank the room to 0 through the previous one's latch.
    if (isNewPlayer) this.playbackAdopted = false
    // The intent belonged to the player that made the seek (#252). A different
    // <video> at 0 has no unresolved seek of its own, and re-asserting the old
    // one would stamp doSeek on the new element's startup position.
    if (isNewPlayer) this.seekIntent = null
    // An in-player episode change (#486). The snapshot still holds the outgoing
    // episode's position, and the heartbeat's drift check would re-adopt us on
    // it and publish that number under the new file. Dropped for both
    // directions; the renderer stops pushes from the outgoing element until the
    // new one has metadata.
    const episodeSwitch = identityChanged ? file.episodeSwitch : undefined
    if (episodeSwitch) {
      this.snapshot = { position: 0, paused: true }
      this.lastSnapshotAt = 0
    }
    const { episodeSwitch: _consumed, ...stored } = file
    void _consumed
    this.currentFile = stored
    // Paired with the file, never inferred from it (#307). A renderer that
    // sends no ID stores `null`, which `playerClosed()` cannot match — so the
    // fallback for an un-plumbed caller is "clear nothing", i.e. head's
    // behaviour, rather than "clear on any close".
    this.currentPlayerSessionId = file.playerSessionId ?? null
    // The renderer's readiness is player-scoped and only pushes on a change, so
    // a player closed mid-buffer leaves main stuck at isReady:false: the next
    // player starts its closure at `true`, hits the equality guard, and sends
    // nothing. That pins us as "Buffering" in every peer's roster and holds
    // their ready gate down for the rest of the session. A new player is ready
    // until it says otherwise — and only a new player: an unguarded reset let a
    // re-push landing mid-buffer put `Set: {ready: {isReady: true}}` on the
    // wire, telling peers we were buffered when we were not and releasing their
    // ready gate.
    if (isNewPlayer && !this.ownIsReady) this.setReady(true)
    if (this.status.state === 'ready') this.sendSetFile(stored)
    if (episodeSwitch === 'local' || episodeSwitch === 'auto-advance') {
      this.sendFileChangeSeek(episodeSwitch)
    }
  }

  // Force the room to 0 after our own in-player episode change (#486), as the
  // reference client does on a playlist change. A `doSeek` playstate runs the
  // server's `Room.setPosition`, which overwrites every watcher's stored
  // position through `forcePositionUpdate`, so no peer's old-episode number can
  // win the min() vote after it. Without it the room carries no file identity
  // and keeps electing positions from the previous episode.
  //
  // The playstate is built here and handed to `buildPlaystate()` as an
  // override. It must never reach that method's own branches: the snapshot was
  // just cleared and `setFile()` de-adopted us, so the plain
  // `sendStateMessage({doSeek: true})` takes the mirror branch and emits
  // `lastRoomState.position` (the old episode's number) with a forced seek on
  // top, which the server writes into every watcher.
  //
  // Only for `'local'` and `'auto-advance'`. A follower navigates after the
  // presser has started playing from 0, so a second seek would rewind the
  // presser. Skipped while the room has told us nothing: nothing in it is stale yet.
  //
  // `'local'` keeps the room's `paused` (#496). `'auto-advance'` sends playing
  // (#512): by the time the countdown fires the room is paused only because the
  // episode ended, every peer's `ended` reported paused, and nothing else
  // remembers why. The countdown is the one origin that knows.
  private sendFileChangeSeek(origin: 'local' | 'auto-advance'): void {
    if (this.status.state !== 'ready') return
    const room = this.lastRoomState
    if (!room) return
    const paused = origin === 'auto-advance' ? false : room.paused
    this.lastAppliedRemotePosition = null
    this.clientIgnoreCounter += 1
    this.setPendingClientAck('seek')
    this.crossedByForeign = null
    log('file-change seek', origin, 'counter=', this.clientIgnoreCounter, 'paused=', paused)
    this.sendStateMessage({ doSeek: true, override: { position: 0, paused } })
    this.armFileChangeInFlight() // #502, on both origins
  }

  setReady(isReady: boolean): void {
    this.ownIsReady = isReady
    if (this.status.state === 'ready') this.sendSetReady(isReady)
    this.updateOwnReadinessInRoom()
  }

  private updateOwnReadinessInRoom(): void {
    if (!this.config) return
    const me = this.roomUsers.find((u) => u.username === this.config!.username)
    if (me) {
      if (me.isReady === this.ownIsReady) return
      me.isReady = this.ownIsReady
    } else {
      this.roomUsers.push({ username: this.config.username, file: null, isReady: this.ownIsReady })
    }
    this.emit('room-users', this.roomUsers.slice())
  }

  sendLocalState(payload: {
    paused: boolean
    position: number
    cause: 'play' | 'pause' | 'seek'
  }): void {
    this.snapshot = { position: payload.position, paused: payload.paused }
    this.lastSnapshotAt = Date.now()
    // A real local press replaces what the room just told us (#513); see `seekKeepsApplyInFlight()`.
    if (payload.cause === 'seek') this.remoteSeekInFlight = null
    if (!this.seekKeepsApplyInFlight(payload)) this.applyInFlight = null
    // These arrive from the <video> element's own play/pause/seeked events,
    // which a freshly opened player fires at ~0 while it loads — before any
    // remote state has been applied, so the renderer has registered no
    // operation that would classify them as its own and they reach us as the
    // user's. That is not the user driving the room, and treating it as such is
    // what pulled everyone back to 0 on "Join & watch". Until we have
    // converged, such an event changes nothing on the wire: no assertion, and
    // no ignore-counter bump either — the counter makes handleState() drop
    // inbound states, which would starve the very convergence we're waiting
    // for and desync the session outright.
    if (!this.isAdopted()) {
      log('local-state (pre-adoption, not sent)', payload.cause, 'pos=', payload.position)
      return
    }
    // Belt to the renderer's braces: a seek that lands where the room already
    // is carries no intent — it is the element finishing the seek we applied
    // *from* the room. Re-asserting it with doSeek hands the peer their own
    // position back, drags the room to a stale point if it has moved on, and
    // bumps the ignore counter so inbound states get dropped. Live sessions
    // showed exactly this: `local-state seek pos=309.228948` answering
    // `remote-state position: 309.2289481359405 setBy: mikkerlo`.
    // Compared against the position we *handed the renderer*, not the room's
    // projected one: the element reports back exactly what it was told to seek
    // to, however long it took, while the room has moved on in the meantime.
    if (
      payload.cause === 'seek' &&
      this.lastAppliedRemotePosition !== null &&
      Math.abs(payload.position - this.lastAppliedRemotePosition) < ECHO_SEEK_EPSILON_S
    ) {
      log('local-state (seek echoes an applied remote state, not sent) pos=', payload.position)
      this.lastAppliedRemotePosition = null
      return
    }
    // Asserting makes our position the room's, which retires any in-flight
    // target, unless this is a pause that crossed it (#515), which asserts at it
    // instead: see `retireAppliedTarget()`.
    this.retireAppliedTarget(payload)
    // Below both silent exits above on purpose (#252): a seek the adoption gate
    // or the echo guard dropped was never asserted at the room, so it carries
    // no intent to re-assert. A second seek simply re-arms — last write wins,
    // and since the re-assert reads the live snapshot rather than a parked
    // target, "the newest seek" and "where the user is now" are the same value.
    // A play/pause deliberately does *not* clear it: the playhead is still
    // where the user put it, the room still has not taken it, and the recovery
    // frame carries the current `paused` anyway.
    if (payload.cause === 'seek') this.seekIntent = { at: Date.now(), attempts: 0 }
    this.clientIgnoreCounter += 1
    this.setPendingClientAck(payload.cause)
    this.crossedByForeign = this.fileChangeInFlight = null
    log(
      'local-state',
      payload.cause,
      'counter=',
      this.clientIgnoreCounter,
      'pos=',
      payload.position
    )
    this.sendStateMessage({ doSeek: payload.cause === 'seek' })
  }

  updateSnapshot(snap: SyncplaySnapshot): void {
    // A push arriving after a stale gap is a *different* <video>, not the old
    // one continuing: reopening the same episode gets a fresh element at 0 and
    // setFile()'s identity check can't see it (same canonicalName). Re-converge
    // before asserting; a false positive re-adopts on the next tick.
    if (!this.hasLivePlayback()) {
      this.playbackAdopted = false
      // Same reasoning as setFile()'s clear (#252), for the case setFile()
      // cannot see: reopening the same episode gets a fresh element under a
      // byte-identical canonicalName.
      this.seekIntent = null
    }
    // Only a push that has caught up retires the markers (#513, #818): one sent before the renderer
    // handled the frame carries the old values, and must not re-arm the heartbeat with them.
    this.retireRemoteSeek(snap.position)
    if (this.applyInFlight && snap.paused === this.applyInFlight.paused) this.applyInFlight = null
    this.snapshot = snap
    this.lastSnapshotAt = Date.now()
  }

  // The player is gone — said out loud rather than inferred from silence
  // (#288). `useSyncplayClient`'s onBeforeUnmount is the only emitter, and the
  // session lives on, so this clears the player-scoped fields
  // tearDown() does and nothing else: the snapshot clock, so buildPlaystate()
  // falls through to the mirror on the *very next* heartbeat instead of
  // asserting a frozen position for up to PLAYBACK_STALE_MS; the adoption
  // latch, so a player that reopens has to converge again before it may
  // assert; and the seek intent, which belonged to the player that made it.
  //
  // All three, not two. Clearing `lastSnapshotAt` alone leaves the latch set
  // for a reopen that setFile() cannot see (a same-episode reopen re-pushes a
  // byte-identical canonicalName); clearing `playbackAdopted` alone leaves the
  // frozen snapshot assertable the moment the drift latch re-adopts.
  //
  // `seekIntent` is cleared *here* rather than left to maybeReassertSeek()'s
  // `!hasLivePlayback()` branch, which does drop it — but a State later, and
  // that tick is not free. `handleState()` captures `seekIntentWasLive` above
  // its `maybeReassertSeek()` call, so on the one frame in between the emitted
  // position is rewritten to `this.snapshot.position` — the closed player's
  // frozen position, the exact value this event exists to retire — and the
  // `lastRemoteRoomState` write is skipped, which leaves `getRoomPosition()`
  // answering a staler room for the reopen's `-ss` seed. It also keeps the
  // invariant the emit's `doSeek` argument rests on: *every* writer of
  // `playbackAdopted = false` nulls the intent beside it, so `isRoomVoice`
  // (gated on `!playbackAdopted`) and a live intent cannot coincide. Clearing
  // only the flag here would have made this the first writer to break it.
  //
  // **Those three are unconditional — no timestamp compare, no arrival-order
  // test, no session compare**, and that rests on a renderer-side invariant
  // rather than a runtime check: `PlayerView` is the only mount site of
  // `useSyncplayClient` and is mounted under `v-if="playerState"` (`App.vue`),
  // keyed per open by `openSeq` (#790), with no `<KeepAlive>`, so a close tears the
  // component down — and runs `onBeforeUnmount` synchronously — *before* any
  // reopen can mount the next one. The close's `invoke` and the reopen's
  // `setFile({newPlayer: true})` are then two calls on one renderer's IPC
  // queue, in that order. A reopen re-establishes adoption through `setFile()`'s
  // own `isNewPlayer` path, not through this handler declining to act. If that
  // mount site ever gains a `<KeepAlive>`, a `key` that swaps rather than tears
  // down, or a second mount site, this clear can land on a live player and
  // de-adopt it — cheap (one `setFile` re-adopts) but no longer free. The
  // staleness threshold above is correct without this event either way, which is
  // why it, not this, is the primary fix.
  //
  // ------------------------------------------------------------------------
  // The second half is **session-gated**, and the asymmetry is the whole design
  // of #307. The channel now carries the `playerSessionId` of the mount that is
  // closing, and only the file/wire effect consults it:
  //
  //   | effect                                        | gated? |
  //   |-----------------------------------------------|--------|
  //   | lastSnapshotAt / playbackAdopted / seekIntent  | no     |
  //   | currentFile + the stored ID, and Set:{file:null} | yes  |
  //
  // Gating the first three would reinstate #288: a close that mismatches would
  // be ignored, and main would keep asserting a dead mount's frozen snapshot
  // into the room for the rest of `PLAYBACK_ASSERT_STALE_MS`. So they run
  // **above** the mismatch return, always.
  //
  // What makes the split safe in the other direction is that the two effects
  // repair differently. The unconditional reset is self-healing in one push:
  // `isAdopted()`'s drift latch re-adopts a live player on its next snapshot,
  // which is the cost the #288 characterisation test already pins. Clearing the
  // file is *not* self-healing — nothing re-announces a file on a snapshot;
  // `sendSetFile()` has exactly two callers, this class's `setFile()` and
  // `finishHandshake()`'s reconnect re-announce — so a mis-aimed clear would
  // silently drop a live player out of the room's election with no path back
  // until the user switched episode. Hence the guard, on the one effect that
  // needs it.
  //
  // A `null` stored ID is unmatchable rather than a wildcard, so a renderer
  // that never sends one keeps head's behaviour exactly.
  //
  // `Set: {file: null}` is the reference's own clear: `protocols.py:605-606`
  // hands the null straight to `Watcher.setFile`, whose `if file_ and "name" in
  // file_:` guard makes `None` safe and stores it, and `Watcher.__lt__`
  // (`server.py:834-839`) then stops that watcher displacing a file-bearing one
  // with a known position. `{}` would *not* clear — it is non-`None` membership.
  // Sent only when the session is `ready`; a matching close with no socket still
  // clears locally, which is what stops `finishHandshake()` re-advertising the
  // dead player's file on the next reconnect.
  playerClosed(playerSessionId?: string): void {
    log('player closed — dropping the snapshot claim', { playerSessionId })
    this.lastSnapshotAt = 0
    this.playbackAdopted = false
    this.seekIntent = this.remoteSeekInFlight = null
    if (!playerSessionId || playerSessionId !== this.currentPlayerSessionId) return
    log('player closed — dropping the file claim', { file: this.currentFile?.canonicalName })
    this.currentFile = null
    this.currentPlayerSessionId = null
    if (this.status.state === 'ready') this.sendClearFile()
  }

  private tearDown(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.stopHeartbeat()
    this.stopListPolling()
    if (this.socket) {
      try {
        this.socket.removeAllListeners()
        this.socket.destroy()
      } catch {
        // ignore
      }
      this.socket = null
    }
    this.resetTransportState()
    this.roomUsers = []
    this.ownIsReady = true
    // Session-scoped, like roomUsers: a new session must not inherit the last
    // one's playback claim (which would let a stale snapshot move the next
    // room) or its room state. A *reconnect* keeps both — it doesn't come
    // through here — because the player and the room are still the same.
    this.snapshot = { position: 0, paused: true }
    this.lastSnapshotAt = 0
    this.lastRoomState = null
    this.lastRemoteRoomState = null
    this.playbackAdopted = false
    this.lastAppliedRemotePosition = null
    this.applyInFlight = null
    this.remoteSeekInFlight = null
    // Session-scoped, and here rather than in resetTransportState() (#252): the reconnect path runs
    // that one, and it is exactly the path where the user's seek is *most* likely to be the one that
    // never landed. A new session is a different room, where the old intent is meaningless.
    this.seekIntent = null
  }

  // State that belongs to one socket, not to the session. The reconnect path in
  // onSocketClose() opens a brand-new socket without going through tearDown(),
  // so it has to clear this too — most importantly `tlsUpgraded`: leaving it set
  // makes handleTls() treat the new socket's probe reply as a spurious
  // post-upgrade message, so we never call tls.connect() again and the retry
  // hangs in 'tls-probing' until the server times it out. Room membership and
  // the readiness toggle deliberately survive a reconnect — the server replaces
  // them with a fresh List and finishHandshake() re-sends readiness. The roster
  // survives; its *freshness* does not (#236). A roster minted before the
  // outage cannot list a peer who joined during it, so `rosterReceived` is
  // cleared here: between finishHandshake()'s {List: null} and the reply,
  // "roster known and no peers" would otherwise be true against a stale roster,
  // and an element event through sendLocalState() would latch adoption and
  // assert our position at that peer. Costs one round trip of ping-only frames
  // per attempt, and self-heals because every attempt re-requests the roster.
  //
  // Scope, because the sentence above overstates on its own: this guards the
  // *unlatched* client only. `playbackAdopted` is session-scoped — no socket
  // path clears it, so a reconnect keeps it on purpose (same player, same
  // room, #227) and isAdopted() returns on its first line without ever
  // consulting `rosterReceived`. A client already adopted before the outage
  // therefore still asserts at a peer who joined during it; that hole is #227's
  // deliberate trade, not something this reset closes. What it does close is
  // the shape where nothing has latched yet: connected, alone-roster, no live
  // player, socket drops, a peer joins, and a freshly opened player's first
  // element event lands before the new List reply.
  private resetTransportState(): void {
    this.rxBuffer = ''
    this.tlsUpgraded = false
    this.rosterReceived = false
    this.clientIgnoreCounter = 0
    this.resetPendingClientAck()
    this.pendingServerAck = 0
    this.crossedByForeign = this.fileChangeInFlight = this.claimedPaused = null
    this.serverRtt = 0
    this.lastServerLatencyCalculation = null
    this.lastServerLatencyArrivalMs = 0
    this.garbageParseFailures = 0
    this.garbageBytes = 0
    this.sawValidMessage = false
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }

  private disconnectInternal(userInitiated: boolean): void {
    this.tearDown()
    if (userInitiated) {
      this.config = null
      // Clear any prior failure: the popover renders status.error unconditional
      // on state, and setStatus() merges — without this an explicit Disconnect
      // after a failed connect keeps the old diagnosis rendered under 'idle'.
      this.setStatus({ state: 'idle', error: undefined })
    }
  }

  private openSocket(): void {
    if (!this.config || this.refusedForOffline()) return
    const { host, port } = this.config
    this.lastAttemptPhase = 'connecting'
    this.lastSocketError = null
    this.lastServerError = null
    this.watchdogDetail = null
    this.watchdogFired = false
    this.setStatus({
      state: this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
      host,
      port,
      room: this.config.room,
      username: this.config.username,
      tls: false,
      error: undefined
    })
    log('connecting', host, port)

    const sock = net.createConnection({ host, port })
    sock.setKeepAlive(true, 30_000)
    this.socket = sock
    this.rxBuffer = ''

    sock.on('connect', () => {
      log('tcp connected — probing TLS')
      this.setStatus({ state: 'tls-probing' })
      // TLS-only: probe before sending Hello so credentials are never on the
      // wire in plaintext. The key MUST be `startTLS` — a Syncplay server reads
      // `message["startTLS"]` and drops the connection outright on anything else
      // (we shipped `option` until #216, which made every connect fail instantly).
      // The server replies with {TLS:{startTLS:'true'|'false'}}; anything other
      // than 'true' aborts the connection.
      this.sendJson({ TLS: { startTLS: 'send' } })
    })
    sock.on('data', (chunk) => this.onData(chunk))
    sock.on('error', (err) => this.onSocketError(err))
    sock.on('close', () => this.onSocketClose())

    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null
      this.onWatchdogFire()
    }, WATCHDOG_MS)
  }

  private onWatchdogFire(): void {
    const wording = watchdogWording(this.lastAttemptPhase)
    this.watchdogDetail = wording
    this.watchdogFired = true
    log('watchdog fired in', this.lastAttemptPhase)
    this.emit('room-event', { level: 'warn', text: wording.long })
    // Destroy this.socket, not a captured local: after the TLS upgrade the
    // openSocket() closure's socket is the raw one underneath the live
    // tls.TLSSocket, and destroying it produces a different event sequence.
    // The 'close' that follows runs the normal reconnect path — a transient
    // hang gets the retries auto-reconnect exists for; hard aborts stay
    // reserved for failures a retry provably can't fix.
    this.socket?.destroy()
  }

  private onData(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (this.status.state !== 'ready' && !this.sawValidMessage) {
      // Catches garbage with no newlines at all (nothing ever reaches the
      // parser): an attempt that has received this much without one valid
      // message is not a Syncplay handshake.
      this.garbageBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
      if (this.garbageBytes >= GARBAGE_BYTE_CAP) {
        this.failHandshake(GARBAGE_REASON)
        return
      }
    }
    this.rxBuffer += text
    let idx: number
    while ((idx = this.rxBuffer.indexOf('\n')) >= 0) {
      const line = this.rxBuffer.slice(0, idx).trim()
      this.rxBuffer = this.rxBuffer.slice(idx + 1)
      if (!line) continue
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch (err) {
        log('json parse error', err, line.slice(0, 200))
        // Read the live state, not a pre-loop snapshot: dispatch() below can
        // reach finishHandshake() mid-chunk, and a Hello packed together with
        // unparseable lines must not let the garbage detector abort a session
        // that already reached ready.
        if (this.status.state !== 'ready') {
          this.garbageParseFailures += 1
          if (this.garbageParseFailures >= GARBAGE_PARSE_FAILURE_LIMIT) {
            this.failHandshake(GARBAGE_REASON)
            return
          }
        }
        continue
      }
      this.sawValidMessage = true
      if (!isObject(msg)) continue
      this.dispatch(msg)
    }
  }

  private dispatch(msg: JsonObject): void {
    const keys = Object.keys(msg).join(',')
    log('<<', keys)
    if (DEBUG) this.emit('trace', { dir: 'in', keys, msg })
    if ('Hello' in msg) this.handleHello(msg.Hello)
    if ('Set' in msg) this.handleSet(msg.Set)
    if ('List' in msg) this.handleList(msg.List)
    if ('State' in msg) this.handleState(msg.State)
    if ('Chat' in msg) this.handleChat(msg.Chat)
    if ('Error' in msg) this.handleError(msg.Error)
    if ('TLS' in msg) this.handleTls(msg.TLS)
  }

  private handleHello(payload: unknown): void {
    if (!isObject(payload) || !this.config) return
    const motd = typeof payload.motd === 'string' ? payload.motd : ''
    this.serverMotd = motd

    const advertisedUsername =
      typeof payload.username === 'string' ? payload.username : this.config.username
    if (advertisedUsername !== this.config.username) {
      this.emit('room-event', {
        level: 'info',
        text: `Joined as "${advertisedUsername}" (server rewrote username)`
      })
      this.config = { ...this.config, username: advertisedUsername }
    }

    // Adopt the room name the server actually seated us in — it may have
    // canonicalized ours, and the `List` roster is keyed by the server's name.
    if (isObject(payload.room) && typeof payload.room.name === 'string' && payload.room.name) {
      this.config = { ...this.config, room: payload.room.name }
    }

    if (motd) this.emit('room-event', { level: 'info', text: motd })

    this.finishHandshake()
  }

  private finishHandshake(): void {
    if (!this.config) return
    // A failure from an earlier phase must not outlive a successful
    // connection — without this, a clean server FIN hours later would
    // resurface the stale pre-ready detail as the disconnect reason. The
    // per-attempt reset in openSocket() does not cover a login-phase server
    // Error on an attempt that reaches ready anyway ("Room name is invalid"
    // then Hello), so the clear has to happen here too.
    this.lastSocketError = null
    this.lastServerError = null
    this.watchdogDetail = null
    this.watchdogFired = false
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
    this.setStatus({
      state: 'ready',
      host: this.config.host,
      port: this.config.port,
      room: this.config.room,
      username: this.config.username,
      tls: this.tlsUpgraded,
      error: undefined
    })
    this.reconnectAttempts = 0
    if (this.currentFile) this.sendSetFile(this.currentFile)
    this.sendSetReady(this.ownIsReady)
    this.updateOwnReadinessInRoom()
    // Ask for the membership roster. The server only *broadcasts* `Set: {user}`
    // for changes that happen while we're connected, so without this request
    // everyone already sitting in the room stays invisible and the view reads
    // "Room is empty — you're the first one here". Re-requested on every
    // reconnect, which is also how membership resyncs after a drop.
    this.sendJson({ List: null })
    this.startHeartbeat()
    this.startListPolling()
  }

  private handleTls(payload: unknown): void {
    if (!isObject(payload)) return
    if (this.tlsUpgraded) {
      // Spurious post-upgrade TLS message — ignore.
      return
    }
    if (payload.startTLS === 'true' || payload.startTLS === true) {
      this.upgradeToTls()
    } else {
      this.failHandshake(
        'Server does not support TLS — TLS-only mode requires a TLS-capable Syncplay server (1.6.3+).'
      )
    }
  }

  private upgradeToTls(): void {
    if (!this.socket || !this.config) return
    log('upgrading to TLS')
    this.setStatus({ state: 'tls-handshake' })
    const raw = this.socket
    raw.removeAllListeners('data')
    raw.removeAllListeners('error')
    raw.removeAllListeners('close')
    const tlsSock = tls.connect({
      socket: raw,
      servername: this.config.host
    })
    this.socket = tlsSock
    this.rxBuffer = ''
    tlsSock.on('secureConnect', () => {
      log('tls secured')
      this.tlsUpgraded = true
      this.setStatus({ state: 'hello-sent' })
      this.sendHello()
    })
    tlsSock.on('data', (chunk) => this.onData(chunk))
    tlsSock.on('error', (err) => this.onSocketError(err))
    tlsSock.on('close', () => this.onSocketClose())
  }

  private failHandshake(reason: string): void {
    log('handshake failed:', reason)
    this.emit('room-event', { level: 'error', text: reason })
    // Single broadcast: tear down quietly, then emit one disconnected status
    // that carries the error. Going through disconnectInternal would emit a
    // separate 'idle' event afterward and clobber the error for any consumer
    // that reads status.error after the fact.
    this.tearDown()
    this.config = null
    this.setStatus({ state: 'disconnected', error: reason })
  }

  private handleSet(payload: unknown): void {
    if (!isObject(payload)) return
    let usersDirty = false
    if (isObject(payload.user)) {
      const ownRoom = this.config?.room
      for (const [username, data] of Object.entries(payload.user)) {
        if (!isObject(data)) continue

        // Scope the entry to our own room (#230). With `isolateRooms` off —
        // the reference server's default — `RoomManager.broadcast` fans
        // `Set: {user}` out to *every* room, so an unscoped handler seats
        // strangers, logs their episode changes and lets their file frames
        // navigate our player. `sendUserSetting` always writes `room` into the
        // entry; a missing one only comes from a proxy or a non-reference
        // server, and is read as ours to preserve today's behavior.
        //
        // The filter is ordered, not flat, and it has to sit at the loop head:
        // gating inside absorbRemoteFile would still seat the stranger, since
        // that function pushes the user and emits `room-users` before it ever
        // reaches its own self-guard.
        const entryRoom =
          isObject(data.room) && typeof data.room.name === 'string' ? data.room.name : undefined
        // No `ownRoom !== undefined` clause: `config.room` is a `string`, so an
        // undefined own room means `this.config` is null — and both sites that
        // null it tear the transport down first, clearing `rxBuffer` mid-drain
        // and stripping the socket's listeners, so no frame reaches here
        // without a config. Comparing straight through therefore changes no
        // reachable behavior; it just makes an unknown own room read as
        // *off*-room rather than as "no filter", so the failure mode if that
        // invariant ever breaks is dropping strangers, not seating them.
        const offRoom = entryRoom !== undefined && entryRoom !== ownRoom
        // Rule 0: never filter ourselves. A self entry naming another room
        // can't come from a reference server (the server only relocates a
        // watcher that asked to move, and we never send `Set: {room}`), so we
        // take the cheap guard. Note it exempts, it does not skip: our own
        // file push is broadcast back to us without sender exclusion, and
        // absorbRemoteFile is what keeps our roster row's file current between
        // `List` replies (`server.py:175-178`, `server.py:447-450`).
        if (username !== this.config?.username && offRoom) {
          // Rule 2: a peer switching out reaches us as one entry naming their
          // **destination**, with no `left` event — `sendRoomSwitchMessage`
          // broadcasts after `moveWatcher` has already reassigned the room.
          // So any off-room entry naming someone we have seated is a leave.
          // This must precede the `file` branch, or absorbRemoteFile re-seats
          // the user we just removed on a frame carrying both.
          if (this.roomUsers.some((u) => u.username === username)) {
            this.emit('room-event', { level: 'info', text: `${username} left the room` })
            this.roomUsers = this.roomUsers.filter((u) => u.username !== username)
            usersDirty = true
          }
          // Rule 3: an off-room stranger is ignored whole, `file` included.
          continue
        }
        // Rule 1: an in-room entry carrying a room and neither `event` nor
        // `file` is a switch *into* our room, which otherwise reaches us as
        // nothing at all. The announcement is gated on `file` because
        // `sendFileUpdate` emits `{room, file}` with no `event` on the hot
        // path, and there absorbRemoteFile already announces the switch and
        // owns the seating. There is deliberately no `isReady` exclusion any
        // more (#229): it used to keep this from announcing in front of a
        // per-user readiness branch further down the loop, and that branch is
        // gone — `sendUserSetting` never writes `isReady` (readiness is a
        // *top-level* `Set: {ready}`), so a `{room, isReady}` entry is a
        // room-only frame from a proxy and is seated like any other.
        if (
          entryRoom !== undefined &&
          username !== this.config?.username &&
          !isObject(data.event) &&
          !isObject(data.file) &&
          !this.roomUsers.some((u) => u.username === username)
        ) {
          this.emit('room-event', { level: 'info', text: `${username} joined the room` })
          this.roomUsers.push({ username, file: null })
          usersDirty = true
        }

        if (isObject(data.event)) {
          if (data.event.left === true) {
            this.emit('room-event', { level: 'info', text: `${username} left the room` })
            this.roomUsers = this.roomUsers.filter((u) => u.username !== username)
            usersDirty = true
          } else if (data.event.joined === true) {
            this.emit('room-event', { level: 'info', text: `${username} joined the room` })
            if (!this.roomUsers.find((u) => u.username === username)) {
              this.roomUsers.push({ username, file: null })
              usersDirty = true
            }
          }
        }
        if (isObject(data.file)) {
          this.absorbRemoteFile(username, data.file)
        }
      }
    }
    // Live readiness is a **top-level** key, not a per-user one (#229): the
    // reference `sendSetReady` emits `Set: {ready:{username, isReady,
    // manuallyInitiated, setBy?}}`, broadcast on join, on room switch and on
    // every toggle, while `sendUserSetting` carries only `room`/`file`/`event`.
    // It routes through the same `usersDirty` accounting as the loop above so
    // one `Set` produces one `room-users` emit — a second emit inside the
    // branch would double-fire the renderer's watcher and its ready gate.
    if (isObject(payload.ready) && this.applyRemoteReadiness(payload.ready)) usersDirty = true
    // No top-level `payload.room` branch: that field is a client→server
    // command (the server consumes it, no server-side `sendSet` emits it).
    // Since the room filter above keys off `this.config.room`, honouring it
    // would let one unsolicited frame rewrite the filter's reference name
    // mid-session and re-expose every stranger. `handleHello` already adopts
    // the server's canonical name at the only moment that can legitimately
    // happen.
    if (usersDirty) this.emit('room-users', this.roomUsers.slice())
  }

  // The live readiness broadcast (#229). Returns whether the roster changed;
  // the caller owns the single `room-users` emit.
  //
  // Three rules, none of them defensive:
  //
  //  1. Non-boolean `isReady` maps to `undefined`, never `false`. A watcher
  //     that has never toggled has `_ready = None`, and `isReady()` returns
  //     `None` unconditionally on a `--disable-ready` server, so the join
  //     broadcast is literally `{ready:{username, isReady:null}}`. Coerced to
  //     `false` that pins the peer's amber dot and holds
  //     `syncplayAllUsersReady()` shut for the whole session — playback never
  //     starts, which is worse than the frozen dot this branch exists to fix.
  //     The same `null` already reaches `handleList` through the `List` roster,
  //     so the expression here is that one, reused verbatim.
  //
  //  2. A frame naming **us** re-asserts our own value; it is never adopted.
  //     Readiness in this app is a measured fact, not a preference: its single
  //     writer is the renderer's `syncplayLocalReady`, edge-triggered off MSE
  //     buffering, and there is no main→renderer path to reset it. So an equal
  //     value (our own echo — `server.py:232` hands it to `broadcastRoom()`, which has no sender filter, `server.py:441-445`) is silent,
  //     and an unequal one — a peer's `setOthersReadiness`, which the server
  //     *stores* against our watcher — gets exactly one `sendSetReady` of our
  //     own value back. Adopting it instead is a dead end: the roster self row
  //     would go `false` and pause us, while the renderer's copy stays `true`
  //     and its equality guard means it never pushes again. It converges in one
  //     round trip: our `sendSetReady` omits `username`, so the server takes
  //     the plain `else` arm, stores our value and rebroadcasts it — and that
  //     echo compares equal. The boolean guard is load-bearing here rather than
  //     defensive: against a `--disable-ready` server every frame is `null`,
  //     which can never equal `ownIsReady`, and an unguarded re-assert would be
  //     a wire-speed loop.
  //
  //  3. A frame naming an **unseated** username seats nobody. Membership has
  //     one owner: this frame carries no room key at all, so seating from it is
  //     a write the room filter above structurally cannot gate, and a row
  //     invented from it can carry `isReady:false` and pause us for a member we
  //     have no membership evidence for. Nothing is lost — the switch-in that
  //     used to need the insert is seated by rule 1 above (#230), from the bare
  //     `{user:{X:{room}}}` frame the server broadcasts one line earlier.
  private applyRemoteReadiness(data: JsonObject): boolean {
    const username = typeof data.username === 'string' ? data.username : undefined
    if (username === undefined) return false
    const isReady = typeof data.isReady === 'boolean' ? data.isReady : undefined

    // Case-insensitive: the server's `findFreeUsername` lowercases every live
    // watcher name and suffixes `_` until free, so two watchers can never hold
    // names differing only in case and this cannot swallow a peer's frame.
    // Deliberately not gated on `status.state` — the join broadcast reaches us
    // *before* `Hello`, so the parse has to run pre-`ready`.
    if (username.toLowerCase() === this.config?.username.toLowerCase()) {
      if (isReady === undefined || isReady === this.ownIsReady) return false
      // Only the send is state-guarded, mirroring setReady(). Dropping a
      // pre-`ready` re-assert costs nothing: finishHandshake() asserts
      // `ownIsReady` unconditionally moments later. Never route this through
      // setReady() — it has no equality guard, and with the echo coming back
      // that is a 1:1 infinite loop.
      if (this.status.state === 'ready') this.sendSetReady(this.ownIsReady)
      return false
    }

    const peer = this.roomUsers.find((u) => u.username === username)
    if (!peer || peer.isReady === isReady) return false
    peer.isReady = isReady
    // Room-log line for a *deliberate* transition only. `manuallyInitiated` is
    // present in both branches of the server's `sendSetReady` and the
    // buffer-driven path is exactly the one that sets it `false`, so a presence
    // check would write a line on every peer's `waiting`/recovery flap, into
    // the same log the user reads for joins and chat. Peer-only by
    // construction: the self branch above returns before reaching this.
    //
    // Not additionally gated on `isReady !== undefined`: no reference server
    // reaches here with a non-boolean. The two broadcasts that carry a `None`
    // readiness — `sendJoinMessage` and `sendRoomSwitchMessage` (server.py:170
    // and :150) — both pass `manuallyInitiated=False` and no `setBy`, so they
    // fail this condition anyway; and the `--disable-ready` case, where
    // `Watcher.isReady()` (server.py:760) returns `None` for everyone, seats no
    // boolean to move away from, because `handleList` maps a non-boolean to
    // `undefined` too. The guard would only ever fire for a peer that put a
    // literal `null` on the wire itself, and an unreachable branch no test can
    // kill is the thing a later PR deletes with no way to tell it mattered.
    //
    // The text keys on `=== false` for the same reason the roster dots do
    // (WatchTogetherView.vue:186 and SyncplayMenu.vue:65): so that in the one
    // non-conforming case above the log agrees with the UI instead of reading
    // "not ready" next to a green dot. Identical for every reachable value.
    const setBy = typeof data.setBy === 'string' ? data.setBy : undefined
    if (data.manuallyInitiated === true || setBy !== undefined) {
      const state = isReady === false ? 'not ready' : 'ready'
      this.emit('room-event', {
        level: 'info',
        text: setBy ? `${username} was set ${state} by ${setBy}` : `${username} is ${state}`
      })
    }
    return true
  }

  // `Set: {user:{X:{file}}}` and the `List` roster carry the same file shape,
  // and "Join & watch" only offers a peer whose metadata survived the parse —
  // so both paths must read it the same way.
  private extractAppMeta(file: JsonObject): SyncplayRoomUser['animeDlAppMeta'] {
    if (!isObject(file.features) || !isObject(file.features.animeDlAppMeta)) return undefined
    const m = file.features.animeDlAppMeta
    if (typeof m.animeId !== 'number' || typeof m.episodeInt !== 'string') return undefined
    return withFollowShort(m, {
      animeId: m.animeId,
      malId: typeof m.malId === 'number' ? m.malId : null,
      episodeInt: m.episodeInt,
      translationId: typeof m.translationId === 'number' ? m.translationId : null
    })
  }

  // The server's `List` reply covers *every* room it knows, so flattening it
  // would seat strangers from other rooms in ours. Prefer our own room by
  // name; if the server canonicalized the name out from under us, a payload
  // with exactly one room must still be ours — we're in it.
  //
  // Despite the name this is a **mutator** on the fallback arm: when that
  // entry is usable it adopts its key into `config.room` *and* `status.room`
  // (see below).
  private pickOwnRoom(payload: JsonObject): unknown {
    // hasOwnProperty, not `payload[name] !== undefined`: a room named
    // `constructor` or `toString` would otherwise resolve to the prototype's
    // member, skip the fallback, and fail isObject() — an empty roster.
    const ownName = this.config?.room ?? ''
    if (Object.prototype.hasOwnProperty.call(payload, ownName)) return payload[ownName]
    const rooms = Object.entries(payload)
    if (rooms.length !== 1) return undefined
    // Adopt the fallback room's *name*, not just its roster. `handleSet`'s
    // room filter (#230) keys off `this.config.room`, so leaving the stale
    // name here would make every subsequent in-room `Set` entry read as
    // off-room and evict each peer as they push a file — a roster that fills
    // from `List` and then empties itself.
    const [name, entry] = rooms[0]
    // …but only once the entry is one we can actually read (#257). A name
    // adopted off an entry `handleList`'s guard is about to refuse buys
    // nothing and costs `handleSet`'s filter its reference point: `config.room`
    // would hold a room we are not in, every genuine in-room `Set` would read
    // as off-room and evict its peer. What happens next depends on the shape of
    // the following `List`: one carrying >=2 rooms — the usual shape, since the
    // reply covers every room the server knows — misses on both arms and lands
    // back on that same guard every tick, and a reconnect only makes the ghost
    // name authoritative (the Hello re-sends `config.room`) rather than undoing
    // it; a single-room reply keyed by our real room does re-fire this fallback
    // and self-heals within one #221 tick, losing only the `Set` frames inside
    // that window; and one that still carries the ghost key as an *object* seats
    // that room's members as ours, which is worse than either freeze. The first
    // of those is what the guard traded the wipe to avoid. Deferred, not
    // abandoned: the next reply whose sole entry *is* an object adopts as usual.
    if (!isObject(entry)) return undefined
    if (this.config) {
      this.config = { ...this.config, room: name }
      // `status.room` is the third copy of the name and the one the view
      // renders. `finishHandshake` already emitted the pre-adoption name, and
      // every later setStatus that carries a room reads it back off the config
      // (openSocket, both scheduleReconnect arms) — so without this the
      // displayed room would silently change on the next reconnect.
      this.setStatus({ room: name })
    }
    return entry
  }

  private absorbRemoteFile(username: string, file: JsonObject): void {
    const name = typeof file.name === 'string' ? file.name : ''
    const duration = typeof file.duration === 'number' ? file.duration : 0
    const size = typeof file.size === 'number' ? file.size : undefined
    const meta = this.extractAppMeta(file)
    let user = this.roomUsers.find((u) => u.username === username)
    if (!user) {
      user = { username, file: null }
      this.roomUsers.push(user)
    }
    user.file = { name, duration, size }
    user.animeDlAppMeta = meta
    this.clearFileChangeIfSettled()
    this.emit('room-users', this.roomUsers.slice())
    if (username !== this.config?.username) {
      this.emit('room-event', {
        level: 'info',
        text: `${username} switched to "${name}"`
      })
    }

    if (meta && username !== this.config?.username) {
      const key = `${username}|${meta.animeId}|${meta.episodeInt}`
      if (this.isNewRoomEpisode(key, meta)) {
        this.lastAppliedRoomEpisode = key
        this.emitRemoteEpisode(meta, {
          animeId: meta.animeId,
          malId: meta.malId,
          episodeInt: meta.episodeInt,
          translationId: meta.translationId,
          canonicalName: name,
          fromUser: username
        })
      }
    }
  }

  private handleList(payload: unknown): void {
    if (!isObject(payload) || !this.config) return
    const users: SyncplayRoomUser[] = []
    const roomEntry = this.pickOwnRoom(payload)
    // A payload we cannot key is not evidence that the room emptied, and
    // falling through here is the worst available reading of it: the loop is
    // skipped, the local user is seated alone below, and `room-users` goes out
    // with a roster of one — every peer vanishes and the view reads "Room is
    // empty — you're the first one here" in a room that is not. Today that is
    // a one-shot flash per connection (`finishHandshake` sends `{List: null}`
    // once) which the next `Set: {user}` slowly repairs; under #221's 15 s
    // poll it becomes a roster that flaps to empty and back on a timer.
    // Keeping the existing roster is safe: `Set: {user}` broadcasts carry
    // membership changes on their own, and the local seat is already in place
    // from `finishHandshake`'s `updateOwnReadinessInRoom()`. Note this is
    // *only* the non-object case — an object entry stays authoritative even
    // when empty, or a room that genuinely empties would never clear under the
    // poll, trading a self-healing wipe for a freeze that has no repair path.
    // Logged, not emitted as a `room-event`: under a poll a user-visible
    // warning would be noise on every tick, and the log is the escape hatch
    // for a canonicalization neither `handleHello` nor `pickOwnRoom` covers.
    if (!isObject(roomEntry)) {
      log(
        'List reply has no usable entry for room',
        this.config.room,
        '— keeping roster; keys:',
        Object.keys(payload)
      )
      return
    }
    // Past the guard the payload *is* keyed to our room, so this is where "the
    // server told us who is in our room" becomes true (#236). Deliberately
    // above the emit gate below, which returns on an unchanged roster: the
    // first reply after a reconnect usually rebuilds the identical membership,
    // and freshness is exactly what that reply re-establishes.
    this.rosterReceived = true
    for (const [username, data] of Object.entries(roomEntry)) {
      if (!isObject(data)) continue
      const file = isObject(data.file)
        ? {
            name: typeof data.file.name === 'string' ? data.file.name : '',
            duration: typeof data.file.duration === 'number' ? data.file.duration : 0,
            size: typeof data.file.size === 'number' ? data.file.size : undefined
          }
        : null
      const isReady = typeof data.isReady === 'boolean' ? data.isReady : undefined
      const meta = isObject(data.file) ? this.extractAppMeta(data.file) : undefined
      // The reference server writes `file: {}` — never null, never absent —
      // for a watcher with nothing loaded, so `file` above is a hollow
      // {name:'', duration:0} for them and the view would render an empty
      // file line. The `Set` path can't reach this: it omits a falsy file.
      const hasFile = file !== null && file.name !== ''
      users.push({ username, file: hasFile ? file : null, isReady, animeDlAppMeta: meta })
    }
    if (this.config) {
      const me = users.find((u) => u.username === this.config!.username)
      if (me) me.isReady = this.ownIsReady
      else users.push({ username: this.config.username, file: null, isReady: this.ownIsReady })
    }
    // Emit only on a real change (#221). On a 15 s timer an unconditional emit
    // is four `room-users` broadcasts a minute for the life of every session,
    // each one a fresh array into the store and another run of the renderer's
    // ready-gate watcher. Same shape as handleSet()'s `usersDirty`.
    if (this.sameRoster(this.roomUsers, users)) return
    this.roomUsers = users
    this.emit('room-users', users.slice())
  }

  // Roster equality for the emit gate, keyed by **username** rather than by
  // position: `handleList` builds in `Object.entries` order and appends self at
  // the tail, while `handleSet` appends a joiner and `absorbRemoteFile` appends
  // an unknown user — so the same membership carries different orderings
  // depending on how it was assembled, and an index-wise compare would report a
  // spurious change on the first poll after any `Set`-driven seat. A
  // `JSON.stringify` is wrong for the same reason plus one more: the two
  // assemblers disagree on key order and on `undefined`-vs-absent.
  private sameRoster(prev: SyncplayRoomUser[], next: SyncplayRoomUser[]): boolean {
    if (prev.length !== next.length) return false
    const byName = new Map(prev.map((u) => [u.username, u]))
    for (const u of next) {
      const p = byName.get(u.username)
      if (!p) return false
      if (p.isReady !== u.isReady) return false
      if (!sameRosterFile(p.file, u.file)) return false
      if (!sameAppMeta(p.animeDlAppMeta, u.animeDlAppMeta)) return false
    }
    return true
  }

  private handleState(payload: unknown): void {
    if (!isObject(payload)) return
    const ps = isObject(payload.playstate) ? payload.playstate : null
    const ping = isObject(payload.ping) ? payload.ping : null
    const iotf = isObject(payload.ignoringOnTheFly) ? payload.ignoringOnTheFly : {}

    if (ping) {
      const myTs =
        typeof ping.clientLatencyCalculation === 'number' ? ping.clientLatencyCalculation : null
      if (myTs !== null) {
        const rtt = Date.now() / 1000 - myTs
        if (rtt > 0 && rtt < 5) this.serverRtt = rtt
      }
      // The server's own timestamp, to be echoed on our next outbound State
      // (#231). Type-guarded like every other read here: a malformed frame
      // leaves the stored pair untouched rather than parking a string for the
      // next echo, and never nulls a good value. Recorded above the `if (!ps)`
      // guard below so a ping-only frame still refreshes it. The pair overwrites
      // together — a second State arriving before we send must replace the
      // arrival time too, or the echo reports the wrong hold.
      const serverTs = typeof ping.latencyCalculation === 'number' ? ping.latencyCalculation : null
      if (serverTs !== null) {
        this.lastServerLatencyCalculation = serverTs
        this.lastServerLatencyArrivalMs = Date.now()
      }
    }

    const serverCounter = typeof iotf.server === 'number' ? iotf.server : null
    const clientEcho = typeof iotf.client === 'number' ? iotf.client : null

    // #232. Both statements below must stay *above* the drop guard at the
    // bottom of this method — that guard returns, so anything placed after it
    // is a no-op for the symptom this exists to fix. The server's forced State
    // carries `ignoringOnTheFly.server` and the playstate in the same frame.
    //
    // Both read before the zero below (#494, #547): a peer's forced update that crossed our
    // unacked change, latched only at the emit (`crossedByForeign`), and one of our pause.
    const crossesOurChange =
      serverCounter !== null &&
      this.pendingClientAck !== 0 &&
      ps !== null &&
      this.isForeignSetBy(typeof ps.setBy === 'string' ? ps.setBy : null)
    const crossedOurPause = this.pauseCrossingUnclaimed(crossesOurChange)
    if (serverCounter !== null) {
      this.pendingServerAck = serverCounter
      // Zero our own counter unconditionally, matching the reference client
      // (protocols.py:287-288, whose `not self.clientIgnoringOnTheFly` gate at
      // :296 then lets the forced state through). Without it a *peer's* seek
      // crossing our own unacked change on the wire is eaten by the drop guard
      // below — and a forced State is one-shot, so it is never resent. In the
      // forward direction that is unrecoverable: the room re-derives its
      // position from min(watchers) (server.py:597-604), our stale position
      // wins, `_setBy` becomes us, and our own self-guard then drops the
      // periodic — silently reverting the peer's seek for the whole room.
      //
      // Deliberately not restructured into if/elif for shape parity with the
      // reference: once this runs, `pendingClientAck` is 0 and the server only
      // writes a `client` key when its own counter is truthy (protocols.py:
      // 758-760), so the compare below can never match and its body would
      // assign 0 to a 0. Accepted trade-off: we give up echo protection for the
      // ~1 RTT between our assertion going out and the server echoing it back.
      // Our change is already on the wire by then; we only stop suppressing
      // inbound states.
      this.clearPendingClientAck()
      // Answer on receipt rather than waiting for the heartbeat. Called from
      // *inside* this branch on purpose: four early returns sit between here
      // and the remote-state emit, and the self-`setBy` one is the dominant
      // path for a counter-bearing frame — the server broadcasts its forced
      // update back to the setter too (server.py:184, server.py:187, :441-445, no sender
      // filter). An ack at the end of handleState() would therefore never fire
      // for our own seeks, which is exactly the deaf window it exists to close.
      this.sendAck()
    }
    if (clientEcho !== null) {
      if (clientEcho === this.pendingClientAck) this.clearPendingClientAck()
    }

    if (!ps) return
    const setBy = typeof ps.setBy === 'string' ? ps.setBy : null
    const oldFile = this.oldFileFrame(serverCounter, setBy, ps.position, crossesOurChange)
    if (oldFile === 'drop') return // #502 ordering B: see `oldFileFrame()`
    const position = oldFile ? 0 : typeof ps.position === 'number' ? ps.position : 0
    const paused = ps.paused === true
    const doSeek = ps.doSeek === true
    // Record the room's view before the echo guards below: a spectator mirrors this back to the
    // server, and the server's own periodic States are exactly the ones that keep it fresh. They
    // do carry a setBy, contrary to what this comment used to claim — server.py:82-87 always
    // passes room.getSetBy(), and Room.getPosition() re-elects it to the min() watcher whenever
    // the room state is over a second old, so a periodic frame can arrive setBy *us* and return
    // at the self-guard below. Recording above the guards is what keeps it fresh regardless — and
    // it is also why the once-a-second premise here is the *inbound* stream and not the surviving
    // set: the claim sits above `main/syncplay.ts:2239-2240`, so what those drop does not enter it.
    // Back-dated to the server's *send*, not this frame's arrival (#279). The number inside
    // `position` was computed one one-way delay ago, so stamping arrival makes
    // `projectedRoomPosition()` read the room `d` low forever — and `buildPlaystate()`'s
    // spectator mirror then puts that value back on the wire, where `Room.getPosition()`'s min()
    // elects it and re-derives the room from it. The server's own `Watcher.updateState`
    // compensation does not recover it: it adds `fd ≈ avrRtt/2` to the *position* while stamping
    // `_lastUpdatedOn` at receipt (`server.py:875-884`), so per election the room loses `2d − fd`
    // — measured at 0.05 s/election on a 50 ms/direction link, which crosses the renderer's 3 s
    // apply rule in about a minute. That election rate is the server's own and the stamp is above
    // the guards, so it compounds on frames that die at `main/syncplay.ts:2239-2240` too.
    //
    // The time axis rather than the position axis, and they are not the same
    // thing: `projectedRoomPosition()` discards `at` outright when the room is
    // paused (`elapsed = room.paused ? 0 : …`), so this shift is inert in a
    // paused room *by construction* — for any value of it. Biasing the position
    // instead would make the mirror creep in a room that is standing still,
    // which is the known consequence documented at `buildPlaystate()` below and
    // the one thing this must not make worse.
    //
    // Units: `at` is `Date.now()` in **ms**, `serverRtt` is in **seconds**.
    // `serverRtt` is 0 until the ping exchange completes a round trip (#231) and
    // is only ever written under `rtt > 0 && rtt < 5`, so the term is
    // non-negative and degrades to exactly the old behaviour rather than to a
    // garbage value. See MAX_ROOM_ANCHOR_LAG_S for why the clamp lives here.
    //
    // `lastRemoteRoomState` (below the guards) deliberately does **not** get
    // this: it is written from `compensated`, which already carries
    // `+ serverRtt / 2` on the position axis under the same pause gate, and it
    // is the record `getRoomPosition()` projects into the ffmpeg `-ss` seed.
    // Shifting both axes would compensate that seed twice.
    const anchorLagMs = Math.min(this.serverRtt / 2, MAX_ROOM_ANCHOR_LAG_S) * 1000
    this.lastRoomState = { position, paused, at: Date.now() - anchorLagMs }
    // The room is somewhere our file does not reach (#281, slice B). A real
    // `playbackAdopted = false` write, and the fourth one — not a gate term
    // inside `isAdopted()` or `buildPlaystate()`.
    //
    // Why a genuine clear: `isRoomVoice()` reads the **raw** flag,
    // deliberately never through `isAdopted()`. Under a gate term the flag
    // stays `true`, so `isRoomVoice` stays `false` for the whole divergence —
    // and the divergence is exactly the state where our mirror wins or ties
    // `Room.getPosition()`'s `min()` over watchers. `_setBy` becomes us, every
    // periodic then arrives self-`setBy` and dies at the guard below, and the
    // renderer hears **nothing** for the length of the divergence — including
    // the state that carries the room back *into* our file. Clearing it turns
    // `isRoomVoice` on, the mirror-sourced frames are emitted `setBy: null`,
    // the renderer keeps applying the room, and re-adoption happens through the
    // drift latch in `isAdopted()` *after* the renderer has converged us. That
    // is the recovery path docs/syncplay.md already documents for the #227 gap,
    // and it is only available to a de-adoption that genuinely clears the flag.
    //
    // Here, immediately below the `lastRoomState` write, for four reasons:
    //
    //  1. It is above the `seekIntentWasLive` capture below, which is what
    //     keeps the invariant comment at the emit true. Placed inside
    //     `isAdopted()` the proof fails reachably: that capture sits *above*
    //     the `maybeReassertSeek()` call whose `!isAdopted()` branch would null
    //     the intent, so the tick the divergence opens would carry
    //     `seekIntentWasLive === true` and `isRoomVoice === true` together —
    //     the combination the comment says cannot exist.
    //  2. The drift conjunct is what kills the end-of-episode case. On
    //     identical files the room's projected position crosses our duration by
    //     fractions of a second at the ordinary end of **every** episode; the
    //     renderer dodges that by gating its refusal toast on `wouldSeek`
    //     (use-syncplay-client.ts) and main has no `wouldSeek` to borrow.
    //     `ADOPT_TOLERANCE_S` is the same quantity the drift latch in
    //     `isAdopted()` re-adopts on, so the two compose instead of needing
    //     their own calibration.
    //  3. Re-adoption therefore stays the ordinary drift path — no new latch,
    //     and nothing to clear when the room comes back into range.
    //  4. `seekIntent` is nulled beside the write, matching every existing
    //     writer of this flag — `setFile()`'s new-player reset,
    //     `updateSnapshot()`'s stale-gap reset and `tearDown()` all null the
    //     intent on the line below their own write. Reported because it stayed
    //     green rather than papered over: mutating that line out leaves the
    //     suite passing. On every path reachable from this
    //     harness the intent is already dead by the time the emit reads it —
    //     either the supersede retraction below nulled it (a foreign `doSeek`
    //     is how a peer takes the room out of our file in the first place) or
    //     `maybeReassertSeek()`'s `!isAdopted()` branch does, a few lines
    //     further down and still above the emit. Reaching the emit with the
    //     intent live *and* `isRoomVoice` true additionally needs a self-`setBy`
    //     frame, which needs our own asserted position to be the room's `min()`
    //     — and that same position is what would have dragged the room back
    //     inside our file. Kept for the invariant's enumeration above, which is
    //     a claim about *every* writer, and unpinned by construction.
    //
    // The position half of the predicate — the duration domain rule, and the
    // `projectedRoomPosition() >= d` comparison whose quantity is what the
    // drift latch in `isAdopted()` re-adopts on, so the drift conjunct below
    // composes with it — lives in `roomPastEndOfOwnFile()`, shared with
    // `statusProjection()`'s `outOfFile` so the two cannot drift apart. See it
    // for both arguments.
    //
    // `rosterSaysAlone()` is the one thing this predicate has that the plan did not, and it is a
    // *derivation* rather than a new policy: do not write what the very next `isAdopted()` call
    // will unconditionally undo. A client alone in a room re-latches on that function's
    // roster-alone branch, so the write is a no-op for the wire — but not for the renderer, which
    // is handed the intermediate state by `emitStatusIfProjectionChanged()` a few lines below.
    // The review that specified this assumed `maybeReassertSeek()` in between would have
    // re-latched by then; it returns at its own `if (!intent)` first, so with no seek in flight —
    // the ordinary case — nothing did, and a solo client flip-flopped its projection once a
    // second between this write and the next heartbeat's `buildPlaystate()`. Measured, not
    // reasoned: `announces no projection change to a client alone in a room parked past the end
    // of its file` is red without this conjunct. That once a second is the inbound stream at this
    // peer, not the emitted one: a lone client's frames are its own echo, self-`setBy`, and every
    // one dies at `main/syncplay.ts:2239` — this write and the projection emit both sit above that
    // guard, which is what made the flip-flop observable. It is deliberately "the roster *says*
    // alone" rather than "no peers known": on a server whose `List` we cannot key to our room
    // (#223) the roster never arrives, and there the de-adoption is the conservative answer.
    const roomPastEnd = this.roomPastEndOfOwnFile(this.lastRoomState)
    if (
      roomPastEnd !== null &&
      !this.rosterSaysAlone() &&
      Math.abs(this.snapshot.position - roomPastEnd) > ADOPT_TOLERANCE_S
    ) {
      log('de-adopting — the room is past the end of our file', {
        roomPos: roomPastEnd,
        duration: this.currentFile?.duration
      })
      this.playbackAdopted = false
      this.seekIntent = null
    }
    // "This frame is one we are about to hand the renderer" — a *sufficient*
    // condition for that, no longer a transcription of the drop guards. Both
    // guards below read these same two consts, but since #277 the first one also
    // passes `isRoomVoice`, so what reaches the emit is
    // `(isForeignState || isRoomVoice) && localChangeAcked` and this const is a
    // strict **subset** of it. That one-way implication is the whole of what the
    // retraction's correctness argument needs (#274 review): retire the intent
    // only for a peer seek carried on a frame the renderer actually applies,
    // because retiring for a frame we then drop restores the silent permanent
    // divergence #252 exists to close — and widening the *handed* set while the
    // *retired* set stays narrow keeps "retired ⇒ handed" true. A new drop rule
    // added anywhere between here and the `emit('remote-state')` below therefore
    // has to narrow **both** sides, not just add a fourth `return` past it:
    // narrowing only the emit is what would break the implication.
    //
    // A *value substitution* is a different animal and this implication does not
    // reach it (#278). The `seekIntentWasLive` rewrite below changes what the
    // emitted frame carries, never whether it is emitted, so both sides of the
    // implication are the same sets they were and neither has to move. That is
    // the whole safety argument for it, and it is why the rule is written as a
    // rewrite rather than a fourth `return`: the drop would trip this invariant
    // *and* lose the pause half of the frame that #228 needs.
    //
    // Hoisting is value-preserving, which is what lets one const stand for all
    // three reads: `isForeignSetBy()` is pure, and the only writers of
    // `pendingClientAck` and `config` are sendLocalState(), resetTransportState()
    // and handleState()'s own counter block above — none of them reachable from
    // the maybeReassertSeek() / emitStatusIfProjectionChanged() calls in
    // between, whose `emit()`s are forwarded to the renderer over IPC rather
    // than re-entering this object.
    const isForeignState = this.isForeignSetBy(setBy)
    // Defensive rather than observed (#274 review): every forced update carries
    // `ignoringOnTheFly.server` and the #232 arm above zeroes the counter on any
    // frame that has one, so by the time this runs it is always true on the
    // wire. The only route to false is a counter-less synthetic frame — which is
    // exactly what `is not retracted by a peer seek this client drops as
    // unacked` delivers. Kept because it is what makes the implication above
    // true: the conjunct sits on *both* sides, so keeping it in both is what
    // preserves the subset relation.
    const localChangeAcked = this.pendingClientAck === 0
    const willApplyRemoteState = isForeignState && localChangeAcked
    // A peer's *own* seek, landing while ours is still unresolved, supersedes it
    // (#274 review). maybeReassertSeek()'s drift test answers "the room is not
    // where I am", which is a superset of "my seek was discarded": it also fires
    // when a peer seeked somewhere else while ours was in flight, and there the
    // recovery cross-fires — we hand the renderer the peer's position and the
    // server ours off the same frame, and `doSeek` bypasses the renderer's 3 s
    // tolerance on *every* peer, so the room is dragged back for a round trip
    // before the live-position rule converges it. Syncplay is last-write-wins
    // and the server has already ruled: it accepted their seek and discarded
    // ours, so theirs is the newer intent and ours is retired, not recovered.
    // Nothing #252 buys is given up — the *discarded* case never reaches here.
    //
    // The signal is the frame: `willApplyRemoteState` — since #277 a strict
    // subset of what the drop guards below let through rather than the same
    // predicate, which is the direction that matters: it *implies* the frame
    // reaches the emit, so "a peer seek superseded ours" can never outrun "the
    // renderer was handed the peer's position" — plus
    // `doSeek`, which is the wire's only "someone seeked" bit, set on a forced
    // update by a seek and not by a pause change. Deliberately *not* the echo
    // target's full arming rule below (`doSeek || |snapshot − position| > 3`):
    // its second disjunct is true in the discarded case too, because there the
    // element is far from the room precisely by the seek we are trying to
    // recover, so gating on it would retract exactly the intents #252 exists to
    // keep.
    //
    // Above maybeReassertSeek(), not at the arming site: the harmful frame is
    // the *first* re-assert, which goes out on this same tick, so a retraction
    // ordered after it would stop attempt 2 and still ship the yank.
    if (this.seekIntent && doSeek && willApplyRemoteState) {
      log('retiring seek intent — superseded by a peer seek', { setBy, position })
      this.seekIntent = null
    }
    // "A seek of ours is still unresolved on this tick" (#278). While that is
    // true the emit below hands the renderer *our* position instead of the
    // room's: `maybeReassertSeek()` is about to tell the server the room is
    // wrong, and falling through to hand the renderer that same contradicted
    // position off the same frame is the cross-fire the user sees as "the
    // second arrow press reverts to the first".
    //
    // Read **here** — below the retraction's closing brace above and above the
    // maybeReassertSeek() call below — and that ordering is the whole design:
    //
    //  - below the retraction, so a peer's genuine `doSeek` that we are about
    //    to apply has already nulled the intent and this reads `false`. That is
    //    the escape hatch, for free and with no second branch.
    //  - above the call, so the tick the intent *dies* is still the last tick it
    //    protects. maybeReassertSeek() has four terminal exits that null the
    //    intent and return without asserting; three — the spectator/de-adopted
    //    branch, the TTL and the attempt ceiling — fall straight through to the
    //    emit below, so reading after the call would ship a yank on each.
    //  - but never on the fourth, the drift-converged exit (#537): `substitute`
    //    takes it back out. Converged on a frame that crossed our seek means the
    //    server dropped the seek and the room sits within 3 s of it, so that
    //    frame goes out unrewritten and a pause edge snaps us to the pauser. When
    //    the room came to us instead, the unrewritten frame is about ours anyway.
    //
    // The protection is one tick wide at the ceiling and no wider (#278
    // review): the tick after the give-up has no intent to read, so the room's
    // position goes out unrewritten. In the exhausted-ceiling shape the fix
    // turns four excursions into one rather than none; pinned as such.
    //
    // Nothing is *dropped*: a value is substituted on a frame emitted either way,
    // so "retired ⇒ handed" (the hoist above) is untouched on both sides, and #228
    // keeps its pause half: recordRemoteState() runs unconditionally at the top of
    // applyRemoteState() (src/renderer/src/composables/use-syncplay-client.ts:1958-1959)
    // and owns the pending-pause release and the "Paused by …" badge. Rewrite,
    // never drop.
    const seekIntentWasLive = this.seekIntent !== null
    // A flip the re-assert below must not undo, gated as `armApplyInFlight()` says (#535, #547).
    if (willApplyRemoteState && (paused || !crossedOurPause)) this.armApplyInFlight(paused)
    // Above the guards below, and below the lastRoomState write it reads
    // (#252). The self-`setBy` guard is the *dominant* path for the frame this
    // recovery exists to answer — the server broadcasts its forced update back
    // to the setter too (server.py:187, server.py:441-445, no sender filter), so the scrubbing
    // user's own connection is the deaf one — and a call placed under that
    // guard would be dead code for the whole bug.
    const reassertExit = this.maybeReassertSeek()
    const substitute = seekIntentWasLive && reassertExit !== 'converged'
    // Announce a change to the room's pause flag from *here*, above the guards
    // below (#228): the frame that tells us our own pending pause reached the
    // room is normally one the self-`setBy` guard drops, so a detector further
    // down would never see it.
    //
    // After the re-assert above, not before, for the same reason the heartbeat
    // runs it after `sendStateMessage()`: `maybeReassertSeek()` reaches
    // `isAdopted()` both directly and through its own `sendStateMessage()` →
    // `buildPlaystate()`, so it is a call that can latch adoption, and running
    // the detector first would announce that flip a frame after the assertion it
    // belongs to. The two are otherwise independent — the re-assert neither
    // reads nor writes `lastRoomState.paused`.
    this.emitStatusIfProjectionChanged()

    // "The room is speaking back through our own mirror" (#277). Pre-adoption
    // we assert nothing of our own — sendLocalState() returns at the adoption
    // gate — so a self-`setBy` periodic is not our player's echo: it is the
    // room's position, re-elected onto our watcher by Room.getPosition()'s
    // min() over watchers (server.py:597-604), which an unadopted client with a
    // file announced wins on every election over a link with real latency (the
    // mirror is anchored on the frame's *arrival*, so it is one one-way delay
    // behind the room, and once it wins the room is re-derived from it). Every
    // periodic then arrives `setBy` us and dies at the guard below, so a joiner
    // received nothing at all while the room played.
    //
    // Evaluated *here*, at the guard site, and never hoisted to the
    // `isForeignState` const above (#277 review). This reads `playbackAdopted`,
    // and `maybeReassertSeek()` a few lines up reaches `isAdopted()`, which
    // latches it — so the value-preserving argument that licenses the hoist is
    // not available to this predicate. Reading it after the latch is strictly
    // the conservative direction: if adoption lands on this tick, the frame is
    // dropped.
    //
    // A second predicate rather than a widening of `isForeignSetBy()`, which
    // stays "somebody else set this" (#274). Widening it would widen
    // `willApplyRemoteState` with it, so a self-`setBy` `doSeek` frame could
    // retire a live `seekIntent` — a meaning the retraction's correctness
    // argument is not written in.
    const isRoomVoice = !isForeignState && this.isRoomVoice(setBy)
    // Each guard keeps its own `return` so the drop log below survives and the
    // order of the two is unchanged. The first is no longer a conjunct of
    // `willApplyRemoteState`, though: with `isRoomVoice` in it what reaches the
    // emit is `(isForeignState || isRoomVoice) && localChangeAcked`, a strict
    // superset of the retraction's gate above. #274 needs only "retired ⇒
    // handed" and a widening of the handed set keeps that true — but it is an
    // implication now, not the identity claimed at the hoist, and a new drop
    // rule between here and the emit still has to narrow *both* sides.
    //
    // The third pass-through (#494): our own forced update, arriving after a
    // peer's crossed it and was applied. The server ordered it last, so it is the
    // room's outcome — but only if it disagrees with what the crossing frame
    // handed the renderer (`paused` differs, or the position is outside
    // ADOPT_TOLERANCE_S once both are aged by the same `!paused` rule as
    // `compensated` below); a matching echo stays a no-op. Spent by the next
    // counter-bearing self frame whether or not it passes, and untouched by a
    // foreign one in between (a third peer). Like `isRoomVoice`, kept out of
    // `isForeignState` and so out of `willApplyRemoteState`: our own reflected
    // seek must not retire a live `seekIntent` through #274's retraction.
    let isCrossedEcho = false
    if (!isForeignState && !isRoomVoice && serverCounter !== null && this.crossedByForeign) {
      const applied = this.crossedByForeign
      this.crossedByForeign = null
      const appliedNow = applied.paused
        ? applied.position
        : applied.position + (Date.now() - applied.at) / 1000
      const echoNow = paused ? position : position + this.serverRtt / 2
      isCrossedEcho =
        paused !== applied.paused || Math.abs(echoNow - appliedNow) > ADOPT_TOLERANCE_S
    }
    if (!isForeignState && !isRoomVoice && !isCrossedEcho) return
    if (!localChangeAcked) {
      log('drop remote state — local change unacked (counter=', this.pendingClientAck, ')')
      return
    }

    // Only a *playing* room has aged since the state left the peer; a paused
    // position doesn't advance with wall time, so shifting it forward is pure
    // error — and `doSeek` bypasses the renderer's 3 s tolerance entirely
    // (src/renderer/src/composables/use-syncplay-client.ts:1583), so a paused scrub lands every peer up to
    // 2.5 s ahead of the seeker. Upstream gates the same shift on the same
    // flag: `if not paused: position += messageAge` (syncplay client.py:459-460,
    // mirrored server-side in _updatePositionByAge, server.py:871-872).
    //
    // One expression, read twice below. The stored echo reference is *gated*
    // apart from the emitted value (#236) but never *computed* apart from it:
    // branching the two values re-arms the #220 self-seek loop documented in
    // sendLocalState() on any link with serverRtt > 2 * ECHO_SEEK_EPSILON_S.
    const compensated = paused ? position : position + this.serverRtt / 2
    // Arm the echo target only for a state that will actually move the element (#236), under the
    // renderer's own rule: `rendererWouldSeek()` calls the `wouldSeekOnApply()` the renderer's
    // apply calls, with the same inputs (#524). Armed unconditionally it sat on the room's resting
    // position after no-op states, and sendLocalState() swallowed genuine user seeks within
    // ECHO_SEEK_EPSILON_S. That refresh is per frame off `setBy`, not per window: the arming rests
    // on a periodic elected to another peer, foreign-`setBy` and past `main/syncplay.ts:2239-2240`
    // unconditionally — #340 measured that arm here in a *playing* room — and on a pre-adoption
    // one with a peer in a keyed roster, past them as room voice. At the elected peer past
    // adoption it is self-`setBy` and dies at `main/syncplay.ts:2239`, so the paused-room rate is
    // that predicate's consequence, not a measurement. A state that moves nothing fires no
    // `seeked`, so it has no echo to suppress; a previously-armed target is left in place, since
    // that one is still owed its event. Where main's estimate of the element and the element
    // itself can still part, and which way the belt errs there, is written at the helper; under
    // #240, which defers the write to `loadedmetadata`, the renderer's own value-keyed guard is
    // the layer that holds.
    //
    // While a seek of ours is unresolved (`substitute`) the room does not move our playhead (#278),
    // so what goes out is our own position rather than the room's: the same projection the arming
    // compares against, so the renderer's `diff` is ≈0 and a substituted frame moves nothing,
    // on a pause edge too. Flat before #524, and a flat reading is up to one snapshot push old
    // (≈1.15 s, SNAPSHOT_MIN_INTERVAL_MS at
    // src/renderer/src/composables/use-syncplay-client.ts:468): inside the 3 s rule, but past the
    // pause edge's ECHO_SEEK_EPSILON_S, where handing it over would rewind us by the snapshot's
    // age. Not `compensated`'s half-RTT shift: that is the *room's* reading aging in flight, and
    // our snapshot did not travel anywhere. buildPlaystate() still puts the flat value on the
    // wire, as it did: that is a claim about where we were when the snapshot was taken, which
    // the renderer never compares against.
    //
    // The projection walks on while our own seek is still loading, and the renderer re-anchors
    // it by pushing a snapshot on that seek's `seeked`, so it restarts from the landing (#524).
    const emitted = substitute ? this.projectedSnapshotPosition() : compensated
    if (this.rendererMovesPastHold(doSeek, paused, emitted, seekIntentWasLive, crossesOurChange)) {
      this.armAppliedTarget(Math.max(0, emitted))
    }
    // `emitted`, not `compensated`: under a live intent the renderer is handed
    // our snapshot, and the gate must compare against what it actually got.
    this.latchCrossing(crossesOurChange, emitted, paused)
    // Recorded here, on the value we are about to emit, so `getRoomPosition()`
    // answers with exactly what the renderer would have applied — clamped like
    // the echo target above, so a projection can only walk it forward (#262).
    //
    // Skipped entirely on a rewritten tick (#278) rather than written from
    // `emitted`: that value is *ours*, and `getRoomPosition()` answering our own
    // position is the regression class syncplay-room-position.test.ts pins
    // ("returns null when the only states seen were set by us"). The previous
    // value is left standing to age out under ROOM_POSITION_MAX_AGE_MS
    // (main/syncplay.ts:156), and if there is no previous value — the session's
    // first foreign frame arriving inside the window — `getRoomPosition()` keeps
    // answering `null` for the life of the intent. `lastRoomState`
    // (main/syncplay.ts:1960) is deliberately not part of this: it is written
    // above the guards and unfiltered, so the mirror, `isAdopted()` and
    // maybeReassertSeek()'s own drift test keep a fresh anchor on the room's real claim.
    //
    // Keyed to the file we were playing when the state arrived (#276) — the
    // single stamp site, and the only place the key is ever derived. `null` when
    // no player has announced one, which is a state describing the room rather
    // than any file of ours; `setFile()` adopts that one on the next announce.
    // A rewritten tick stamps no key at all, because it does not write.
    if (!substitute) {
      this.lastRemoteRoomState = {
        canonicalName: this.currentFile?.canonicalName ?? null,
        position: Math.max(0, compensated),
        paused,
        at: Date.now()
      }
    }
    // Attribution is stripped for the mirror-sourced class (#277). The `setBy`
    // on the wire is our own username, and the renderer would spend it on two
    // statements that would both be false: a "<me> seeked to 10:06" toast for a
    // move nobody made (src/renderer/src/composables/use-syncplay-client.ts:1938-1940) and a "Paused by me"
    // badge for a pause we did not press (`syncplayPausedBy`, src/renderer/src/composables/use-syncplay-client.ts:1523-1524). `null`
    // is the existing "the room moved, nobody in particular" value — the type
    // already allows it and both renderer reads are already null-guarded — so
    // no flag and no renderer change is needed to say it.
    const emittedSetBy = isRoomVoice ? null : setBy
    // `paused`, `setBy` and `doSeek` pass through unchanged on a rewritten tick:
    // only the position is ours. `doSeek` is provably `false` there, in two
    // steps. A foreign, acked `doSeek` frame retired the intent at the
    // retraction above; and the only other route to this emit — the
    // `isRoomVoice` branch, which #277 added beside the foreign path so that
    // what reaches this `remote-state` emit is a strict superset of
    // `handleState()`'s `willApplyRemoteState` — cannot coincide with a live
    // intent: `isRoomVoice()` is gated on `!playbackAdopted`,
    // `sendLocalState()` arms the intent only below its `isAdopted()` gate, and
    // every writer of `playbackAdopted = false` (`setFile()`'s new-player
    // reset, `updateSnapshot()`'s stale-gap reset, `playerClosed()`,
    // `tearDown()`, and `handleState()`'s out-of-file de-adoption) nulls the
    // intent beside it. So it is an invariant to assert rather than a value to
    // hardcode, and what carries it is adoption rather than the drop guards.
    // Arm (or retire) the apply-in-flight marker against the snapshot the renderer
    // has not yet refreshed (#513). A frame that agrees with `snapshot.paused`
    // retires an older marker: the renderer is about to land where the snapshot
    // already says, so the snapshot's claim is the right one again. A foreign,
    // acked flip is already armed above the re-assert (#535); this arm adds room
    // voice and crossed echoes. See `armApplyInFlight()` for the clock and the #547 skip.
    if (paused === this.snapshot.paused) this.applyInFlight = null
    else if (paused || !crossedOurPause) this.armApplyInFlight(paused)
    const handed: SyncplayRemoteState = { paused, position: emitted, setBy: emittedSetBy, doSeek }
    // Flagged only when it crossed our unacked change (#544): the one frame the renderer's #488
    // hold may let a pause edge through on. Per frame, not latched: on the real server the
    // crossing forced pause itself is what carries the edge (see `SyncplayRemoteState`).
    if (crossesOurChange) handed.crossedOurChange = true
    log('remote-state', handed)
    this.emitRemoteState(handed, oldFile === 'strip')
  }

  private handleChat(payload: unknown): void {
    if (!isObject(payload)) return
    const user = typeof payload.username === 'string' ? payload.username : ''
    const text = typeof payload.message === 'string' ? payload.message : ''
    if (!text) return
    this.emit('room-event', { level: 'chat', text: user ? `${user}: ${text}` : text })
  }

  private handleError(payload: unknown): void {
    if (!isObject(payload)) return
    const text = typeof payload.message === 'string' ? payload.message : 'Server error'
    console.warn('[syncplay] server error:', text)
    this.emit('room-event', { level: 'error', text })
    if (/version|password|banned/i.test(text)) {
      if (this.config) {
        const prevConfig = this.config
        this.disconnectInternal(true)
        this.setStatus({
          state: 'disconnected',
          host: prevConfig.host,
          port: prevConfig.port,
          room: prevConfig.room,
          username: prevConfig.username,
          error: text
        })
      }
    } else if (this.status.state !== 'ready') {
      // Remember the server's own explanation so a FIN right after it does not
      // read "closed during login without a reply". Once ready the frame stays
      // a room-event only — otherwise a complaint from hours ago would outrank
      // "Connection to the server was lost" at the eventual drop. Note the same
      // text is deliberately shown twice on close (room-event + status.error),
      // matching how the escalated branch above already behaves.
      this.lastServerError = text
    }
  }

  private sendHello(): void {
    if (!this.config) return
    // A flag is declared `true` iff this client actually reads or writes that
    // feature's frames on the wire (#234) — not "iff we implement both
    // directions". `chat` is true because inbound Chat is consumed and shown to
    // the user even though we never send one; `readiness` because sendSetReady()
    // writes and the List roster read backs it. Do not re-flip these.
    // Keep all six keys present, using explicit `false` rather than omission:
    // the server defaults a missing *key* to false, but an absent or empty
    // `features` object makes it derive the whole set from our version string
    // instead.
    // Two keys are deliberately absent, and both absences are load-bearing:
    //   - `uiMode`: the server's `sendList(toGUIOnly=True)` returns without
    //     sending when the key is missing while it assumes we are a GUI client.
    //     Adding it would opt us into unsolicited roster pushes on rooms-DB
    //     servers — a behavior change, not a feature declaration.
    //   - `setOthersReadiness`: advertising it makes the server *skip* its own
    //     "X set Y as ready" chat notice, which is the user's only explanation
    //     for why their ready state changed under them when a peer sets it.
    const features: JsonObject = {
      sharedPlaylists: false,
      chat: true,
      featureList: false,
      readiness: true,
      managedRooms: false,
      persistentRooms: false
    }
    const hello: JsonObject = {
      username: this.config.username,
      room: { name: this.config.room },
      version: SYNCPLAY_WIRE_VERSION,
      features
    }
    // Syncplay's wire format for the server password is an MD5 hex digest: the
    // server MD5s its own `--password` at startup and compares digests, so a
    // plaintext password is always rejected with "Wrong password supplied".
    // MD5 is the protocol's choice, not a security claim on our side — the
    // whole session already runs inside TLS. Matches the reference client,
    // which hashes unconditionally (a pre-hashed value would be hashed again).
    if (this.config.password) hello.password = md5Hex(this.config.password)
    this.sendJson({ Hello: hello })
  }

  private sendSetReady(isReady: boolean): void {
    this.sendJson({ Set: { ready: { isReady, manuallyInitiated: false } } })
  }

  private sendSetFile(file: SyncplayFileInfo): void {
    const set: JsonObject = {
      file: {
        name: file.canonicalName,
        duration: file.duration,
        size: 0,
        features: {
          animeDlAppMeta: withFollowShort(file, {
            animeId: file.animeId,
            malId: file.malId,
            episodeInt: file.episodeInt,
            translationId: file.translationId
          })
        }
      }
    }
    this.sendJson({ Set: set })
  }

  // Retire our file membership without leaving the room (#307). The wire shape
  // is `Set: {file: null}`, and it is null rather than `{}` for a reason the
  // reference is explicit about: `Watcher.setFile` guards on `if file_ and
  // "name" in file_:`, so `None` is stored as-is and an empty object is stored
  // as an empty object — non-`None` membership that `Watcher.__lt__`'s `is
  // None` test still counts as file-bearing. Only the null form takes us out of
  // the comparison.
  //
  // Note what this deliberately is *not*: a ping-only frame, or dropping the
  // socket. Ping-only refreshes `_lastUpdatedOn` without writing `_position`
  // (`server.py:870-873`), which erases elapsed projection time turn after turn
  // while we are still file-bearing, so the room stays pinned near the dead
  // player's position — the exact symptom #307 exists to end. Sending no
  // `State` at all trips the protocol timeout instead — and since #384's item 4
  // that is a modelled mechanism rather than only a reading of `server.py`:
  // `test/helpers/syncplay-min-election-server.ts` drops a watcher that goes
  // `PROTOCOL_TIMEOUT` without a `State`, off by default, and
  // `conformance/syncplay-protocol-timeout.conformance.ts` read the reset rule
  // off the pinned 1.7.6 server to get there. The rule is what makes the two
  // options above genuinely different: a ping-only frame resets the clock, so it
  // keeps the seat and pins the position, where silence loses the seat outright.
  //
  // There is no null-file broadcast to peers: `sendFileUpdate`
  // (`server.py:175-178`) refuses to broadcast a falsey file, so app peers
  // converge on the next 15 s `List` poll and official clients keep the old
  // "watching" row until they request one themselves.
  private sendClearFile(): void {
    this.sendJson({ Set: { file: null } })
  }

  // Whether a real player is driving us right now. The Watch Together view
  // joins a room *before* any player exists, and closing the player stops the
  // renderer's snapshot pushes while the connection lives on.
  private hasLivePlayback(): boolean {
    return this.lastSnapshotAt > 0 && Date.now() - this.lastSnapshotAt <= PLAYBACK_STALE_MS
  }

  // Whether the snapshot is fresh enough to *assert* into the room (#288) — a
  // strictly narrower question than hasLivePlayback()'s "is a player driving
  // us", and deliberately a second predicate rather than a change to that one:
  // de-adoption, new-player detection and maybeReassertSeek()'s spectator drop
  // all keep the 5 s horizon.
  //
  // The `paused` arm is the whole of the difference. A *playing* snapshot is a
  // claim that decays — "playing at P" is false the moment P stops moving,
  // and a frozen P is precisely what wins `Room.getPosition()`'s min() and
  // pins the room behind everyone who is actually watching. A *paused*
  // snapshot's position is not that kind of claim: it stays correct however
  // old it is, so it keeps the full PLAYBACK_STALE_MS horizon.
  //
  // Which is a choice about the mirror, not about the pause: demoting a paused
  // player early would push it into the paused-room creep documented at
  // buildPlaystate() below — the mirror sends no `paused` key, the server reads
  // a missing `paused` as not-paused in `_updatePositionByAge` too, and it then
  // forward-delay-compensates our mirrored position even while the room stands
  // still. So the gate keeps a paused player out of that path. The residual it
  // deliberately leaves is a player that *crashes* while paused, which re-pauses
  // the room for up to PLAYBACK_STALE_MS; an ordinary paused close is covered by
  // playerClosed(), not by this threshold.
  private canAssertSnapshot(): boolean {
    if (!this.hasLivePlayback()) return false
    if (this.snapshot.paused) return true
    return Date.now() - this.lastSnapshotAt <= PLAYBACK_ASSERT_STALE_MS
  }

  // The playstate to assert, or null to assert none at all.
  //
  // Without a live player our `snapshot` is the initial {position: 0, paused:
  // true} (or a frozen leftover from a closed player), and the 1 s heartbeat
  // used to broadcast it unconditionally: joining a room from the Watch
  // Together view yanked everyone else back to 0 and paused them. A spectator
  // must never move the room, so it echoes the room's own last known state —
  // advanced by wall time while the room is playing, so we don't read as the
  // lagging user either — and sends no playstate at all until the server has
  // told us one (ping-only messages keep RTT calibration alive).
  private buildPlaystate(doSeek: boolean, override?: SyncplaySnapshot): JsonObject | null {
    // An explicit playstate (#486's file-change seek) bypasses both branches
    // below: it describes a position no snapshot or room state holds yet.
    if (override) return { position: override.position, paused: override.paused, doSeek }
    // The snapshot now carries the renderer's *intent*, not the element's flag
    // (the readiness gate and the MSE buffer refill move the element on their
    // own), so it is safe to assert while buffering: a genuine user pause must
    // stick. Withholding it here instead — an earlier attempt at the same bug
    // — meant the next heartbeat mirrored the room's "playing" back and undid
    // the user's own pause a second after they pressed it.
    //
    // `canAssertSnapshot()` rather than `hasLivePlayback()` since #288: a
    // *playing* snapshot older than PLAYBACK_ASSERT_STALE_MS is not evidence of
    // anything, so it falls through to the mirror below instead of freezing the
    // room on the position a closed (or killed, or hung) player last reported.
    // Left first in the conjunction on purpose — `isAdopted()` is a mutator, so
    // the order decides when its latch runs. Note this short-circuit is
    // *stronger* than the one `hasLivePlayback()` gave: between the two
    // thresholds a playing snapshot no longer reaches `isAdopted()` at all, so
    // the heartbeat stops latching there. Reachably inert — a snapshot that
    // stale with `paused: false` means the pushes stopped, and those shapes are
    // either already latched (a translation switch retains adoption) or re-latch
    // through sendLocalState() / the first resumed updateSnapshot(), both of
    // which stamp `lastSnapshotAt` before this gate reads it.
    if (this.canAssertSnapshot() && this.isAdopted()) {
      // A remote pause flip is on its way to the element and our snapshot still
      // holds the pre-apply `paused` (#513): claim the position, not the pause.
      // See `applyInFlight` for the clear rules; the TTL is checked here, at
      // the only reader. An expired marker is left in place rather than nulled,
      // so the room's next periodic carrying the same flip cannot re-arm it with
      // a fresh clock — see `armApplyInFlight()`.
      //
      // Position without `paused` is the shape #232 rejected for the ack frame
      // (`sendAck()`), because the server's `_updatePositionByAge` reads a
      // missing `paused` as playing and forward-compensates it. It is safe
      // here, and the two reasons are specific to how the marker arms. It arms
      // only on a frame `handleState()` emits or (#535) is about to — foreign,
      // room voice, or a crossed echo — and each needs a peer, so we are never the sole
      // candidate in `Room.getPosition()`'s min(), the case where a crept value
      // *is* the room. And in the pause direction the `+ fd` lands our position
      // above the paused room, so it loses that election; in the resume
      // direction the room is playing and the compensation is the ordinary one.
      // That min() argument covers the heartbeat only: a re-assert (armed in time since #535) and
      // a user seek (kept through since #544) reach this arm with `doSeek: true`, which the server
      // applies via `setPosition` with no election, so either inside the gap lands a paused room
      // one `fd` ahead of us — a single forward delay of creep, accepted as far smaller than the
      // stale `paused` it replaces. Past the TTL it claims that `paused` again.
      if (this.applyInFlight && Date.now() - this.applyInFlight.at <= APPLY_IN_FLIGHT_TTL_MS) {
        return { position: this.positionToAssert(), doSeek }
      }
      return {
        position: this.positionToAssert(),
        paused: this.snapshot.paused,
        doSeek
      }
    }
    const room = this.lastRoomState
    if (!room) return null
    // Position only, no `paused`: the reference server reads a missing paused
    // as "no claim" (__hasPauseChanged(None) is False) while still applying the
    // position — so the mirror keeps our server-side watcher glued to the room
    // (a stale stored position would drag the min() room position back after a
    // room seek) but can never flip the room's pause. Mirroring `room.paused`
    // raced the room's own in-flight pause broadcasts: a heartbeat crossing a
    // peer's fresh pause on the wire unpaused the room, setBy us.
    //
    // Known consequence: the server reads a missing paused as not-paused in
    // _updatePositionByAge too, so it forward-delay-compensates the mirrored
    // position even while the room is paused. Spectating *alone* in a paused
    // room our own crept value comes back as lastRoomState and compounds at
    // ~one forward delay per second — one per turn round the election loop.
    // `test/services/syncplay-mirror-drift.test.ts:346-348` pins that series to
    // the millisecond for a room of *two* mirroring peers, so it bounds the rate
    // a lone spectator creeps at rather than measuring it (and, built at zero
    // phase, it closes the loop only every other second and so reports the
    // ratchet at half rate).
    //
    // This paragraph used to end "nobody is watching in that state and adopting
    // a player resets it". Both halves are narrower than they read, and #411 is
    // the scoping. Nobody is watching only until somebody joins, and the creep's
    // own precondition is what guarantees it: alone, we are the *only* candidate
    // in Room.getPosition()'s min(), and a single-candidate min() returns the
    // crept value rather than rejecting it. So the crept value *is* the room and
    // the next peer to join is seeded with it. The claim also fails with no
    // joiner at all — a *live* paused player fires no `timeupdate`, so a window
    // hidden past PLAYBACK_STALE_MS crosses the staleness line and is demoted to
    // this very mirror while someone is watching the whole time (#227, measured
    // at `test/services/syncplay-room-presence.test.ts`, "a paused hidden player
    // goes stale and recovers"; the renderer's own note on that gap said as much
    // before this issue, and now cites this retraction instead).
    //
    // "Adopting a player resets it" needs to say *whose*. An incumbent that has
    // adopted at the true position reports raw — `paused: true`, which the
    // server stores without the + fd term — so the room comes back to the truth
    // on the first election after the join, and only the joiner keeps the offset
    // it was handed, one forward delay of it:
    // `test/services/syncplay-two-peer-playpause.test.ts`, "places and stops a
    // peer that joins a room already standing still". In the case this paragraph
    // is really about — spectating alone, with no player to adopt — nothing ever
    // re-asserts the truth: our mirror is compensated *above* the newcomer and
    // loses, while the newcomer adopts at the value it was handed and reports
    // that raw, so the crept offset is promoted to the room and stays there.
    // That the spectator never adopts is the gate above rather than luck — with
    // no snapshot ever pushed `canAssertSnapshot()` is the false conjunct and
    // short-circuits before `isAdopted()` can latch, per the note on the
    // conjunction order. Measured at
    // `test/services/syncplay-paused-spectator-handoff.test.ts`. Documented
    // rather than fixed, so it isn't rediscovered as "the room moved while I was
    // away".
    //
    // This used to add "invisible with peers present (we land ahead, never the
    // min())". That parenthesis was false, and #277 is what it cost: the mirror
    // was anchored on the frame's *arrival* while the number inside it had been
    // computed at the server's send, so while the room **plays** it sat one
    // one-way delay *behind* the room and won Room.getPosition()'s min() on
    // every election — measured against reference server 1.7.6 over a
    // 50 ms/direction link, with the deficit compounding 0.038 s → 0.186 s as
    // the room was re-derived from our own already-lagged value.
    //
    // #279 closed that at the source rather than here: handleState() back-dates
    // `lastRoomState.at` to the server's send, so `projectedRoomPosition()`
    // above returns the room's own projection and the value we mirror is a
    // dead heat with it. What that does *not* mean is "we now land ahead" — the
    // two are level, so a tie can still elect us, it just cannot move the room.
    // Landing genuinely *ahead* is the paused-room creep above and nothing
    // else, which is why a de-adopted hidden player (#227) cannot drag the
    // room: a crept mirror in a paused room is above it and loses every
    // election it is above in. Where it is the only candidate — the join-time
    // window above — min() hands its own value back as the room, and the join
    // second itself is a tie at that value, which (as above) can still elect us.
    return {
      position: this.projectedRoomPosition(room),
      doSeek: false
    }
  }

  // "This state came from somebody else." One definition, called once per frame
  // into handleState()'s `isForeignState` (#274 review), which both the
  // self-`setBy` drop guard and the supersede retraction above it read. Sharing
  // it is the point — the retraction means "a state we are about to apply", so
  // if the two ever disagreed the retraction would either fire on our own
  // reflected seek or miss a peer's.
  private isForeignSetBy(setBy: string | null): boolean {
    if (setBy === null) return false
    if (!this.config) return true
    return setBy.toLowerCase() !== this.config.username.toLowerCase()
  }

  // "This self-`setBy` state is the *room* talking, not our own echo" (#277).
  // Only ever consulted for a frame `isForeignSetBy()` already called ours, and
  // deliberately separate from it: `isForeignSetBy()` means "somebody else set
  // this" and is shared with #274's supersede retraction, which must keep
  // meaning exactly that.
  //
  // Each conjunct is load-bearing:
  //  - `setBy !== null` — a `setBy`-less frame carries no claim about who moved
  //    the room, and the pre-#277 guard dropped it. Nothing here makes it a
  //    better source than it was.
  //  - `!playbackAdopted` — read raw, never through `isAdopted()`, which
  //    latches. Past adoption a self-`setBy` frame really *is* our own echo,
  //    and applying it re-opens the #220 self-seek loop. Adoption latches
  //    within a heartbeat of converging, so the relaxed window is short by
  //    construction.
  //  - `rosterReceived && peers > 0` — `isAdopted()`'s idiom, for its reason (#236): "the
  //    roster is empty" and "the roster has not arrived" are different answers. A user *alone*
  //    in a room has their own position echoed back once a second; that cadence is the inbound
  //    stream at the guard, and the argument is about the frames it must *drop* rather than
  //    ones that get through. Emitting them would make `hasRemoteStateApplied()` true, let
  //    `roomOwnsPlayhead()` eat the saved position on every solo episode open, and make
  //    `getRoomPosition()` answer from our own echo. On a server whose `List` reply we cannot
  //    key to our room (#223) `rosterReceived` is permanently false and this is inert —
  //    deliberately, since reading an unknown roster as "peers present" is the reading that
  //    re-opens the solo-room regression.
  private isRoomVoice(setBy: string | null): boolean {
    if (setBy === null) return false
    if (this.playbackAdopted) return false
    if (!this.rosterReceived) return false
    return this.roomUsers.filter((u) => u.username !== this.config?.username).length > 0
  }

  // "The roster has arrived and it lists nobody but us." Positive on both
  // halves: a roster that has not arrived is *not* an empty one (#236), which is
  // the distinction the adoption gate was originally missing. Extracted so
  // `isAdopted()`'s latching branch and #281's de-adoption test the identical
  // condition — the second one exists precisely to not write what the first one
  // would immediately undo, so they cannot be allowed to drift apart.
  private rosterSaysAlone(): boolean {
    if (!this.rosterReceived) return false
    return this.roomUsers.filter((u) => u.username !== this.config?.username).length === 0
  }

  // "The room is past the end of the file we announced" — the projected room
  // position when it is, `null` when it is not (#281, slice B).
  //
  // Extracted for the reason `rosterSaysAlone()` above it was: `handleState()`'s
  // de-adoption and `statusProjection()`'s `outOfFile` are the *same* rule by
  // construction — the projection means "the state the de-adoption creates",
  // not an independently-derived predicate that happens to agree — so they
  // cannot be allowed to drift apart. This half is the one carrying the casts
  // and the fail-open domain rule, so it has the stronger claim of the two.
  //
  // `Number.isFinite(d) && d > 0` fails **open** — no file, or a duration we
  // cannot use, follows the room as before. It is also main's only statement
  // about the domain of that value: `setFile()` stores the IPC payload
  // verbatim, so `currentFile.duration` is precisely what the renderer built
  // with `?.duration || getDuration() || 0`, which filters `NaN` and `0` but
  // passes `Infinity` straight through. Unpinned by construction, since
  // `roomPos >= Infinity` is false and `>=` carries it either way.
  //
  // The room quantity is `projectedRoomPosition()`, not `position` off the
  // wire: that is what the drift latch in `isAdopted()` re-adopts on, and the
  // drift conjunct at the `handleState()` call site only composes with it if
  // the two are the same quantity. `typeof d === 'number'` narrows the
  // duration for both callers, so neither needs an `as number` cast.
  private roomPastEndOfOwnFile(
    room: { position: number; paused: boolean; at: number } | null
  ): number | null {
    const d = this.currentFile?.duration
    if (!room || typeof d !== 'number' || !Number.isFinite(d) || d <= 0) return null
    const roomPos = this.projectedRoomPosition(room)
    return roomPos >= d ? roomPos : null
  }

  // Where the room is *now*: its last reported position, advanced by wall time
  // if it kept playing. Mirroring a stale position would read as lag.
  private projectedRoomPosition(room: { position: number; paused: boolean; at: number }): number {
    const elapsed = room.paused ? 0 : (Date.now() - room.at) / 1000
    return room.position + elapsed
  }

  // A player is driving us, but is it playing *this room's* content yet?
  //
  // Three tests, in order: latched → the roster says we are alone → drift.
  //
  // The roster test is a *positive* adoption signal rather than a fallback for
  // "no room state yet" (#236), and the roster's absence is what now holds us
  // off. Both directions of that were wrong before:
  //
  //  - Nothing distinguished "the roster is empty" from "the roster has not
  //    arrived". tearDown() empties roomUsers, finishHandshake() only
  //    *requests* the roster, and updateOwnReadinessInRoom() has already seated
  //    *us* — so the peer filter read zero and adoption latched inside the
  //    handshake window, on any element event that landed there.
  //  - Nesting it under `!room` made it unreachable in the case it was written
  //    for. A reference server's first State arrives ~100 ms after login
  //    (server.py:737 schedules it through callLater(0.1); the LoopingCall at
  //    :841-843 fires immediately and SERVER_STATE_INTERVAL is 1 s), while our
  //    own heartbeat's first tick is HEARTBEAT_MS after the same Hello — both
  //    carry the same one-way latency, so lastRoomState is set long before this
  //    test could run. A user genuinely alone at, say, 600 s then fell through
  //    to a drift of 600 and never adopted: buildPlaystate() mirrored the room
  //    forever, Room.getPosition()'s min() over watchers (just us) kept the
  //    room pinned near 0, and the next peer to join adopted at *their* drift
  //    of 0 and dragged the first user back — the #220 yank, roles reversed.
  //
  // What each quadrant answers now:
  //
  //                  | roster: alone | roster: peers | roster: unknown
  //   no room state  | true          | false         | false
  //   room state     | true          | drift <= tol  | drift <= tol
  //
  // The drift path stays unconditional so a server that never answers
  // {List: null} still adopts once the renderer's apply converges us. The only
  // quadrant that returns false where head returned true is "no roster *and* no
  // State" — a server that answers neither, where the failure is silence (a
  // ping-only frame) rather than a wrong assertion.
  //
  // Latches, so ordinary drift later never demotes a live player.
  private isAdopted(): boolean {
    if (this.playbackAdopted) return true
    if (this.rosterSaysAlone()) {
      this.playbackAdopted = true
      return true
    }
    const room = this.lastRoomState
    // Peers are listed (or the roster has not arrived) and the room has told us
    // nothing: drift is undefined, so hold off rather than guess.
    // buildPlaystate() falls through to the ping-only frame, which is the right
    // answer for "a player exists but we don't know where the room is".
    if (!room) return false
    const drift = Math.abs(this.snapshot.position - this.projectedRoomPosition(room))
    if (drift <= ADOPT_TOLERANCE_S) this.playbackAdopted = true
    return this.playbackAdopted
  }

  // Hold-time-corrected, consume-once read of the server's pending
  // `latencyCalculation` (#231). Two independent mechanisms live here and they
  // are not redundant:
  //
  //  - The `+ ms / 1000` correction is what makes the echoed number a *network*
  //    RTT. Our sends are timer-driven, so we sit on the timestamp for up to a
  //    heartbeat; echoed verbatim the server bills that hold to the network
  //    (its `_rtt = time.time() - timestamp` has no upper bound) and derives
  //    ~0.7 s of phantom forward delay from a ~50 ms link. The reference server
  //    solves the mirror-image problem the same way, echoing our stamp plus its
  //    own processingTime.
  //  - Clearing the pair unconditionally is duplicate-sample suppression, not
  //    poison prevention: with the correction in, a re-echoed timestamp is
  //    arithmetically correct, just derived from one old measurement. N copies
  //    of it would all feed the server's 0.85 EMA as correlated samples during
  //    exactly the windows where it has the least fresh information.
  //
  // They fail differently and neither test covers the other, so don't delete
  // one as redundant. Every outbound State must build its echo through here so
  // consume-once holds across senders.
  //
  // Note the exact grain: consume-once is per *attempted* State, not per State
  // that reaches the wire. The pair is burned here, before sendJson(), which
  // returns early on a null socket and swallows a failed write — so a frame that
  // never ships still spends the timestamp. Both losses are benign (the server
  // substitutes 0, returns early, and holds its last forward delay) and the
  // `state !== 'ready'` guard in sendStateMessage() makes the null-socket path
  // effectively unreachable, so this is deliberately not restructured. It
  // matters when #232's sendAck() lands with its own send path.
  //
  // Units: `ts` is the server's time.time() in *seconds*; `ms` is a difference
  // of two Date.now() reads in *milliseconds*. The `/ 1000` is load-bearing.
  private consumeServerLatencyEcho(): number | null {
    const ts = this.lastServerLatencyCalculation
    const arrivedAt = this.lastServerLatencyArrivalMs
    this.lastServerLatencyCalculation = null
    this.lastServerLatencyArrivalMs = 0
    if (ts === null) return null
    // Sanity window on the *hold* — our own measurement across two Date.now()
    // reads — mirroring the inbound guard at `rtt > 0 && rtt < 5`, but
    // zero-inclusive: a same-millisecond hold is the most accurate sample this
    // client can produce (and is #232's ack frame), so it belongs inside the
    // window. Date.now() is a wall clock, so an NTP step or a suspend between
    // arrival and send makes the hold meaningless; out of window we drop the
    // pair and send no key rather than echoing verbatim, which would hand the
    // server a positive, plausible-looking RTT inflated by up to a full
    // heartbeat — the exact failure the correction exists to prevent, and one
    // its own guard (negatives only) cannot catch. A missing key is benign: the
    // server substitutes 0 and returns early, holding its last forward delay.
    const ms = Date.now() - arrivedAt
    if (ms < 0 || ms >= 5000) return null
    return ts + ms / 1000
  }

  // Immediate, ping-only answer to an inbound server ignore counter (#232).
  //
  // A dedicated emitter rather than a flag on sendStateMessage(), so that "the
  // ack can never carry a playstate" is a property of the code instead of
  // something a caller has to remember. It matters: on the tick the counter
  // lands the renderer has not applied the forced state yet — remote-state is
  // emitted further down handleState() and the element takes hundreds of ms to
  // seek, while `snapshot` only refreshes on the renderer's 1 s push — so
  // buildPlaystate() would return the *pre-seek* position as a live assertion,
  // and the adoption gate cannot withhold it because playbackAdopted latches.
  // That same frame is the one that lifts the server's ignore flag
  // (protocols.py:775-777, ahead of the :788 gate), so the first playstate the
  // server accepts from us would be the stale one — and Room.getPosition()
  // takes min(watchers), so a stale-behind position drags the whole room back.
  //
  // This is a deliberate *divergence* from the reference, not convergence: the
  // reference client does ship a playstate on its echo frame (protocols.py:
  // 304-305 — both disjuncts are true right after :287-288). We diverge because
  // our seek latency and 1 s snapshot cadence make our stale window far wider
  // than mpv's — and NOT because the frame is inert server-side. It is not, and
  // the claim that stood here until #392 was false. updateState is five
  // statements (server.py:875-884): a pauseChanged assignment, the stamp, and
  // three guarded effects. Its stamp, self._lastUpdatedOn = time.time(), is the
  // second of the five at server.py:877 — unconditional, above the `position
  // is not None` guard. All three of the guarded effects are skipped on a
  // playstate-free frame, because handleState passes position, paused and
  // doSeek all as None (protocols.py:772, protocols.py:780-781):
  // __hasPauseChanged(None) is False so setPaused never runs, setPosition is
  // guarded out, and forcePositionUpdate (server.py:883-884) is guarded out
  // with them — a third skipped effect the count here used to omit when it
  // said two of three. The stamp is the one thing that is not skipped, and it
  // is the one with a position consequence.
  //
  // Position-affecting, then, rather than inert: Watcher.getPosition() returns
  // _position + (now − _lastUpdatedOn) while the room plays, so re-stamping
  // collapses that term and our projected position falls back to the last
  // explicitly-set _position — which, just after a forced update, is the seek
  // target the server re-seated every watcher onto. The newest stamp is the
  // smallest elapsed term, so it makes us the strict minimum of a room whose
  // watchers now share one _position, and Room.getPosition() takes
  // min(watchers). Narrowly, because the replacement claim must not overreach
  // in its turn: _lastUpdatedOn has a second reader, the PROTOCOL_TIMEOUT drop
  // at server.py:861, and that one has no consequence for position or election.
  //
  // We keep the playstate-free shape anyway, with the true cost on the table.
  // It never writes a *wrong* _position — the guard skips setPosition — so it
  // loses only the projection term, for one heartbeat plus the deaf interval,
  // and the next position-bearing heartbeat restores both. Attaching a
  // playstate would write our pre-seek position through the guard instead and
  // drag the room back to where the peer seeked from, bounded only by the file
  // duration. The middle option, position without paused (buildPlaystate()'s
  // shape), loses too: _updatePositionByAge reads a missing paused as
  // not-paused — server.py:870-873 is `if not paused: position += messageAge`
  // and None is falsy — so it reintroduces the paused-room creep, to assert a
  // position we received milliseconds earlier. Measured against the pinned
  // server by the conf-forced-ping-stamps scenario in
  // conformance/syncplay-forced-update.conformance.ts, which pinned the
  // model's lag as an expected divergence and so passed nightly until #384's
  // item 4 moved that stamp; the model re-stamps too now, so that scenario
  // asserts plain agreement and the reference half this rests on still runs.
  //
  // Not a storm: while serverIgnoringOnTheFly != 0 the server suppresses its own
  // periodic State (protocols.py:761) and only increments on `forced`, so this
  // costs exactly one extra outbound frame per forced server update.
  private sendAck(): void {
    // Load-bearing, not decorative: dispatch() has no readiness gate, so
    // handleState() genuinely runs before the handshake completes, and again in
    // the reconnect window where status is 'reconnecting'. A counter dropped
    // here is not lost — sendStateMessage()'s own drain carries it out on the
    // first heartbeat once ready, which is why that drain is not dead code
    // after this change. It does *not* run during teardown, contrary to what
    // this comment first claimed: tearDown() calls socket.removeAllListeners()
    // (main/syncplay.ts:1121) and resetTransportState() empties rxBuffer, so no
    // further frame reaches the parser.
    if (this.status.state !== 'ready') return
    if (this.pendingServerAck === 0) return
    // Through the shared consume-once helper, like every other sender: two emit
    // sites reading the stored pair independently is exactly how #231's
    // duplicate-sample bug would come back. The timestamp arrived on this very
    // frame, so the hold is sub-millisecond — the reference's own reply-driven
    // timing, for free.
    const echo = this.consumeServerLatencyEcho()
    const msg: JsonObject = {
      ping: {
        clientLatencyCalculation: Date.now() / 1000,
        ...(this.serverRtt > 0 ? { clientRtt: this.serverRtt } : {}),
        ...(echo !== null ? { latencyCalculation: echo } : {})
      },
      // No `client` key: pendingClientAck was just zeroed in the same branch.
      ignoringOnTheFly: { server: this.pendingServerAck }
    }
    this.pendingServerAck = 0
    this.sendJson({ State: msg })
  }

  // Re-assert a user seek the server threw away (#252).
  //
  // The window is real and ~1 RTT wide: every *forced* update increments the
  // server's per-connection `serverIgnoringOnTheFly` (protocols.py:753) and is
  // sent regardless of the flag (:761), while `handleState()` skips
  // `updateState()` outright until a client frame echoes the matching counter
  // (:788-789, cleared at :776-777 *above* that gate). Every playstate we
  // assert in between is discarded. The commonest instance is self-inflicted:
  // scrub twice, and the second seek crosses the forced update the first one
  // caused. Nothing recovers it today — `doSeek` is one-shot, the next
  // heartbeat re-sends the same position with `doSeek: false`, and the server
  // forces a room update only on `doSeek` or a pause change.
  //
  // Why a re-assert rather than the reference's answer: mpv's client *applies*
  // the forced state back to its own player (`updateGlobalState()` →
  // `_changePlayerStateAccordingToGlobalState()` → `_serverSeeked()`,
  // client.py:454-465, :416-447, with no self-`setBy` filter anywhere), so
  // there the discarded seek is undone on the seeker's screen too and the two
  // sides never diverge. We deliberately drop our own reflected states at the
  // self-`setBy` guard, which is the better UX — the user's scrub sticks — but
  // it is what turns "discarded" into a silent, permanent divergence, so the
  // recovery has to be ours. (The re-derivation of `doSeek` some readings
  // attribute to the reference does not survive the pin: `getLocalState()`
  // passes `getPlayerPosition()` straight into `_determinePlayerStateChange()`
  // (client.py:326-336, :199-204), so `_playerDiff` is 0 and the `and` at :203
  // makes `seeked` False on every reply frame.)
  //
  // Ordering: this runs after sendAck()'s frame in the same tick, never packed
  // into it. Two ordered frames give the identical server-side outcome — the
  // ack clears the flag at protocols.py:776-777, this frame's playstate is then
  // accepted at :788 — while keeping the ack playstate-free, which #232 settled
  // deliberately (on the tick the counter lands the renderer has not applied
  // the forced state, so an ack carrying a playstate would assert the *stale*
  // pre-seek position and min() over watchers would drag the room back).
  private maybeReassertSeek(): SeekReassertExit {
    // Which exit this took (#537). `handleState()` reads one of them, the
    // drift-converged one, as "stop substituting on this tick": the room is
    // within SEEK_REASSERT_TOLERANCE_S of our seek, so the frame describes a
    // room close enough to be followed rather than one to be argued with.
    const intent = this.seekIntent
    if (!intent) return 'none'
    if (this.status.state !== 'ready') return 'held'
    // A spectator must never re-assert (#220): with no live playback or before
    // adoption, buildPlaystate() returns the room's own mirror, and stamping
    // doSeek on that hands the room its own position back as a seek. There is
    // nothing to recover in that state, so drop the intent rather than hold it.
    //
    // That equivalence is one-way since #288 and this guard no longer states
    // it. "No live playback ⇒ buildPlaystate() mirrors" still holds; the
    // converse does not — a *live* playing snapshot older than
    // PLAYBACK_ASSERT_STALE_MS mirrors too. So passing this guard buys what it
    // always bought (a spectator's intent is dropped rather than re-asserted)
    // and no longer implies the re-assert asserts anything: between the two
    // thresholds the frame `sendStateMessage({doSeek: true})` builds is the
    // mirror's, whose `doSeek` is hardcoded `false`. That is deliberate and it
    // is the point. On head the same window shipped the *frozen* position with
    // `doSeek: true`, which every peer's renderer applies unconditionally
    // instead of at its 3 s tolerance — a stronger arm of the drag #288 exists
    // to remove. A live intent is knowingly **not** exempted from the
    // demotion, because exempting it is exactly what would keep that arm
    // alive; `intent.attempts` still increments and the intent still terminates
    // on SEEK_REASSERT_TTL_MS / SEEK_REASSERT_MAX_ATTEMPTS, so the burn is
    // bounded and self-clearing. The cost: "attempts exhausted" no longer
    // implies "we re-asserted".
    //
    // Belt, and knowingly so: an intent can only be armed past sendLocalState()'s
    // adoption gate, which also refreshes `lastSnapshotAt`, so reaching here
    // needs PLAYBACK_STALE_MS of silence — and since that equals
    // SEEK_REASSERT_TTL_MS, the check below would catch the same case today.
    // The two are independent knobs, and #220 must not quietly come to depend
    // on their being equal, so this stays above it. (Mutating it out leaves the
    // suite green for exactly that reason; the property it guards is asserted
    // as an observable in the spectator case rather than as this branch.)
    if (!this.hasLivePlayback() || !this.isAdopted()) {
      this.seekIntent = null
      return 'spectator'
    }
    if (Date.now() - intent.at > SEEK_REASSERT_TTL_MS) {
      this.seekIntent = null
      return 'ttl'
    }
    // Our own assertion is still in flight, so this frame left the server
    // before it could have processed it — the divergence below would be an
    // artefact of the round trip, not evidence the seek was discarded. Never
    // blocks the case this exists for: the deaf window only opens on a *forced*
    // update, every forced update carries `ignoringOnTheFly.server`, and the
    // #232 arm above zeroes this counter on any frame that has one. Outside
    // that window it costs at most one frame of delay, because the server
    // echoes our `client` counter on its very next State (protocols.py:
    // 758-760, :779).
    if (this.pendingClientAck !== 0) return 'held'
    const room = this.lastRoomState
    if (!room) return 'held'
    // The reference's own condition, in the only form available to us: not
    // "the server is ignoring me" — which no local variable can express, since
    // the lost seek is issued *before* the forced State that would tell us —
    // but the divergence that outlives it.
    const drift = Math.abs(this.snapshot.position - this.projectedRoomPosition(room))
    if (drift <= SEEK_REASSERT_TOLERANCE_S) {
      // Nothing left to recover, and holding the intent any longer is how a
      // sticky doSeek becomes a fight with the renderer. Either the room came
      // to us, or — on a forced frame that crossed our seek — the server
      // dropped a seek shorter than the tolerance, and the room is where the
      // other peer put it (#537). Upstream loses that seek too.
      this.seekIntent = null
      return 'converged'
    }
    if (intent.attempts >= SEEK_REASSERT_MAX_ATTEMPTS) {
      this.seekIntent = null
      return 'ceiling'
    }
    intent.attempts += 1
    log('re-asserting unresolved seek', 'attempt=', intent.attempts, 'drift=', drift)
    // Deliberately no clientIgnoreCounter bump. The counter suppresses inbound
    // states that would override a *new* local intent; this frame carries no
    // new intent, and re-arming the drop guard here would starve exactly the
    // inbound convergence #232 opened this window to preserve.
    this.sendStateMessage({ doSeek: true })
    return 'reasserted'
  }

  // Arm `applyInFlight` for a `remote-state` flip to `paused` the renderer has
  // not applied yet (#513, #535). A flip already armed keeps its original
  // clock: the room's 1 Hz periodics repeat it for as long as the renderer has
  // not caught up, and re-stamping on each would turn the TTL into "forever"
  // for a renderer that never does.
  //
  // `handleState()` calls this twice on a frame, and the two calls are why a
  // flip is armed in time for every frame of ours that could undo it (#535):
  //  - **Above `maybeReassertSeek()`**, for a foreign, acked flip
  //    (`willApplyRemoteState`). The forced pause (or resume) that crossed our
  //    far scrub is that frame, and the #252 re-assert re-sends the scrub on the
  //    same tick from a snapshot that still holds the pre-flip `paused`. Armed
  //    only at the emit, the re-assert claimed it and the server undid the flip
  //    at our target (S11, 2a); armed here, it goes out as `{ position, doSeek }`
  //    and the server keeps the room's `paused`. Gated on `willApplyRemoteState`,
  //    a subset of what reaches the emit, so "armed ⇒ the renderer was handed
  //    this flip" still holds. Not on the emit's own gate: `isRoomVoice` reads
  //    after the re-assert's adoption latch and `isCrossedEcho` spends
  //    `crossedByForeign`, both on purpose. And not ungated: a frame the
  //    self-`setBy` or unacked guard then drops would arm a marker nothing
  //    retires, and once it expired the next genuine flip in the same direction
  //    would find it armed, get no fresh clock, and lose #513 entirely. Once
  //    `willApplyRemoteState` holds nothing between the two calls returns or
  //    rewrites `paused`, so the second finds the first and leaves its clock.
  //  - **At the emit**, below the guards, for every handed frame that disagrees
  //    with `snapshot.paused`: what it adds is room voice and crossed echoes.
  //
  // Direction-agnostic: a resume the renderer has not applied is withheld the
  // same way. Since `at` is never re-stamped, a re-assert attempt sent more than
  // APPLY_IN_FLIGHT_TTL_MS after the flip claims the stale `paused` again — the
  // bound #513 accepts for the heartbeat, reached only when the renderer never
  // applies the flip (a `play()` refused by autoplay policy, a renderer that
  // died mid-apply).
  //
  // A user seek the renderer built before it applied the flip (S11's 2b shape)
  // is the third frame that could undo it, and since #544 `sendLocalState()`
  // keeps the marker through it rather than clearing it (see
  // `seekKeepsApplyInFlight()`), so that seek goes out position-only too. The
  // hold release that once made this drift S10c's sub-3 s scrub now fires only
  // on a crossed frame (`crossedOurChange`).
  //
  // Neither call arms for a resume on a frame that crossed our own unacked pause, nor for one
  // after it until we have claimed the pause (`crossedOurPause`, #547). The marker's premise is
  // that the renderer will apply the flip and push it, and here it will not: its adopted
  // pending-pause hold declines those resumes, so no push ever retires the marker and it runs
  // its full TTL. That withholds the heartbeat which re-asserts the press, and the press is the
  // one the server's ignore gate dropped when it crossed the peer's forced update. Unarmed, the
  // next heartbeat (≤ HEARTBEAT_MS, inside the renderer's ADOPTED_PENDING_PAUSE_MAX_MS) claims
  // `paused: true` after our ack, so the server takes it and our pause wins the crossing, which
  // is the hold's own documented rule. A crossed seek, play or file-change seek still arms, and
  // so does any flip with no crossed pause outstanding. See `crossedPauseUnclaimed`.
  //
  // Arms only a flip: a `paused` equal to `snapshot.paused` changes nothing. The emit's call
  // never passes one, since its own branch clears the marker on agreement.
  private armApplyInFlight(paused: boolean): void {
    if (paused === this.snapshot.paused) return
    if (this.applyInFlight?.paused !== paused) this.applyInFlight = { paused, at: Date.now() }
  }

  private sendStateMessage(opts: { doSeek: boolean; override?: SyncplaySnapshot }): void {
    if (this.status.state !== 'ready') return
    const echo = this.consumeServerLatencyEcho()
    const msg: JsonObject = {
      ping: {
        clientLatencyCalculation: Date.now() / 1000,
        ...(this.serverRtt > 0 ? { clientRtt: this.serverRtt } : {}),
        ...(echo !== null ? { latencyCalculation: echo } : {})
      }
    }
    const playstate = this.buildPlaystate(opts.doSeek, opts.override)
    if (playstate) msg.playstate = playstate
    // Any claim of `paused` is the re-assert a crossed pause was waiting for (#547).
    if (playstate && 'paused' in playstate) this.noteClaim(playstate.paused === true)
    const iotf: JsonObject = {}
    if (this.pendingClientAck > 0) iotf.client = this.pendingClientAck
    if (this.pendingServerAck > 0) {
      iotf.server = this.pendingServerAck
      this.pendingServerAck = 0
    }
    if (Object.keys(iotf).length > 0) msg.ignoringOnTheFly = iotf
    this.sendJson({ State: msg })
  }

  private sendJson(obj: unknown): void {
    if (!this.socket) return
    const keys = Object.keys(obj as JsonObject).join(',')
    try {
      this.socket.write(JSON.stringify(obj) + '\r\n')
      log('>>', keys)
      if (DEBUG) this.emit('trace', { dir: 'out', keys, msg: obj })
    } catch (err) {
      console.warn('[syncplay] write error:', err)
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      this.sendStateMessage({ doSeek: false })
      // After the send, not before (#228): `sendStateMessage()` →
      // `buildPlaystate()` → `isAdopted()` is the call that latches adoption in
      // the ordinary case, so running the detector first would announce the
      // flip a whole heartbeat after the assertion it belongs to.
      this.emitStatusIfProjectionChanged()
    }, HEARTBEAT_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  // The same frame finishHandshake() sends, on a timer (#221). The `ready` guard
  // mirrors sendStateMessage()'s and is kept for symmetry only — it is
  // unreachable through the timer, which is started after `ready` is set and
  // stopped on every transition out of it.
  private sendListRequest(): void {
    if (this.status.state !== 'ready') return
    this.sendJson({ List: null })
  }

  private startListPolling(): void {
    this.stopListPolling()
    this.listPollTimer = setInterval(() => {
      this.sendListRequest()
    }, LIST_POLL_MS)
  }

  private stopListPolling(): void {
    if (this.listPollTimer) {
      clearInterval(this.listPollTimer)
      this.listPollTimer = null
    }
  }

  private onSocketError(err: Error & { code?: string }): void {
    const code = err.code ? ` (${err.code})` : ''
    console.warn('[syncplay] socket error:', err.message + code)
    // Node's message usually embeds the code ("connect ECONNREFUSED 1.2.3.4:8999");
    // append it only when it doesn't, so the surfaced reason never duplicates.
    this.lastSocketError =
      err.code && !err.message.includes(err.code) ? err.message + code : err.message
    // Errors after a watchdog fire are manufactured by our own destroy() —
    // destroying a tls.TLSSocket before secureConnect emits ECONNRESET, the
    // exact signature the fatal-TLS classifier below treats as a hard abort,
    // and the fall-through room-event would report the app's own destroy as
    // the server's fault. Both are suppressed for this attempt; the recorded
    // lastSocketError is harmless because watchdogDetail outranks it in the
    // disconnect-reason composition.
    if (this.watchdogFired) return
    // TLS / certificate validation failures are not transient — don't burn
    // five reconnect attempts on a misconfigured server. Disconnect cleanly
    // with a clear error and stop. Detected by Node TLS error codes (all
    // cert-trust failures start with `CERT_*` or `*_CERT_*`, plus the
    // `ERR_TLS_*` family).
    const code2 = typeof err.code === 'string' ? err.code : ''
    const isFatalTls =
      code2.startsWith('ERR_TLS_') ||
      code2.includes('CERT_') ||
      code2 === 'EPROTO' ||
      (code2 === 'ECONNRESET' && this.status.state === 'tls-handshake')
    if (isFatalTls) {
      this.failHandshake(`TLS error${code}: ${err.message}`)
      return
    }
    this.emit('room-event', { level: 'warn', text: `Connection error${code}: ${err.message}` })
  }

  private onSocketClose(): void {
    console.warn(
      '[syncplay] socket closed (state=' +
        this.status.state +
        ', tls=' +
        this.tlsUpgraded +
        ', reconnectAttempts=' +
        this.reconnectAttempts +
        ')'
    )
    this.stopHeartbeat()
    // The reconnect path never goes through tearDown(), so the poller has to be
    // stopped here too — otherwise the interval outlives its socket and the
    // retry's startListPolling() leaves two running (#216's failure class).
    this.stopListPolling()
    if (this.status.state === 'idle') return
    const cfg = this.config
    this.socket = null
    this.resetTransportState()
    if (!cfg) {
      this.setStatus({ state: 'disconnected' })
      return
    }
    if (!cfg.autoReconnect || this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      const maxedOut = this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS
      // status.error surfaces in the UI (test-connection button, player
      // popover). 'Auto-reconnect disabled' is *why we're not retrying*, not
      // *why we disconnected* — showing it as the error confuses users (#119).
      // The detail is composed from the *last attempt only*, in precedence
      // order: the server's own Error text, then the transport error (#213),
      // then the phase the attempt reached (#215) — an errorless close always
      // has a phase to name, never the bare "Connection closed".
      const phaseReason = PHASE_CLOSE_REASON[this.lastAttemptPhase]
      let errorReason: string
      if (maxedOut) {
        const detail =
          this.lastServerError ??
          this.watchdogDetail?.short ??
          this.lastSocketError ??
          phaseReason.short
        errorReason = `Max reconnect attempts reached — ${detail}`
      } else if (this.lastServerError) {
        errorReason = this.lastServerError
      } else if (this.watchdogDetail) {
        // Outranks lastSocketError: the destroy that follows a watchdog fire
        // manufactures its own transport error, which must not erase the
        // message the watchdog fired to produce. No "Connection closed"
        // prefix — we closed the socket.
        errorReason = this.watchdogDetail.long
      } else if (this.lastSocketError) {
        errorReason = `Connection closed — ${this.lastSocketError}`
      } else {
        errorReason = phaseReason.long
      }
      const eventReason = maxedOut ? 'Max reconnect attempts reached' : 'auto-reconnect disabled'
      this.setStatus({
        state: 'disconnected',
        host: cfg.host,
        port: cfg.port,
        room: cfg.room,
        username: cfg.username,
        error: errorReason
      })
      this.emit('room-event', {
        level: 'warn',
        text: `Disconnected from Syncplay room: ${eventReason}`
      })
      return
    }
    this.reconnectAttempts += 1
    const delay = RECONNECT_BASE_MS * 2 ** (this.reconnectAttempts - 1)
    console.warn(
      `[syncplay] reconnecting to ${cfg.host}:${cfg.port} in ${delay}ms (attempt ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`
    )
    this.setStatus({
      state: 'reconnecting',
      host: cfg.host,
      port: cfg.port,
      room: cfg.room,
      username: cfg.username
    })
    this.emit('room-event', {
      level: 'warn',
      text: `Connection lost — retry ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS} in ${Math.round(delay / 1000)}s`
    })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.openSocket()
    }, delay)
  }

  private setStatus(patch: Partial<SyncplayConnectionStatus>): void {
    // Single point of truth for phase tracking: any transition into one of the
    // five attempt phases advances lastAttemptPhase, so a future phase can't
    // be missed by forgetting a call site. openSocket() resets it per attempt.
    if (patch.state && (ATTEMPT_PHASES as readonly string[]).includes(patch.state)) {
      this.lastAttemptPhase = patch.state as AttemptPhase
    }
    this.status = { ...this.status, ...patch }
    // Overlaid on the way out, never merged into `this.status` — whose narrow
    // `SyncplayConnectionStatus` type is what makes a stored copy a type error.
    const projection = this.statusProjection()
    this.lastEmittedProjection = projection
    this.emit('connection-status', { ...this.status, ...projection } satisfies SyncplayStatus)
  }

  // ── The pause that crosses an applied remote seek (#515) ──────────────────
  //
  // Kept together at the end of the class so the members it adds do not move
  // every `src/main/syncplay.ts:NNN` anchor below `lastAppliedRemotePosition`.

  // How long after `lastAppliedRemotePosition` was armed a local pause is still
  // taken to have crossed it, on top of one measured round trip. The gap it has
  // to cover is main receiving the frame, the renderer handling the user's press
  // first, and the press's IPC reaching main: 10 ms in the real-server trace.
  // A pause past it is the user's own, at the element's position.
  private static readonly PAUSE_CROSSING_SLACK_MS = 300
  // When `lastAppliedRemotePosition` was last armed. Read only by
  // `retireAppliedTarget()`'s substitution, which must not fire on a target
  // armed long ago: the renderer consumes the ordinary echo itself and never
  // reaches main's echo guard, so nothing but our next assertion, a file change
  // or a session reset retires the target.
  private lastAppliedRemoteAt = 0

  private armAppliedTarget(position: number): void {
    this.lastAppliedRemotePosition = position
    this.lastAppliedRemoteAt = Date.now()
  }

  // Called by `sendLocalState()` once it has decided to assert.
  //
  // Ordinarily that retires the in-flight target: leaving it armed would
  // silently drop a later, genuine seek that happened to land on a peer's old
  // position.
  //
  // The exception is a pause pressed between our receiving a peer's seek and
  // the renderer applying it. The renderer reports the playhead it had *before*
  // the seek, but the server took the seek first, so the room's outcome is
  // "paused at the seek's target", and asserting the pre-seek position would
  // yank every peer back to it. Server order wins: the pause goes out at the
  // target we handed the renderer, and the target stays armed, so the element's
  // `seeked` there is still an echo rather than a seek of ours.
  //
  // Bounded both ways. Only within one RTT plus `PAUSE_CROSSING_SLACK_MS` of the
  // arm, or the first pause after any peer seek, however much later, would
  // assert at that seek. And not within ECHO_SEEK_EPSILON_S of the target, where
  // the element is already there and the substitution would change nothing but
  // leave the target armed.
  private retireAppliedTarget(payload: { paused: boolean; position: number; cause: string }): void {
    const target = this.lastAppliedRemotePosition
    if (
      payload.cause === 'pause' &&
      target !== null &&
      Date.now() - this.lastAppliedRemoteAt <=
        this.serverRtt * 1000 + SyncplayClient.PAUSE_CROSSING_SLACK_MS &&
      Math.abs(payload.position - target) >= ECHO_SEEK_EPSILON_S
    ) {
      log(
        'local-state pause crossed an applied remote seek, asserting at',
        target,
        'not',
        payload.position
      )
      this.snapshot = { position: target, paused: payload.paused }
      return
    }
    this.lastAppliedRemotePosition = null
  }

  // ── The apply rule, from main's side (#524) ──────────────────────────────
  //
  // Kept at the end of the class for the same reason as the block above.

  // Where main estimates our element is right now: the last snapshot, walked
  // forward by its age while it says playing and a player is still pushing.
  // That is what a playing element did since the push, and it is the quantity
  // the renderer's apply measures `diff` from (`currentTime`), so the two sides
  // call one predicate on one quantity. Before #524 main compared the flat
  // snapshot, up to one push (≈1.15 s) behind a playing element: noise against
  // the 3 s rule, but at the pause edge's 0.5 s it would disagree on most snaps.
  //
  // Two places it still parts from the element:
  //
  //  - Our own seek in flight. `sendLocalState()` stamps the snapshot at the
  //    user's intent, and the element stands at the target until the seek
  //    lands while this walks on. The renderer pushes a snapshot on that
  //    seek's `seeked`, which restarts the walk from the landing. Before the
  //    landing the renderer's #488 hold declines every non-`doSeek` seek, and
  //    while `handleState()` substitutes it emits this same value, so neither
  //    side moves. The exception is the converged tick of a seek a pause
  //    crossed (#537): the frame goes out unrewritten, the hold lets a pause
  //    edge 0.5–3 s from the target through, and the two measure that pause
  //    from different places once the flight is older than the crossing frame
  //    usually is. Room ahead of the target then loses main's belt, as below.
  //  - A stalled element (buffering, before the readiness gate pauses it). The
  //    walk runs ahead of a playhead that is not moving, by up to one push, and
  //    which way the two sides then disagree depends on where the room is.
  //    Room behind the element: main can arm for a pause edge the renderer
  //    does not snap on. That is the harmless direction, a target that waits
  //    for our next assertion (`retireAppliedTarget()`). Room ahead of it: the
  //    renderer can snap where main does not arm, and that snap's `seeked` has
  //    only the renderer's value-keyed operation against #220. Both directions
  //    are pinned in test/services/syncplay-pause-edge-lockstep.test.ts.
  private projectedSnapshotPosition(): number {
    if (this.snapshot.paused || !this.hasLivePlayback()) return this.snapshot.position
    return this.snapshot.position + (Date.now() - this.lastSnapshotAt) / 1000
  }

  // `applyRule.wouldSeekOnApply()` (src/shared/syncplay-apply-rule.ts) on the
  // inputs the renderer's apply will see, as main can know them: `doSeek` as
  // is, `diff` from the projection above, and the pause edge from our
  // snapshot's paused-ness where the renderer reads the element's
  // (`state.paused && !v.paused`).
  //
  // The two edges part where intent and element part. A main-only edge is a
  // room pause reaching an element the readiness gate or an MSE refill has
  // paused while `intentOr(v)` still reports playing: main arms at the pause
  // edge's tolerance, and the renderer, testing a paused element, applies its
  // 3 s one and does not seek. That target waits for our next assertion, and
  // after a room pause that is almost always the user's Play, which retires it
  // in `retireAppliedTarget()`. Until then it swallows a user seek landing
  // within ECHO_SEEK_EPSILON_S of the room's own pause position, a seek that
  // moves nobody. The opposite, a renderer-only edge, needs an element playing
  // under a paused intent, which only #228's hold produces (an MSE refill
  // re-playing over a pending user pause).
  private rendererWouldSeek(doSeek: boolean, paused: boolean, emitted: number): boolean {
    return applyRule.wouldSeekOnApply({
      doSeek,
      diff: Math.abs(this.projectedSnapshotPosition() - emitted),
      pauseEdge: paused && !this.snapshot.paused
    })
  }

  // `absorbRemoteFile()`'s emit, with the peer's `followShortOf` passed through
  // (#506). `isNewRoomEpisode()` gates it; the receiving renderer is the one
  // that declines to walk. Declared down here so the insertion shifts no
  // line anchor above it.
  private emitRemoteEpisode(
    meta: NonNullable<SyncplayRoomUser['animeDlAppMeta']>,
    episode: SyncplayRemoteEpisode
  ): void {
    this.emit('remote-episode-change', withFollowShort(meta, episode))
  }

  // ── A user seek against a flip still in flight (#544) ─────────────────────
  //
  // Kept at the end of the class, like the blocks above, so the members it adds
  // shift no line anchor.

  // Whether `sendLocalState()` keeps `applyInFlight` through this local state
  // instead of clearing it (#544, the 2b of #535's plan): a user seek whose
  // `paused` contradicts a flip main has handed the renderer and the renderer
  // has not applied. `seekAsUser` reads the element, so the seek carries the
  // pre-flip `paused`, and the server, which took our ack before the seek,
  // would apply it as a pause change and undo the room's flip at our target
  // (S11's 2b shape). Kept, the seek goes out as
  // `{ position, doSeek }` from `buildPlaystate()`, the room keeps the flip at
  // the target, and the heartbeats after it withhold `paused` until the
  // renderer's push catches up, as for any flip. Both directions.
  //
  // Not kept: a seek that agrees with the marker (the flip applied, e.g. a
  // pause-edge snap's own `seeked`) and every play or pause, which is the
  // user's own `paused`. `at` is never touched, so APPLY_IN_FLIGHT_TTL_MS still
  // counts from the flip's first emit and a seek past it claims the stale
  // `paused` again, the bound #513 accepts. Read before the adoption gate and
  // the echo guard, like the clear it gates, so a seek they drop leaves the
  // marker as it found it.
  //
  // Safe on S10c's sub-3 s scrub because #537's hold release fires only on a
  // frame that crossed our change (`crossedOurChange`): this seek left after
  // our ack, so the server takes it and the renderer must not snap back to the
  // pre-scrub position the room has just left.
  private seekKeepsApplyInFlight(payload: { paused: boolean; cause: string }): boolean {
    return (
      payload.cause === 'seek' &&
      this.applyInFlight !== null &&
      this.applyInFlight.paused !== payload.paused
    )
  }

  // `rendererWouldSeek()` behind the renderer's #488 hold, for the echo-target arm in
  // `handleState()`: a frame the hold declines moves nothing, so main must not arm for it
  // (#544). While a user seek is in flight the hold declines every non-`doSeek` seek, and lets
  // a pause edge 0.5–3 s from the seek's target through only on a frame flagged
  // `crossedOurChange` (#537). Main's stand-in for "in flight" is a seek intent live on this
  // frame (`seekIntentWasLive`): where it substitutes our own projection nothing moves anyway,
  // so what this adds is the converged tick of an uncrossed frame, where the frame goes out
  // unrewritten and a pause edge in that band would arm a target the renderer never seeks to,
  // swallowing a later user seek within ECHO_SEEK_EPSILON_S of it. A crossed frame keeps #537's
  // arm, in lockstep with the release. Where main's intent and the renderer's flight part (the
  // intent retired by the converged echo of our own seek while the element still loads, or a
  // seek the IPC has not delivered yet), this falls back to the predicate as it was. Pinned in
  // test/services/syncplay-pause-edge-lockstep.test.ts.
  private rendererMovesPastHold(
    doSeek: boolean,
    paused: boolean,
    emitted: number,
    ownSeekLive: boolean,
    crossed: boolean
  ): boolean {
    if (ownSeekLive && !doSeek && !crossed) return false
    return this.rendererWouldSeek(doSeek, paused, emitted)
  }

  // ── An old-file frame crossing the file-change seek (#502) ──────────────────
  //
  // Declared down here so nothing above moves; the hooks above are one line
  // each: the arm in `sendFileChangeSeek()`, the clears beside `crossedByForeign`
  // in `sendLocalState()` and `resetTransportState()`, the settle check in
  // `absorbRemoteFile()`, and the gate plus the corrective seek in
  // `handleState()`.
  //
  // A Syncplay state carries no file identity, but the roster does. A peer that
  // pauses (or plays, or seeks) in the slice we switch sent that frame *before*
  // its own `Set{file}`, and the server relays both in order on one stream, so
  // when the frame arrives our roster still lists that peer on the old episode,
  // and the frame's position belongs to it.

  // "Our file-change seek is out and a peer may still answer from the old
  // episode": the episode `sendFileChangeSeek()` forced the room onto. A bound,
  // not the signal, which is the setter's roster row (`oldFileFrame()`). Not
  // cleared by our own echo, because in ordering A the old-file frame arrives
  // after it. Cleared once every app peer has settled on the pick
  // (`clearFileChangeIfSettled()`, from `absorbRemoteFile()` and the arm), by
  // the next asserted local change beside the counter bump in
  // `sendLocalState()` (a de-adopted push returns at the adoption gate first and
  // leaves it armed), and in resetTransportState(). Deliberately not from
  // `handleList()`: the gate reads the rebuilt roster anyway, so a `List` only
  // lengthens its life. Never by the corrective seek's own bump, which does not
  // go through `sendLocalState()`.
  private fileChangeInFlight: { animeId: number; episodeInt: string } | null = null

  // Armed on both origins: an auto-advance crossing carries the old episode's
  // near-end position just as a press does, and the ordering split below is
  // origin-blind. Disarmed straight away when no app peer is off the pick, so a
  // room with nobody left behind never holds it.
  private armFileChangeInFlight(): void {
    const file = this.currentFile
    this.fileChangeInFlight = file ? { animeId: file.animeId, episodeInt: file.episodeInt } : null
    this.clearFileChangeIfSettled()
  }

  // The pick, or `null` once our own file has moved off it (a follow, a close):
  // the marker is about the episode we forced, and a peer on any other one is
  // not behind us any more.
  private fileChangePick(): { animeId: number; episodeInt: string } | null {
    const pick = this.fileChangeInFlight
    const file = this.currentFile
    if (!pick) return null
    if (!file || file.animeId !== pick.animeId || file.episodeInt !== pick.episodeInt) {
      this.fileChangeInFlight = null
      return null
    }
    return pick
  }

  // Every app peer in the roster has settled on the pick, so no old-file frame
  // can still be in flight from one. "Every", not "the one that crossed us":
  // `sendFileChangeSeek()` cannot know which peer will, and in a room of three a
  // second peer may still be on the old episode with a pause on the wire.
  // Vanilla peers (no `animeDlAppMeta`) are excluded, as at `setFile()`'s
  // adoption check: unknown, not contradicted.
  private clearFileChangeIfSettled(): void {
    const pick = this.fileChangePick()
    if (!pick || !this.config) return
    const self = this.config.username.toLowerCase()
    const behind = this.roomUsers.some(
      (u) =>
        u.username.toLowerCase() !== self &&
        !!u.animeDlAppMeta &&
        !settledOnPick(u.animeDlAppMeta, pick)
    )
    if (behind) return
    log('file change settled: every app peer is on', pick.episodeInt)
    this.fileChangeInFlight = null
  }

  // The gate, read in `handleState()` below the counter block (so the ack has
  // already gone out) and above the `lastRoomState` write. That record is taken
  // from the raw frame above every guard, so a strip placed at the emit would
  // leave the old number in it for a round trip, where the de-adopted
  // heartbeat's mirror publishes it and `isAdopted()` cannot re-latch on 0.
  //
  // An old-file frame is forced (it carries `ignoringOnTheFly.server`), set by a
  // peer whose roster `animeDlAppMeta` is present and not settled on the pick,
  // and further than ADOPT_TOLERANCE_S from 0. A vanilla setter is never
  // stripped. A frame already near 0 (#515's pause-at-target, a pause pressed
  // after the pauser heard our seek) stays on #494's path untouched rather than
  // costing a redundant seek. A pressing peer's own file-change seek follows its
  // `Set{file}`, so both-press never matches.
  //
  // Server order decides what happens to it (#494). `crossesOurChange` means
  // the server took the frame *before* our seek (ordering B): our seek is the
  // room's last word, so the frame is dropped whole (`'drop'`). No emit, no
  // corrective seek, and no `crossedByForeign` latch, so our own echo is handled
  // as on an uncrossed episode change and the room ends on our seek's state at
  // 0. Otherwise nothing of ours was unacked when it arrived (ordering A): the
  // server took it last, so its `paused` stands and only its position becomes 0
  // (`'strip'`), followed after the emit by `sendOldFileCorrectiveSeek()`.
  private oldFileFrame(
    serverCounter: number | null,
    setBy: string | null,
    position: unknown,
    crossesOurChange: boolean
  ): 'strip' | 'drop' | null {
    if (serverCounter === null || setBy === null || !this.isForeignSetBy(setBy)) return null
    if (typeof position !== 'number' || Math.abs(position) <= ADOPT_TOLERANCE_S) return null
    const pick = this.fileChangePick()
    if (!pick) return null
    const setter = this.roomUsers.find((u) => u.username.toLowerCase() === setBy.toLowerCase())
    const meta = setter?.animeDlAppMeta
    if (!meta || settledOnPick(meta, pick)) return null
    if (crossesOurChange) {
      log('drop old-file frame: our file-change seek reached the server after it', {
        setBy,
        position
      })
      return 'drop'
    }
    log('old-file frame: position stripped to 0', { setBy, position })
    return 'strip'
  }

  // Ordering A's answer: one forced seek to 0 carrying the old-file frame's
  // `paused`, so the server lands where `handleState()` has just put our
  // renderer. The same `override` path and the same bump as the file-change
  // seek (`latchCrossing()` can have armed on this very frame; the clear spends
  // it, and the echo would match it anyway): the mirror branch would put the old
  // number back on the wire, and the bump makes its echo an own echo, so a
  // crossed corrective seek cannot chain. Unlike the file-change seek it leaves
  // `lastAppliedRemotePosition` alone, because a target armed by the frame it
  // answers belongs to the new element. It neither re-arms nor clears the
  // marker: a second old-file frame from a peer still behind is handled the
  // same way.
  private sendOldFileCorrectiveSeek(paused: boolean): void {
    if (this.status.state !== 'ready') return
    this.clientIgnoreCounter += 1
    this.setPendingClientAck('seek')
    this.crossedByForeign = null
    log('old-file corrective seek', 'counter=', this.clientIgnoreCounter, 'paused=', paused)
    this.sendStateMessage({ doSeek: true, override: { position: 0, paused } })
  }

  // `handleState()`'s emit, then #502 ordering A's corrective seek: the renderer
  // has just been handed the stripped `{0, paused}`, and only now does the
  // corrective seek put the server there too. Its bump must not come above the
  // unacked guard, or this very frame would die there; it goes out after the
  // emit, so the renderer hears 0 first. Declared down here so the merge with
  // #546's `handed` shifts no line anchor.
  private emitRemoteState(handed: SyncplayRemoteState, strip: boolean): void {
    this.trackRemoteSeek(handed)
    this.emit('remote-state', handed)
    if (strip) this.sendOldFileCorrectiveSeek(handed.paused)
  }

  // `absorbRemoteFile()`'s emit gate. A new `user|anime|episode` key emits as
  // before; so does a `followShortOf` that differs from the last emitted one on
  // the same key (#502 review). That is a follow walk which never moved: the
  // peer re-announces the episode it was already on, now marked, and the
  // renderer has to see it to toast why the peer is behind. A same-key push
  // without the marker still emits nothing, so a peer that reopens its player
  // on the episode it stopped on (a fresh composable, unmarked) does not pull
  // us back to it. Declared down here so the insertion shifts no line anchor.
  private lastAppliedFollowShort: string | undefined = undefined
  private isNewRoomEpisode(key: string, meta: { followShortOf?: string }): boolean {
    const short = meta.followShortOf
    const fresh =
      key !== this.lastAppliedRoomEpisode ||
      (short !== undefined && short !== this.lastAppliedFollowShort)
    if (fresh) this.lastAppliedFollowShort = short
    return fresh
  }

  // What our unacked change was (#547): the `cause` of the `sendLocalState()` that set
  // `pendingClientAck`, or `'seek'` for `sendFileChangeSeek()` and `sendOldFileCorrectiveSeek()`,
  // and `null` whenever the counter is 0. Written and cleared only through the helpers below,
  // beside the counter, so the pair cannot part: a stale cause read under a later counter would
  // misname that change.
  //
  // `pauseCrossingUnclaimed()` reads it before `handleState()`'s counter zero: the frame is a
  // peer's forced update that crossed our own unacked **pause**. The server's ignore gate
  // dropped that press if its counter was up when the press arrived (S11's `pauseCrossed`
  // shape), and the renderer's adopted pending-pause hold declines the frame's resume. So
  // `armApplyInFlight()` must not arm for it; see there. The cause, not `snapshot.paused`: an
  // unacked seek made while paused is crossed by the same resume, and that one the renderer
  // applies. And the newest cause, not any pause still unacked: a pause and then a scrub before
  // the ack is a seek by the time the frame arrives, so the marker arms as for any seek.
  //
  // Declared down here with its helpers, so the members shift no line anchor above them.
  private pendingClientAckCause: 'play' | 'pause' | 'seek' | null = null

  // A peer's forced update crossed our unacked pause, and nothing we have sent since has claimed
  // `paused` (#547). The crossing frame is not the only resume that reaches us before our next
  // heartbeat: the room's periodic, which the server sends us again once our ack lands, still
  // plays, is foreign (the scrubber set the room), and carries no counter, so it is no crossing.
  // The renderer's hold declines it as well, and armed for it the marker withholds that same
  // heartbeat (the #546 trace: the periodic 6 ms ahead of it). So the skip lasts until the
  // claim goes out: cleared in `sendStateMessage()` by the first playstate carrying `paused`,
  // which is the next heartbeat while we assert, or the frame of a new change of ours that
  // replaces the pause, and with the transport. Not a timer, and no frame of its own: it only
  // keeps the marker off a resume the renderer is not going to apply.
  private crossedPauseUnclaimed = false

  // `crossedOurPause` in `handleState()`: this frame crossed our unacked pause, or an earlier one
  // did and the pause is still unclaimed. Must run before the counter zero, which clears the
  // cause.
  private pauseCrossingUnclaimed(crossesOurChange: boolean): boolean {
    if (crossesOurChange && this.pendingClientAckCause === 'pause')
      this.crossedPauseUnclaimed = true
    return this.crossedPauseUnclaimed
  }

  private setPendingClientAck(cause: 'play' | 'pause' | 'seek'): void {
    this.pendingClientAck = this.clientIgnoreCounter
    this.pendingClientAckCause = cause
  }

  // The ack, or a server counter: the change is answered, and a crossing pause stays latched.
  private clearPendingClientAck(): void {
    this.pendingClientAck = 0
    this.pendingClientAckCause = null
  }

  // The transport went away, and with it every claim about this socket's changes.
  private resetPendingClientAck(): void {
    this.clearPendingClientAck()
    this.crossedPauseUnclaimed = false
  }

  // A peer's seek we have handed the renderer and not yet seen applied (#818), the position
  // half of `applyInFlight`. Until a push shows the element there, `snapshot.position` is where
  // we were before the seek. A heartbeat that claims it can win the server's `min(watchers)`
  // election and take the whole room back, so `positionToAssert()` claims the target instead.
  // The target rather than nothing, because a frame without a position restarts the server's
  // projection for us (see `sendAck()`). Only a `doSeek` starts it; `position`, `paused` and `at`
  // follow the frames handed over after it, which are what a loading player will be given.
  //
  // Retired by our own seek and by a snapshot that is at the target, not by any push: one sent
  // before the renderer handled the frame still holds the old position. A new player or episode,
  // and closing the player, drop it.
  //
  // Normally that takes one IPC hop: the renderer pushes as soon as it has written `currentTime`.
  // A player that is still loading parks the seek and pushes nothing, for as long as the load
  // takes, and a paused snapshot stays assertable for 5 s. So the two-heartbeat limit counts only
  // once a push has come in after the seek: that is a renderer which is running and did not seek
  // (a target past the end of its file), and its own position is the right claim again.
  private remoteSeekInFlight: {
    position: number
    paused: boolean
    at: number
    since: number
  } | null = null

  private trackRemoteSeek({ doSeek, position, paused }: SyncplayRemoteState): void {
    const now = Date.now()
    if (doSeek) this.remoteSeekInFlight = { position, paused, at: now, since: now }
    else if (this.remoteSeekInFlight) {
      this.remoteSeekInFlight = { ...this.remoteSeekInFlight, position, paused, at: now }
    }
  }

  private remoteSeekAge(): number {
    const seek = this.remoteSeekInFlight
    return !seek || seek.paused ? 0 : (Date.now() - seek.at) / 1000
  }

  private retireRemoteSeek(position: number): void {
    const seek = this.remoteSeekInFlight
    if (!seek) return
    const past = position - seek.position
    if (past >= -ECHO_SEEK_EPSILON_S && past <= this.remoteSeekAge() + ECHO_SEEK_EPSILON_S) {
      this.remoteSeekInFlight = null
    }
  }

  private positionToAssert(): number {
    const seek = this.remoteSeekInFlight
    if (!seek) return this.snapshot.position
    const pushedSince = this.lastSnapshotAt > seek.since
    if (pushedSince && Date.now() - seek.since > 2 * HEARTBEAT_MS) return this.snapshot.position
    return seek.position + this.remoteSeekAge()
  }

  // Offline (#567). The members live down here, not beside `openSocket()`, so
  // the many line anchors into this file stay put.
  private isOffline: () => boolean = () => false

  setOfflineCheck(isOffline: () => boolean): void {
    this.isOffline = isOffline
  }

  /** Every socket open — connect, reconnect timer, resume — asks this first. */
  private refusedForOffline(): boolean {
    if (!this.isOffline()) return false
    this.markOfflineDisconnected()
    return true
  }

  private markOfflineDisconnected(): void {
    const cfg = this.config
    this.setStatus({
      state: 'disconnected',
      host: cfg?.host,
      port: cfg?.port,
      room: cfg?.room,
      username: cfg?.username,
      error: SYNCPLAY_OFFLINE_ERROR
    })
    this.emit('room-event', { level: 'warn', text: 'Disconnected from Syncplay room: offline' })
  }

  /**
   * Entering offline: drops the socket as a lost connection would — room
   * state survives for the reconnect — but schedules no retry.
   */
  suspendForOffline(): void {
    if (!this.config || this.status.state === 'idle' || this.status.state === 'disconnected') {
      return
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.stopHeartbeat()
    this.stopListPolling()
    if (this.socket) {
      this.socket.removeAllListeners()
      this.socket.destroy()
      this.socket = null
    }
    this.resetTransportState()
    this.markOfflineDisconnected()
  }

  /** Back online: a session offline dropped reconnects if its config allows. */
  resumeAfterOffline(): void {
    if (this.status.state !== 'disconnected' || this.status.error !== SYNCPLAY_OFFLINE_ERROR) {
      return
    }
    if (!this.config?.autoReconnect) return
    this.reconnectAttempts = 0
    this.openSocket()
  }

  // The `paused` our last frame on this socket claimed, if one did.
  private claimedPaused: boolean | null = null
  // `crossedByForeign` is there for a claim of ours, and not for a press.
  private latchedForClaim = false

  private noteClaim(paused: boolean): void {
    // Sent after the frame that armed the latch, so it can't be what crossed that frame.
    // Kept, the latch let the echo of a hung renderer's old state through, and the peer's
    // press was lost.
    if (this.latchedForClaim) this.crossedByForeign = null
    this.latchedForClaim = false
    this.claimedPaused = paused
    this.crossedPauseUnclaimed = false
  }

  // Remembers what we hand the renderer when it may be older news at the server than what
  // we have told it, so that the server's verdict isn't dropped as an echo.
  //
  // For a frame that crosses our own unacked press that is #494. The other case is a frame
  // that says the opposite of our last claim: our heartbeat may then be crossing it. The
  // server takes the heartbeat for a change and forces it on everybody, and that update
  // reaches us with our own `setBy`. Dropped, it left us on the state the server had just
  // replaced, and the next heartbeat crossed the next periodic the other way round: the
  // room flipped once a second. That update comes within a round trip, so the latch lasts
  // until our next claim at most.
  //
  // It takes a press that the server ignored, such as a play within a round trip of a
  // pause: only that leaves us claiming the opposite of the room. The null check and the
  // reset with the socket are belts: a latch that no crossing follows changes nothing.
  private latchCrossing(crossesOurChange: boolean, position: number, paused: boolean): void {
    const contradictsUs = this.claimedPaused !== null && this.claimedPaused !== paused
    if (!crossesOurChange && !contradictsUs) return
    this.crossedByForeign = { position, paused, at: Date.now() }
    this.latchedForClaim = !crossesOurChange
  }
}

export const SYNCPLAY_OFFLINE_ERROR = 'Offline — Watch Together needs the network'

export const syncplay = new SyncplayClient()

/** The episode a room follow walk stopped short of (#506), as an `episodeInt`.
 *  A state, not an event, and so the opposite of `episodeSwitch` on both counts:
 *  the renderer attaches it to every push from the episode the walk reached, so
 *  it **is** stored (`setFile()`'s rest spread strips only `episodeSwitch`) and
 *  it **is** on the wire, as `animeDlAppMeta.followShortOf`. Storing it is what
 *  lets the reconnect re-announce of `currentFile` in `finishHandshake()` carry
 *  it. Main only passes it through, on `SyncplayFileInfo`, on a roster user's
 *  `animeDlAppMeta` and on `SyncplayRemoteEpisode`; the receiving renderer
 *  decides not to walk. Old builds ignore the key. Declared down here, like the
 *  helper below, so the insertion shifts no line anchor above it. */
interface FollowShortMarker {
  followShortOf?: string
}

// Copies a string `followShortOf` from `source` onto `target`, and nothing when
// it is absent or not a string, so an unmarked meta keeps exactly its four keys.
// The one spelling for all three field-by-field builders: `sendSetFile()`,
// `extractAppMeta()` and the `remote-episode-change` emit.
function withFollowShort<T extends object>(
  source: { followShortOf?: unknown },
  target: T
): T & FollowShortMarker {
  return typeof source.followShortOf === 'string'
    ? { ...target, followShortOf: source.followShortOf }
    : target
}

/** The exit `maybeReassertSeek()` took (#537). `none`: no intent. `held`: kept
 *  without asserting (not ready, our own change unacked, no room state yet).
 *  `spectator`, `ttl`, `ceiling`: retired on a give-up tick, which
 *  `handleState()` still substitutes on (#278). `converged`: retired because
 *  the room sits within SEEK_REASSERT_TOLERANCE_S of us, the one tick it does
 *  not substitute on. `reasserted`: the #252 re-assert went out. Declared down
 *  here, like the two above, so the insertion shifts no line anchor. */
type SeekReassertExit =
  | 'none'
  | 'held'
  | 'spectator'
  | 'ttl'
  | 'ceiling'
  | 'converged'
  | 'reasserted'

/** A peer's roster meta has settled on our file-change pick (#502): it is on
 *  the pick, or its follow walk stopped short of it and said so with
 *  `followShortOf` (#506). A stopped-short follower is never going to announce
 *  the pick, so without the second arm it would hold the marker armed until our
 *  next asserted change and every legitimate seek it made on the episode it
 *  stayed on would be stripped to 0, the corrective seek pulling the whole room
 *  — that follower included — back with it. Compared on `animeId` +
 *  `episodeInt` only, like `setFile()`'s adoption check: a translation
 *  difference is not a different episode. Declared down here so the insertion
 *  shifts no line anchor. */
function settledOnPick(
  meta: { animeId: number; episodeInt: string; followShortOf?: string },
  pick: { animeId: number; episodeInt: string }
): boolean {
  if (meta.animeId !== pick.animeId) return false
  return meta.episodeInt === pick.episodeInt || meta.followShortOf === pick.episodeInt
}
