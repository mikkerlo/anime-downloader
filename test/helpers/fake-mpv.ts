// A model of mpv for the player's tests (#825): the native module's interface,
// with the habits of the real one that the player has to live with.
//
// - `pause` and `sid` stay as they are from one file to the next, and an added
//   subtitle track leaves `sid` at none when its file is unloaded.
// - A file starts by itself unless paused, and stops a frame short of its end.
// - A command's reply says it was accepted. The seek itself comes later, and a
//   restart for the position before it can still arrive in between.
// - Property changes are merged: a value that is back where it was isn't reported.
//
// Runs on `setTimeout`, so on Vitest's fake timers.

import type { MpvEvent, MpvPlayer } from '../../native/mpv/index'

export interface FakeMpvOptions {
  /** Seconds of each file, by path. A path that isn't here can't be opened. */
  files: Record<string, number>
  onEvent: (event: MpvEvent) => void
  replyMs?: number
  loadMs?: number
  seekMs?: number
  /** Sends a restart for the old position between a seek's reply and the seek. */
  strayRestarts?: boolean
}

const FRAME_S = 1 / 24
const TICK_MS = 40

type Player = Pick<
  MpvPlayer,
  'command' | 'setProperty' | 'getProperty' | 'observe' | 'close' | 'stats'
>

export class FakeMpv implements Player {
  readonly log: string[] = []
  closed = false
  paused = true
  private file: { path: string; duration: number; ready: boolean } | null = null
  private position = 0
  private entry = 0
  private seekTo: number | null = null
  private seekTimer: ReturnType<typeof setTimeout> | undefined
  private loadTimer: ReturnType<typeof setTimeout> | undefined
  private readonly observed = new Map<string, string>()
  private readonly values = new Map<string, string>()
  private readonly clock: ReturnType<typeof setInterval>
  stalled = false
  /** What the file says, and what a second of it really has. */
  containerFps = 24
  fps = 24
  /** The picture's size in the file. */
  size = { width: 1920, height: 1080 }
  /** Frames drawn a second while playing. mpv drops the rest. */
  drawnFps = Infinity
  /** The clock stands still without a word. */
  frozen = false
  /** Frames without a texture: the page gives none back. */
  skippedFps = 0
  private skipped = 0
  /** Seconds of a file that are missing at its end. */
  cutOff = 0
  private drawn = 0
  private dropped = 0

  constructor(private readonly options: FakeMpvOptions) {
    this.clock = setInterval(() => this.tick(), TICK_MS)
  }

  private emit(event: MpvEvent): void {
    if (!this.closed) this.options.onEvent(event)
  }

  private reply(id: number | undefined, error?: string): void {
    if (id !== undefined)
      setTimeout(
        () => this.emit({ type: 'reply', id, ...(error ? { error } : {}) }),
        this.options.replyMs ?? 5
      )
  }

  get atEnd(): boolean {
    return !!this.file?.ready && this.position >= this.last - 1e-6
  }

  /** Where the last frame is. */
  private get last(): number {
    return this.file!.duration - this.cutOff - FRAME_S
  }

  private value(name: string): unknown {
    const ready = this.file?.ready
    if (name === 'playlist') return this.file ? [{ filename: this.file.path, id: this.entry }] : []
    if (name === 'time-pos') return ready ? this.position : null
    if (name === 'duration') return ready ? this.file!.duration : null
    if (name === 'pause') return this.paused
    if (name === 'eof-reached') return ready ? this.atEnd && this.seekTo === null : null
    if (name === 'paused-for-cache') return ready ? this.stalled : null
    if (name === 'container-fps') return ready ? this.containerFps : null
    if (name === 'frame-drop-count') return ready ? Math.floor(this.dropped) : null
    if (name === 'dwidth') return ready ? this.size.width : null
    if (name === 'dheight') return ready ? this.size.height : null
    if (name === 'track-list') return ready ? [this.videoTrack()] : []
    if (name === 'demuxer-cache-state')
      return ready ? { 'seekable-ranges': [{ start: 0, end: this.file!.duration }] } : null
    const set = this.values.get(name)
    return set ?? null
  }

