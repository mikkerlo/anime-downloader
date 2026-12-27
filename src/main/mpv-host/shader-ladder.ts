// The way down from one level of Anime4K to the next (#853). What a list costs
// follows from how many ×2 steps run, not from the final size.

import type { RunningLevel, ShaderChoice, ShaderLevel } from '@shared/anime4k'

/** Below this share of the frames due, Fast can't be enough after HQ: it draws
 *  about 3.5 times as many. */
export const SKIP_FAST_BELOW = 0.25

/** From the shaders' own `//!WHEN`: nothing is enlarged, one step, two steps with
 *  the picture reduced between them, two full steps. */
const STEP_LIMITS = [1.2, 2.4, 4]

export interface Size {
  width: number
  height: number
}

/** 0 to 3. A ratio that is exactly at a limit belongs below it. */
export function stepClass(source: Size, output: Size): number {
  const ratio = Math.min(output.width / source.width, output.height / source.height)
  const at = STEP_LIMITS.findIndex((limit) => ratio <= limit)
  return at < 0 ? STEP_LIMITS.length : at
}

/** Mode C has one list for Fast's first step and for Light. */
function lightIsLess(choice: ShaderChoice, steps: number): boolean {
  return choice.preset !== 'mode-c' || (steps >= 2 && choice.upscaleTo === 'screen')
}

export function lowestLevel(choice: ShaderChoice, steps: number): RunningLevel {
  return lightIsLess(choice, steps) ? 'light' : 'fast'
}

/** Where `auto` goes after `level` drew only `share` of the frames due. */
export function levelBelow(
  level: RunningLevel,
  share: number,
  choice: ShaderChoice,
  steps: number
): ShaderLevel {
  if (level === 'light') return 'off'
  if (level === 'hq') return share < SKIP_FAST_BELOW ? lowestLevel(choice, steps) : 'fast'
  return lightIsLess(choice, steps) ? 'light' : 'off'
}
