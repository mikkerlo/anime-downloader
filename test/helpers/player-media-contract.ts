// The timing contract of `PlayerMedia` (#823) as runnable cases.
//
// Framework-free on purpose, because it runs in three places: against
// `HarnessVideo` under Vitest (`test/renderer/lib/player-media.test.ts`),
// against Chromium's real `<video>` inside the app's page, where nothing of
// Vitest or Playwright exists (`e2e/player-media-contract.spec.ts`), and against
// another engine's media. A case throws with the recorded events in the message.
//
// The contract itself is `PlayerMedia`'s doc comment
// (`src/renderer/src/lib/player-media.ts`); a case is named after its paragraph.

import type { PlayerMedia, PlayerMediaEvent } from '../../src/renderer/src/lib/player-media'

export interface PlayerMediaRig {
  /** Autoplay on, no source yet or an already loaded one. */
  readonly media: PlayerMedia
  /** A source change to one of two files, each at least 20 s long. */
  load(file: 'a' | 'b'): void
  /** Lets time pass and events be delivered. */
  advance(ms: number): Promise<void>
  /** For a test model only: the events it fires at all. It is held to the order
   *  of those alone, so a short list passes many cases while checking little. An
   *  engine the app plays through leaves this out and is held to every event. */
  readonly events?: readonly PlayerMediaEvent[]
  dispose(): void
}

interface Entry {
  type: PlayerMediaEvent
  t: number
  paused: boolean
  ended: boolean
  readyState: number
  targetIsMedia: boolean
}

const ALL_EVENTS: readonly PlayerMediaEvent[] = [
  ...(['play', 'pause', 'playing', 'waiting', 'stalled', 'ended', 'error'] as const),
  ...(['seeking', 'seeked', 'timeupdate', 'durationchange', 'progress', 'emptied'] as const),
  ...(['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough'] as const)
]
const HAVE_METADATA = 1
const HAVE_ENOUGH_DATA = 4
/** Playback may walk this far between a position being taken and being read. */
const WALK_S = 1.5
const EPS_S = 0.05

class Probe {
  readonly log: Entry[] = []
  constructor(readonly rig: PlayerMediaRig) {
    for (const type of ALL_EVENTS) rig.media.addEventListener(type, this.record)
  }

  get media(): PlayerMedia {
    return this.rig.media
  }

  private readonly record = (e: Event): void => {
    const m = this.rig.media
    this.log.push({
      type: e.type as PlayerMediaEvent,
      t: m.currentTime,
      paused: m.paused,
      ended: m.ended,
      readyState: m.readyState,
      targetIsMedia: (e.currentTarget as unknown) === m
    })
  }

  detach(): void {
    for (const type of ALL_EVENTS) this.rig.media.removeEventListener(type, this.record)
  }

  fail(what: string): never {
    const log = this.log.map((e) => `${e.type}@${e.t.toFixed(2)}/rs${e.readyState}`).join(' ')
    throw new Error(`${what}\n  events: ${log || '(none)'}`)
  }

  ok(cond: boolean, what: string): void {
    if (!cond) this.fail(what)
  }

  has(type: PlayerMediaEvent): boolean {
    return !this.rig.events || this.rig.events.includes(type)
  }

  near(actual: number, expected: number, what: string): void {
    this.ok(Math.abs(actual - expected) <= EPS_S, `${what}: expected ${expected}, read ${actual}`)
  }

  async until(cond: () => boolean, what: string, limitMs = 15_000): Promise<void> {
    for (let waited = 0; !cond(); waited += 50) {
      if (waited >= limitMs) this.fail(`timed out waiting for ${what}`)
      await this.rig.advance(50)
    }
  }

  /** The log from `from` on, reduced to `types` this media can fire. */
  of(types: readonly PlayerMediaEvent[], from = 0): PlayerMediaEvent[] {
    return this.log
      .slice(from)
      .map((e) => e.type)
      .filter((t) => types.includes(t))
  }

  /** The events of `expected`'s types are exactly `expected`, in that order. */
  sequence(expected: readonly PlayerMediaEvent[], from: number, what: string): void {
    const want = expected.filter((t) => this.has(t))
    if (want.length === 0) throw new Error(`${what}: this media fires none of [${expected}]`)
    const got = this.of(expected, from)
    this.ok(got.join() === want.join(), `${what}: expected [${want}], got [${got}]`)
  }

  none(types: readonly PlayerMediaEvent[], from: number, what: string): void {
    const got = this.of(types, from)
    this.ok(got.length === 0, `${what}: expected none of [${types}], got [${got}]`)
  }

