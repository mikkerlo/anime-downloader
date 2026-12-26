// @vitest-environment happy-dom
//
// Watch Together with mpv (#830): two real clients in one room, with Built-in and mpv
// in every combination. The mpv side is the real `MpvMedia` and session over a fake
// mpv, once quick and once slow, with restarts of old seeks and late reports.
//
// Built-in with Built-in runs as well: a case that is red there is wrong itself.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTwoPeerRoom,
  type Peer,
  type SeatPeerOptions,
  type TwoPeerRoom
} from '../helpers/syncplay-two-peer'
import { harnessMpv, mpvOf, type MpvDelays } from '../helpers/harness-mpv'

const START = 100
const QUICK: MpvDelays = {}
const SLOW: MpvDelays = {
  replyMs: 80,
  loadMs: 250,
  seekMs: 400,
  portMs: 60,
  mainMs: 120,
  strayRestarts: true
}

// As the real server does: what crosses a forced update is ignored.
const SERVER = { ignoreWindow: true }

type Engine = MpvDelays | null
const PAIRS: [string, Engine, Engine][] = [
  ['Built-in and Built-in', null, null],
  ['mpv and Built-in', QUICK, null],
  ['Built-in and mpv', null, QUICK],
  ['mpv and mpv', QUICK, QUICK],
  ['a slow mpv and Built-in', SLOW, null],
  ['Built-in and a slow mpv', null, SLOW],
  ['a slow mpv and a quick one', SLOW, QUICK]
]

let room: TwoPeerRoom
let peers: Peer[]

/** Changes this peer announced by itself. Heartbeats don't count. */
const sent = (p: Peer): number => p.counters().clientIgnoreCounter
const at = (p: Peer): number => p.el.currentTime
const apart = (a: Peer, b: Peer): number => Math.abs(at(a) - at(b))

async function seat(engine: Engine, opts: SeatPeerOptions): Promise<Peer> {
  const peer = await room.seat({
    delayMs: 50,
    seekLandMs: 200,
    ...opts,
    ...(engine ? { media: harnessMpv({ ...engine }) } : {})
  })
  mpvOf(peer)?.wire(peer.ui)
  peers.push(peer)
  return peer
}

async function watching(a: Engine, b: Engine, paused = false): Promise<[Peer, Peer]> {
  room = await createTwoPeerRoom({ position: START, paused, server: SERVER })
  const one = await seat(a, { username: 'one', position: START, paused })
  const two = await seat(b, { username: 'two', position: START, paused })
  // Long enough for a slow mpv to load and for both to be adopted.
  await room.advance(8)
  expect([one.el.paused, two.el.paused]).toEqual([paused, paused])
  expect(apart(one, two)).toBeLessThan(1.5)
  return [one, two]
}

/** What `goToEpisode` and `selectTranslation` in PlayerView do after the rebind. */
function restore(peer: Peer, position: number, kind: 'restore' | 'episode-start'): void {
  const seek = peer.ui.beginProgrammaticSeek(position)
  void seek
  peer.el.currentTime = position
  if (kind === 'restore' && !peer.ui.shouldElementPlay()) return peer.el.pause()
  peer.ui.beginProgrammaticPlayback('play', kind, kind === 'episode-start' ? 'local' : undefined)
  void peer.el.play().catch(() => {})
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  peers = []
})
afterEach(() => {
  room?.dispose()
  for (const peer of peers) mpvOf(peer)?.rig.dispose()
  vi.useRealTimers()
})

