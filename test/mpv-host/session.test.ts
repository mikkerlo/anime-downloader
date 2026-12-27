// The mpv process's session on its own (#825), with every reply and event sent by
// hand: the page has guards of its own that would hide a hole in here.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MpvEvent } from '../../native/mpv/index'
import { createMpvSession, type MpvSession } from '../../src/main/mpv-host/session'
import type { ShaderChoice, ShaderLevel } from '../../src/shared/anime4k'
import type { MpvReport } from '../../src/shared/mpv-protocol'
import { fakeShaderLists } from '../helpers/shader-lists'

let log: string[]
let waiting: number[]
let values: Record<string, unknown>
let reports: MpvReport[]
let session: MpvSession
let entry: number
let clock: number
let delivered: number
let dropped: number
let skipped: number
let playing: boolean[]
const starts: Record<string, ShaderLevel> = {}
let results: { key: string; level: string; next: string | null }[]

const event = (e: MpvEvent): void => session.event(e)
const property = (name: string, value: unknown): void => {
  values[name] = value
  event({ type: 'property', name, json: JSON.stringify(value) })
}
/** Answers the request in flight. */
const reply = (error?: string): void =>
  event({ type: 'reply', id: waiting.shift()!, ...(error ? { error } : {}) })
const settle = (): void => {
  while (waiting.length) reply()
}
const video = (width: number, height: number, fps = 24): object => ({
  type: 'video',
  selected: true,
  'demux-w': width,
  'demux-h': height,
  'demux-fps': fps
})
const types = (): string[] => reports.map((r) => r.type)

beforeEach(() => {
  log = []
  waiting = []
  reports = []
  entry = 0
  clock = 0
  delivered = dropped = skipped = 0
  playing = []
  results = []
  for (const key of Object.keys(starts)) delete starts[key]
  values = {
    'track-list': [video(1920, 1080)],
    'time-pos': 0,
    duration: 100,
    dwidth: 1920,
    dheight: 1080,
    'eof-reached': false,
    'container-fps': 24
  }
  const sent = (what: string, id?: number): void => {
    log.push(what)
    if (id !== undefined) waiting.push(id)
  }
  session = createMpvSession({
    player: {
      command: (args, id) => {
        if (args[0] === 'loadfile') entry++
        sent(args.join(' '), id)
      },
      setProperty: (name, value, id) => sent(`${name}=${value}`, id),
      getProperty: (name) =>
        JSON.stringify(
          name === 'playlist'
            ? [{ id: entry }]
            : name === 'frame-drop-count'
              ? dropped
              : values[name]
        ),
      observe: () => {},
      stats: () => ({ delivered, skipped, remoteHandles: 0 }),
      close: () => log.push('close')
    },
    report: (r) => reports.push(r),
    shaders: { ...fakeShaderLists(), 'hq/mode-a/screen': ['x;y.glsl', 'z.glsl'] },
    shaderStarts: starts,
    output: { width: 3840, height: 2160 },
    onShaderResult: (result) => results.push(result),
    onPlaying: (value) => playing.push(value),
    now: () => clock
  })
})

function play(open = 1, path = 'a'): void {
  session.open(open, path)
  settle()
  event({ type: 'start-file', entry })
  event({ type: 'file-loaded' })
  event({ type: 'playback-restart' })
  session.intent({ type: 'play', open })
  settle()
  log = []
  reports = []
}

