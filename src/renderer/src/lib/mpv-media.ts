// What plays through mpv, with the names and the timing of `PlayerMedia` (#825).
// The contract is that interface's doc comment; the shared player code, Watch
// Together and the resume logic can't tell this from a `<video>`.
//
// The page is ahead of mpv: `play()`, `pause()` and a seek take effect here at
// once and are sent as intents. What comes back changes only what mpv decides:
// the clock, the end of the file, a stall, an error.

import type { RunningLevel, ShaderChoice } from '@shared/anime4k'
import type { MpvIntent, MpvReport, MpvShadersOff } from '@shared/mpv-protocol'
import type { PlayerMedia, PlayerMediaError, PlayerMediaEvent } from './player-media'

const HAVE_NOTHING = 0
const HAVE_METADATA = 1
const HAVE_CURRENT_DATA = 2
const HAVE_FUTURE_DATA = 3
const HAVE_ENOUGH_DATA = 4

const NETWORK_EMPTY = 0
const NETWORK_IDLE = 1
const NETWORK_LOADING = 2
const NETWORK_NO_SOURCE = 3

const MEDIA_ERR_DECODE = 3
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4

/** As often as a `<video>` fires it. */
const TIMEUPDATE_MS = 250
/** How far past a seek's target a clock can be and still belong to it. */
const AFTER_SEEK_S = 1.5
const BEFORE_SEEK_S = 0.05
/** A file that ends this much before the length it claims has perhaps been cut off. */
const EARLY_END_S = 10
/** A clock that disagrees this often in a row is right after all. */
const DISAGREEING_REPORTS = 10

/**
 * mpv's volume is cubic (`gain = (volume / 100) ** 3`) and the element's is
 * linear. Unconverted, 0.5 would be 12 dB quieter than in Built-in.
 */
export const toMpvVolume = (volume: number): number => 100 * Math.cbrt(volume)

/** Runs tasks in order, each in a task of its own, also in a hidden window,
 *  where timers are slowed to one a second. */
function createTaskQueue(): (task: () => void) => void {
  const { port1, port2 } = new MessageChannel()
  const tasks: (() => void)[] = []
  port1.onmessage = () => tasks.shift()?.()
  return (task) => {
    tasks.push(task)
    port2.postMessage(null)
  }
}

interface Waiter {
  resolve: () => void
  reject: (err: Error) => void
}

export class MpvMedia extends EventTarget implements PlayerMedia {
  private readonly send: (intent: MpvIntent) => void
  private readonly queueTask: (task: () => void) => void
  private readonly now: () => number
  private readonly nextOpen: () => number
  private readonly isRealEnd: (missing: number) => Promise<boolean>
  private readonly onShadersOff: (why: MpvShadersOff) => void
  private readonly onShadersLevel: (level: RunningLevel, stepped: boolean) => void

  private open_ = 0
  /** mpv has reported this open. Until then nothing may be sent for it. */
  private live = false
  private readyState_ = HAVE_NOTHING
  private networkState_ = NETWORK_EMPTY
  private paused_ = true
  private autoplay = false
  private ended_ = false
  private time = 0
  private duration_ = NaN
  private seeking_ = false
  private seekId = 0
  /** Where the last seek led, until a clock report agrees with it. */
  private landedAt: number | null = null
  private disagreeing = 0
  private error_: PlayerMediaError | null = null
  private volume_ = 1
  private muted_ = false
  private shaders: ShaderChoice = { preset: 'off', quality: 'auto', upscaleTo: 'screen' }
  /** Subtitle text that came before mpv reported this open. */
  private lateSubtitles: string | null = null
  private width = 0
  private height = 0
  private ranges: [number, number][] = []
  private waiters: Waiter[] = []
  private lastTimeUpdate = -Infinity
  /** Counts source changes: an event queued before one is dropped. */
  private source = 0

  constructor(deps: {
    send: (intent: MpvIntent) => void
    queueTask?: (task: () => void) => void
    now?: () => number
    /** Numbers the opens. Everything that shares a port has to share it. */
    nextOpen?: () => number
    /** Asked when a file ends more than a few seconds early. False makes it an error. */
    isRealEnd?: (missing: number) => Promise<boolean>
    /** mpv has switched the shaders off by itself. */
    onShadersOff?: (why: MpvShadersOff) => void
    /** What runs now. `stepped`: the level before was too slow. */
    onShadersLevel?: (level: RunningLevel, stepped: boolean) => void
  }) {
    super()
    this.send = deps.send
    this.queueTask = deps.queueTask ?? createTaskQueue()
    this.now = deps.now ?? (() => performance.now())
    this.nextOpen = deps.nextOpen ?? (() => this.open_ + 1)
    this.isRealEnd = deps.isRealEnd ?? (async () => true)
    this.onShadersOff = deps.onShadersOff ?? (() => {})
    this.onShadersLevel = deps.onShadersLevel ?? (() => {})
  }

  /** A source change, like a new `src`. Returns the number of this open. */
  open(): number {
    this.reset()
    this.autoplay = true
    this.networkState_ = NETWORK_LOADING
    this.fire('loadstart')
    return (this.open_ = this.nextOpen())
  }

