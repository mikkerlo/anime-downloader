// #805: the window's `app-command` as a history move.
import { describe, it, expect } from 'vitest'
import { appCommandToNav } from '../../src/main/lib/nav-commands'

describe('appCommandToNav (#805)', () => {
  it('maps Browser Back/Forward and nothing else', () => {
    expect(appCommandToNav('browser-backward')).toBe('back')
    expect(appCommandToNav('browser-forward')).toBe('forward')
    expect(appCommandToNav('media-play-pause')).toBeNull()
    expect(appCommandToNav('browser-refresh')).toBeNull()
    expect(appCommandToNav('')).toBeNull()
  })
})
