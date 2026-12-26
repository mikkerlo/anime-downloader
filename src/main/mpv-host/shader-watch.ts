// Whether the graphics card keeps up with the shaders (#829): the frames mpv
// dropped against those it drew, over ten seconds of undisturbed playback. Not
// against the file's frame rate: that is one number, often wrong, and a file
// with a variable one plays slower than it says for minutes.

/** The first frames compile the shaders. */
const SETTLE_MS = 3000
const WINDOW_MS = 10_000
const MAX_DROPPED = 0.05

export interface ShaderWatch {
  /** Something else changed the pace: a seek, a pause, a hidden window. */
  restart(): void
  /** Called while playing. True when the last ten seconds lost too many frames. */
  tooSlow(drawn: number, dropped: number): boolean
}

export function createShaderWatch(now: () => number): ShaderWatch {
  let settled = now() + SETTLE_MS
  let start: { at: number; drawn: number; dropped: number } | null = null
  return {
    restart() {
      settled = now() + SETTLE_MS
      start = null
    },
    tooSlow(drawn, dropped) {
      const at = now()
      if (at < settled) return false
      start ??= { at, drawn, dropped }
      if (at - start.at < WINDOW_MS) return false
      const lost = dropped - start.dropped
      const due = lost + drawn - start.drawn
      start = { at, drawn, dropped }
      return lost > due * MAX_DROPPED
    }
  }
}