  async ready(): Promise<void> {
    await this.until(() => this.media.readyState >= HAVE_ENOUGH_DATA, 'HAVE_ENOUGH_DATA')
    // Whatever was queued by reaching it.
    await this.rig.advance(150)
  }

  /** Loads `file`, disarms the autoplay, and waits until it can play. */
  async readyPaused(file: 'a' | 'b' = 'a'): Promise<void> {
    this.rig.load(file)
    this.media.pause()
    await this.ready()
    this.ok(this.media.paused, 'a disarmed media stays paused')
  }

  async readyPlaying(file: 'a' | 'b' = 'a'): Promise<void> {
    this.rig.load(file)
    await this.ready()
    await this.until(() => !this.media.paused, 'the autoplay')
  }

  async seekTo(t: number): Promise<void> {
    const from = this.log.length
    this.media.currentTime = t
    await this.until(() => this.of(['seeked'], from).length > 0, `the seek to ${t}`)
  }
}

export interface PlayerMediaContractCase {
  name: string
  run(p: Probe): Promise<void>
}

const END = 'timeupdate,pause,ended'
const LOADING = ['durationchange', 'loadedmetadata', 'loadeddata', 'canplay'] as const

export const PLAYER_MEDIA_CONTRACT: readonly PlayerMediaContractCase[] = [
  {
    name: 'source change: resets position and readiness at once, paused with no pause event',
    async run(p) {
      await p.readyPlaying()
      await p.seekTo(10)
      const from = p.log.length
      p.rig.load('b')
      const m = p.media
      p.ok(m.readyState === 0, `readyState is 0 at once, read ${m.readyState}`)
      p.ok(m.currentTime === 0, `currentTime is 0 at once, read ${m.currentTime}`)
      p.ok(!m.seeking, 'seeking is false at once')
      p.ok(m.paused, 'paused is true at once')
      await p.until(() => p.of(['loadedmetadata'], from).length > 0, 'loadedmetadata')
      const loaded = p.log.findIndex((e, i) => i >= from && e.type === 'loadedmetadata')
      p.ok(!p.log.slice(from, loaded).some((e) => e.type === 'pause'), 'no pause event')
      // Nothing after the change may read the old file's clock (#371).
      p.ok(
        p.log.slice(from).every((e) => e.t < 5),
        'no event reads the old position'
      )
    }
  },
  {
    name: 'source change: duration is NaN at once and error is null, with no durationchange',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      p.rig.load('b')
      p.ok(Number.isNaN(p.media.duration), `duration is NaN, read ${p.media.duration}`)
      p.ok(p.media.error === null, 'error is null')
      await p.until(() => p.of(['loadedmetadata'], from).length > 0, 'loadedmetadata')
      p.sequence(['durationchange', 'loadedmetadata'], from, 'one durationchange, for the new file')
    }
  },
  {
    name: 'source change: emptied, timeupdate if the position was not 0, loadstart',
    async run(p) {
      await p.readyPaused()
      await p.seekTo(10)
      let from = p.log.length
      p.rig.load('b')
      p.media.pause()
      await p.until(() => p.of(['loadedmetadata'], from).length > 0, 'loadedmetadata')
      p.sequence(['emptied', 'timeupdate', 'loadstart'], from, 'from 10 s')
      await p.ready()
      from = p.log.length
      p.rig.load('a')
      p.media.pause()
      await p.until(() => p.of(['loadedmetadata'], from).length > 0, 'loadedmetadata')
      p.sequence(['emptied', 'loadstart'], from, 'from 0')
      p.none(['timeupdate'], from, 'from 0')
    }
  },
  {
    name: 'autoplay: a source change arms it, and it fires play, then playing',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      p.rig.load('b')
      p.ok(p.media.paused, 'paused until it can play')
      await p.until(() => p.of(['play'], from).length > 0, 'the autoplay')
      await p.rig.advance(200)
      p.ok(!p.media.paused, 'it started by itself')
      p.sequence(['play', 'playing'], from, 'autoplay')
      const play = p.log.slice(from).find((e) => e.type === 'play')
      p.ok(play?.readyState === HAVE_ENOUGH_DATA, 'it starts at HAVE_ENOUGH_DATA')
    }
  },
  {
    name: 'autoplay: pause() on a paused media disarms it and fires nothing',
    async run(p) {
      await p.readyPlaying()
      const from = p.log.length
      p.rig.load('b')
      p.media.pause()
      await p.ready()
      await p.rig.advance(500)
      p.ok(p.media.paused, 'it stayed paused')
      p.none(['play', 'playing', 'pause', 'waiting'], from, 'a disarmed load')
    }
  },
  {
    name: 'play(): play, then playing; nothing while already playing',
    async run(p) {
      await p.readyPaused()
      let from = p.log.length
      const started = p.media.play()
      p.ok(!p.media.paused, 'paused is false at once')
      p.ok(p.log.length === from, 'nothing is dispatched from inside the call')
      await p.until(() => p.of(['play'], from).length > 0, 'play')
      await started
      await p.rig.advance(100)
      p.sequence(['play', 'playing'], from, 'play()')
      p.none(['waiting'], from, 'play() with data')
      from = p.log.length
      await p.media.play()
      await p.rig.advance(200)
      p.none(['play', 'playing'], from, 'play() while playing')
    }
  },
  {
    name: 'play(): with nothing to play yet, play and then waiting',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      p.rig.load('b')
      const started = p.media.play()
      await p.until(() => p.of(['play'], from).length > 0, 'play')
      await p.ready()
      await started
      p.sequence(['play', 'waiting', 'playing'], from, 'play() at HAVE_NOTHING')
    }
  },
  {
    name: 'play(): rejects when a pause or a source change interrupts it before there is data',
    async run(p) {
      await p.readyPaused()
      for (const by of ['a pause', 'a source change']) {
        const settled: string[] = []
        const play = (): void =>
          void p.media.play().then(
            () => settled.push('resolved'),
            () => settled.push('rejected')
          )
        p.rig.load('b')
        play()
        // Already playing now, and still without data.
        play()
        if (by === 'a source change') p.rig.load('a')
        p.media.pause()
        await p.until(() => settled.length === 2, 'both promises')
        p.ok(settled.join() === 'rejected,rejected', `play() interrupted by ${by}: ${settled}`)
        await p.ready()
      }
    }
  },
  {
    name: 'play(): with data, resolves although a source change drops its play event',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      let settled = ''
      p.media.play().then(
        () => (settled = 'resolved'),
        () => (settled = 'rejected')
      )
      p.rig.load('b')
      p.media.pause()
      await p.until(() => settled !== '', 'the promise')
      p.ok(settled === 'resolved', `play() with data ${settled}`)
      await p.ready()
      p.none(['play', 'playing'], from, 'play() and a source change in one task')
    }
  },
  {
    name: 'source change: drops the events still queued from before it',
    async run(p) {
      await p.readyPlaying()
      const from = p.log.length
      p.media.pause()
      p.rig.load('b')
      p.media.pause()
      await p.ready()
      p.none(['pause'], from, 'pause() and a source change in one task')
    }
  },
  {
    name: 'pause(): timeupdate, then pause; nothing when already paused',
    async run(p) {
      await p.readyPlaying()
      let from = p.log.length
      p.media.pause()
      p.ok(p.media.paused, 'paused at once')
      p.ok(p.log.length === from, 'nothing is dispatched from inside the call')
      await p.until(() => p.of(['pause'], from).length > 0, 'pause')
      const at = p.log.findIndex((e, i) => i >= from && e.type === 'pause')
      if (p.has('timeupdate'))
        p.ok(p.of(['timeupdate', 'pause'], from).join().endsWith('timeupdate,pause'), 'in order')
      p.ok(p.log[at].targetIsMedia, 'currentTarget is the media')
      await p.rig.advance(200)
      from = p.log.length
      p.media.pause()
      await p.rig.advance(200)
      p.none(['pause', 'timeupdate'], from, 'pause() while paused')
    }
  },
  {
    name: 'seek: reads back at once and clamped, then seeking, timeupdate, seeked',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      p.media.currentTime = 10
      p.near(p.media.currentTime, 10, 'read back at once')
      await p.until(() => p.of(['seeked'], from).length > 0, 'seeked')
      await p.rig.advance(200)
      p.sequence(['seeking', 'timeupdate', 'seeked'], from, 'one seek')
      p.near(p.media.currentTime, 10, 'landed')
      p.none(['waiting'], from, 'a paused media never waits')
      p.media.currentTime = -5
      p.near(p.media.currentTime, 0, 'clamped to 0')
      p.media.currentTime = p.media.duration + 100
      p.near(p.media.currentTime, p.media.duration, 'clamped to the duration')
    }
  },
  {
    name: 'seek: two quick writes give two seeking and one seeked, at the second',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      p.media.currentTime = 5
      p.media.currentTime = 12
      await p.until(() => p.of(['seeked'], from).length > 0, 'seeked')
      await p.rig.advance(300)
      p.sequence(['seeking', 'seeking', 'seeked'], from, 'two writes')
      p.near(p.media.currentTime, 12, 'landed on the second')
    }
  },
  {
    name: 'seek: a write to the current position still seeks',
    async run(p) {
      await p.readyPaused()
      await p.seekTo(10)
      const from = p.log.length
      const here = p.media.currentTime
      p.media.currentTime = here
      await p.until(() => p.of(['seeked'], from).length > 0, 'seeked')
      p.sequence(['seeking', 'seeked'], from, 'the same position')
    }
  },
  {
    name: 'seek: while playing, no position from before it is read after seeked',
    async run(p) {
      await p.readyPlaying()
      for (const target of [12, 4]) {
        await p.seekTo(target)
        const at = p.log.map((e) => e.type).lastIndexOf('seeked')
        await p.rig.advance(500)
        for (const e of p.log.slice(at)) {
          const inRange = e.t >= target - EPS_S && e.t <= target + WALK_S
          p.ok(inRange, `${e.type} after the seek to ${target} read ${e.t}`)
        }
      }
    }
  },
  {
    name: 'seek at HAVE_NOTHING: above 0, sought once metadata loads',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      p.rig.load('b')
      p.media.pause()
      p.media.currentTime = 10
      p.near(p.media.currentTime, 10, 'read back at once')
      await p.until(() => p.of(['seeked'], from).length > 0, 'seeked')
      p.sequence(['loadedmetadata', 'seeking', 'seeked'], from, 'a start position')
      const seeked = p.log.length - 1 - [...p.log].reverse().findIndex((e) => e.type === 'seeked')
      p.near(p.log[seeked].t, 10, 'landed')
      p.ok(p.log[seeked].readyState >= HAVE_METADATA, 'seeked comes after the metadata')
      if (p.has('timeupdate'))
        p.ok(p.of(['timeupdate', 'seeked'], from).join().endsWith('timeupdate,seeked'), 'in order')
    }
  },
  {
    name: 'seek at HAVE_NOTHING: to 0 fires nothing',
    async run(p) {
      await p.readyPaused()
      const from = p.log.length
      p.rig.load('b')
      p.media.pause()
      p.media.currentTime = 0
      await p.ready()
      p.none(['seeking', 'seeked'], from, 'a start position of 0')
    }
  },
  {
    name: 'loading order: paused',
    async run(p) {
      const from = p.log.length
      await p.readyPaused('b')
      await p.rig.advance(200)
      p.sequence([...LOADING, 'canplaythrough'], from, 'paused')
      p.none(['play', 'playing'], from, 'paused')
    }
  },
  {
    name: 'loading order: with autoplay',
    async run(p) {
      const from = p.log.length
      await p.readyPlaying('b')
      await p.rig.advance(200)
      p.sequence([...LOADING, 'play', 'playing', 'canplaythrough'], from, 'autoplay')
    }
  },
  {
    name: 'end of file: timeupdate, pause with ended already true, ended; play() starts over',
    async run(p) {
      await p.readyPlaying()
      await p.seekTo(p.media.duration - 1)
      let from = p.log.length
      await p.until(() => p.of(['ended'], from).length > 0, 'ended')
      p.ok(p.of(['timeupdate', 'pause', 'ended'], from).join().endsWith(END), 'in order')
      const pause = p.log.slice(from).find((e) => e.type === 'pause')
      p.ok(pause?.ended === true, 'ended is true during the pause')
      p.near(pause?.t ?? NaN, p.media.duration, 'the pause reads the end')
      p.ok(p.media.paused, 'paused at the end')
      from = p.log.length
      void p.media.play()
      await p.until(() => p.of(['play'], from).length > 0, 'play')
      p.ok(
        p.media.currentTime <= WALK_S,
        `play() at the end seeks to 0, read ${p.media.currentTime}`
      )
    }
  }
]

/** Runs one case on a fresh rig; rejects with the reason and the event log. */
export async function runPlayerMediaCase(
  name: string,
  makeRig: () => PlayerMediaRig
): Promise<void> {
  const found = PLAYER_MEDIA_CONTRACT.find((c) => c.name === name)
  if (!found) throw new Error(`no contract case "${name}"`)
  const rig = makeRig()
  const probe = new Probe(rig)
  try {
    await found.run(probe)
  } finally {
    probe.detach()
    rig.dispose()
  }
}
