// One mpv player as the page sees it (#825): files are opened one after the
// other, and mpv is moved to whatever the page wanted last.
//
// mpv merges property changes and may reorder asynchronous calls. So there is
// one request in flight at a time, and after each reply the newest wish decides
// the next one. A pause and a play within one round trip cost nothing, and two
// quick seeks can't land in the wrong order.

import type { MpvEvent, MpvPlayer } from '../../../native/mpv/index'
import type { MpvIntent, MpvReport, MpvShaderPreset, MpvShadersOff } from '@shared/mpv-protocol'
import { createShaderWatch } from './shader-watch'
import { createStallWatch } from './stall-watch'

export type SessionPlayer = Pick<
  MpvPlayer,
  'command' | 'setProperty' | 'getProperty' | 'observe' | 'close' | 'stats'
>

/** `demuxer-cache-state` changes many times a second. */
const BUFFERED_EVERY_MS = 500
const END_FILE_ERROR = 4

type Outgoing<T = MpvReport> = T extends { open: number } ? Omit<T, 'open'> : never

export interface MpvSession {
  /** `subtitles` is text from outside the file, or '' for the file's own. */
  open(open: number, path: string, subtitles?: string): void
  intent(intent: MpvIntent): void
  event(event: MpvEvent): void
  /** Once a second: ends a playback that has stopped without mpv saying so. */
  checkStall(): void
  /** mpv draws on a new graphics device. */
  rebuilt(): void
  /** The page couldn't use a frame. */
  frameFailed(): void
  /** mpv has logged an error about a shader. It draws on without it. */
  shaderError(): void
  /** Nothing is drawn for a hidden page, and that is no slowness. */
  setVisible(visible: boolean): void
  close(): void
}

