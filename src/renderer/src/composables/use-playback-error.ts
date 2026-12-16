// The player's playback-error overlay (#788): a `<video>` `error` on a local
// file, `.mkv` (MSE) and `anime-video://` alike, ends in an overlay instead of
// a frozen frame.
//
// - A file on an attached Shared Library goes to `useDriveDisconnect` first, as
//   before (#582). Its overlay is the one shown when the library goes away.
// - Otherwise (a library that stayed available, or a file not on an attached
//   drive) main checks the file: gone gives `gone`, still there gives `decode`.
//
// Every overlay saves the position, pauses, then tears down the MSE source, in
// that order: the teardown revokes the source and the element's clock goes
// with it. On MSE the teardown also stops main's ffmpeg, which is left paused
// at its high watermark once the element stops acking.
//
// The check can wait up to one poll interval and then on main, so the guards
// are asked again after every await: a source swap started meanwhile, an
// overlay already up, or an unmounted player means the error is stale, and
// nothing is saved, torn down or shown. Retry reopens through
// `player:find-local-file`; nothing retries by itself.

import { ref, type Ref } from 'vue'
import type { useDriveDisconnect } from './use-drive-disconnect'

export type PlaybackErrorKind = 'gone' | 'decode'

export const PLAYBACK_GONE_TEXT =
  'Playback stopped: the file is no longer available (drive disconnected?)'
// "read or decoded": a file on an external drive that isn't an attached
// library can still `stat` from cache after an unplug, so `decode` can't rule
// the drive out.
export const PLAYBACK_DECODE_TEXT = "Playback stopped: this file couldn't be read or decoded."
export const PLAYBACK_RETRY_FAILED_TEXT = "The file still can't be opened."

/** `MediaError.MEDIA_ERR_ABORTED`: the fetch was aborted, as a source swap does. */
const MEDIA_ERR_ABORTED = 1

export function usePlaybackError(deps: {
  /** The playing local file, or '' for a CDN stream. */
  getFilePath: () => string
  /** A growing `.part` (#63): its errors belong to the download. */
  isPartial: () => boolean
  /** A translation switch, episode navigation or MSE open in flight. */
  isSourceSwapInFlight: () => boolean
  /** Another overlay or prompt that owns the screen (the MKV error, the HEVC prompt). */
  isOverlayUp: () => boolean
  isUnmounted: () => boolean
  /** Changes whenever the source does; read again after each await. */
  getSourceToken: () => string
  driveDisconnect: Pick<ReturnType<typeof useDriveDisconnect>, 'disconnected' | 'onVideoError'>
  checkFile: (filePath: string) => Promise<PlayerFileCheck>
  savePosition: () => void
  pause: () => void
  teardownMse: () => void
  /** Re-resolves and reopens the episode; true when it plays again. */
  reopen: () => Promise<boolean>
}): {
  kind: Ref<PlaybackErrorKind | null>
  retrying: Ref<boolean>
  retryError: Ref<string>
  onElementError: (err: { code: number } | null) => Promise<void>
  retry: () => Promise<void>
} {
  const kind = ref<PlaybackErrorKind | null>(null)
  const retrying = ref(false)
  const retryError = ref('')
  // The source a check is running for. A second error on that same source is
  // the same failure; a successor's error, arriving while a predecessor's
  // check still waits, starts its own.
  let checkingToken: string | null = null

  function overlayUp(): boolean {
    return !!kind.value || deps.driveDisconnect.disconnected.value || deps.isOverlayUp()
  }

  async function onElementError(err: { code: number } | null): Promise<void> {
    const filePath = deps.getFilePath()
    if (!filePath || !err || err.code === MEDIA_ERR_ABORTED || deps.isPartial()) return
    if (overlayUp() || deps.isSourceSwapInFlight() || deps.isUnmounted()) return
    const token = deps.getSourceToken()
    if (checkingToken === token) return
    const stale = (): boolean =>
      deps.isUnmounted() || deps.isSourceSwapInFlight() || deps.getSourceToken() !== token
    checkingToken = token
    try {
      const drive = await deps.driveDisconnect.onVideoError(stale)
      if (drive === 'overlay') {
        // #582's overlay is up and saved the position; stop the source behind it.
        if (!stale()) deps.teardownMse()
        return
      }
      if (stale() || overlayUp()) return
      let check: PlayerFileCheck
      try {
        check = await deps.checkFile(filePath)
      } catch {
        check = { exists: true }
      }
      if (stale() || overlayUp()) return
      deps.savePosition()
      deps.pause()
      deps.teardownMse()
      retryError.value = ''
      kind.value = check.exists ? 'decode' : 'gone'
    } finally {
      if (checkingToken === token) checkingToken = null
    }
  }

  async function retry(): Promise<void> {
    if (!kind.value || retrying.value) return
    retrying.value = true
    retryError.value = ''
    try {
      if (await deps.reopen()) kind.value = null
      else retryError.value = PLAYBACK_RETRY_FAILED_TEXT
    } catch {
      retryError.value = PLAYBACK_RETRY_FAILED_TEXT
    } finally {
      retrying.value = false
    }
  }

  return { kind, retrying, retryError, onElementError, retry }
}