describe('createMpvSession', () => {
  it('sets `pause` before every file, and `sid` once it has loaded, not only for the first', () => {
    play()
    session.open(2, 'b')
    settle()
    event({ type: 'start-file', entry })
    event({ type: 'file-loaded' })
    settle()
    expect(log).toEqual(['pause=yes', 'loadfile b replace', 'sid=1'])
  })

  it('has one request in flight, and then sends only the newest wish', () => {
    play()
    session.intent({ type: 'pause', open: 1 })
    session.intent({ type: 'seek', open: 1, id: 1, time: 3 })
    session.intent({ type: 'seek', open: 1, id: 2, time: 9 })
    session.intent({ type: 'play', open: 1 })
    session.intent({ type: 'pause', open: 1 })
    expect(log).toEqual(['pause=yes'])
    settle()
    expect(log).toEqual(['pause=yes', 'seek 9 absolute+exact'])
  })

  it('a seek ends at the restart after its reply and its start, not at an older one', () => {
    play()
    session.intent({ type: 'seek', open: 1, id: 7, time: 50 })
    event({ type: 'playback-restart' })
    reply()
    event({ type: 'playback-restart' })
    property('time-pos', 1.2)
    expect(reports).toEqual([])
    event({ type: 'seek' })
    property('time-pos', 1.3)
    values['time-pos'] = 50
    event({ type: 'playback-restart' })
    property('time-pos', 50.04)
    expect(reports).toEqual([
      { type: 'restart', open: 1, seek: 7, time: 50, width: 1920, height: 1080 },
      { type: 'time', open: 1, time: 50.04 }
    ])
  })

  it('a seek mpv refuses ends where playback is', () => {
    play()
    values['time-pos'] = 4
    session.intent({ type: 'seek', open: 1, id: 1, time: 50 })
    reply('error running command')
    expect(reports).toMatchObject([{ type: 'restart', seek: 1, time: 4 }])
  })

  it('reaching the end while a seek leads away from it is not the end', () => {
    play()
    session.intent({ type: 'seek', open: 1, id: 1, time: 5 })
    property('eof-reached', true)
    settle()
    event({ type: 'seek' })
    property('eof-reached', false)
    event({ type: 'playback-restart' })
    expect(types()).toEqual(['restart'])
    // mpv paused itself there, and the user is still playing.
    expect(log).toEqual(['seek 5 absolute+exact', 'pause=no'])
  })

  it('a seek to the end arrives, and then the file ends', () => {
    play()
    session.intent({ type: 'seek', open: 1, id: 1, time: 100 })
    settle()
    event({ type: 'seek' })
    property('eof-reached', true)
    expect(types()).toEqual(['restart', 'ended'])
  })

  it('sees the end from mpv’s own pause when `eof-reached` was merged away', () => {
    play()
    values['eof-reached'] = true
    property('pause', true)
    expect(types()).toEqual(['ended'])
    expect(log).toEqual([])
  })

  it('does not take an end for one that mpv has already taken back', () => {
    // As during a change of the graphics device, for a file without sound.
    play()
    for (const json of ['true', 'false']) {
      event({ type: 'property', name: 'eof-reached', json })
      event({ type: 'property', name: 'pause', json })
      settle()
    }
    expect(reports).toEqual([])
    expect(log.at(-1)).toBe('pause=no')
  })

  it('ignores the end, the clock and the errors of a file that is being replaced', () => {
    play()
    session.open(2, 'b')
    property('time-pos', 40)
    property('eof-reached', true)
    event({ type: 'end-file', entry: 1, reason: 4, error: 'gone' })
    session.intent({ type: 'play', open: 1 })
    settle()
    expect(reports).toEqual([])
    expect(log).not.toContain('pause=no')
    event({ type: 'start-file', entry: 2 })
    expect(reports).toEqual([{ type: 'opened', open: 2 }])
  })

  it('goes from the first straight to the third when three are opened quickly', () => {
    session.open(1, 'a')
    session.open(2, 'b')
    session.open(3, 'c')
    settle()
    expect(log.filter((l) => l.startsWith('loadfile'))).toEqual(['loadfile c replace'])
    event({ type: 'start-file', entry })
    expect(reports).toEqual([{ type: 'opened', open: 3 }])
  })

  it('reports a file that cannot be loaded, whichever way mpv says so', () => {
    session.open(1, 'a')
    reply()
    reply('no such command')
    session.open(2, 'b')
    settle()
    event({ type: 'start-file', entry })
    event({ type: 'end-file', entry, reason: 4, error: 'unrecognized file format' })
    expect(reports).toEqual([
      { type: 'error', open: 1, message: 'no such command' },
      { type: 'opened', open: 2 },
      { type: 'error', open: 2, message: 'unrecognized file format' }
    ])
  })

  it('does not wait forever for a seek whose end was among lost events', () => {
    play()
    session.intent({ type: 'seek', open: 1, id: 1, time: 5 })
    settle()
    event({ type: 'overflow' })
    expect(types()).toEqual(['restart'])
  })

  it('adds outside subtitles before playback starts, and leaves the next file its own', () => {
    session.open(1, 'a', 'TEXT')
    settle()
    event({ type: 'start-file', entry })
    event({ type: 'file-loaded' })
    session.intent({ type: 'play', open: 1 })
    settle()
    expect(log).toEqual([
      'pause=yes',
      'loadfile a replace',
      'sub-add memory://TEXT select',
      'pause=no'
    ])
    log = []
    play(2, 'b')
    session.open(3, 'c')
    settle()
    event({ type: 'start-file', entry })
    event({ type: 'file-loaded' })
    settle()
    // No `sub-remove`: the added track went with its file.
    expect(log).toEqual(['pause=yes', 'loadfile c replace', 'sid=1'])
  })

  it('replaces the subtitles while the file plays, and goes back to its own', () => {
    play()
    const text = (t: string): void => {
      session.intent({ type: 'subtitles', open: 1, text: t })
      settle()
    }
    text('ONE')
    text('TWO')
    text('')
    session.intent({ type: 'subtitles', open: 7, text: 'of another file' })
    settle()
    expect(log).toEqual([
      'sub-add memory://ONE select',
      'sub-remove',
      'sub-add memory://TWO select',
      'sub-remove',
      'sid=1'
    ])
  })

  it('shows the file’s own subtitles when the added ones are refused', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    play()
    session.intent({ type: 'subtitles', open: 1, text: 'BAD' })
    reply('error running command')
    settle()
    expect(log).toEqual(['sub-add memory://BAD select', 'sid=1'])
    warn.mockRestore()
  })

  describe('a playback that stops without a word', () => {
    /** `seconds` checks, with `move` between them. */
    const pass = (seconds: number, move: () => void): void => {
      for (let i = 0; i < seconds; i++) {
        clock += 1000
        move()
        session.checkStall()
      }
    }
    const clockRuns = (): void => void (values['time-pos'] = (values['time-pos'] as number) + 1)
    const errors = (): string[] => reports.flatMap((r) => (r.type === 'error' ? [r.message] : []))

    it('is an error when the clock stands still', () => {
      play()
      pass(5, () => {})
      expect(errors()).toEqual([])
      pass(2, () => {})
      expect(errors()).toEqual(['mpv stopped playing'])
    })

    it('is an error when no frame reaches the page any more', () => {
      play()
      pass(8, () => (clockRuns(), (skipped += 24)))
      expect(errors()).toEqual(["mpv's picture no longer reaches the window"])
    })

    it('is an error when the page can use none of its frames', () => {
      play()
      pass(8, () => {
        clockRuns()
        delivered += 24
        for (let i = 0; i < 24; i++) session.frameFailed()
      })
      expect(errors()).toHaveLength(1)
    })

    it.each<[string, () => void, () => void]>([
      ['a pause', () => session.intent({ type: 'pause', open: 1 }), () => {}],
      ['a hidden window', () => session.setVisible(false), () => (clockRuns(), (skipped += 24))],
      ['waiting for data', () => property('paused-for-cache', true), () => {}],
      ['a slow seek', () => session.intent({ type: 'seek', open: 1, id: 1, time: 9 }), () => {}]
    ])('%s is none', (_what, before, meanwhile) => {
      play()
      before()
      settle()
      pass(60, meanwhile)
      expect(errors()).toEqual([])
    })
  })

  it('says when it plays and when it does not, once each', () => {
    play()
    expect(playing).toEqual([true])
    session.intent({ type: 'pause', open: 1 })
    settle()
    session.intent({ type: 'play', open: 1 })
    settle()
    values['time-pos'] = 99.96
    property('eof-reached', true)
    settle()
    expect(playing).toEqual([true, false, true, false])
    session.intent({ type: 'play', open: 1 })
    settle()
    session.close()
    expect(playing.at(-1)).toBe(false)
  })

  it('says how much of the file was missing at its end', () => {
    play()
    values['time-pos'] = 60
    property('eof-reached', true)
    expect(reports).toEqual([{ type: 'ended', open: 1, missing: 40 }])
  })

  describe('Anime4K', () => {
    const ask = (choice: Partial<ShaderChoice>, retry = false, open = 1): void => {
      const all = { preset: 'mode-a', quality: 'hq', upscaleTo: 'screen', ...choice } as const
      session.intent({ type: 'shaders', open, retry, ...all })
      settle()
    }
    const modeA = (): void => ask({})
    /** Plays `seconds` with `fps` of `due` frames drawn, one clock report a second. */
    const watch = (seconds: number, fps: number, due = 24): void => {
      for (let i = 0; i < seconds; i++) {
        clock += 1000
        delivered += fps
        dropped += due - fps
        property('time-pos', clock / 1000)
        settle()
      }
    }
    const slow = (): boolean => types().includes('shaders-off')

    it('sends each file by itself, once, whatever is in its path', () => {
      play()
      modeA()
      modeA()
      for (const field of ['preset', 'quality', 'upscaleTo'])
        for (const value of ['../../evil', 'constructor', '__proto__', 1, null])
          // With another field that is fine, which must not get through either.
          ask({ preset: 'mode-b', [field]: value } as Partial<ShaderChoice>)
      expect(log).toEqual([
        'change-list glsl-shaders clr ',
        'change-list glsl-shaders append x;y.glsl',
        'change-list glsl-shaders append z.glsl'
      ])
    })

    it('switches them off when too few frames are drawn, and says so once', () => {
      play()
      modeA()
      log = []
      watch(20, 22)
      expect(slow()).toBe(true)
      expect(log).toEqual(['change-list glsl-shaders clr '])
      reports = []
      watch(30, 5)
      expect(slow()).toBe(false)
    })

    it('goes by the frames mpv dropped, not by the rate the file claims', () => {
      play()
      modeA()
      // Every frame of a slower part of a file with a variable rate.
      values['container-fps'] = 30
      watch(40, 24, 24)
      expect(slow()).toBe(false)
      // Drawn at the rate it claims, and still too slow for a faster part.
      watch(20, 30, 60)
      expect(slow()).toBe(true)
    })

    it('switches them off when one does not compile, and says so once', () => {
      play()
      session.shaderError()
      modeA()
      log = []
      reports = []
      session.shaderError()
      session.shaderError()
      settle()
      expect(log).toEqual(['change-list glsl-shaders clr '])
      expect(reports).toEqual([{ type: 'shaders-off', open: 1, why: 'failed' }])
    })

    it('leaves them on for a card that keeps up, and through the first compile', () => {
      play()
      modeA()
      watch(2, 0)
      watch(40, 23.5)
      expect(slow()).toBe(false)
    })

    it.each([
      [
        'a pause',
        () => (
          session.intent({ type: 'pause', open: 1 }),
          settle(),
          (clock += 60_000),
          session.intent({ type: 'play', open: 1 }),
          settle()
        )
      ],
      [
        'a hidden window',
        () => (session.setVisible(false), watch(60, 0), session.setVisible(true))
      ],
      [
        'a stall',
        () => (
          property('paused-for-cache', true),
          (clock += 60_000),
          property('paused-for-cache', false)
        )
      ],
      [
        'a seek',
        () => (
          session.intent({ type: 'seek', open: 1, id: 1, time: 5 }),
          settle(),
          (clock += 60_000),
          event({ type: 'seek' }),
          event({ type: 'playback-restart' })
        )
      ],
      // A few frames are lost while the surface is made again.
      ['a change of size', () => (session.resize({ width: 1920, height: 1080 }), watch(2, 0))]
    ])('does not take %s for slowness', (_what, disturb) => {
      play()
      modeA()
      watch(8, 24)
      disturb()
      watch(20, 24)
      expect(slow()).toBe(false)
    })

    describe('with auto (#853)', () => {
      const auto = (choice: Partial<ShaderChoice> = {}, retry = false, open = 1): void =>
        ask({ quality: 'auto', ...choice }, retry, open)
      const KEY = 'mode-a|1920x1080|1|to30|screen'
      const levels = (): string[] =>
        reports.flatMap((r) =>
          r.type === 'shaders-level' ? [r.level] : r.type === 'shaders-off' ? ['off'] : []
        )
      const running = (): string | undefined =>
        log.filter((l) => l.startsWith('change-list')).at(-1)

      it('goes down level by level where the others switch off', () => {
        play()
        auto()
        watch(80, 12)
        expect(levels()).toEqual(['hq', 'fast', 'light', 'off'])
        expect(reports.filter((r) => r.type === 'shaders-level').map((r) => r.stepped)).toEqual([
          false,
          true,
          true
        ])
        expect(results).toEqual([
          { key: KEY, level: 'hq', next: 'fast' },
          { key: KEY, level: 'fast', next: 'light' },
          { key: KEY, level: 'light', next: 'off' }
        ])
      })

      it.each(['hq', 'fast'] as const)('%s stays or goes off, and teaches nothing', (quality) => {
        play()
        ask({ quality })
        watch(20, 12)
        expect(levels()).toEqual([quality, 'off'])
        expect(results).toEqual([])
      })

      it('keeps its choice when any part of a new one is unknown', () => {
        play()
        auto()
        for (const field of ['preset', 'quality', 'upscaleTo'])
          for (const value of ['../../evil', 'constructor', '__proto__', 1])
            auto({ preset: 'mode-b', [field]: value } as Partial<ShaderChoice>)
        watch(15, 12)
        expect(levels()).toEqual(['hq', 'fast'])
        expect(results).toEqual([{ key: KEY, level: 'hq', next: 'fast' }])
      })

      it('goes past Fast when HQ is far too slow', () => {
        play()
        auto()
        watch(15, 5)
        expect(levels()).toEqual(['hq', 'light'])
      })

      it('says once that a level keeps up', () => {
        play()
        auto()
        watch(60, 24)
        expect(levels()).toEqual(['hq'])
        expect(results).toEqual([{ key: KEY, level: 'hq', next: null }])
      })

      it('starts where it is known to, before the page hears that the file is loaded', () => {
        starts[KEY] = 'light'
        play()
        auto()
        session.open(2, 'b')
        settle()
        event({ type: 'start-file', entry })
        // A page that asks before the file is open has to wait for its size.
        auto({ preset: 'mode-b' }, false, 2)
        starts['mode-b|1920x1080|1|to30|screen'] = 'fast'
        reports = []
        event({ type: 'file-loaded' })
        settle()
        expect(types()).toEqual(['shaders-level', 'loaded'])
        expect(levels()).toEqual(['fast'])
        expect(running()).toContain('fast-b')
      })

      /** The next file, with everything that it sends and reports. */
      const next = (open: number): void => {
        log = []
        reports = []
        session.open(open, 'b')
        settle()
        event({ type: 'start-file', entry })
        event({ type: 'file-loaded' })
        settle()
      }

      it('keeps the level for the next file of the same kind, and no other', () => {
        play()
        auto()
        watch(15, 12)
        next(2)
        expect(running()).toBeUndefined()
        values['track-list'] = [video(1280, 720)]
        next(3)
        expect(running()).toContain('z.glsl')
        values['track-list'] = [video(1920, 1080)]
        next(4)
        expect(running()).toContain('fast-a')
      })

      it.each<[string, () => unknown, Partial<ShaderChoice>?]>([
        ['the size of the file', () => (values['track-list'] = [video(1280, 720)])],
        ['its frame rate', () => (values['track-list'] = [video(1920, 1080, 60)])],
        ['how far it enlarges', () => {}, { upscaleTo: '2x' as const }],
        ['the mode', () => {}, { preset: 'mode-b' as const }]
      ])('knows cases apart by %s', (_what, change, choice: Partial<ShaderChoice> = {}) => {
        starts[KEY] = 'light'
        change()
        play()
        auto(choice)
        expect(levels()).toEqual(['hq'])
      })

      it('looks again once a new size has settled', () => {
        starts['mode-a|1920x1080|0|to30|screen'] = 'fast'
        play()
        auto()
        session.resize({ width: 1920, height: 1080 })
        clock += 500
        property('time-pos', 1)
        expect(levels()).toEqual(['hq'])
        clock += 500
        property('time-pos', 2)
        expect(levels()).toEqual(['hq', 'fast'])
      })

      it('says so when it starts with none, and tries the lightest on a retry', () => {
        starts[KEY] = 'off'
        play()
        auto()
        expect(levels()).toEqual(['off'])
        auto({}, true)
        expect(levels()).toEqual(['off', 'light'])
        // The page repeats the choice when it has changed as well.
        auto()
        expect(levels()).toEqual(['off', 'light'])
      })

      it('tells of a known off for another mode as well', () => {
        starts['mode-b|1920x1080|1|to30|screen'] = 'off'
        starts[KEY] = 'off'
        play()
        auto()
        auto({ preset: 'off' })
        auto({ preset: 'mode-b' })
        expect(levels()).toEqual(['off', 'off'])
      })

      it('gives an explicit choice its own try after auto went off', () => {
        play()
        auto()
        watch(80, 12)
        reports = []
        ask({ quality: 'hq' }, true)
        expect(levels()).toEqual(['hq'])
      })

      it('uses what is known about a new graphics device for the next file', () => {
        play()
        auto()
        session.rebuilt({ [KEY]: 'light' })
        settle()
        expect(levels()).toEqual(['hq'])
        next(2)
        expect(levels()).toEqual(['light'])
      })

      it('teaches nothing when a shader does not compile, and stays off', () => {
        play()
        auto()
        session.shaderError()
        settle()
        auto({ preset: 'mode-b' })
        expect(levels()).toEqual(['hq', 'off'])
        expect(results).toEqual([])
        auto({}, true)
        expect(levels()).toEqual(['hq', 'off', 'hq'])
      })

      it('runs without a size, and teaches nothing', () => {
        values['track-list'] = []
        play()
        auto()
        watch(15, 12)
        expect(levels()).toEqual(['hq', 'fast'])
        expect(results).toEqual([])
      })

      it('does not take the first compile of a level for a stall', () => {
        play()
        auto()
        watch(13, 12)
        expect(levels()).toEqual(['hq', 'fast'])
        const still = (seconds: number): void => {
          for (let i = 0; i < seconds; i++) {
            clock += 1000
            session.checkStall()
          }
        }
        still(6)
        expect(types()).not.toContain('error')
        still(12)
        expect(types()).toContain('error')
      })
    })
  })

  it('closes once, and is quiet from then on', () => {
    play()
    session.close()
    session.close()
    session.intent({ type: 'pause', open: 1 })
    session.open(2, 'b')
    property('time-pos', 3)
    expect(log).toEqual(['close'])
    expect(reports).toEqual([])
  })
})
