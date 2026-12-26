// `MpvMedia` against `PlayerMedia`'s timing contract, and the races between the
// page and mpv that the contract can't show (#825).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MpvMedia, toMpvVolume } from '../../../src/renderer/src/lib/mpv-media'
import { PLAYER_MEDIA_CONTRACT, runPlayerMediaCase } from '../../helpers/player-media-contract'
import { createMpvMediaRig, type MpvMediaRig } from '../../helpers/mpv-media-rig'

const FILES = { a: 30, b: 24 }
const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const SPEEDS = {
  'a quick mpv': {},
  'a slow one, with restarts of old seeks': {
    replyMs: 60,
    loadMs: 120,
    seekMs: 200,
    strayRestarts: true
  },
  'the port ahead of main': { mainMs: 80, portMs: 1 },
  'main ahead of the port': { mainMs: 1, portMs: 40 }
}

describe.each(Object.entries(SPEEDS))('the contract, with %s', (_name, speed) => {
  it.each(PLAYER_MEDIA_CONTRACT.map((c) => c.name))('%s', async (name) => {
    await runPlayerMediaCase(name, () => {
      const rig = createMpvMediaRig({ files: FILES, ...speed })
      return {
        media: rig.media,
        load: (file) => void rig.load(file),
        advance: async (ms) => void (await advance(ms)),
        dispose: rig.dispose
      }
    })
  })
})

describe('races between the page and mpv', () => {
  let rig: MpvMediaRig
  afterEach(() => rig.dispose())

  async function playing(
    options: Partial<Parameters<typeof createMpvMediaRig>[0]> = {}
  ): Promise<void> {
    rig = createMpvMediaRig({ files: FILES, replyMs: 50, strayRestarts: true, ...options })
    rig.load('a')
    await advance(1500 + (options.mainMs ?? 0))
    expect(rig.media.paused).toBe(false)
    expect(rig.mpv.paused).toBe(false)
  }

  it('ends playing after a pause and a play within one round trip', async () => {
    await playing()
    rig.media.pause()
    await advance(10)
    void rig.media.play()
    await advance(1000)
    expect(rig.mpv.paused).toBe(false)
  })

  it('ends paused after a play and a pause within one round trip', async () => {
    await playing()
    rig.media.pause()
    await advance(500)
    void rig.media.play()
    await advance(10)
    rig.media.pause()
    await advance(1000)
    expect(rig.mpv.paused).toBe(true)
  })

  it('lets the last of many quick seeks win, and sends only the newest one waiting', async () => {
    await playing()
    for (const t of [3, 20, 7, 15, 11]) {
      rig.media.currentTime = t
      await advance(5)
    }
    expect(rig.media.currentTime).toBe(11)
    await advance(1000)
    expect(rig.media.seeking).toBe(false)
    expect(rig.media.currentTime).toBeGreaterThanOrEqual(11)
    expect(rig.media.currentTime).toBeLessThan(12.5)
    expect(rig.mpv.log.filter((l) => l.startsWith('seek'))).toEqual([
      'seek 3 absolute+exact',
      'seek 11 absolute+exact'
    ])
  })

  it('never reads a position from before a seek after it has ended', async () => {
    await playing()
    rig.media.currentTime = 20
    await advance(1000)
    const seen: number[] = []
    rig.media.addEventListener('seeked', () => {
      // mpv's last clock from before the seek, delivered late.
      rig.media.onReport({ type: 'time', open: 1, time: 20.9 })
      seen.push(rig.media.currentTime)
    })
    rig.media.currentTime = 5
    await advance(1000)
    expect(seen).toEqual([5])
  })

  it('gives one `seeked` for a seek that begins just as another one ends', async () => {
    await playing()
    const seeked = vi.fn()
    rig.media.addEventListener('seeked', seeked)
    rig.media.currentTime = 20
    // The end of it is reported, and its event still waits in the queue.
    const landed = new Promise<void>((resolve) => {
      const onReport = rig.media.onReport.bind(rig.media)
      rig.media.onReport = (report) => {
        onReport(report)
        if (report.type !== 'restart' || rig.media.seeking || !seeked.mock.calls) return
        rig.media.onReport = onReport
        rig.media.currentTime = 5
        resolve()
      }
    })
    await advance(1000)
    await landed
    await advance(1000)
    expect(rig.media.currentTime).toBeGreaterThanOrEqual(5)
    expect(rig.media.currentTime).toBeLessThan(8)
    expect(seeked).toHaveBeenCalledTimes(1)
  })

  it('takes a clock that keeps disagreeing with the seek', async () => {
    await playing()
    rig.media.pause()
    rig.media.currentTime = 5
    await advance(1000)
    for (let i = 0; i < 12; i++) rig.media.onReport({ type: 'time', open: 1, time: 9 + i / 100 })
    expect(rig.media.currentTime).toBeGreaterThan(9)
  })

  it.each([
    ['before', { mainMs: 200, portMs: 1 }],
    ['after', { mainMs: 1, portMs: 60 }]
  ])('starts the next file at 0 when a seek arrives %s its open', async (_when, delays) => {
    await playing(delays)
    rig.media.currentTime = 12
    rig.load('b')
    rig.media.currentTime = 0
    await advance(1500)
    expect(rig.mpv.getProperty('playlist')).toContain('"b"')
    expect(rig.media.currentTime).toBeLessThan(1.6)
    expect(rig.media.paused).toBe(false)
  })

  it('forgets a seek that still waits behind another request when the next file opens', async () => {
    await playing({ replyMs: 100, loadMs: 200, mainMs: 20, portMs: 1 })
    await advance(1500)
    rig.media.volume = 0.5
    rig.media.currentTime = 12
    rig.load('b')
    await advance(4000)
    expect(rig.media.readyState).toBe(4)
    expect(rig.mpv.log.filter((l) => l.startsWith('seek'))).toEqual([])
  })

  it('keeps the next file paused when its open overtakes the pause', async () => {
    await playing({ mainMs: 1, portMs: 60 })
    await advance(1500)
    rig.load('b')
    rig.media.pause()
    await advance(3000)
    expect(rig.mpv.paused).toBe(true)
    expect(rig.media.currentTime).toBe(0)
  })

  it('silences the old file at once when main is slow to open the next', async () => {
    await playing({ mainMs: 5000 })
    rig.load('b')
    await advance(300)
    expect(rig.mpv.paused).toBe(true)
    expect(rig.mpv.getProperty('playlist')).toContain('"a"')
  })

  it('shows the newest of two opens, and reports nothing of the first', async () => {
    rig = createMpvMediaRig({ files: FILES, replyMs: 50 })
    rig.load('a')
    await advance(20)
    rig.load('b')
    await advance(1500)
    expect(rig.media.duration).toBe(FILES.b)
    expect(rig.reports.filter((r) => r.type === 'loaded')).toHaveLength(1)
  })

  it('keeps the next file paused until it may start, though mpv was playing', async () => {
    await playing()
    rig.load('b')
    rig.media.pause()
    await advance(1500)
    expect(rig.media.readyState).toBe(4)
    expect(rig.mpv.paused).toBe(true)
    expect(rig.media.currentTime).toBe(0)
  })

  it('does not end the file for a seek away from its end', async () => {
    await playing({ replyMs: 5 })
    const ended = vi.fn()
    rig.media.addEventListener('ended', ended)
    rig.media.currentTime = 29.8
    await advance(80)
    rig.media.currentTime = 2
    await advance(2000)
    expect(ended).not.toHaveBeenCalled()
    expect(rig.media.paused).toBe(false)
    expect(rig.mpv.paused).toBe(false)
    expect(rig.media.currentTime).toBeGreaterThan(2)
  })

  it('waits while mpv has no data, and goes on after it', async () => {
    await playing()
    const seen: string[] = []
    for (const type of ['waiting', 'canplay', 'playing'] as const)
      rig.media.addEventListener(type, () => seen.push(type))
    rig.mpv.stalled = true
    await advance(200)
    expect(rig.media.readyState).toBe(2)
    rig.mpv.stalled = false
    await advance(200)
    expect(rig.media.readyState).toBe(4)
    expect(seen).toEqual(['waiting', 'canplay', 'playing'])
  })
})

