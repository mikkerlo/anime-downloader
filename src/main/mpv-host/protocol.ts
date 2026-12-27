import type { MpvAdapter } from '../../../native/mpv/index'
import type { RunningLevel, ShaderLevel } from '@shared/anime4k'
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
  /** The files of each list, by `shaderListName`. */
  shaders: Record<string, string[]>
  /** Where `auto` starts on this adapter, by the session's key. */
  shaderStarts: Record<string, ShaderLevel>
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
  | { type: 'rebuild'; adapter?: MpvAdapter; shaderStarts: Record<string, ShaderLevel> }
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
  /** `auto` measured a level: `next` is where it went, null when that kept up. */
  | { type: 'shader-result'; key: string; level: RunningLevel; next: ShaderLevel | null }
  /** mpv has let go of its files. */
  | { type: 'closed' }
