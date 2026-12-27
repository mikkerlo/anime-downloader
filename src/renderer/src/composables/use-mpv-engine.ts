// The mpv engine beside Built-in in one player (#825): which file it takes, and
// opening and closing it. Everything else goes through `media`, like Built-in.

import {
  getCurrentScope,
  onScopeDispose,
  readonly,
  ref,
  watch,
  type DeepReadonly,
  type Ref
} from 'vue'
import type { RunningLevel } from '@shared/anime4k'
import type { MpvShadersOff } from '@shared/mpv-protocol'
import { MpvMedia } from '../lib/mpv-media'
import { resolveEngine } from '../lib/player-engine'
import { usePlayerEngineStore } from '../stores/player-engine'

// One count for the page, like its port: a new player's first open must not look
// like the first one of the player before it.
let opens = 0

export function useMpvEngine(deps: {
  /** The picture's size in physical pixels. */
  getSize: () => { width: number; height: number }
  /** Subtitles from outside the file, as text, or ''. */
  subtitles: Ref<string>
  /** Whether a file that ends this much too early is really over. */
  isRealEnd: (missing: number) => Promise<boolean>
  onMediaKey: (key: MpvMediaKey) => void
  onShadersOff: (why: MpvShadersOff) => void
  onShadersLevel: (level: RunningLevel, stepped: boolean) => void
}): {
  media: MpvMedia
  /** mpv owns the source now. */
  active: DeepReadonly<Ref<boolean>>
  /** Whether a source plays through mpv. `''` is a stream, and Built-in's. */
  takes: (filePath: string) => boolean
  open: (filePath: string) => void
  /** mpv has failed: Built-in plays everything from here on in this player. */
  giveUp: () => void
  /** Hands the source over to Built-in, or ends it with the player. */
  close: () => void
} {
  const chosen = usePlayerEngineStore()
  const active = ref(false)
  let gaveUp = false
  const media = new MpvMedia({
    send: (intent) => window.api.mpvSend(intent),
    nextOpen: () => ++opens,
    isRealEnd: deps.isRealEnd,
    onShadersOff: deps.onShadersOff,
    onShadersLevel: deps.onShadersLevel
  })
  const unsubscribe = [
    window.api.onMpvReport((report) => media.onReport(report)),
    window.api.onMpvLost((reason) => media.fail(reason)),
    window.api.onMpvMediaKey((key) => active.value && deps.onMediaKey(key))
  ]

  let opened = { number: 0, subtitles: '' }
  let current = 0
  // A change while the file plays. The ones an open brings are in it already.
  watch(deps.subtitles, (text) => {
    if (!active.value || opened.number !== current || opened.subtitles === text) return
    opened.subtitles = text
    media.setSubtitles(text)
  })

  function open(filePath: string): void {
    active.value = true
    const number = (current = media.open())
    // The player writes the new subtitles right after the new path, still in the
    // same task, so they are read at its end.
    void Promise.resolve()
      .then(() => {
        // Closed or replaced in the same task: main must not open it after that.
        if (!active.value || current !== number) return null
        opened = { number, subtitles: deps.subtitles.value }
        const { subtitles } = opened
        return window.api.mpvOpen({ open: number, path: filePath, subtitles, ...deps.getSize() })
      })
      .then((result) => {
        if (!result || result.ok) return
        if (result.noStart) chosen.setMpvStatus({ state: 'failed', reason: result.reason })
        media.fail(result.reason, number)
      })
      .catch((err) => media.fail(String(err), number))
  }

  function close(): void {
    if (!active.value) return
    active.value = false
    media.clear()
    void window.api.mpvClose()
  }

  if (getCurrentScope()) onScopeDispose(() => unsubscribe.forEach((off) => off()))

  return {
    media,
    active: readonly(active),
    takes: (filePath) =>
      resolveEngine({ mode: chosen.mode, status: chosen.mpvStatus, filePath, gaveUp }) === 'mpv',
    open,
    giveUp: () => void (gaveUp = true),
    close
  }
}