describe.each(PAIRS)('%s', (_name, a, b) => {
  it('stay together, and announce nothing while nobody does anything', async () => {
    const [one, two] = await watching(a, b)
    const before = [sent(one), sent(two)]
    for (let i = 0; i < 20; i++) {
      await room.advance(1)
      expect(apart(one, two)).toBeLessThan(1.5)
    }
    expect([sent(one), sent(two)]).toEqual(before)
    expect(room.server.roomState().paused).toBe(false)
  })

  it('a pause and a play reach the other one, once each, in both directions', async () => {
    const [one, two] = await watching(a, b)
    for (const [actor, other] of [
      [one, two],
      [two, one]
    ]) {
      const before = [sent(actor), sent(other)]
      actor.userPause()
      await room.advance(3)
      expect([actor.el.paused, other.el.paused]).toEqual([true, true])
      expect(apart(one, two)).toBeLessThan(1)
      actor.userPlay()
      await room.advance(3)
      expect([actor.el.paused, other.el.paused]).toEqual([false, false])
      expect([sent(actor), sent(other)]).toEqual([before[0] + 2, before[1]])
    }
  })

  it('a seek moves the other one, once, in both directions', async () => {
    const [one, two] = await watching(a, b)
    for (const [actor, other, to] of [
      [one, two, 700],
      [two, one, 300]
    ] as const) {
      const before = [sent(actor), sent(other)]
      actor.userSeek(to)
      await room.advance(4)
      expect(at(actor)).toBeGreaterThan(to)
      expect(at(actor)).toBeLessThan(to + 6)
      expect(apart(one, two)).toBeLessThan(2)
      expect([sent(actor), sent(other)]).toEqual([before[0] + 1, before[1]])
    }
  })

  it('a dragged seek bar ends where it was let go, for both', async () => {
    const [one, two] = await watching(a, b)
    const other = sent(two)
    for (const to of [200, 450, 800, 650]) {
      one.userSeek(to)
      await room.advance(0.1)
    }
    await room.advance(6)
    for (const p of [one, two]) {
      expect(at(p)).toBeGreaterThan(649)
      expect(at(p)).toBeLessThan(660)
    }
    expect(sent(two)).toBe(other)
  })

  it('a pause during a seek holds, and both stand at the target', async () => {
    const [one, two] = await watching(a, b)
    one.userSeek(500)
    await room.advance(0.1)
    one.userPause()
    await room.advance(6)
    expect([one.el.paused, two.el.paused]).toEqual([true, true])
    expect(at(one)).toBeGreaterThanOrEqual(499)
    expect(at(one)).toBeLessThan(502)
    expect(apart(one, two)).toBeLessThan(2)
  })

  it('two that act at the same moment end up in one place', async () => {
    const [one, two] = await watching(a, b)
    one.userSeek(600)
    two.userPause()
    await room.advance(10)
    expect(one.el.paused).toBe(two.el.paused)
    expect(apart(one, two)).toBeLessThan(2)
    const settled = [sent(one), sent(two)]
    await room.advance(10)
    expect([sent(one), sent(two)]).toEqual(settled)
  })

  it('another translation goes on in place and moves nobody', async () => {
    const [one, two] = await watching(a, b)
    const before = [sent(one), sent(two)]
    const position = at(one)
    one.ui.bumpPlaybackSourceGeneration()
    one.el.reload('harness://one/other-translation')
    restore(one, position, 'restore')
    for (let i = 0; i < 80; i++) {
      await room.advance(0.1)
      expect(at(two), 'nobody is pulled back').toBeGreaterThan(position - 1.5)
    }
    expect([one.el.paused, two.el.paused]).toEqual([false, false])
    expect(apart(one, two)).toBeLessThan(3.1)
    expect([sent(one), sent(two)]).toEqual(before)
  })

  it('the next episode starts at 0 for both, whoever opens it', async () => {
    const [one, two] = await watching(a, b)
    await one.goToEpisode('8', undefined, 100)
    restore(one, 0, 'episode-start')
    await room.advance(1)
    await two.goToEpisode('8', undefined, 100, 'follow')
    restore(two, 0, 'episode-start')
    await room.advance(8)
    expect([one.el.paused, two.el.paused]).toEqual([false, false])
    for (const p of [one, two]) expect(at(p)).toBeLessThan(15)
    expect(apart(one, two)).toBeLessThan(3.1)
  })

  it('in a paused room a file neither starts by itself nor stays where it was saved', async () => {
    room = await createTwoPeerRoom({ position: 400, paused: true, server: SERVER })
    const one = await seat(a, { username: 'one', position: 400, paused: true })
    await room.advance(5)
    // As a player opens: about to start by itself, at the saved position.
    const two = await seat(b, { username: 'two', position: 50, paused: false })
    await room.advance(6)
    expect([one.el.paused, two.el.paused]).toEqual([true, true])
    expect(Math.abs(at(two) - 400)).toBeLessThan(1)
    expect(Math.abs(at(one) - 400)).toBeLessThan(1)
    expect(room.server.roomState().paused).toBe(true)
  })

  it('random actions: at most one announcement each, and quiet once nobody acts', async () => {
    const seed = Number(process.env.SYNCPLAY_SEED ?? 830)
    let state = seed
    const random = (): number => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
      return state / 0x7fffffff
    }
    const [one, two] = await watching(a, b)
    const before = sent(one) + sent(two)
    let actions = 0
    for (let i = 0; i < 25; i++) {
      const actor = random() < 0.5 ? one : two
      const what = random()
      if (what < 0.5) actor.userSeek(Math.round(50 + random() * 1200))
      else if (actor.el.paused) actor.userPlay()
      else actor.userPause()
      actions++
      await room.advance(Math.ceil(random() * 40) * 0.05)
    }
    await room.advance(12)
    const settled = sent(one) + sent(two)
    expect(settled - before, `seed ${seed}`).toBeLessThanOrEqual(actions)
    expect(one.el.paused, `seed ${seed}`).toBe(two.el.paused)
    expect(apart(one, two), `seed ${seed}`).toBeLessThan(3.1)
    await room.advance(10)
    expect(sent(one) + sent(two), `seed ${seed}`).toBe(settled)
  })
})

