// @vitest-environment happy-dom
// Settings > Player: the Anime4K preset is there for either engine (#829).
import { afterEach, expect, it } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import PlayerTab from '../../../src/renderer/src/components/settings/PlayerTab.vue'
import { useSettingsStore } from '../../../src/renderer/src/stores/settings'

let wrapper: VueWrapper
afterEach(() => wrapper.unmount())

// happy-dom has no WebGPU.
it.each([
  ['can be chosen without WebGPU while mpv is on', true],
  ['is disabled with neither', false]
])('the Anime4K preset %s', async (_name, mpvPreview) => {
  setActivePinia(createPinia())
  ;(window as unknown as { api: unknown }).api = new Proxy(
    {},
    { get: (_t, name: string) => (name.startsWith('on') ? () => () => {} : async () => null) }
  )
  useSettingsStore().mpvPreview = mpvPreview
  wrapper = mount(PlayerTab)
  await flushPromises()
  const select = wrapper.findAll('select').find((s) => s.html().includes('Mode A'))!
  expect(select.attributes('disabled') === undefined).toBe(mpvPreview)
})
