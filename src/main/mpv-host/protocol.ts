import type { MpvAdapter } from '../../../native/mpv/index'
import type { MpvFiles } from '../lib/mpv-library'

/** Main to the mpv process. */
export interface MpvProbeRequest {
  type: 'probe'
  files: MpvFiles
  adapter?: MpvAdapter
}

/** The mpv process to main. */
export type MpvProbeReply =
  | { type: 'probed'; mpv: string; ffmpeg: string; adapter: string; software: boolean }
  | { type: 'failed'; reason: string }