  /** No source any more, like `removeAttribute('src')` and `load()`. */
  clear(): void {
    this.reset()
    this.networkState_ = NETWORK_EMPTY
    // No report of the old open may be taken for the current one.
    this.open_ = this.nextOpen()
  }

  private reset(): void {
    // The old file goes quiet at once, even when main is slow to open the next.
    if (this.live) this.send({ type: 'pause', open: this.open_ })
    this.rejectWaiters('interrupted by a source change')
    const moved = this.time !== 0
    const hadSource = this.networkState_ !== NETWORK_EMPTY
    this.source++
    this.live = false
    this.lateSubtitles = null
    this.readyState_ = HAVE_NOTHING
    this.paused_ = true
    this.autoplay = false
    this.ended_ = false
    this.time = 0
    this.duration_ = NaN
    this.seeking_ = false
    this.seekId = 0
    this.landedAt = null
    this.error_ = null
    this.width = this.height = 0
    this.ranges = []
    this.lastTimeUpdate = -Infinity
    if (hadSource) this.fire('emptied')
    if (moved) this.fire('timeupdate')
  }

  /** The open could not be started, or its mpv process is gone. */
  fail(message: string, open = this.open_): void {
    if (open !== this.open_ || this.networkState_ === NETWORK_EMPTY || this.error_) return
    this.live = false
    this.error_ = {
      code: this.readyState_ === HAVE_NOTHING ? MEDIA_ERR_SRC_NOT_SUPPORTED : MEDIA_ERR_DECODE,
      message
    }
    this.networkState_ = this.readyState_ === HAVE_NOTHING ? NETWORK_NO_SOURCE : NETWORK_IDLE
    this.rejectWaiters(message)
    this.fire('error')
  }

  onReport(report: MpvReport): void {
    if (report.open !== this.open_ || this.error_) return
    switch (report.type) {
      case 'opened':
        this.live = true
        this.sendVolume()
        this.sendShaders()
        if (this.lateSubtitles !== null) this.setSubtitles(this.lateSubtitles)
        break
      case 'loaded':
        this.onLoaded(report.duration)
        break
      case 'restart':
        this.onRestart(report)
        break
      case 'time':
        this.onTime(report.time)
        break
      case 'duration':
        if (this.readyState_ >= HAVE_METADATA && report.duration !== this.duration_) {
          this.duration_ = report.duration
          this.fire('durationchange')
        }
        break
      case 'buffered':
        this.ranges = report.ranges
        this.fire('progress')
        break
      case 'stalled':
        this.onStalled(report.stalled)
        break
      case 'shaders-off':
        this.onShadersOff(report.why)
        break
      case 'shaders-level':
        this.onShadersLevel(report.level, report.stepped)
        break
      case 'ended':
        void this.onEnded(report.missing)
        break
      case 'error':
        this.fail(report.message)
    }
  }

  private onLoaded(duration: number): void {
    this.readyState_ = HAVE_METADATA
    this.duration_ = duration
    this.fire('durationchange')
    this.fire('loadedmetadata')
    // A position written before there was a file to seek in.
    if (this.time > 0) this.seek(this.time)
  }

  private onRestart(at: { seek: number; time: number; width: number; height: number }): void {
    // The end of an older seek, or of the load when a seek has followed it.
    if (at.seek !== this.seekId) return
    this.width = at.width
    this.height = at.height
    if (this.seeking_) {
      this.seeking_ = false
      this.landedAt = this.time
      this.disagreeing = 0
      this.fire('timeupdate')
      this.fire('seeked')
    }
    if (this.readyState_ >= HAVE_CURRENT_DATA) return
    this.readyState_ = HAVE_ENOUGH_DATA
    this.networkState_ = NETWORK_IDLE
    this.fire('loadeddata')
    this.fire('canplay')
    if (this.paused_ && this.autoplay) {
      this.paused_ = false
      this.fire('play')
    }
    if (!this.paused_) {
      this.fire('playing')
      this.send({ type: 'play', open: this.open_ })
    }
    this.fire('canplaythrough')
    this.resolveWaiters()
  }

  private onTime(time: number): void {
    if (this.seeking_ || this.ended_ || this.readyState_ < HAVE_CURRENT_DATA) return
    if (this.landedAt !== null) {
      const from = this.landedAt
      const agrees = time >= from - BEFORE_SEEK_S && time <= from + AFTER_SEEK_S
      if (!agrees && ++this.disagreeing < DISAGREEING_REPORTS) return
      this.landedAt = null
    }
    if (time === this.time) return
    this.time = time
    if (this.now() - this.lastTimeUpdate >= TIMEUPDATE_MS) this.fire('timeupdate')
  }

  private onStalled(stalled: boolean): void {
    if (this.readyState_ < HAVE_CURRENT_DATA) return
    if (stalled === this.readyState_ < HAVE_FUTURE_DATA) return
    this.readyState_ = stalled ? HAVE_CURRENT_DATA : HAVE_ENOUGH_DATA
    if (stalled) {
      if (!this.paused_) this.fire('waiting')
      return
    }
    this.fire('canplay')
    if (!this.paused_) this.fire('playing')
    this.resolveWaiters()
  }

