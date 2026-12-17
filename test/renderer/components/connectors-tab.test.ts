// @vitest-environment happy-dom
// Settings › Connectors' Anime 365 address (#801): three radios, applied at once
// through `smotret:set-domain`, and a Test connection that fills one cell per
// row. Hydration shows what main applied and writes nothing back.
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { mount, flushPromises, enableAutoUnmount, type VueWrapper } from '@vue/test-utils'
import ConnectorsTab from '../../../src/renderer/src/components/settings/ConnectorsTab.vue'

enableAutoUnmount(afterEach)

interface FakeApi {
  getSetting: Mock
  setSetting: Mock
  validateToken: Mock
  smotretSetDomain: Mock
  smotretProbeDomains: Mock
}

let api: FakeApi

function install(stored: Record<string, unknown>): void {
  api = {
    getSetting: vi.fn(async (key: string) => stored[key]),
    setSetting: vi.fn(async () => {}),
    validateToken: vi.fn(async () => ({ valid: true })),
    smotretSetDomain: vi.fn(async (d: SmotretDomain) => d),
    smotretProbeDomains: vi.fn(async (): Promise<SmotretDomainProbe[]> => [])
  }
  ;(window as unknown as { api: unknown }).api = api
}

async function mountTab(stored: Record<string, unknown>): Promise<VueWrapper> {
  install(stored)
  const wrapper = mount(ConnectorsTab)
  await flushPromises()
  return wrapper
}

function checked(wrapper: VueWrapper): string[] {
  return wrapper
    .findAll<HTMLInputElement>('input[name="smotret-domain"]')
    .filter((r) => r.element.checked)
    .map((r) => r.element.value)
}

const radio = (wrapper: VueWrapper, d: SmotretDomain) =>
  wrapper.find<HTMLInputElement>(`[data-testid="smotret-domain-${d}"]`)
