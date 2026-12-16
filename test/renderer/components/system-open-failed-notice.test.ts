// @vitest-environment happy-dom
//
// The system player didn't take the file (#788): the notice shows main's
// message, "Play in built-in player" hands the one-off back to the host, and
// "Open Settings → Player" deep-links the Player tab. Neither touches
// `playerMode`.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SystemOpenFailedNotice from '../../../src/renderer/src/components/shared/SystemOpenFailedNotice.vue'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'

const MSG = 'No app on this PC opens .mkv files; switch to the built-in player in Settings → Player'

beforeEach(() => {
  setActivePinia(createPinia())
  ;(window as unknown as { api: unknown }).api = { setSetting: vi.fn() }
})

describe('SystemOpenFailedNotice', () => {
  it('shows the message and both buttons', () => {
    const w = mount(SystemOpenFailedNotice, { props: { message: MSG } })
    expect(w.find('.sof-message').text()).toBe(MSG)
    expect(w.find('[data-testid="system-open-play-builtin"]').text()).toBe(
      'Play in built-in player'
    )
    expect(w.find('[data-testid="system-open-settings"]').text()).toBe('Open Settings → Player')
  })

  it('Play in built-in player emits play-builtin', async () => {
    const w = mount(SystemOpenFailedNotice, { props: { message: MSG } })
    await w.find('[data-testid="system-open-play-builtin"]').trigger('click')
    expect(w.emitted('play-builtin')).toHaveLength(1)
  })

  it("Open Settings → Player calls navigateToSettingsTab('player')", async () => {
    const lib = useLibraryStore()
    const nav = vi.spyOn(lib, 'navigateToSettingsTab')
    const w = mount(SystemOpenFailedNotice, { props: { message: MSG } })
    await w.find('[data-testid="system-open-settings"]').trigger('click')
    expect(nav).toHaveBeenCalledWith('player')
    expect(lib.currentView).toBe('settings')
    expect(w.emitted('play-builtin')).toBeUndefined()
    expect(
      (window as unknown as { api: { setSetting: ReturnType<typeof vi.fn> } }).api.setSetting
    ).not.toHaveBeenCalled()
  })
})
