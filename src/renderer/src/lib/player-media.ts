// The seam between the player and whatever plays the file (#823).
//
// `PlayerMedia` is the part of `HTMLVideoElement` the shared player code uses,
// with the element's own names, types and meaning. The built-in player passes
// its `<video>` as is: no wrapper, no extra call. Another engine implements
// this interface and has to reproduce the timing below, because the resume
// logic, the Watch Together client and the episode navigation all depend on it.

/** Every event the shared player code listens for, and at the end the two only
 *  the contract test does. */
export type PlayerMediaEvent =
  | 'play'
  | 'pause'
  | 'playing'
  | 'waiting'
  | 'stalled'
  | 'ended'
  | 'error'
  | 'seeking'
  | 'seeked'
  | 'timeupdate'
  | 'durationchange'
  | 'progress'
  | 'loadstart'
  | 'loadedmetadata'
  | 'loadeddata'
  | 'canplay'
  | 'emptied'
  | 'canplaythrough'

/** `TimeRanges` by shape: another engine can't construct one. */
export interface PlayerMediaRanges {
  readonly length: number
  start(index: number): number
  end(index: number): number
}

/** `MediaError` by shape, for the same reason. */
export interface PlayerMediaError {
  readonly code: number
  readonly message: string
}

/**
 * What the player plays through.
 *
 * ## The timing contract
 *
 * Checked against Chromium's `HTMLMediaElement`. Events are always queued, never
 * dispatched from inside the call that causes them, and `event.currentTarget` is
 * the media itself. `test/helpers/player-media-contract.ts` tests these rules on
 * any implementation.
 *
 * **Source change.** Synchronously: `readyState` 0, `currentTime` 0, `seeking`
 * false, `paused` true **without a `pause` event**, `duration` NaN without a
 * `durationchange`, `error` null. Then `emptied`, `timeupdate` if the position
 * wasn't 0, and `loadstart`. **Events still queued from before are dropped**: a
 * `pause()` and a source change in one task never deliver that `pause`. No event
 * carries the old file's clock after `loadstart`: that event moves the
 * watch-progress key (#371).
 *
 * **Autoplay.** A source change arms it. At HAVE_ENOUGH_DATA the media starts by
 * itself and fires `play`, then `playing`. **`pause()` on an already paused
 * media disarms it and fires nothing**; the #348 and #498 guards rely on that.
 *
 * **`play()`.** From paused: `play`, then `waiting` if `readyState` is 2 or
 * less, otherwise `playing`. Already playing: no event. At the end of the file it
 * seeks to 0 first. **The promise** resolves at `readyState` 3 or more; below
 * that it waits for data, also when already playing. It rejects if playback
 * can't start, or if a pause or a source change interrupts that wait; callers
 * retract their registered operation on that. Called at 3 or more and followed
 * by a source change in the same task, it resolves, although its `play` event is
 * dropped.
 *
 * **`pause()`.** From playing: `timeupdate`, then `pause`.
 *
 * **Writing `currentTime`.** It reads back at once, clamped to `[0, duration]`.
 * `seeking` follows, and on completion `timeupdate`, then `seeked`. Two quick
 * writes give two `seeking` and one `seeked`. A write to the current position
 * still seeks. After `seeked`, no position from before the seek is ever read.
 *
 * **Writing `currentTime` at `readyState` 0.** The value is kept as the start
 * position and reads back at once. Above 0, it is sought once metadata loads,
 * **with** `seeking`, `timeupdate` and `seeked`. For 0, nothing fires.
 *
 * **Loading order.** `durationchange`, `loadedmetadata`, `loadeddata`,
 * `canplay`, then `play` if autoplay starts it, `playing` if not paused, and
 * `canplaythrough`.
 *
 * **End of file.** `timeupdate`, `pause` if playing, then `ended`. During that
 * `pause`, `ended` is already true and `currentTime` is already at the end.
 *
 * **`waiting`** fires only while not paused.
 *
 * ## Changing engine
 *
 * `PlayerView` reads the active media through one getter, `media()`. Its
 * identity may change only at a source change, synchronously where the `src`
 * rebind happens, before the `nextTick` that seeks, plays and adds
 * once-listeners. The shared listeners are one table, bound to the active media
 * and unbound from the old one, so an inactive engine never reaches them. When
 * the episode and the translation stay the same, no watcher sees the change, so
 * whoever makes it calls `bumpPlaybackSourceGeneration()` itself, as
 * `selectQuality` does.
 */
export interface PlayerMedia {
  currentTime: number
  readonly duration: number
  readonly paused: boolean
  readonly ended: boolean
  readonly seeking: boolean
  readonly readyState: number
  readonly networkState: number
  readonly buffered: PlayerMediaRanges
  readonly error: PlayerMediaError | null
  volume: number
  muted: boolean
  readonly videoWidth: number
  readonly videoHeight: number
  play(): Promise<void>
  pause(): void
  addEventListener(
    type: PlayerMediaEvent,
    listener: (event: Event) => void,
    options?: { once?: boolean }
  ): void
  removeEventListener(type: PlayerMediaEvent, listener: (event: Event) => void): void
}

/** What the Watch Together client reads and drives. */
export type SyncplayMedia = Pick<
  PlayerMedia,
  'paused' | 'currentTime' | 'play' | 'pause' | 'readyState' | 'duration'
>
