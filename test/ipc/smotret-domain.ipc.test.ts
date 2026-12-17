// `smotret:set-domain` and `smotret:probe-domains` (#801). The domain is
// applied to every following request; `set-setting` refuses the key, so this
// channel is its only writer.
import { describe, it, expect, afterEach, vi, type Mock } from 'vitest'
import { ipcMain } from 'electron'
import { CHANNELS } from '../../src/shared/ipc/channels'
import { register as registerAnime } from '../../src/main/ipc/anime.ipc'
import { register as registerSettings } from '../../src/main/ipc/settings.ipc'
import type { AppDeps } from '../../src/main/ipc/index'
import { SmotretApi } from '../../src/main/smotret-api'
import { getSmotretDomain, setSmotretDomain, smotretApiBase } from '../../src/main/lib/api-bases'
import { setOfflineCheck } from '../../src/main/lib/net'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import { STORE_DEFAULTS } from '../../src/main/store/defaults'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const realFetch = global.fetch

function rig(mode: OfflineMode = 'online') {
  ;(ipcMain.handle as Mock).mockClear()
  const store = new InMemoryStorage({
    ...(structuredClone(STORE_DEFAULTS) as Record<string, unknown>),
    token: 'secret-tok'
  })
  const retryNow = vi.fn(async () => ({ mode: 'online' }))
  const offlineService = { getState: () => ({ mode }), retryNow }
  const smotretApi = new SmotretApi(() => store.get('token') as string)
  const deps = { store, smotretApi, offlineService } as unknown as AppDeps
  registerAnime(deps)
  registerSettings(deps)
  const handlers = new Map<string, Handler>(
    (ipcMain.handle as Mock).mock.calls.map(([channel, handler]) => [channel, handler])
  )
  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> =>
    handlers.get(channel)!({}, ...args)
  return { store, retryNow, invoke }
}

afterEach(() => {
  global.fetch = realFetch
  setOfflineCheck(null)
  setSmotretDomain('app')
})

describe('smotret:set-domain (#801)', () => {
  it("'org' writes smotretDomain, moves the API base and returns the applied domain", async () => {
    const r = rig()
    expect(await r.invoke(CHANNELS.SMOTRET_SET_DOMAIN, 'org')).toBe('org')
    expect(r.store.get('smotretDomain')).toBe('org')
    expect(getSmotretDomain()).toBe('org')
    expect(smotretApiBase()).toBe('https://smotret-anime.org/api')
  })

  it.each(['ru', 'com', 'CO', '', null, 42])(
    'rejects %j, leaving the store and the base unchanged',
    async (bad) => {
      const r = rig()
      await r.invoke(CHANNELS.SMOTRET_SET_DOMAIN, 'co')
      await expect(r.invoke(CHANNELS.SMOTRET_SET_DOMAIN, bad)).rejects.toThrow(/unknown domain/)
      expect(r.store.get('smotretDomain')).toBe('co')
      expect(smotretApiBase()).toBe('https://smotret-anime.co/api')
    }
  )

  it('in offline-auto it probes again once', async () => {
    const r = rig('offline-auto')
    await r.invoke(CHANNELS.SMOTRET_SET_DOMAIN, 'co')
    expect(r.retryNow).toHaveBeenCalledTimes(1)
  })

  it('online or in Work offline it does not', async () => {
    for (const mode of ['online', 'offline-manual'] as const) {
      const r = rig(mode)
      await r.invoke(CHANNELS.SMOTRET_SET_DOMAIN, 'co')
      expect(r.retryNow, mode).not.toHaveBeenCalled()
    }
  })

  it("set-setting('smotretDomain', 'co') rejects naming smotret:set-domain, and main stays put", async () => {
    const r = rig()
    await expect(r.invoke(CHANNELS.SET_SETTING, 'smotretDomain', 'co')).rejects.toThrow(
      /use smotret:set-domain/
    )
    expect(r.store.get('smotretDomain')).toBe('app')
    expect(smotretApiBase()).toBe('https://smotret-anime.app/api')
  })
})

describe('smotret:probe-domains (#801)', () => {
  it('probes all three without the stored token, one row each', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }))
    global.fetch = fetchSpy as unknown as typeof fetch
    const r = rig()
    const rows = (await r.invoke(CHANNELS.SMOTRET_PROBE_DOMAINS)) as SmotretDomainProbe[]
    expect(rows.map((row) => [row.domain, row.state])).toEqual([
      ['app', 'ok'],
      ['co', 'ok'],
      ['org', 'ok']
    ])
    const urls = fetchSpy.mock.calls.map((c) => String((c as unknown[])[0]))
    expect(urls).toHaveLength(3)
    for (const url of urls) {
      expect(url).not.toContain('access_token')
      expect(url).not.toContain('secret-tok')
    }
  })

  it('reads which offline state refused it from the offline service', async () => {
    setOfflineCheck(() => true)
    const r = rig('offline-auto')
    const rows = (await r.invoke(CHANNELS.SMOTRET_PROBE_DOMAINS)) as SmotretDomainProbe[]
    expect(rows.map((row) => row.offlineMode)).toEqual([
      'offline-auto',
      'offline-auto',
      'offline-auto'
    ])
  })
})
