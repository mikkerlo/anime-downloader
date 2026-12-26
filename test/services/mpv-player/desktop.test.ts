import { describe, expect, it, vi } from 'vitest'
import { createDisplayAwake, grabMediaKeys } from '../../../src/main/services/mpv-player/desktop'

describe('createDisplayAwake', () => {
  it('holds one blocker at a time, and lets go of that one', () => {
    let id = 6
    const blocker = { start: vi.fn(() => ++id), stop: vi.fn() }
    const awake = createDisplayAwake(blocker)
    awake(false)
    awake(true)
    awake(true)
    awake(false)
    awake(false)
    awake(true)
    expect(blocker.start.mock.calls).toEqual([['prevent-display-sleep'], ['prevent-display-sleep']])
    expect(blocker.stop.mock.calls).toEqual([[7]])
  })
})

describe('grabMediaKeys', () => {
  it('takes the free keys and gives back only those, once', () => {
    const taken = new Map<string, () => void>()
    const shortcuts = {
      register: vi.fn((name: string, press: () => void) => {
        if (name === 'MediaStop') return false
        taken.set(name, press)
        return true
      }),
      unregister: vi.fn()
    }
    const keys: string[] = []
    const release = grabMediaKeys(shortcuts as never, (key) => keys.push(key))
    for (const press of taken.values()) press()
    expect(keys).toEqual(['play-pause', 'next', 'previous'])
    release()
    release()
    expect(shortcuts.unregister.mock.calls.flat()).toEqual([
      'MediaPlayPause',
      'MediaNextTrack',
      'MediaPreviousTrack'
    ])
  })
})