describe('what only mpv can do to a room', () => {
  it('a seek that is still on its way to mpv when the next episode opens moves nobody', async () => {
    const [one, two] = await watching({ portMs: 400, mainMs: 10 }, null)
    one.userSeek(900)
    // The server has answered the seek, and mpv hasn't got it yet.
    await room.advance(0.25)
    await one.goToEpisode('8')
    restore(one, 0, 'episode-start')
    await room.advance(1)
    await two.goToEpisode('8', undefined, 100, 'follow')
    restore(two, 0, 'episode-start')
    for (let i = 0; i < 80; i++) {
      await room.advance(0.1)
      for (const p of [one, two]) expect(at(p)).toBeLessThan(20)
    }
    expect(mpvOf(one)!.rig.mpv.log.filter((l) => l.startsWith('seek 900'))).toEqual([])
    expect([one.el.paused, two.el.paused]).toEqual([false, false])
    expect(room.server.roomState().position).toBeLessThan(20)
  })

  it('a clock from before a seek, delivered after it, does not move the room', async () => {
    const [one, two] = await watching(QUICK, null, true)
    const { media } = mpvOf(one)!.rig
    const onReport = media.onReport.bind(media)
    media.onReport = (report) => {
      onReport(report)
      // Ahead of `seeked`, which is when the client tells main where we are.
      if (report.type === 'restart') onReport({ type: 'time', open: report.open, time: START })
    }
    one.userSeek(700)
    for (let i = 0; i < 60; i++) {
      await room.advance(0.1)
      if (i > 3) expect(room.server.roomState().position).toBeGreaterThan(699)
    }
    expect(at(two)).toBeGreaterThan(699)
    const claims = room.server.wireOf('one').slice(-5)
    for (const claim of claims) expect(claim.position).toBeGreaterThan(699)
  })

  it('a hidden window without frames keeps telling the room where it is', async () => {
    const [one, two] = await watching(QUICK, null)
    mpvOf(one)!.rig.session.setVisible(false)
    const from = at(one)
    const claimed = room.server.wireOf('one').length
    await room.advance(15)
    expect(at(one)).toBeGreaterThan(from + 14)
    expect(at(two)).toBeGreaterThan(from + 13)
    expect(room.server.roomState().position).toBeGreaterThan(from + 13)
    const claims = room.server.wireOf('one').slice(claimed)
    expect(claims.at(-1)!.position).toBeGreaterThan(from + 13)
    // Its own claims, and not a spectator's mirror of the room.
    expect(claims.filter((c) => c.paused === undefined)).toEqual([])
  })

  it('a new mpv after a wait that stopped the room: ready again, and then its own wait', async () => {
    const [one, two] = await watching(QUICK, null)
    const mpv = mpvOf(one)!
    const ready = vi.spyOn(one.client, 'setReady')
    mpv.rig.mpv.stalled = true
    await room.advance(1.5)
    expect(ready.mock.calls).toEqual([[false]])
    expect(two.el.paused).toBe(true)
    ready.mockClear()
    // Longer than a wait may last before it counts.
    mpv.delays.loadMs = 300
    mpv.restart()
    one.ui.announceNewPlayer()
    await room.advance(6)
    expect(ready.mock.calls).toEqual([[true], [false], [true]])
    expect([one.el.paused, two.el.paused]).toEqual([false, false])
    expect(apart(one, two)).toBeLessThan(3.1)
  })

  it('late reports are no pause and no change of readiness', async () => {
    const [one, two] = await watching(QUICK, null)
    const before = [sent(one), sent(two)]
    const ready = vi.spyOn(one.client, 'setReady')
    mpvOf(one)!.delays.portMs = 250
    await room.advance(10)
    expect(ready).not.toHaveBeenCalled()
    expect([sent(one), sent(two)]).toEqual(before)
    expect(two.el.paused).toBe(false)
    expect(apart(one, two)).toBeLessThan(1.5)
  })

  it('a wait for data stops the room, and the room goes on after it', async () => {
    const [one, two] = await watching(QUICK, null)
    const { mpv } = mpvOf(one)!.rig
    const before = sent(one)
    mpv.stalled = true
    await room.advance(3)
    expect(two.el.paused).toBe(true)
    mpv.stalled = false
    await room.advance(4)
    expect([one.el.paused, two.el.paused]).toEqual([false, false])
    expect(apart(one, two)).toBeLessThan(3.1)
    // Readiness did it, and nobody pressed anything.
    expect(sent(one)).toBe(before)
  })

  it('a paused mpv that waits for data stays ready', async () => {
    const [one] = await watching(QUICK, null, true)
    const ready = vi.spyOn(one.client, 'setReady')
    mpvOf(one)!.rig.mpv.stalled = true
    await room.advance(3)
    expect(ready).not.toHaveBeenCalled()
  })

  it('a pause right after a wait began, and then a new mpv: nobody is told to wait', async () => {
    const [one, two] = await watching(QUICK, null)
    const mpv = mpvOf(one)!
    mpv.rig.mpv.stalled = true
    await room.advance(0.3)
    one.userPause()
    await room.advance(0.1)
    const ready = vi.spyOn(one.client, 'setReady')
    // Longer than a wait may last before it counts.
    mpv.delays.loadMs = 300
    mpv.restart()
    one.ui.announceNewPlayer()
    await room.advance(3)
    expect(ready).not.toHaveBeenCalled()
    expect([one.el.paused, two.el.paused]).toEqual([true, true])
  })

  it.each([
    ['playing', false],
    ['waiting for data', true]
  ])('a new mpv after the old one died while %s: the room stays where it is', async (_w, stall) => {
    const [one, two] = await watching(QUICK, null)
    const mpv = mpvOf(one)!
    if (stall) {
      mpv.rig.mpv.stalled = true
      await room.advance(0.4)
    }
    const position = at(two)
    const setFile = vi.spyOn(one.client, 'setFile')
    const closed = vi.spyOn(one.client, 'playerClosed')
    const ready = vi.spyOn(one.client, 'setReady')
    mpv.restart()
    one.ui.announceNewPlayer()
    for (let i = 0; i < 100; i++) {
      await room.advance(0.1)
      expect(at(two), 'the other one is never pulled back').toBeGreaterThan(position - 1.5)
    }
    expect(setFile).toHaveBeenCalledWith(expect.objectContaining({ newPlayer: true }))
    expect(closed).not.toHaveBeenCalled()
    expect(at(one)).toBeGreaterThan(position)
    expect(apart(one, two)).toBeLessThan(3.1)
    expect([one.el.paused, two.el.paused]).toEqual([false, false])
    ready.mockClear()
    mpv.rig.mpv.stalled = true
    await room.advance(2)
    expect(ready).toHaveBeenCalledWith(false)
  })
})
