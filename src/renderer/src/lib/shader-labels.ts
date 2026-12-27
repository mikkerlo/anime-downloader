import type { RunningLevel, ShaderQuality } from '@shared/anime4k'

export const SHADER_LEVEL_LABEL: Record<RunningLevel, string> = {
  hq: 'High quality',
  fast: 'Fast',
  light: 'Light'
}

export const SHADER_QUALITY_LABEL: Record<ShaderQuality, string> = {
  auto: 'Auto',
  hq: SHADER_LEVEL_LABEL.hq,
  fast: SHADER_LEVEL_LABEL.fast
}
