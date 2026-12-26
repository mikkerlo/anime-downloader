// Anime4K's own shaders, v4.0.1 (#829). The lists are its "HQ" presets, which
// are the ones Built-in's `anime4k-webgpu` modes were ported from.

import * as path from 'path'
import type { MpvShaderPreset } from '@shared/mpv-protocol'

const UPSCALE = ['Upscale_CNN_x2_VL', 'AutoDownscalePre_x2', 'AutoDownscalePre_x4']

const PRESETS: Record<MpvShaderPreset, readonly string[]> = {
  off: [],
  'mode-a': ['Clamp_Highlights', 'Restore_CNN_VL', ...UPSCALE, 'Upscale_CNN_x2_M'],
  'mode-b': ['Clamp_Highlights', 'Restore_CNN_Soft_VL', ...UPSCALE, 'Upscale_CNN_x2_M'],
  'mode-c': [
    'Clamp_Highlights',
    'Upscale_Denoise_CNN_x2_VL',
    'AutoDownscalePre_x2',
    'AutoDownscalePre_x4',
    'Upscale_CNN_x2_M'
  ]
}

/** The files of each preset, in order. `dir` holds libmpv and `shaders`. */
export function shaderFiles(dir: string): Record<MpvShaderPreset, string[]> {
  const files = (preset: MpvShaderPreset): string[] =>
    PRESETS[preset].map((name) => path.join(dir, 'shaders', `Anime4K_${name}.glsl`))
  return {
    off: files('off'),
    'mode-a': files('mode-a'),
    'mode-b': files('mode-b'),
    'mode-c': files('mode-c')
  }
}
