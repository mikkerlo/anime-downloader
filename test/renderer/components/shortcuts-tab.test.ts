// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ShortcutsTab from '../../../src/renderer/src/components/settings/ShortcutsTab.vue'

let setSetting: ReturnType<typeof vi.fn>
let wrapper: VueWrapper

beforeEach(async () => {
  setSetting = vi.fn(async () => {})
  ;(window as unknown as { api: unknown }).api = { getSetting: async () => null, setSetting }
  wrapper = mount(ShortcutsTab)
  await flushPromises()
})
afterEach(() => wrapper.unmount())

it.each([
  ['Ctrl+Л on a Russian layout', { key: 'л', code: 'KeyK', ctrlKey: true }, 'CmdOrCtrl+K'],
  ['US Shift+1', { key: '!', code: 'Digit1', shiftKey: true }, 'Shift+1'],
  ['US Shift+=', { key: '+', code: 'Equal', shiftKey: true }, 'Shift+='],
  ['AZERTY ;', { key: ';', code: 'Comma', ctrlKey: true }, 'CmdOrCtrl+;']
])('records %s by its layout-independent name', async (_name, press, expected) => {
  const record = wrapper.findAll('button').filter((b) => b.text() === 'Record')[1]
  await record.trigger('click')
  window.dispatchEvent(new KeyboardEvent('keydown', { ...press, cancelable: true }))
  expect(setSetting).toHaveBeenCalledWith(
    'keyboardShortcuts',
    expect.objectContaining({ focusSearch: expected })
  )
})
