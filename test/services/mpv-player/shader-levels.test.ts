// What Anime4K's `auto` remembers between players (#853).
import { beforeEach, describe, expect, it } from 'vitest'
import {
  createShaderLevels,
  type LearnedLevels,
  type ShaderLevels
} from '../../../src/main/services/mpv-player/shader-levels'

const DAY = 24 * 60 * 60 * 1000
const GPU = { vendorId: 1, deviceId: 2, subSysId: 3, revision: 4 }
const OTHER = { ...GPU, deviceId: 9 }

let stored: LearnedLevels
let clock: number
let levels: ShaderLevels

beforeEach(() => {
  stored = {}
  clock = 1000
  levels = createShaderLevels({
    load: () => stored,
    save: (value) => (stored = value),
    now: () => clock
  })
})
const fail = (level: 'hq' | 'fast' | 'light', next: 'fast' | 'light' | 'off', key = 'k'): void =>
  levels.result(GPU, key, level, next)

describe('what auto has learned', () => {
  it('changes with the second player that fails, not with the first', () => {
    fail('hq', 'fast')
    expect(levels.startsFor(GPU)).toEqual({})
    fail('hq', 'light')
    expect(levels.startsFor(GPU)).toEqual({ k: 'light' })
  })

  it('goes down to off by the same rule', () => {
    for (let i = 0; i < 2; i++) {
      fail('hq', 'light')
      fail('light', 'off')
    }
    expect(levels.startsFor(GPU)).toEqual({ k: 'off' })
  })

  it('forgets a first failure when the level keeps up later', () => {
    fail('hq', 'fast')
    levels.result(GPU, 'k', 'hq', null)
    expect(stored).toEqual({})
    fail('hq', 'fast')
    expect(levels.startsFor(GPU)).toEqual({})
  })

  it('keeps where it starts when that level keeps up', () => {
    fail('hq', 'fast')
    fail('hq', 'fast')
    fail('fast', 'light')
    levels.result(GPU, 'k', 'fast', null)
    fail('fast', 'light')
    expect(levels.startsFor(GPU)).toEqual({ k: 'fast' })
  })

  it('belongs to one case on one adapter', () => {
    fail('hq', 'fast')
    levels.result(OTHER, 'k', 'hq', 'fast')
    fail('hq', 'fast', 'other')
    expect(levels.startsFor(GPU)).toEqual({})
    fail('hq', 'fast')
    expect(levels.startsFor(GPU)).toEqual({ k: 'fast' })
    expect(levels.startsFor(OTHER)).toEqual({})
  })

  it('is nothing on an adapter that isn’t known', () => {
    levels.result(undefined, 'k', 'hq', 'fast')
    levels.result(undefined, 'k', 'hq', 'fast')
    expect(stored).toEqual({})
    expect(levels.startsFor(undefined)).toEqual({})
  })

  it('is tried one level higher after 30 days, and then again', () => {
    for (let i = 0; i < 2; i++) fail('light', 'off')
    clock += 30 * DAY - 1
    expect(levels.startsFor(GPU)).toEqual({ k: 'off' })
    clock += 1
    expect(levels.startsFor(GPU)).toEqual({ k: 'light' })
    clock += 30 * DAY
    expect(levels.startsFor(GPU)).toEqual({ k: 'fast' })
    clock += 30 * DAY
    expect(levels.startsFor(GPU)).toEqual({})
    expect(stored).toEqual({})
  })

  it('drops a first failure after 30 days', () => {
    fail('hq', 'fast')
    clock += 30 * DAY
    fail('hq', 'fast')
    expect(levels.startsFor(GPU)).toEqual({})
  })

  it('keeps the newest 50 cases', () => {
    for (let i = 0; i < 52; i++) {
      clock++
      fail('hq', 'fast', `k${i}`)
    }
    expect(Object.keys(stored)).toHaveLength(50)
    expect(Object.keys(stored)[0]).toMatch(/k2$/)
  })

  it('is gone after Forget', () => {
    fail('hq', 'fast')
    fail('hq', 'fast')
    levels.forget()
    expect(levels.startsFor(GPU)).toEqual({})
  })
})
