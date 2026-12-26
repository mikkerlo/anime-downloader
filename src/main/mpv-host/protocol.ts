import type { MpvAdapter } from '../../../native/mpv/index'
import type { MpvShaderPreset } from '@shared/mpv-protocol'
import type { MpvFiles } from '../lib/mpv-library'

/** Main to the mpv process. */
export interface MpvProbeRequest {
  type: 'probe'
  files: MpvFiles
  adapter?: MpvAdapter
}

export interface MpvStartRequest {
  type: 'start'
  files: MpvFiles
  options: [string, string][]
  /** The files of each preset, in order. */
  shaders: Record<MpvShaderPreset, string[]>
  adapter?: MpvAdapter
  width: number
  height: number
  /** The page's process, which the textures are shared with. Its port comes along. */
  pagePid: number
}

export type MpvHostRequest =
  | MpvProbeRequest
  | MpvStartRequest
  | { type: 'open'; open: number; path: string; subtitles: string }
  /** The graphics device went away. */
  | { type: 'rebuild'; adapter?: MpvAdapter }
  | { type: 'close' }

/** The mpv process to main. */
export type MpvProbeReply =
  | { type: 'probed'; mpv: string; ffmpeg: string; adapter: string; software: boolean }
  | { type: 'failed'; reason: string }

export type MpvHostReply =
  | MpvProbeReply
  | { type: 'started' }
  | { type: 'render-failed'; reason: string }
  /** Once a second while its thread isn't stuck in mpv or the graphics driver. */
  | { type: 'alive' }
  /** Playback has started or stopped, for whatever reason. */
  | { type: 'playing'; playing: boolean }
  /** mpv has let go of its files. */
  | { type: 'closed' }
