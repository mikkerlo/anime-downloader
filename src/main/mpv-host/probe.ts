import type * as Addon from '../../../native/mpv/index'
import type { MpvProbeReply, MpvProbeRequest } from './protocol'

/** Loads the module and the library, and draws a few frames with them. */
export function probe(
  request: MpvProbeRequest,
  load: (file: string) => typeof Addon
): MpvProbeReply {
  try {
    const addon = load(request.files.addon)
    const { mpv, ffmpeg } = addon.versions(request.files.library)
    const { adapter, software } = addon.selfTest(request.files.library, request.adapter)
    return { type: 'probed', mpv, ffmpeg, adapter, software }
  } catch (err) {
    return { type: 'failed', reason: err instanceof Error ? err.message : String(err) }
  }
}