  private async onEnded(missing: number): Promise<void> {
    if (this.ended_ || this.seeking_) return
    if (missing > EARLY_END_S) {
      // Reads the position where it really stopped until this is answered.
      const { source, seekId } = this
      const real = await this.isRealEnd(missing).catch(() => false)
      if (source !== this.source || seekId !== this.seekId || this.error_ || this.ended_) return
      if (!real) return this.fail(`the file ends ${Math.round(missing)} s early`)
    }
    this.time = this.duration_
    this.landedAt = null
    this.ended_ = true
    this.fire('timeupdate')
    if (!this.paused_) {
      this.paused_ = true
      this.fire('pause')
    }
    this.fire('ended')
  }

  private seek(time: number): void {
    this.time = time
    this.seeking_ = true
    this.ended_ = false
    this.landedAt = null
    this.fire('seeking')
    this.send({ type: 'seek', open: this.open_, id: ++this.seekId, time })
  }

  play(): Promise<void> {
    if (this.error_) return Promise.reject(domError('NotSupportedError', this.error_.message))
    this.autoplay = false
    if (this.ended_) this.seek(0)
    if (this.paused_) {
      this.paused_ = false
      this.fire('play')
      this.fire(this.readyState_ < HAVE_FUTURE_DATA ? 'waiting' : 'playing')
      // Before the first frame, `onRestart` starts it.
      if (this.readyState_ >= HAVE_CURRENT_DATA) this.send({ type: 'play', open: this.open_ })
    }
    if (this.readyState_ >= HAVE_FUTURE_DATA) return Promise.resolve()
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }

  pause(): void {
    this.autoplay = false
    if (this.paused_) return
    this.paused_ = true
    this.fire('timeupdate')
    this.fire('pause')
    this.rejectWaiters('interrupted by a pause')
    if (this.readyState_ >= HAVE_CURRENT_DATA) this.send({ type: 'pause', open: this.open_ })
  }

  /** Replaces the subtitles of the open file. '' shows the file's own. */
  setSubtitles(text: string): void {
    if (this.live) this.send({ type: 'subtitles', open: this.open_, text })
    else this.lateSubtitles = text
  }

  /** Anime4K's shaders. Kept from one file to the next, like the volume.
   *  `retry`: the user asks again after mpv has switched them off. */
  setShaders(choice: ShaderChoice, retry = false): void {
    this.shaders = choice
    this.sendShaders(retry)
  }

  private sendShaders(retry = false): void {
    if (this.live) this.send({ type: 'shaders', open: this.open_, retry, ...this.shaders })
  }

  private rejectWaiters(why: string): void {
    for (const { reject } of this.waiters.splice(0)) reject(domError('AbortError', why))
  }

  private resolveWaiters(): void {
    for (const { resolve } of this.waiters.splice(0)) resolve()
  }

  private sendVolume(): void {
    if (!this.live) return
    const volume = toMpvVolume(this.volume_)
    this.send({ type: 'volume', open: this.open_, volume, muted: this.muted_ })
  }

  private fire(type: PlayerMediaEvent): void {
    if (type === 'timeupdate') this.lastTimeUpdate = this.now()
    const { source } = this
    this.queueTask(() => {
      if (source !== this.source) return
      // Another seek has begun since. Its own `seeked` follows, and this one would
      // be taken for it: Watch Together would announce that seek twice.
      if (type === 'seeked' && this.seeking_) return
      this.dispatchEvent(new Event(type))
    })
  }

  get currentTime(): number {
    return this.time
  }

  set currentTime(value: number) {
    if (!Number.isFinite(value)) throw new TypeError('currentTime is not a finite number')
    const wanted = Math.max(0, value)
    if (this.readyState_ === HAVE_NOTHING) this.time = wanted
    else this.seek(Math.min(wanted, this.duration_))
  }

  get volume(): number {
    return this.volume_
  }

  set volume(value: number) {
    if (!(value >= 0 && value <= 1)) throw new RangeError('volume is outside 0 to 1')
    this.volume_ = value
    this.sendVolume()
  }

  get muted(): boolean {
    return this.muted_
  }

  set muted(value: boolean) {
    this.muted_ = value
    this.sendVolume()
  }

  get buffered(): PlayerMedia['buffered'] {
    const { ranges } = this
    return { length: ranges.length, start: (i) => ranges[i][0], end: (i) => ranges[i][1] }
  }

  get duration(): number {
    return this.duration_
  }
  get paused(): boolean {
    return this.paused_
  }
  get ended(): boolean {
    return this.ended_
  }
  get seeking(): boolean {
    return this.seeking_
  }
  get readyState(): number {
    return this.readyState_
  }
  get networkState(): number {
    return this.networkState_
  }
  get error(): PlayerMediaError | null {
    return this.error_
  }
  get videoWidth(): number {
    return this.width
  }
  get videoHeight(): number {
    return this.height
  }
}

const domError = (name: string, message: string): Error => new DOMException(message, name)