  private videoTrack(): Record<string, unknown> {
    const { width, height } = this.size
    const size = { 'demux-w': width, 'demux-h': height, 'demux-fps': this.containerFps }
    return { type: 'video', selected: true, albumart: false, ...size }
  }

  private publish(): void {
    for (const [name, last] of this.observed) {
      const json = JSON.stringify(this.value(name))
      if (json === last) continue
      this.observed.set(name, json)
      this.emit({ type: 'property', name, json })
    }
  }

  private tick(): void {
    if (this.closed) return
    if (this.file?.ready && !this.paused && !this.stalled && !this.frozen && this.seekTo === null) {
      this.skipped += (TICK_MS / 1000) * this.skippedFps
      this.position = Math.min(this.position + TICK_MS / 1000, this.last)
      const drawnFps = Math.min(this.drawnFps, this.fps)
      this.drawn += (TICK_MS / 1000) * drawnFps
      this.dropped += (TICK_MS / 1000) * (this.fps - drawnFps)
      if (this.atEnd) this.paused = true
    }
    this.publish()
  }

  command(args: string[], id?: number): void {
    this.log.push(args.join(' '))
    if (args[0] === 'loadfile') this.load(args[1])
    else if (args[0] === 'seek') {
      if (!this.file?.ready) return this.reply(id, 'error running command')
      this.seek(Number(args[1]))
    } else if (args[0] === 'sub-add') this.values.set('sid', 'added')
    this.reply(id)
  }

  private load(path: string): void {
    clearTimeout(this.seekTimer)
    clearTimeout(this.loadTimer)
    const entry = ++this.entry
    const duration = this.options.files[path]
    this.file = { path, duration, ready: false }
    this.position = 0
    this.seekTo = null
    this.stalled = false
    if (this.values.get('sid') === 'added') this.values.set('sid', 'no')
    const ms = this.options.loadMs ?? 30
    this.loadTimer = setTimeout(() => {
      this.emit({ type: 'start-file', entry })
      this.loadTimer = setTimeout(() => {
        if (duration === undefined) {
          this.emit({ type: 'end-file', entry, reason: 4, error: 'loading failed' })
          return
        }
        this.file!.ready = true
        this.emit({ type: 'file-loaded' })
        this.publish()
        this.loadTimer = setTimeout(() => {
          if (this.seekTo === null) this.emit({ type: 'playback-restart' })
        }, ms)
      }, ms)
    }, ms)
  }

  private seek(time: number): void {
    this.seekTo = time
    clearTimeout(this.seekTimer)
    const ms = this.options.seekMs ?? 40
    // The reply is queued before the seek starts, so it always arrives first.
    const reply = this.options.replyMs ?? 5
    if (this.options.strayRestarts)
      setTimeout(() => this.emit({ type: 'playback-restart' }), reply + 1)
    this.seekTimer = setTimeout(
      () => {
        this.emit({ type: 'seek' })
        this.seekTimer = setTimeout(() => {
          this.position = Math.min(time, this.last)
          this.seekTo = null
          if (this.atEnd) this.paused = true
          this.publish()
          this.emit({ type: 'playback-restart' })
        }, ms / 2)
      },
      reply + ms / 2
    )
  }

  setProperty(name: string, value: string, id?: number): void {
    this.log.push(`${name}=${value}`)
    if (name === 'pause') this.paused = value === 'yes'
    this.values.set(name, value)
    this.reply(id)
  }

  getProperty(name: string): string {
    return JSON.stringify(this.value(name))
  }

  stats(): { delivered: number; skipped: number; remoteHandles: number } {
    return {
      delivered: Math.round(this.drawn),
      skipped: Math.round(this.skipped),
      remoteHandles: 0
    }
  }

  observe(name: string): void {
    this.observed.set(name, 'unset')
  }

  close(): void {
    this.closed = true
    clearInterval(this.clock)
    clearTimeout(this.seekTimer)
    clearTimeout(this.loadTimer)
  }
}
