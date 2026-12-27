// Which level of Anime4K `auto` starts with on this PC (#853). A level counts as
// too slow once two players have failed at it, so one busy evening changes
// nothing, and what is saved is tried one level higher again after a month.

import {
  SHADER_LEVELS,
  type LearnedLevel,
  type RunningLevel,
  type ShaderLevel
} from '@shared/anime4k'
import type { MpvAdapter } from '../../../../native/mpv/index'

const EXPIRES_MS = 30 * 24 * 60 * 60 * 1000
const MAX_ENTRIES = 50

export type LearnedLevels = Record<string, LearnedLevel>

export interface ShaderLevels {
  /** The starting levels for this adapter, by the session's own key. */
  startsFor(adapter: MpvAdapter | undefined): Record<string, ShaderLevel>
  /** One player's result. `next` is where `auto` went, or null when it kept up. */
  result(
    adapter: MpvAdapter | undefined,
    key: string,
    level: RunningLevel,
    next: ShaderLevel | null
  ): void
  forget(): void
}

function adapterId(adapter: MpvAdapter | undefined): string | null {
  if (!adapter) return null
  if (adapter.software) return 'software'
  const { vendorId, deviceId, subSysId, revision } = adapter
  return [vendorId, deviceId, subSysId, revision].join('-')
}

export function createShaderLevels(deps: {
  load: () => LearnedLevels
  save: (levels: LearnedLevels) => void
  now?: () => number
}): ShaderLevels {
  const now = deps.now ?? Date.now

  /** The entries, with the expired ones moved one level up. */
  function current(): LearnedLevels {
    const levels = { ...deps.load() }
    let changed = false
    for (const [key, entry] of Object.entries(levels)) {
      if (now() - entry.at < EXPIRES_MS) continue
      changed = true
      const start = entry.start && SHADER_LEVELS[SHADER_LEVELS.indexOf(entry.start) - 1]
      if (!start || start === 'hq') delete levels[key]
      else levels[key] = { start, failedOnce: [], at: now() }
    }
    if (changed) deps.save(levels)
    return levels
  }

  return {
    startsFor(adapter) {
      const id = adapterId(adapter)
      if (!id) return {}
      const starts: Record<string, ShaderLevel> = {}
      for (const [key, { start }] of Object.entries(current()))
        if (start && key.startsWith(`${id}|`)) starts[key.slice(id.length + 1)] = start
      return starts
    },
    result(adapter, caseKey, level, next) {
      const id = adapterId(adapter)
      if (!id) return
      const levels = current()
      const key = `${id}|${caseKey}`
      const entry = levels[key]
      const others = (entry?.failedOnce ?? []).filter((l) => l !== level)
      const again = !!entry?.failedOnce.includes(level)
      if (next === null) {
        if (!again) return
        if (entry.start || others.length) levels[key] = { ...entry, failedOnce: others }
        else delete levels[key]
      } else if (again) {
        levels[key] = { start: next, failedOnce: others, at: now() }
      } else {
        levels[key] = { ...entry, failedOnce: [...others, level], at: now() }
      }
      const oldest = Object.keys(levels).sort((a, b) => levels[a].at - levels[b].at)
      for (const k of oldest.slice(0, Math.max(0, oldest.length - MAX_ENTRIES))) delete levels[k]
      deps.save(levels)
    },
    forget: () => deps.save({})
  }
}
