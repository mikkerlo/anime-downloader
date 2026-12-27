// What the page and the mpv process say to each other over their port (#825).
//
// An open goes through main and everything else over the port, so either can
// arrive first. The page therefore numbers its opens. Every intent and report
// carries the number, and both sides ignore one that belongs to another open.

import type { RunningLevel, ShaderChoice } from './anime4k'

export type MpvShadersOff = 'too-slow' | 'failed'

/** What the page wants. Never an mpv command or option name. */
export type MpvIntent =
  | { type: 'play'; open: number }
  | { type: 'pause'; open: number }
  /** `id` counts up within one open; the `restart` that ends the seek carries it. */
  | { type: 'seek'; open: number; id: number; time: number }
  /** In mpv's scale: 0 to 100, cubic. */
  | { type: 'volume'; open: number; volume: number; muted: boolean }
  /** The text of a subtitle that isn't in the file; '' goes back to the file's own. */
  | { type: 'subtitles'; open: number; text: string }
  /** `retry`: asked for again after they were switched off. */
  | ({ type: 'shaders'; open: number; retry: boolean } & ShaderChoice)

export type MpvReport = { open: number } & (
  | { type: 'opened' }
  | { type: 'loaded'; duration: number }
  /** Playback can go on from `time`, after a load or after the seek `seek`. */
  | { type: 'restart'; seek: number; time: number; width: number; height: number }
  | { type: 'time'; time: number }
  | { type: 'duration'; duration: number }
  | { type: 'buffered'; ranges: [number, number][] }
  | { type: 'stalled'; stalled: boolean }
  /** `missing`: the seconds between the last frame and the length the file claims. */
  | { type: 'ended'; missing: number }
  /** What runs now. `stepped`: the one before was too slow. */
  | { type: 'shaders-level'; level: RunningLevel; stepped: boolean }
  /** The shaders are off now: they don't compile, or are too much for the card. */
  | { type: 'shaders-off'; why: MpvShadersOff }
  | { type: 'error'; message: string }
)

/** The picture's part of the port. The preload keeps it to itself. */
export type MpvSurfaceMessage =
  | { type: 'size'; width: number; height: number }
  | { type: 'visible'; visible: boolean }
  /** `failed`: the page got no picture out of it. */
  | { type: 'release'; ring: number; slot: number; failed?: boolean }
  /** The same for a texture that is released later, by itself. */
  | { type: 'frame-failed' }
  | { type: 'ring-passed'; ring: number }

export interface MpvFrameMessage {
  type: 'frame'
  ring: number
  slot: number
  handle: bigint
  width: number
  height: number
  seq: number
}

export type MpvPageMessage = MpvIntent | MpvSurfaceMessage
export type MpvPortMessage = MpvFrameMessage | { type: 'report'; report: MpvReport }