describe('reports, one by one', () => {
  // By hand: the mpv process has guards of its own, which would hide a hole here.
  const at = { type: 'restart', time: 0, width: 1, height: 1 } as const
  function loaded(): MpvMedia {
    const media = new MpvMedia({ send: () => {}, queueTask: (t) => void setTimeout(t) })
    const open = media.open()
    media.onReport({ type: 'opened', open })
    media.onReport({ type: 'loaded', open, duration: 100 })
    media.onReport({ ...at, open, seek: 0 })
    return media
  }

  it('the end of an older seek does not end the newest', () => {
    const media = loaded()
    media.currentTime = 10
    media.currentTime = 20
    media.onReport({ ...at, open: 1, seek: 1, time: 10 })
    expect(media.seeking).toBe(true)
    media.onReport({ ...at, open: 1, seek: 2, time: 20 })
    expect(media.seeking).toBe(false)
  })

  it('a report of the file before changes nothing', () => {
    const media = loaded()
    media.open()
    media.onReport({ type: 'loaded', open: 1, duration: 55 })
    media.onReport({ type: 'error', open: 1, message: 'old' })
    expect(media.readyState).toBe(0)
    expect(media.duration).toBeNaN()
    expect(media.error).toBeNull()
  })
})

describe('errors', () => {
  let rig: MpvMediaRig
  afterEach(() => rig.dispose())

  it("a file mpv can't play ends in an error, and the next one plays", async () => {
    rig = createMpvMediaRig({ files: FILES })
    const error = vi.fn()
    rig.media.addEventListener('error', error)
    const open = rig.load('missing')
    const played = rig.media.play().catch((err: Error) => err.name)
    await advance(500)
    expect(error).toHaveBeenCalledTimes(1)
    expect(rig.media.error).toEqual({ code: 4, message: 'loading failed' })
    expect(await played).toBe('AbortError')
    await expect(rig.media.play()).rejects.toThrow('loading failed')
    rig.media.fail('late news of the same open', open)
    expect(error).toHaveBeenCalledTimes(1)
    rig.load('a')
    expect(rig.media.error).toBeNull()
    await advance(1000)
    expect(rig.media.paused).toBe(false)
  })

  it('the mpv process going away is an error of the open file only', async () => {
    rig = createMpvMediaRig({ files: FILES })
    rig.media.fail('no source yet')
    expect(rig.media.error).toBeNull()
    const first = rig.load('a')
    await advance(1000)
    rig.media.fail('of an older open', first - 1)
    expect(rig.media.error).toBeNull()
    rig.media.fail('the mpv process stopped')
    expect(rig.media.error?.code).toBe(3)
    const before = rig.media.currentTime
    await advance(500)
    // Where the reopen resumes from.
    expect(rig.media.currentTime).toBe(before)
  })
})

