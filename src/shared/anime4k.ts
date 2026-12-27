// Anime4K in mpv: what can be chosen, and the levels between which `auto` moves
// (#853). Built-in has only the presets.

/** The values of `anime4kPreset`. */
export const SHADER_PRESETS = ['off', 'mode-a', 'mode-b', 'mode-c'] as const
export type ShaderPreset = (typeof SHADER_PRESETS)[number]

/** The values of `anime4kQuality`. */
export const SHADER_QUALITIES = ['auto', 'hq', 'fast'] as const
export type ShaderQuality = (typeof SHADER_QUALITIES)[number]

/** The values of `anime4kUpscaleTo`: how far the shaders enlarge. */
export const UPSCALE_TARGETS = ['screen', '2x'] as const
export type UpscaleTo = (typeof UPSCALE_TARGETS)[number]

export interface ShaderChoice {
  preset: ShaderPreset
  quality: ShaderQuality
  upscaleTo: UpscaleTo
}

/** From the most work to none. */
export const SHADER_LEVELS = ['hq', 'fast', 'light', 'off'] as const
export type ShaderLevel = (typeof SHADER_LEVELS)[number]
export type RunningLevel = Exclude<ShaderLevel, 'off'>

/** What `auto` has learned on this PC, by adapter and case. */
export interface LearnedLevel {
  /** Where `auto` starts. Missing while a level has failed only once. */
  start?: ShaderLevel
  /** Levels that were too slow in one player so far. */
  failedOnce: RunningLevel[]
  /** When it last changed, in ms. */
  at: number
}

/** The name of a list of shader files. */
export const shaderListName = (
  level: ShaderLevel,
  preset: ShaderPreset,
  upscaleTo: UpscaleTo
): string => (level === 'off' || preset === 'off' ? 'off' : `${level}/${preset}/${upscaleTo}`)

/** Whether `value` is one of `list`. For values from the page or the settings file. */
export const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  list.includes(value as T)
