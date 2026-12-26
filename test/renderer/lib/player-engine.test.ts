import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  canRunMpv,
  hasMpv,
  isInAppPlayer,
  mpvProblem,
  resolveEngine
} from '../../../src/renderer/src/lib/player-engine'

const AVAILABLE: MpvStatus = {
  state: 'available',
  mpv: 'mpv v0.42.0',
  ffmpeg: 'N-1',
  adapter: 'Some GPU',
  software: false
}
const STATUSES: [MpvStatus, { has: boolean; runs: boolean; problem: string }][] = [
  [
    { state: 'unsupported-platform' },
    { has: false, runs: false, problem: 'Only available on Windows (x64)' }
  ],
  [
    { state: 'not-included' },
    { has: false, runs: false, problem: "This build doesn't include mpv" }
  ],
  [
    { state: 'failed', reason: 'why' },
    { has: true, runs: false, problem: 'why' }
  ],
  [{ state: 'not-loaded' }, { has: true, runs: true, problem: '' }],
  [AVAILABLE, { has: true, runs: true, problem: '' }]
]
const MODES: PlayerMode[] = ['system', 'builtin', 'mpv']
const FILES: [string, boolean][] = [
  ['/x/Show - 01.mkv', true],
  ['/x/Show - 01.mp4', true],
  ['/x/Show - 01.mp4.part', false],
  ['', false]
]

it.each(STATUSES)('what $state means', (status, { has, runs, problem }) => {
  expect(hasMpv(status)).toBe(has)
  expect(canRunMpv(status)).toBe(runs)
  expect(mpvProblem(status)).toBe(problem)
})

it('only the system player is outside the app', () => {
  expect(MODES.filter(isInAppPlayer)).toEqual(['builtin', 'mpv'])
})

describe('resolveEngine', () => {
  const rows = MODES.flatMap((mode) =>
    STATUSES.flatMap(([status, { runs }]) =>
      FILES.flatMap(([filePath, finished]) =>
        [false, true].map((gaveUp) => ({ mode, status, filePath, gaveUp, runs, finished }))
      )
    )
  )
  it.each(rows)(
    '$mode, $status.state, "$filePath", gave up: $gaveUp',
    ({ runs, finished, ...source }) => {
      const mpv = source.mode === 'mpv' && runs && finished && !source.gaveUp
      expect(resolveEngine(source)).toBe(mpv ? 'mpv' : 'builtin')
    }
  )
})

// A comparison with 'builtin' alone sends the mpv user to the system player.
it('nothing but the helper compares the mode with builtin', () => {
  const root = path.resolve(__dirname, '../../../src/renderer/src')
  const files = fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|vue)$/.test(f) && !f.endsWith('player-engine.ts'))
  const found = files.flatMap((f) =>
    fs
      .readFileSync(path.join(root, f), 'utf8')
      .split('\n')
      .filter((line) => /playerMode\b[^=!]*[!=]==? *['"]builtin/i.test(line))
      .map((line) => `${f}: ${line.trim()}`)
  )
  expect(files.length).toBeGreaterThan(100)
  expect(found).toEqual([])
})