describe('a file that ends early', () => {
  async function cutOff(
    seconds: number,
    real: boolean
  ): Promise<{ rig: MpvMediaRig; asked: number[]; seen: string[] }> {
    const asked: number[] = []
    const seen: string[] = []
    const rig = createMpvMediaRig({
      files: FILES,
      isRealEnd: async (missing) => (asked.push(Math.round(missing)), real)
    })
    for (const type of ['pause', 'ended', 'error'] as const)
      rig.media.addEventListener(type, () => seen.push(type))
    rig.mpv.cutOff = seconds
    rig.load('a')
    await advance(500)
    rig.media.currentTime = 30 - seconds - 1
    await advance(2500)
    rig.dispose()
    return { rig, asked, seen }
  }

  it('by a few seconds is over, and nobody is asked', async () => {
    const { rig, asked, seen } = await cutOff(3, false)
    expect(asked).toEqual([])
    expect(seen).toEqual(['pause', 'ended'])
    expect(rig.media.currentTime).toBe(30)
  })

  it('by more is an error at the place where it stopped, unless it is really over', async () => {
    const broken = await cutOff(15, false)
    expect(broken.asked).toEqual([15])
    expect(broken.seen).toEqual(['error'])
    expect(broken.rig.media.ended).toBe(false)
    expect(broken.rig.media.currentTime).toBeLessThan(15.1)
    expect((await cutOff(15, true)).seen).toEqual(['pause', 'ended'])
  })

  it('and is seeked away from before the answer stays open', async () => {
    let answer!: (real: boolean) => void
    const rig = createMpvMediaRig({
      files: FILES,
      isRealEnd: () => new Promise((resolve) => (answer = resolve))
    })
    rig.mpv.cutOff = 15
    rig.load('a')
    await advance(500)
    rig.media.currentTime = 14.5
    await advance(1000)
    rig.media.currentTime = 2
    answer(false)
    await advance(500)
    expect(rig.media.error).toBeNull()
    rig.dispose()
  })
})

describe('volume', () => {
  it("is converted to mpv's cubic scale and reads back as it was set", async () => {
    const rig = createMpvMediaRig({ files: FILES })
    rig.media.volume = 0.5
    expect(rig.sent).toEqual([])
    rig.load('a')
    await advance(1000)
    expect(Number(JSON.parse(rig.mpv.getProperty('volume')))).toBeCloseTo(79.37, 2)
    rig.media.volume = 0
    rig.media.muted = true
    await advance(100)
    expect(rig.mpv.getProperty('volume')).toBe('"0"')
    expect(rig.mpv.getProperty('mute')).toBe('"yes"')
    expect([rig.media.volume, rig.media.muted]).toEqual([0, true])
    expect(toMpvVolume(1)).toBe(100)
    rig.dispose()
  })

  it('refuses what a <video> refuses', () => {
    const media = new MpvMedia({ send: () => {} })
    expect(() => (media.volume = 1.1)).toThrow(RangeError)
    expect(() => (media.currentTime = NaN)).toThrow(TypeError)
  })
})

describe('clear()', () => {
  it('leaves nothing of the file, and no late report brings it back', async () => {
    const rig = createMpvMediaRig({ files: FILES })
    rig.load('a')
    await advance(1000)
    const later = vi.fn()
    rig.media.clear()
    for (const type of ['play', 'pause', 'timeupdate', 'loadstart'] as const)
      rig.media.addEventListener(type, later)
    await advance(1000)
    expect(rig.media.readyState).toBe(0)
    expect(rig.media.networkState).toBe(0)
    expect(rig.media.paused).toBe(true)
    // The one `timeupdate` of the clock going back to 0.
    expect(later).toHaveBeenCalledTimes(1)
    rig.dispose()
  })
})