export function createMpvSession(deps: {
  player: SessionPlayer
  shaders: Record<MpvShaderPreset, string[]>
  report: (report: MpvReport) => void
  onPlaying?: (playing: boolean) => void
  now?: () => number
}): MpvSession {
  const { player } = deps
  const now = deps.now ?? (() => performance.now())

  let closed = false
  let nextRequest = 1
  let inFlight: { id: number; done: (error?: string) => void } | null = null

  /** The open that is waiting for its `loadfile`. mpv keeps `pause` from one file
   *  to the next, so it is set before each. */
  let next: { open: number; path: string; paused: boolean } | null = null
  /** The open whose file mpv has started; 0 for none, and nothing is reported. */
  let open = 0
  /** mpv's own number for each file. Its events carry that one. */
  let loading: { entry: number; open: number } | null = null
  let startedEntry = -1

  let loaded = false
  let restarted = false
  let paused = true
  let wantPaused = true
  let volume: { volume: number; muted: boolean } | null = null
  let volumeStep: 0 | 1 | 2 = 2
  let wantSeek: { id: number; time: number } | null = null
  /** `accepted`: mpv has replied. `moved`: it has started the seek after that. */
  let seeking: { id: number; stage: 'sent' | 'accepted' | 'moved' } | null = null
  let lastSeek = 0
  let bufferedAt = -Infinity
  /** Subtitle text to show in place of what is shown now; null when nothing changes. */
  let wantSubtitles: string | null = null
  /** The selected track is one that was added here. */
  let subtitlesAdded = false
  /** Kept from one file to the next, as mpv keeps its list. */
  let shaders: MpvShaderPreset = 'off'
  /** What is left to send for a change of preset, one command after the other. */
  let shaderCommands: string[][] = []
  const shaderWatch = createShaderWatch(now)
  let visible = true
  const stallWatch = createStallWatch(now)
  let failedFrames = 0
  let playing = false
  /** mpv waits for data, which is no stall of its own. */
  let waiting = false

  function report(message: Outgoing): void {
    if (open !== 0) deps.report({ ...message, open } as MpvReport)
  }

  /** The property's value, or null when it has none right now. */
  function get(name: string): unknown {
    try {
      return JSON.parse(player.getProperty(name))
    } catch {
      return null
    }
  }
  const number = (name: string): number => {
    const value = get(name)
    return typeof value === 'number' ? value : 0
  }

  function request(send: (id: number) => void, done: (error?: string) => void): void {
    const id = nextRequest++
    inFlight = { id, done }
    try {
      send(id)
    } catch (err) {
      inFlight = null
      done(err instanceof Error ? err.message : String(err))
    }
  }

  const set = (name: string, value: string, done: (error?: string) => void): void =>
    request((id) => player.setProperty(name, value, id), done)

  function started(): void {
    if (!loading || loading.entry !== startedEntry) return
    open = loading.open
    loading = null
    report({ type: 'opened' })
  }

  function openNext(target: NonNullable<typeof next>): void {
    if (!target.paused) {
      set('pause', 'yes', () => {
        paused = target.paused = true
      })
    } else {
      if (next === target) next = null
      request(
        (id) => player.command(['loadfile', target.path, 'replace'], id),
        (error) => {
          // Another open came meanwhile: this one is nobody's any more.
          if (next) return
          if (error) {
            deps.report({ type: 'error', open: target.open, message: error })
            return
          }
          const list = get('playlist') as { id: number }[] | null
          loading = { entry: list?.at(-1)?.id ?? -1, open: target.open }
          started()
        }
      )
    }
  }

  function changeSubtitles(text: string): void {
    if (subtitlesAdded) {
      // Without an id it removes the selected track, which is the added one.
      subtitlesAdded = false
      request(
        (id) => player.command(['sub-remove'], id),
        () => {}
      )
      return
    }
    wantSubtitles = null
    if (!text) {
      set('sid', '1', () => {})
      return
    }
    subtitlesAdded = true
    request(
      (id) => player.command(['sub-add', `memory://${text}`, 'select'], id),
      (error) => {
        if (!error) return
        console.warn(`[mpv] the subtitles could not be added: ${error}`)
        subtitlesAdded = false
        wantSubtitles ??= ''
      }
    )
  }

  function changeShaders(preset: MpvShaderPreset): void {
    // Looked up by its own name only: the page's message names no file.
    if (!Object.hasOwn(deps.shaders, preset) || preset === shaders) return
    shaders = preset
    // `append` takes one path as it is, whatever characters are in it.
    shaderCommands = [
      ['change-list', 'glsl-shaders', 'clr', ''],
      ...deps.shaders[preset].map((file) => ['change-list', 'glsl-shaders', 'append', file])
    ]
    shaderWatch.restart()
  }

  function checkShaders(): void {
    if (shaders === 'off' || !visible || paused) return
    const { delivered } = player.stats()
    if (shaderWatch.tooSlow(delivered, number('frame-drop-count'))) shadersOff('too-slow')
  }

  function shadersOff(why: MpvShadersOff): void {
    if (shaders === 'off') return
    changeShaders('off')
    report({ type: 'shaders-off', why })
  }

  function tellPlaying(): void {
    const value = open !== 0 && restarted && !paused && !closed
    if (value === playing) return
    playing = value
    deps.onPlaying?.(playing)
  }

  /** Sends the next thing that is missing, if nothing is in flight. */
  function step(): void {
    send()
    tellPlaying()
  }

  function send(): void {
    while (!closed && !inFlight) {
      if (next) {
        openNext(next)
      } else if (volume && volumeStep < 2) {
        const first = volumeStep === 0
        volumeStep = first ? 1 : 2
        if (first) set('volume', String(volume.volume), () => {})
        else set('mute', volume.muted ? 'yes' : 'no', () => {})
      } else if (shaderCommands.length) {
        const command = shaderCommands.shift()!
        request(
          (id) => player.command(command, id),
          (error) => {
            if (error) console.warn(`[mpv] shader ${command.at(-1)}: ${error}`)
          }
        )
      } else if (loaded && wantSubtitles !== null) {
        // Ahead of the play that follows a load, so the first line isn't missed.
        changeSubtitles(wantSubtitles)
      } else if (loaded && wantSeek) {
        const seek: NonNullable<typeof seeking> = { id: wantSeek.id, stage: 'sent' }
        const time = wantSeek.time
        wantSeek = null
        seeking = seek
        request(
          (id) => player.command(['seek', String(time), 'absolute+exact'], id),
          (error) => {
            if (seeking !== seek) return
            if (error) landed()
            else seek.stage = 'accepted'
          }
        )
      } else if (loaded && wantPaused !== paused) {
        const value = wantPaused
        set('pause', value ? 'yes' : 'no', (error) => {
          if (error) wantPaused = paused
          else paused = value
          shaderWatch.restart()
          stallWatch.restart()
        })
      } else return
    }
  }

  /** Playback can go on: after the load, or where the newest seek led. */
  function landed(): void {
    shaderWatch.restart()
    stallWatch.restart()
    if (seeking) lastSeek = seeking.id
    seeking = null
    restarted = true
    report({
      type: 'restart',
      seek: lastSeek,
      time: number('time-pos'),
      width: number('dwidth'),
      height: number('dheight')
    })
  }

  function reachedEnd(): void {
    // Whatever mpv does with `pause` at the end, this is where it stands.
    paused = true
    // A seek that mpv hasn't started leads away from this end.
    if (!restarted || wantSeek || (seeking && seeking.stage !== 'moved')) return
    if (seeking) landed()
    wantPaused = true
    report({ type: 'ended', missing: Math.max(0, number('duration') - number('time-pos')) })
  }

  function property(name: string, value: unknown): void {
    if (open === 0 || !loaded) return
    if (name === 'time-pos') {
      if (typeof value !== 'number' || !restarted || seeking || wantSeek) return
      report({ type: 'time', time: value })
      checkShaders()
    } else if (name === 'duration') {
      if (typeof value === 'number') report({ type: 'duration', duration: value })
    } else if (name === 'eof-reached') {
      // Asked again: during a change of the graphics device it is true for a moment.
      if (value === true && get('eof-reached') === true) reachedEnd()
    } else if (name === 'pause') {
      if (typeof value !== 'boolean' || inFlight) return
      paused = value
      // mpv pauses at the end by itself. The end may be over before
      // `eof-reached` is delivered, but this is still true then.
      if (value && !wantPaused && get('eof-reached') === true) reachedEnd()
    } else if (name === 'paused-for-cache') {
      if (typeof value === 'boolean' && restarted) {
        report({ type: 'stalled', stalled: value })
        waiting = value
        shaderWatch.restart()
        stallWatch.restart()
      }
    } else if (name === 'demuxer-cache-state') {
      if (now() - bufferedAt < BUFFERED_EVERY_MS) return
      bufferedAt = now()
      const ranges = (value as { 'seekable-ranges'?: { start: number; end: number }[] } | null)?.[
        'seekable-ranges'
      ]
      report({ type: 'buffered', ranges: (ranges ?? []).map((r) => [r.start, r.end]) })
    }
  }

  function forgetFile(): void {
    open = 0
    loaded = restarted = waiting = false
    wantPaused = true
    wantSeek = seeking = null
    lastSeek = 0
    bufferedAt = -Infinity
  }

  for (const name of [
    'time-pos',
    'duration',
    'eof-reached',
    'pause',
    'paused-for-cache',
    'demuxer-cache-state'
  ])
    player.observe(name)

  return {
    open(number, path, subtitles = '') {
      if (closed) return
      forgetFile()
      subtitlesAdded = false
      // Also for the file's own: mpv keeps `sid` from the file before, and turns it
      // to none when that one had an added track. So it is set after each load.
      wantSubtitles = subtitles
      loading = null
      next = { open: number, path, paused: false }
      step()
    },
    intent(intent) {
      if (closed || intent.open !== open) return
      if (intent.type === 'play' || intent.type === 'pause') wantPaused = intent.type === 'pause'
      else if (intent.type === 'seek') wantSeek = { id: intent.id, time: intent.time }
      else if (intent.type === 'subtitles') wantSubtitles = intent.text
      else if (intent.type === 'shaders') changeShaders(intent.preset)
      else {
        volume = { volume: intent.volume, muted: intent.muted }
        volumeStep = 0
      }
      step()
    },
    event(event) {
      if (closed) return
      if (event.type === 'reply') {
        if (inFlight?.id !== event.id) return
        const { done } = inFlight
        inFlight = null
        done(event.error)
      } else if (event.type === 'start-file') {
        startedEntry = event.entry
        started()
      } else if (event.type === 'end-file') {
        if (event.reason === END_FILE_ERROR && event.entry === startedEntry)
          report({ type: 'error', message: event.error ?? 'mpv could not play the file' })
      } else if (event.type === 'property') {
        property(event.name, JSON.parse(event.json))
      } else if (open !== 0) {
        if (event.type === 'file-loaded') {
          loaded = true
          report({ type: 'loaded', duration: number('duration') })
        } else if (event.type === 'seek') {
          if (seeking?.stage === 'accepted') seeking.stage = 'moved'
        } else if (event.type === 'playback-restart') {
          // The first one after the newest seek ends it. One from before that
          // is still about the old position.
          if (loaded && !wantSeek && (!seeking || seeking.stage === 'moved')) landed()
        } else if (event.type === 'overflow') {
          // Events were lost, and the end of the seek may be among them.
          if (seeking && seeking.stage !== 'sent') landed()
        }
      }
      step()
    },
    checkStall() {
      if (!playing || waiting || seeking || wantSeek || wantPaused) return stallWatch.restart()
      const { delivered, skipped } = player.stats()
      const what = stallWatch.check({
        time: number('time-pos'),
        shown: delivered - failedFrames,
        lost: skipped + failedFrames
      })
      // Nothing is drawn for a hidden page.
      if (!what || (what === 'picture' && !visible)) return
      stallWatch.restart()
      const message =
        what === 'clock' ? 'mpv stopped playing' : "mpv's picture no longer reaches the window"
      report({ type: 'error', message })
    },
    rebuilt() {
      if (closed || !loaded || get('vid') !== false) return
      const tracks = get('track-list')
      // Sound without a picture: no frame is due, so no frame is lost either.
      if (Array.isArray(tracks) && tracks.some((t) => t?.type === 'video' && !t.albumart))
        report({ type: 'error', message: "mpv's picture did not come back" })
    },
    frameFailed() {
      failedFrames++
    },
    shaderError() {
      if (closed) return
      shadersOff('failed')
      step()
    },
    setVisible(value) {
      visible = value
      shaderWatch.restart()
      stallWatch.restart()
    },
    close() {
      if (closed) return
      closed = true
      tellPlaying()
      player.close()
    }
  }
}