const cell = (wrapper: VueWrapper, d: SmotretDomain): string =>
  wrapper.find(`[data-testid="smotret-probe-${d}"]`).text()

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ConnectorsTab — the Anime 365 address (#801)', () => {
  it("a stored 'co' checks the .co radio and says so", async () => {
    const wrapper = await mountTab({ smotretDomain: 'co' })
    expect(checked(wrapper)).toEqual(['co'])
    expect(wrapper.find('[data-testid="smotret-domain-current"]').text()).toBe(
      'Now using smotret-anime.co'
    )
  })

  it("a stored 'bogus' checks .app, as main applies it", async () => {
    const wrapper = await mountTab({ smotretDomain: 'bogus' })
    expect(checked(wrapper)).toEqual(['app'])
  })

  it('hydration calls neither smotretSetDomain nor setSetting', async () => {
    vi.useFakeTimers()
    try {
      install({ smotretDomain: 'org', token: 'tok' })
      mount(ConnectorsTab)
      await flushPromises()
      await vi.advanceTimersByTimeAsync(2000)
      expect(api.getSetting).toHaveBeenCalledWith('smotretDomain')
      expect(api.smotretSetDomain).not.toHaveBeenCalled()
      expect(api.setSetting).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clicking .org applies it once and shows "Now using smotret-anime.org"', async () => {
    const wrapper = await mountTab({ smotretDomain: 'co' })
    await radio(wrapper, 'org').setValue(true)
    await flushPromises()
    expect(api.smotretSetDomain).toHaveBeenCalledTimes(1)
    expect(api.smotretSetDomain).toHaveBeenCalledWith('org')
    expect(api.setSetting).not.toHaveBeenCalled()
    expect(checked(wrapper)).toEqual(['org'])
    expect(wrapper.find('[data-testid="smotret-domain-current"]').text()).toBe(
      'Now using smotret-anime.org'
    )
  })

  it('the radios are disabled while the switch is pending', async () => {
    const wrapper = await mountTab({ smotretDomain: 'co' })
    let finish!: (d: SmotretDomain) => void
    api.smotretSetDomain.mockImplementation(
      () => new Promise<SmotretDomain>((resolve) => (finish = resolve))
    )
    await radio(wrapper, 'org').setValue(true)
    expect(radio(wrapper, 'app').element.disabled).toBe(true)
    finish('org')
    await flushPromises()
    expect(radio(wrapper, 'app').element.disabled).toBe(false)
  })

  it('a rejected switch reverts to .co and shows the inline error', async () => {
    const wrapper = await mountTab({ smotretDomain: 'co' })
    api.smotretSetDomain.mockRejectedValue(
      new Error("Error invoking remote method 'smotret:set-domain': Error: disk full")
    )
    await radio(wrapper, 'org').setValue(true)
    await flushPromises()
    expect(checked(wrapper)).toEqual(['co'])
    expect(wrapper.find('[data-testid="smotret-domain-error"]').text()).toBe(
      "Couldn't switch to smotret-anime.org: disk full"
    )
    expect(wrapper.find('[data-testid="smotret-domain-current"]').text()).toBe(
      'Now using smotret-anime.co'
    )
  })

  it('Test connection renders each probe state in its row', async () => {
    const wrapper = await mountTab({ smotretDomain: 'app' })
    let finish!: (rows: SmotretDomainProbe[]) => void
    api.smotretProbeDomains.mockImplementation(
      () => new Promise<SmotretDomainProbe[]>((resolve) => (finish = resolve))
    )
    const button = wrapper.find('[data-testid="smotret-test-connection"]')
    await button.trigger('click')
    expect(button.text()).toBe('Testing…')
    finish([
      { domain: 'app', state: 'unreachable', timedOut: true, error: 'No response within 8000 ms' },
      { domain: 'co', state: 'ok', status: 200, ms: 380 },
      { domain: 'org', state: 'http-error', status: 403, ms: 210 }
    ])
    await flushPromises()
    expect(button.text()).toBe('Test connection')
    expect(cell(wrapper, 'app')).toBe('No answer (timed out)')
    expect(cell(wrapper, 'co')).toBe('Reachable · 380 ms')
    expect(cell(wrapper, 'org')).toBe('Answered HTTP 403')

    api.smotretProbeDomains.mockResolvedValue([
      { domain: 'app', state: 'unreachable', error: 'read ECONNRESET' },
      { domain: 'co', state: 'ok', status: 200, ms: 1 },
      { domain: 'org', state: 'ok', status: 200, ms: 1 }
    ])
    await button.trigger('click')
    await flushPromises()
    expect(cell(wrapper, 'app')).toBe("Couldn't connect: read ECONNRESET")
  })

  // Review of #802: a captive portal or a challenge page answering 200 with
  // HTML is `http-error` with a 2xx, and must not read like success.
  it('a 2xx that is not the API reads "Answered HTTP 200, but not as the API"', async () => {
    const wrapper = await mountTab({ smotretDomain: 'app' })
    api.smotretProbeDomains.mockResolvedValue([
      { domain: 'app', state: 'http-error', status: 200, ms: 40 },
      { domain: 'co', state: 'http-error', status: 204, ms: 40 },
      { domain: 'org', state: 'http-error', status: 404, ms: 40 }
    ])
    await wrapper.find('[data-testid="smotret-test-connection"]').trigger('click')
    await flushPromises()
    expect(cell(wrapper, 'app')).toBe('Answered HTTP 200, but not as the API')
    expect(cell(wrapper, 'co')).toBe('Answered HTTP 204, but not as the API')
    expect(cell(wrapper, 'org')).toBe('Answered HTTP 404')
  })

  it('Work offline: every row reads "Offline (Work offline is on)"', async () => {
    const wrapper = await mountTab({ smotretDomain: 'app' })
    api.smotretProbeDomains.mockResolvedValue(
      (['app', 'co', 'org'] as const).map((domain) => ({
        domain,
        state: 'offline',
        offlineMode: 'offline-manual'
      }))
    )
    await wrapper.find('[data-testid="smotret-test-connection"]').trigger('click')
    await flushPromises()
    for (const d of ['app', 'co', 'org'] as const) {
      expect(cell(wrapper, d)).toBe('Offline (Work offline is on)')
    }
  })

  // Review of #801: offline-auto refuses the probe too; picking an address
  // is the recovery path, since `smotret:set-domain` probes again.
  it('offline-auto: every row reads "Offline — pick an address to retry"', async () => {
    const wrapper = await mountTab({ smotretDomain: 'app' })
    api.smotretProbeDomains.mockResolvedValue(
      (['app', 'co', 'org'] as const).map((domain) => ({
        domain,
        state: 'offline',
        offlineMode: 'offline-auto'
      }))
    )
    await wrapper.find('[data-testid="smotret-test-connection"]').trigger('click')
    await flushPromises()
    for (const d of ['app', 'co', 'org'] as const) {
      expect(cell(wrapper, d)).toBe('Offline — pick an address to retry')
    }
  })

  it('a rejected probe shows the error with Try again, which probes again', async () => {
    const wrapper = await mountTab({ smotretDomain: 'app' })
    api.smotretProbeDomains.mockRejectedValueOnce(new Error('boom'))
    await wrapper.find('[data-testid="smotret-test-connection"]').trigger('click')
    await flushPromises()
    const error = wrapper.find('[data-testid="smotret-probe-error"]')
    expect(error.text()).toContain("Couldn't test the addresses: boom")
    expect(radio(wrapper, 'co').element.disabled).toBe(false)
    await error.find('button').trigger('click')
    await flushPromises()
    expect(api.smotretProbeDomains).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="smotret-probe-error"]').exists()).toBe(false)
  })

  it("each row shows its developers' hint, with the default on .app", async () => {
    const wrapper = await mountTab({})
    const rows = wrapper.findAll('.domain-row')
    expect(rows.map((r) => r.attributes('data-domain'))).toEqual(['app', 'co', 'org'])
    expect(rows.map((r) => r.find('.domain-hint').text())).toEqual([
      'From Russia — works without a VPN · default',
      'Outside Russia',
      'Outside Russia'
    ])
    expect(rows.map((r) => r.find('.sr-label').text())).toEqual([
      'smotret-anime.app',
      'smotret-anime.co',
      'smotret-anime.org'
    ])
  })

  it('the token group no longer names a host', async () => {
    const wrapper = await mountTab({})
    const groups = wrapper.findAll('.set-group')
    expect(groups).toHaveLength(2)
    expect(groups[1].find('h3').text()).toBe('Anime 365 API token')
    expect(groups[1].text()).toContain('The same token works on every address.')
    expect(groups[1].text()).not.toContain('smotret-anime')
  })
})
