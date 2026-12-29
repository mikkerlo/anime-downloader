// `tracker:get-history` (#864): the argument checks, and the service's answer
// passed on as it is.
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest'
import { ipcMain } from 'electron'
import { CHANNELS } from '../../src/shared/ipc/channels'
import { register } from '../../src/main/ipc/trackers.ipc'
import type { AppDeps } from '../../src/main/ipc/index'
import { InMemoryStorage } from '../helpers/in-memory-storage'

function handler(deps: Partial<AppDeps> = {}): (...args: unknown[]) => Promise<unknown> {
  ;(ipcMain.handle as unknown as Mock).mockClear()
  register({
    store: new InMemoryStorage(),
    trackerRates: {},
    trackerLifecycle: {},
    trackerAuth: {},
    trackerChoices: {},
    shikimoriSyncService: {},
    lookupByMalIds: vi.fn(),
    offlineService: { isOffline: () => false },
    ...deps
  } as unknown as AppDeps)
  const found = (ipcMain.handle as unknown as Mock).mock.calls.find(
    ([c]) => c === CHANNELS.TRACKER_GET_HISTORY
  )
  return async (...args) => found![1]({}, ...args)
}

const get = vi.fn()
beforeEach(() => get.mockReset())

describe('tracker:get-history', () => {
  it.each([
    ['simkl', 1],
    [undefined, 1],
    ['shikimori', 0],
    ['shikimori', 31],
    ['shikimori', 1.5],
    ['shikimori', '2'],
    ['shikimori', undefined]
  ])('refuses %s, page %s', async (id, page) => {
    const call = handler({ trackerHistory: { get, sources: () => [] } })
    await expect(call(id, page)).rejects.toThrow(/Unknown tracker|Invalid history page/)
    expect(get).not.toHaveBeenCalled()
  })

  it('passes the service’s result through, up to the last page', async () => {
    const result = { trackerId: 'anilist', page: 30 }
    get.mockResolvedValue(result)
    const call = handler({ trackerHistory: { get, sources: () => [] } })
    expect(await call('anilist', 30)).toBe(result)
    expect(get).toHaveBeenCalledWith('anilist', 30)
  })

  it('without the service: empty', async () => {
    expect(await handler()('shikimori', 1)).toEqual({
      trackerId: 'shikimori',
      page: 1,
      data: [],
      hasMore: false,
      fetchedAt: null,
      stale: false,
      status: 'ok'
    })
  })
})
