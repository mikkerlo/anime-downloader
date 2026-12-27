// Anime4K's own shaders, v4.0.1 (#829, #853). HQ and Fast are its lists for
// strong and for weak cards. HQ is also what Built-in's `anime4k-webgpu` modes
// were ported from. Light is ours, for what is too slow with Fast.

import * as path from 'path'
import {
  shaderListName,
  UPSCALE_TARGETS,
  type RunningLevel,
  type ShaderPreset
} from '@shared/anime4k'

/** The shaders of the first step, and the second step's ×2 where there is one. */
type Steps = { first: string[]; second?: string }

const LISTS: Record<RunningLevel, Record<Exclude<ShaderPreset, 'off'>, Steps>> = {
  hq: {
    'mode-a': { first: ['Restore_CNN_VL', 'Upscale_CNN_x2_VL'], second: 'Upscale_CNN_x2_M' },
    'mode-b': { first: ['Restore_CNN_Soft_VL', 'Upscale_CNN_x2_VL'], second: 'Upscale_CNN_x2_M' },
    'mode-c': { first: ['Upscale_Denoise_CNN_x2_VL'], second: 'Upscale_CNN_x2_M' }
  },
  fast: {
    'mode-a': { first: ['Restore_CNN_M', 'Upscale_CNN_x2_M'], second: 'Upscale_CNN_x2_S' },
    'mode-b': { first: ['Restore_CNN_Soft_M', 'Upscale_CNN_x2_M'], second: 'Upscale_CNN_x2_S' },
    'mode-c': { first: ['Upscale_Denoise_CNN_x2_M'], second: 'Upscale_CNN_x2_S' }
  },
  light: {
    'mode-a': { first: ['Restore_CNN_S', 'Upscale_CNN_x2_S'] },
    'mode-b': { first: ['Restore_CNN_Soft_S', 'Upscale_CNN_x2_S'] },
    'mode-c': { first: ['Upscale_Denoise_CNN_x2_M'] }
  }
}

/** Every list by its `shaderListName`, in order. `dir` holds libmpv and `shaders`. */
export function shaderFiles(dir: string): Record<string, string[]> {
  const lists: Record<string, string[]> = { off: [] }
  for (const level of Object.keys(LISTS) as RunningLevel[])
    for (const preset of Object.keys(LISTS[level]) as (keyof (typeof LISTS)['hq'])[])
      for (const upscaleTo of UPSCALE_TARGETS) {
        const { first, second } = LISTS[level][preset]
        // `x4` halves the picture for the second step, so it goes with that one.
        const names = ['Clamp_Highlights', ...first, 'AutoDownscalePre_x2']
        if (second && upscaleTo === 'screen') names.push('AutoDownscalePre_x4', second)
        lists[shaderListName(level, preset, upscaleTo)] = names.map((name) =>
          path.join(dir, 'shaders', `Anime4K_${name}.glsl`)
        )
      }
  return lists
}
