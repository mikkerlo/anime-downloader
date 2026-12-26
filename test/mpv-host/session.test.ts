// The mpv process's session on its own (#825), with every reply and event sent by
// hand: the page has guards of its own that would hide a hole in here.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MpvEvent } from '../../native/mpv/index'
import { createMpvSession, type MpvSession } from '../../src/main/mpv-host/session'
import type { MpvReport } from '../../src/shared/mpv-protocol'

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
const types = (): string[] => reports.map((r) => r.type)

beforeEach(() => {
  log = []
  waiting = []
  reports = []
  entry = 0
  clock = 0
  delivered = dropped = skipped = 0
  playing = []
  values = {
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
    shaders: { off: [], 'mode-a': ['x;y.glsl', 'z.glsl'], 'mode-b': [], 'mode-c': [] },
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
    const modeA = (preset: string = 'mode-a'): void => {
      session.intent({ type: 'shaders', open: 1, preset: preset as 'mode-a' })
      settle()
    }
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
      modeA('../../evil')
      modeA('constructor')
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
      ]
    ])('does not take %s for slowness', (_what, disturb) => {
      play()
      modeA()
      watch(8, 24)
      disturb()
      watch(20, 24)
      expect(slow()).toBe(false)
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
