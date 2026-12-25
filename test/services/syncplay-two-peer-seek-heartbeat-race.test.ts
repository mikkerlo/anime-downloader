// @vitest-environment happy-dom
//
// A peer's seek undone by our own heartbeat (#818, e2e S6; the position half of #513).
//
// Main hands the renderer a peer's seek, and until the renderer has applied it
// and pushed a snapshot, `snapshot.position` is where we were *before* the seek.
// A heartbeat in that gap told the server so. After a forward seek that made us
// the furthest behind, the server elected us, and the whole room went back.
//
// The CI trace had the heartbeat 4 ms after the seek. As in
// `syncplay-two-peer-pause-heartbeat-race.test.ts`, the gap is widened on purpose
// (`Peer.holdRemoteState()`) and phase-locked to contain B's next heartbeat.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createTwoPeerRoom } from '../helpers/syncplay-two-peer'
import type { TwoPeerRoom, Peer } from '../helpers/syncplay-two-peer'
import type { WireFrame } from '../helpers/syncplay-min-election-server'

const ROOM_START = 100
const DELAY_MS = 50

describe("SyncplayClient — a heartbeat before a peer's seek is applied (#818)", () => {
  let room: TwoPeerRoom

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })

  afterEach(() => {
    room?.dispose()
    vi.useRealTimers()
  })

  const seat = async (paused: boolean, bindGapMs?: number): Promise<[Peer, Peer]> => {
    room = await createTwoPeerRoom({ position: ROOM_START, paused })
    const A = await room.seat({ username: 'rigA', position: ROOM_START, paused, delayMs: DELAY_MS })
    const B = await room.seat({
      username: 'rigB',
      position: ROOM_START,
      paused,
      delayMs: DELAY_MS,
      bindGapMs
    })
    await room.advance(4)
    expect(A.adopted() && B.adopted(), 'setup: both peers adopted').toBe(true)
    return [A, B]
  }

  /** Runs until B has just sent a heartbeat, so the next one is a full second away. */
  const afterBHeartbeat = async (): Promise<void> => {
    const n = room.server.wireOf('rigB').length
    while (room.server.wireOf('rigB').length === n) await room.advance(0.05)
  }

  /** A seeks to `target`; B's main has it, B's renderer does not. Returns when. */
  const seekHeldAtB = async (A: Peer, B: Peer, target: number): Promise<number> => {
    await afterBHeartbeat()
    B.holdRemoteState()
    const from = B.frames.length
    A.userSeek(target)
    while (!B.frames.slice(from).some((f) => f.state.doSeek)) await room.advance(0.05)
    return Date.now()
  }

  const bWireSince = (at: number): WireFrame[] =>
    room.server.wireOf('rigB').filter((w) => w.at > at)

  // B's player is held for up to a second, and a playing room settles on whoever is behind.
  const near = (actual: number, expected: number): void =>
    expect(Math.abs(actual - expected), `${actual} is not near ${expected}`).toBeLessThan(2.5)

  it.each([
    ['forward, paused', true, 500],
    ['back, paused', true, 20],
    ['forward, playing', false, 500],
    ['back, playing', false, 20]
  ])('does not pull the room back (%s)', async (_name, paused, target) => {
    const [A, B] = await seat(paused)
    const at = await seekHeldAtB(A, B, target)
    await afterBHeartbeat()

    const gap = bWireSince(at)
    expect(gap, 'the gap must contain B’s heartbeat').toHaveLength(1)
    const elapsed = paused ? 0 : (gap[0].at - at) / 1000
    expect(Math.abs(gap[0].position - (target + elapsed))).toBeLessThan(0.3)
    expect(gap[0].paused).toBe(paused)

    expect(B.releaseRemoteState()).toBeGreaterThanOrEqual(1)
    await room.advance(4)
    const now = target + (paused ? 0 : (Date.now() - at) / 1000)
    near(A.el.currentTime, now)
    near(B.el.currentTime, now)
    near(room.server.roomState().position, now)
    expect([A.el.paused, B.el.paused, room.server.roomState().paused]).toEqual([
      paused,
      paused,
      paused
    ])
  })

  it.each([
    ['forward', 500],
    ['back', 20]
  ])('is not retired by a snapshot pushed before the seek was applied (%s)', async (_n, target) => {
    const [A, B] = await seat(true)
    const at = await seekHeldAtB(A, B, target)
    B.client.updateSnapshot({ position: ROOM_START, paused: true })
    await afterBHeartbeat()
    expect(bWireSince(at).map((w) => w.position)).toEqual([target])
  })

  it('is retired by the snapshot that shows the seek applied', async () => {
    const [A, B] = await seat(true)
    const at = await seekHeldAtB(A, B, 500)
    B.client.updateSnapshot({ position: 500.2, paused: true })
    await afterBHeartbeat()
    expect(bWireSince(at).map((w) => w.position)).toEqual([500.2])
  })

  it('is bounded: a renderer that never seeks reports its own position again', async () => {
    const [A, B] = await seat(true)
    const at = await seekHeldAtB(A, B, 500)
    for (let i = 0; i < 3; i++) {
      B.client.updateSnapshot({ position: ROOM_START, paused: true })
      await afterBHeartbeat()
    }
    expect(bWireSince(at).map((w) => w.position)).toEqual([500, 500, ROOM_START])
  })

  it.each([1500, 3500, 4500])('holds while the player loads for %d ms', async (loadMs) => {
    // A quality switch: the renderer parks the seek and pushes nothing until metadata.
    const [A, B] = await seat(true, loadMs)
    B.el.reload('harness://rigB/other-quality')
    await room.advance(0.1)
    const at = Date.now()
    A.userSeek(500)
    await room.advance(8)
    expect(Math.min(...bWireSince(at + 2 * DELAY_MS).map((w) => w.position))).toBe(500)
    expect([A.el.currentTime, B.el.currentTime]).toEqual([500, 500])
    expect(room.server.roomState().position).toBe(500)
  })

  it('follows a Play that comes while the player still loads', async () => {
    const [A, B] = await seat(true, 1900)
    B.el.reload('harness://rigB/other-quality')
    await room.advance(0.1)
    A.userSeek(500)
    await room.advance(0.3)
    A.userPlay()
    await room.advance(0.2)
    const at = Date.now()
    await room.advance(1.2)
    const claims = bWireSince(at)
    expect(claims.length).toBeGreaterThanOrEqual(1)
    // Behind the room by the link delay at most, not by the time since the Play.
    for (const w of claims) expect(w.room - w.position).toBeLessThan(0.3)
  })

  it('follows a second seek that comes before the first is applied', async () => {
    const [A, B] = await seat(true)
    const at = await seekHeldAtB(A, B, 500)
    B.client.updateSnapshot({ position: ROOM_START, paused: true })
    await afterBHeartbeat()
    const from = B.frames.length
    A.userSeek(800)
    while (!B.frames.slice(from).some((f) => f.state.doSeek)) await room.advance(0.05)
    for (let i = 0; i < 2; i++) {
      B.client.updateSnapshot({ position: ROOM_START, paused: true })
      await afterBHeartbeat()
    }
    expect(bWireSince(at).map((w) => w.position)).toEqual([500, 800, 800])
  })

  it("gives way to the user's own seek inside the gap", async () => {
    const [A, B] = await seat(true)
    const at = await seekHeldAtB(A, B, 500)
    B.userSeek(300)
    await afterBHeartbeat()
    await afterBHeartbeat()
    const sent = bWireSince(at - 1)
    expect(sent.length).toBeGreaterThanOrEqual(2)
    expect(new Set(sent.map((w) => w.position))).toEqual(new Set([300]))
  })

  it('sends a Play pressed inside the gap at the seek target', async () => {
    const [A, B] = await seat(true)
    const at = await seekHeldAtB(A, B, 500)
    B.client.sendLocalState({ paused: false, position: ROOM_START, cause: 'play' })
    await room.advance(0.2)
    const press = bWireSince(at - 1)[0]
    expect(press.paused).toBe(false)
    near(press.position, 500)
    near(room.server.roomState().position, 500)
  })

  // Read off the field: on the wire, a leftover target is hidden in all three cases.
  const inFlight = (peer: Peer): unknown =>
    (peer.client as unknown as { remoteSeekInFlight: unknown }).remoteSeekInFlight

  it('is dropped when the player moves to another episode', async () => {
    const [A, B] = await seat(true)
    await seekHeldAtB(A, B, 500)
    expect(inFlight(B)).not.toBeNull()
    // `'follow'` sends no file-change seek, whose echo would replace the target.
    await B.goToEpisode('2', undefined, 0, 'follow')
    await room.advance(0.05)
    expect(inFlight(B)).toBeNull()
  })

  it('is dropped when the player closes', async () => {
    const [A, B] = await seat(true)
    await seekHeldAtB(A, B, 500)
    expect(inFlight(B)).not.toBeNull()
    B.client.playerClosed()
    expect(inFlight(B)).toBeNull()
  })

  it('is dropped with the session', async () => {
    const [A, B] = await seat(true)
    await seekHeldAtB(A, B, 500)
    expect(inFlight(B)).not.toBeNull()
    B.client.disconnect()
    expect(inFlight(B)).toBeNull()
  })
})
