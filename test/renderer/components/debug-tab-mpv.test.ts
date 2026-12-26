// @vitest-environment happy-dom
// Settings > Debug: the mpv row (#824). It says what is there without loading
// anything, and loads the library only on the button.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { usePlayerEngineStore } from '../../../src/renderer/src/stores/player-engine'
import DebugTab from '../../../src/renderer/src/components/settings/DebugTab.vue'

const mpvGetStatus = vi.fn<(load: boolean) => Promise<MpvStatus>>()

const button = (wrapper: VueWrapper) =>
  wrapper.findAll('button').find((b) => /Load and test|Testing/.test(b.text()))
const status = (wrapper: VueWrapper) => wrapper.get('[data-testid="mpv-status"]').text()

async function mounted(first: MpvStatus): Promise<VueWrapper> {
  mpvGetStatus.mockResolvedValueOnce(first)
  const wrapper = mount(DebugTab)
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  mpvGetStatus.mockReset()
  setActivePinia(createPinia())
  const api = { mpvGetStatus, ffmpegCheck: async () => null }
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (target, key) => (target as Record<PropertyKey, unknown>)[key] ?? (async () => undefined)
  })
})

describe('the mpv row', () => {
  it('has no button where there is no libmpv', async () => {
    const wrapper = await mounted({ state: 'unsupported-platform' })
    expect(status(wrapper)).toBe('Only available on Windows (x64)')
    expect(button(wrapper)).toBeUndefined()
  })

  it('has no button in a build without mpv', async () => {
    const wrapper = await mounted({ state: 'not-included' })
    expect(status(wrapper)).toBe("This build doesn't include mpv")
    expect(button(wrapper)).toBeUndefined()
  })

  it('loads nothing until the button is pressed', async () => {
    const wrapper = await mounted({ state: 'not-loaded' })
    expect(status(wrapper)).toBe('Included, not loaded')
    expect(mpvGetStatus.mock.calls).toEqual([[false]])

    mpvGetStatus.mockResolvedValueOnce({
      state: 'available',
      mpv: 'mpv v0.42.0',
      ffmpeg: 'N-1',
      adapter: 'Some GPU',
      software: false
    })
    const pressed = button(wrapper)!.trigger('click')
    await wrapper.vm.$nextTick()
    expect(button(wrapper)!.attributes('disabled')).toBeDefined()
    await pressed
    await flushPromises()
    expect(mpvGetStatus).toHaveBeenLastCalledWith(true)
    expect(status(wrapper)).toMatch(/^mpv v0\.42\.0\s*FFmpeg N-1\s*Draws on Some GPU$/)
    expect(button(wrapper)!.attributes('disabled')).toBeUndefined()
  })

  it('shows why it doesn’t work, and can be tried again', async () => {
    const wrapper = await mounted({ state: 'not-loaded' })
    mpvGetStatus.mockRejectedValueOnce(new Error('gone'))
    await button(wrapper)!.trigger('click')
    await flushPromises()
    expect(status(wrapper)).toContain("Doesn't work: Error: gone")
    // Settings > Player and the next player go by it.
    expect(usePlayerEngineStore().mpvStatus).toEqual({ state: 'failed', reason: 'Error: gone' })
    expect(button(wrapper)!.attributes('disabled')).toBeUndefined()
  })
})
