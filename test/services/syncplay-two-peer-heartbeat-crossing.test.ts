// @vitest-environment happy-dom
//
// Our 1 Hz heartbeat crossing the server's 1 Hz periodic `State` on the wire.
//
// Two presses within one round trip start it: the server is still waiting for the ack
// of the first one's forced update, and its ignore window drops the second. From then on
// our `paused` contradicts the room's. When a heartbeat that says so crosses a periodic,
// both sides obey the other's old word: we follow the periodic, and the server follows
// the heartbeat and forces that on everybody. The forced update that reaches us is ours
// by `setBy` and used to be dropped as an echo, so the next second began with the same
// contradiction the other way round, and the room flipped once a second for ever.
//
// Only a pause followed by a play did that. The other order is the control: our pending
// pause holds there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTwoPeerRoom, type Peer, type TwoPeerRoom } from '../helpers/syncplay-two-peer'

const START = 100
const SLICE_MS = 50

describe('a heartbeat that crosses the room’s periodic state', () => {
  let room: TwoPeerRoom

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })
  afterEach(() => {
    room.dispose()
    vi.useRealTimers()
  })

  const together = async (paused: boolean, delayMs: number): Promise<[Peer, Peer]> => {
    room = await createTwoPeerRoom({ position: START, paused, server: { ignoreWindow: true } })
    const seat = (username: string): Promise<Peer> =>
      room.seat({ username, position: START, paused, delayMs })
    const peers: [Peer, Peer] = [await seat('one'), await seat('two')]
    await room.advance(4)
    return peers
  }
  /** How often the room changed between paused and playing in `seconds`. */
  const flips = async (seconds: number): Promise<number> => {
    let count = 0
    let last = room.server.roomState().paused
    for (let i = 0; i < seconds * 20; i++) {
      await room.advance(SLICE_MS / 1000)
      const { paused } = room.server.roomState()
      if (paused !== last) count++
      last = paused
    }
    return count
  }

  // The whole second, because where in it the presses fall decides what crosses what.
  const phases = Array.from({ length: 20 }, (_, i) => i * SLICE_MS)
  describe.each([50, 100, 150])('over a link of %i ms each way', (delayMs) => {
    it.each([
      ['pause, then play', false],
      ['play, then pause', true]
    ])('%s within a round trip settles on the second', async (_what, paused) => {
      const flipping: number[] = []
      const wrong: number[] = []
      for (const phase of phases) {
        const [one, two] = await together(paused, delayMs)
        if (phase > 0) await room.advance(phase / 1000)
        const press = (pause: boolean): void => (pause ? two.userPause() : two.userPlay())
        press(!paused)
        await room.advance(SLICE_MS / 1000)
        press(paused)
        await room.advance(4)
        if ((await flips(6)) > 0) flipping.push(phase)
        else if (![one.el, two.el, room.server.roomState()].every((s) => s.paused === paused))
          wrong.push(phase)
        room.dispose()
      }
      expect({ flipping, wrong }, 'ms into the second').toEqual({ flipping: [], wrong: [] })
    })
  })

  it.each([
    ['play', true],
    ['pause', false]
  ])('a renderer that hears of a peer’s %s late doesn’t undo it', async (_what, paused) => {
    const wrong: string[] = []
    for (const holdMs of [1000, 1500, 2000, 3000]) {
      for (const phase of [0, 250, 500, 750]) {
        const [one, two] = await together(paused, 50)
        if (phase > 0) await room.advance(phase / 1000)
        one.holdRemoteState()
        if (paused) two.userPlay()
        else two.userPause()
        await room.advance(holdMs / 1000)
        one.releaseRemoteState()
        await room.advance(4)
        const settled = (await flips(4)) === 0
        // Past 2 s the hung side's old state can win. It is one state for both then, too.
        const pressed = holdMs < 2000 ? !paused : two.el.paused
        const agreed = [one.el, two.el].every((el) => el.paused === pressed)
        if (!settled || !agreed) wrong.push(`${holdMs} ms, at ${phase}`)
        room.dispose()
      }
    }
    expect(wrong).toEqual([])
  })
})
