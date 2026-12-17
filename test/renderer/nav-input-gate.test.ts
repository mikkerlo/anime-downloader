// #805: one press, one move.
import { describe, it, expect } from 'vitest'
import { createNavInputGate } from '../../src/renderer/src/lib/nav-input-gate'

function gateAt(): { gate: ReturnType<typeof createNavInputGate>; tick: (ms: number) => void } {
  let t = 1000
  return { gate: createNavInputGate({ now: () => t }), tick: (ms) => (t += ms) }
}

describe('createNavInputGate (#805)', () => {
  it('drops the same direction from another source inside 300 ms, in either order', () => {
    const { gate, tick } = gateAt()
    expect(gate.accept('back', 'mouse')).toBe(true)
    tick(50)
    expect(gate.accept('back', 'app-command')).toBe(false)

    tick(1000)
    expect(gate.accept('back', 'app-command')).toBe(true)
    tick(50)
    expect(gate.accept('back', 'mouse')).toBe(false)
  })

  it('two presses from one source both pass', () => {
    const { gate, tick } = gateAt()
    expect(gate.accept('back', 'mouse')).toBe(true)
    tick(50)
    expect(gate.accept('back', 'mouse')).toBe(true)
  })

  it('the other direction passes', () => {
    const { gate, tick } = gateAt()
    expect(gate.accept('back', 'mouse')).toBe(true)
    tick(50)
    expect(gate.accept('forward', 'app-command')).toBe(true)
  })

  it('a different source after the window passes', () => {
    const { gate, tick } = gateAt()
    expect(gate.accept('forward', 'keyboard')).toBe(true)
    tick(300)
    expect(gate.accept('forward', 'mouse')).toBe(true)
  })
})
