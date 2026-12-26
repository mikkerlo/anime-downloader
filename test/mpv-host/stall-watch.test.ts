import { describe, expect, it } from 'vitest'
import { createStallWatch } from '../../src/main/mpv-host/stall-watch'

/** One check a second; the watch's answers. */
function run(
  seconds: number,
  progress: (s: number) => { time: number; shown: number; lost: number },
  gap = 1000
): (string | null)[] {
  let clock = 0
  const watch = createStallWatch(() => clock)
  return Array.from({ length: seconds }, (_, s) => {
    clock += gap
    return watch.check(progress(s))
  })
}
const first = (answers: (string | null)[]): [number, string | null | undefined] => {
  const at = answers.findIndex((a) => a !== null)
  return [at, answers[at]]
}

describe('createStallWatch', () => {
  it('is quiet while everything moves, and for a slow PC that loses some frames', () => {
    expect(run(60, (s) => ({ time: s, shown: s * 24, lost: 0 })).every((a) => !a)).toBe(true)
    expect(run(60, (s) => ({ time: s, shown: s * 2, lost: s * 22 })).every((a) => !a)).toBe(true)
  })

  it('sees a clock that stands still for five seconds', () => {
    const answers = run(20, (s) => ({ time: Math.min(s, 3), shown: s, lost: 0 }))
    expect(first(answers)).toEqual([8, 'clock'])
  })

  it('sees a picture that no longer arrives while the clock goes on', () => {
    const answers = run(20, (s) => ({ time: s, shown: Math.min(s, 3), lost: Math.max(0, s - 3) }))
    expect(first(answers)).toEqual([8, 'picture'])
  })

  it('takes one long picture for what it is', () => {
    expect(run(60, (s) => ({ time: s, shown: 5, lost: 2 })).every((a) => !a)).toBe(true)
  })

  it('does not count the time the PC slept', () => {
    expect(run(20, () => ({ time: 7, shown: 1, lost: 0 }), 60_000).every((a) => !a)).toBe(true)
  })
})
