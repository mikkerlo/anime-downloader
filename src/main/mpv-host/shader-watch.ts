// Whether the graphics card keeps up with the shaders (#829): frames drawn
// against frames due, over ten seconds of undisturbed playback.

/** The first frames compile the shaders. */
const SETTLE_MS = 3000
const WINDOW_MS = 10_000
const ENOUGH = 0.95

export interface ShaderWatch {
  /** Something else changed the pace: a seek, a pause, a hidden window. */
  restart(): void
  /** Called while playing. True when the last ten seconds had too few frames. */
  tooSlow(drawn: number, fps: number): boolean
}

export function createShaderWatch(now: () => number): ShaderWatch {
  let settled = now() + SETTLE_MS
  let start: { at: number; drawn: number } | null = null
  return {
    restart() {
      settled = now() + SETTLE_MS
      start = null
    },
    tooSlow(drawn, fps) {
      const at = now()
      if (at < settled || !(fps > 0)) return false
      start ??= { at, drawn }
      const elapsed = at - start.at
      if (elapsed < WINDOW_MS) return false
      const enough = drawn - start.drawn >= (elapsed / 1000) * fps * ENOUGH
      start = { at, drawn }
      return !enough
    }
  }
}
