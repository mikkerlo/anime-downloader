// @vitest-environment happy-dom
// Settings > General > Licences (#834): only where the app has libmpv, and never
// in the way of the other settings.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import GeneralTab from '../../../src/renderer/src/components/settings/GeneralTab.vue'
import { offlineApi } from '../../helpers/offline-api'
import { trackerAccounts } from '../../helpers/tracker-accounts'

let wrapper: VueWrapper
const mpvOpenNotices = vi.fn(async () => true)
afterEach(() => wrapper.unmount())

async function mounted(mpvGetStatus: () => Promise<unknown>): Promise<void> {
  setActivePinia(createPinia())
  const api: Record<string, unknown> = {
    ...offlineApi().api,
    appVersion: async () => '7.11.11',
    getSetting: async (key: string) => (key === 'calendarView' ? 'month' : null),
    autoDlGetEnabled: async () => true,
    autoDlListSubscriptions: async () => [],
    autoDlGetStatus: async () => ({ lastResult: null, locked: false, enabled: true }),
    trackerListAccounts: async () => trackerAccounts(),
    mpvGetStatus,
    mpvOpenNotices
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (t, p: string) => (p in t ? t[p] : () => () => {})
  })
  wrapper = mount(GeneralTab)
  await flushPromises()
}
const button = () => wrapper.findAll('button').find((b) => b.text() === 'Licences')

describe('the Licences button', () => {
  it.each(['unsupported-platform', 'not-included'])('is not there for %s', async (state) => {
    await mounted(async () => ({ state }))
    expect(button()).toBeUndefined()
  })

  it('opens the notices', async () => {
    await mounted(async () => ({ state: 'not-loaded' }))
    await button()!.trigger('click')
    expect(mpvOpenNotices).toHaveBeenCalledOnce()
  })

  it('leaves the other settings alone when the status fails', async () => {
    await mounted(() => Promise.reject(new Error('gone')))
    expect(button()).toBeUndefined()
    expect(
      (wrapper.vm.$ as unknown as { setupState: { calendarView: string } }).setupState.calendarView
    ).toBe('month')
  })
})
