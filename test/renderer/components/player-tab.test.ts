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
const forget = vi.fn(async () => {})
afterEach(() => wrapper.unmount())

async function open(
  mode: PlayerMode,
  status: MpvStatus,
  settings: Record<string, unknown> = {}
): Promise<void> {
  setSetting.mockClear()
  setActivePinia(createPinia())
  const api: Record<string, unknown> = {
    getSetting: async (key: string) => (key === 'playerMode' ? mode : (settings[key] ?? null)),
    mpvGetStatus: async () => status,
    setSetting,
    mpvForgetShaderLevels: forget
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

describe('Anime4K in mpv (#853)', () => {
  const select = (name: string) => wrapper.get<HTMLSelectElement>(`[data-testid="a4k-${name}"]`)

  it('shows and saves the quality and how far it enlarges', async () => {
    await open('mpv', { state: 'not-loaded' }, { anime4kQuality: 'fast', anime4kUpscaleTo: '2x' })
    expect(select('quality').element.value).toBe('fast')
    expect(select('upscale').element.value).toBe('2x')
    expect(setSetting).not.toHaveBeenCalled()
    await select('quality').setValue('hq')
    await select('upscale').setValue('screen')
    expect(setSetting.mock.calls).toEqual([
      ['anime4kQuality', 'hq'],
      ['anime4kUpscaleTo', 'screen']
    ])
  })

  it('is Auto and the screen for a value it does not know', async () => {
    await open('mpv', { state: 'not-loaded' }, { anime4kQuality: 'x', anime4kUpscaleTo: 7 })
    expect(select('quality').element.value).toBe('auto')
    expect(select('upscale').element.value).toBe('screen')
  })

  it('is disabled for Built-in, and absent where there is no mpv', async () => {
    await open('builtin', { state: 'not-loaded' })
    expect(select('quality').element.disabled).toBe(true)
    expect(select('upscale').element.disabled).toBe(true)
    expect(wrapper.text()).toContain('Built-in always uses High quality')
    wrapper.unmount()
    await open('mpv', { state: 'unsupported-platform' })
    expect(wrapper.find('[data-testid="a4k-quality"]').exists()).toBe(false)
  })

  it('forgets what Auto has learned, counting only what is in use', async () => {
    const at = 1
    await open(
      'mpv',
      { state: 'not-loaded' },
      {
        anime4kLearned: {
          a: { start: 'fast', failedOnce: [], at },
          b: { failedOnce: ['hq'], at }
        }
      }
    )
    const button = wrapper.get('[data-testid="a4k-forget"]')
    expect(button.text()).toBe('Forget what Auto learned (1)')
    await button.trigger('click')
    await flushPromises()
    expect(forget).toHaveBeenCalledOnce()
    expect(wrapper.find('[data-testid="a4k-forget"]').exists()).toBe(false)
  })
})
