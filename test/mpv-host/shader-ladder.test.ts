import { describe, expect, it } from 'vitest'
import { levelBelow, lowestLevel, stepClass } from '../../src/main/mpv-host/shader-ladder'
import type { ShaderChoice } from '../../src/shared/anime4k'

const choice = (preset: ShaderChoice['preset'], upscaleTo: ShaderChoice['upscaleTo'] = 'screen') =>
  ({ preset, upscaleTo, quality: 'auto' }) as const

describe('the way down', () => {
  it.each([
    [1000, 0],
    [1200, 0],
    [1201, 1],
    [2400, 1],
    [2401, 2],
    [4000, 2],
    [4001, 3]
  ])('a picture of 1000 shown at %i is in class %i', (size, steps) => {
    const source = { width: 1000, height: 1000 }
    expect(stepClass(source, { width: size, height: size })).toBe(steps)
    // The picture is as large as the smaller side lets it be.
    expect(stepClass(source, { width: size, height: 9000 })).toBe(steps)
    expect(stepClass(source, { width: 9000, height: size })).toBe(steps)
  })

  it('goes one level at a time, and past Fast when HQ drew less than a quarter', () => {
    expect(levelBelow('hq', 0.26, choice('mode-a'), 1)).toBe('fast')
    expect(levelBelow('hq', 0.25, choice('mode-a'), 1)).toBe('fast')
    expect(levelBelow('hq', 0.24, choice('mode-a'), 1)).toBe('light')
    expect(levelBelow('fast', 0.1, choice('mode-b'), 0)).toBe('light')
    expect(levelBelow('light', 0.9, choice('mode-a'), 1)).toBe('off')
  })

  it.each([
    [1, 'screen', 'off'],
    [2, 'screen', 'light'],
    [3, 'screen', 'light'],
    [3, '2x', 'off']
  ] as const)('mode C in class %i to %s goes from Fast to %s', (steps, upscaleTo, next) => {
    expect(levelBelow('fast', 0.5, choice('mode-c', upscaleTo), steps)).toBe(next)
    const lowest = next === 'off' ? 'fast' : 'light'
    expect(lowestLevel(choice('mode-c', upscaleTo), steps)).toBe(lowest)
    expect(levelBelow('hq', 0.1, choice('mode-c', upscaleTo), steps)).toBe(lowest)
  })
})
