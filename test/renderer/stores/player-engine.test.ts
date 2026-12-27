import { beforeEach, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { usePlayerEngineStore } from '../../../src/renderer/src/stores/player-engine'

function api(playerMode: unknown, status: () => Promise<MpvStatus>): void {
  ;(globalThis as unknown as { window: unknown }).window = {
    api: { getSetting: async () => playerMode, mpvGetStatus: status }
  }
}
beforeEach(() => setActivePinia(createPinia()))

it('uses mpv when it is chosen and can run', async () => {
  api('mpv', async () => ({ state: 'not-loaded' }))
  const store = usePlayerEngineStore()
  expect(store.usesMpv).toBe(false)
  await store.load()
  expect(store.usesMpv).toBe(true)
  expect(store.takeNotice()).toBe('')
  store.mpvStatus = { state: 'failed', reason: 'gone' }
  expect(store.usesMpv).toBe(false)
})

it('keeps the mode when the status can’t be read', async () => {
  api('mpv', async () => Promise.reject(new Error('no answer')))
  const store = usePlayerEngineStore()
  await store.load()
  expect(store.mode).toBe('mpv')
  expect(store.usesMpv).toBe(false)
  expect(store.takeNotice()).toContain('no answer')
  expect(store.takeNotice()).toBe('')
})

it('keeps what an open or a test found out through the next read', async () => {
  api('mpv', async () => ({ state: 'not-loaded' }))
  const store = usePlayerEngineStore()
  await store.load()
  store.setMpvStatus({ state: 'failed', reason: 'blocked' })
  await store.load()
  expect(store.usesMpv).toBe(false)
  expect(store.takeNotice()).toBe('blocked')
})

it('is the system player with nothing saved, and has nothing to say there', async () => {
  api(null, async () => ({ state: 'unsupported-platform' }))
  const store = usePlayerEngineStore()
  await store.load()
  expect(store.mode).toBe('system')
  expect(store.takeNotice()).toBe('')
})
