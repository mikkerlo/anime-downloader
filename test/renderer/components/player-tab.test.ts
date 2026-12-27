// @vitest-environment happy-dom
// Settings > Player: the third player (#827), and the Anime4K preset for either
// engine (#829). happy-dom has no WebGPU.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import PlayerTab from '../../../src/renderer/src/components/settings/PlayerTab.vue'
import { usePlayerEngineStore } from '../../../src/renderer/src/stores/player-engine'

let wrapper: VueWrapper
const setSetting = vi.fn(async () => {})
afterEach(() => wrapper.unmount())

async function open(mode: PlayerMode, status: MpvStatus): Promise<void> {
  setSetting.mockClear()
  setActivePinia(createPinia())
  const api: Record<string, unknown> = {
    getSetting: async (key: string) => (key === 'playerMode' ? mode : null),
    mpvGetStatus: async () => status,
    setSetting
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (t, name: string) => t[name] ?? (name.startsWith('on') ? () => () => {} : async () => null)
  })
  wrapper = mount(PlayerTab)
  await flushPromises()
}
const buttons = (): string[] => wrapper.findAll('.set-seg button').map((b) => b.text())
const chosen = (): string => wrapper.get('.set-seg button.on').text()
const mpv = () => wrapper.get('[data-testid="player-mpv"]')

describe('the default player', () => {
  it('offers mpv where the app has it, and saves the choice', async () => {
    await open('system', { state: 'not-loaded' })
    expect(buttons()).toEqual(['System', 'Built-in', 'mpv (beta)'])
    expect(chosen()).toBe('System')
    expect(setSetting).not.toHaveBeenCalled()
    await mpv().trigger('click')
    expect(chosen()).toBe('mpv (beta)')
    expect(setSetting).toHaveBeenCalledExactlyOnceWith('playerMode', 'mpv')
    expect(usePlayerEngineStore().usesMpv).toBe(true)
  })

  it.each<MpvStatus>([{ state: 'unsupported-platform' }, { state: 'not-included' }])(
    'has two choices with $state, and a stored mpv counts as Built-in',
    async (status) => {
      await open('mpv', status)
      expect(buttons()).toEqual(['System', 'Built-in'])
      expect(chosen()).toBe('Built-in')
      expect(wrapper.find('[data-testid="mpv-note"]').exists()).toBe(false)
      expect(setSetting).not.toHaveBeenCalled()
    }
  )

  it('shows why an mpv that failed can’t be chosen', async () => {
    await open('mpv', { state: 'failed', reason: 'libmpv-2.dll is missing' })
    expect(mpv().attributes('disabled')).toBeDefined()
    expect(chosen()).toBe('Built-in')
    expect(wrapper.get('[data-testid="mpv-note"]').text()).toContain('libmpv-2.dll is missing')
  })
})

it.each<[string, PlayerMode, boolean]>([
  ['can be chosen without WebGPU while mpv is on', 'mpv', true],
  ['is disabled with neither', 'builtin', false]
])('the Anime4K preset %s', async (_name, mode, enabled) => {
  await open(mode, { state: 'not-loaded' })
  const select = wrapper.findAll('select').find((s) => s.html().includes('Mode A'))!
  expect(select.attributes('disabled') === undefined).toBe(enabled)
})
