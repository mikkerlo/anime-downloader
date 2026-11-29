// The Recently viewed router (#771): main owns `recentlyViewed` and every
// channel answers with the normalized list.
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { ipcMain } from 'electron'
import { CHANNELS } from '../../src/shared/ipc/channels'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import { register } from '../../src/main/ipc/recently-viewed.ipc'
import { STORE_DEFAULTS } from '../../src/main/store/defaults'
import { PERSISTED_STORE_KEYS } from '../../src/main/store/keys'

function anime(id: number, extra: Record<string, unknown> = {}): AnimeSearchResult {
  return {
    id,
    title: `Anime ${id}`,
    titles: { romaji: `Anime ${id}` },
    posterUrlSmall: `https://example.invalid/${id}.jpg`,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2024,
    season: 'spring',
    ...extra
  } as AnimeSearchResult
}

function rig(seed: Record<string, unknown> = {}) {
  ;(ipcMain.handle as Mock).mockClear()
  const store = new InMemoryStorage({
    ...(structuredClone(STORE_DEFAULTS) as Record<string, unknown>),
    library: { 9: anime(9) },
    watchProgress: { '9:1': { position: 1, duration: 2, updatedAt: 3 } },
    ...seed
  })
  let clock = 1000
  register({ store, now: () => clock })
  const handlers = new Map<string, (...args: unknown[]) => unknown>(
    (ipcMain.handle as Mock).mock.calls.map(([channel, handler]) => [channel, handler])
  )
  const invoke = async <T = RecentlyViewedEntry[]>(channel: string, ...args: unknown[]) =>
    (await handlers.get(channel)!({}, ...args)) as T
  return {
    store,
    invoke,
    tick: (to: number) => {
      clock = to
    }
  }
}

const ids = (list: RecentlyViewedEntry[]): number[] => list.map((e) => e.animeId)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('recently-viewed IPC', () => {
  it('record then list round-trips, stamped by the injected clock', async () => {
    const r = rig()
    const recorded = await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(1), 11)
    r.tick(2000)
    await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(2, { descriptions: [] }), null)

    const list = await r.invoke(CHANNELS.RECENTLY_VIEWED_LIST)
    expect(recorded).toEqual([{ animeId: 1, malId: 11, anime: anime(1), viewedAt: 1000 }])
    expect(list).toEqual([
      { animeId: 2, malId: null, anime: anime(2), viewedAt: 2000 },
      { animeId: 1, malId: 11, anime: anime(1), viewedAt: 1000 }
    ])
    expect(r.store.get('recentlyViewed')).toEqual(list)
  })

  it('re-recording a title moves it to the top with one row', async () => {
    const r = rig()
    await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(1), null)
    r.tick(2000)
    await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(2), null)
    r.tick(3000)
    const list = await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(1), null)
    expect(ids(list)).toEqual([1, 2])
    expect(list[0].viewedAt).toBe(3000)
  })

  it.each([0, -1, '7', 1.5, undefined])(
    'record with anime.id %j throws and writes nothing',
    async (id) => {
      const r = rig({ recentlyViewed: [] })
      await expect(
        r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, { ...anime(1), id }, null)
      ).rejects.toThrow(/positive integer anime id/)
      await expect(r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, null, null)).rejects.toThrow()
      expect(r.store.get('recentlyViewed')).toEqual([])
    }
  )

  it('remove drops only that id', async () => {
    const r = rig()
    for (const id of [1, 2, 3]) {
      r.tick(id)
      await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(id), null)
    }
    const list = await r.invoke(CHANNELS.RECENTLY_VIEWED_REMOVE, 2)
    expect(ids(list)).toEqual([3, 1])
    expect(ids(r.store.get('recentlyViewed') as RecentlyViewedEntry[])).toEqual([3, 1])
  })

  it('clear empties the list', async () => {
    const r = rig()
    await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(1), null)
    expect(await r.invoke(CHANNELS.RECENTLY_VIEWED_CLEAR)).toEqual([])
    expect(r.store.get('recentlyViewed')).toEqual([])
    expect(await r.invoke(CHANNELS.RECENTLY_VIEWED_LIST)).toEqual([])
  })

  it('list normalizes a corrupt stored value', async () => {
    const r = rig({
      recentlyViewed: [
        { animeId: 1, malId: null, anime: anime(1), viewedAt: 10 },
        { animeId: 'x', anime: anime(2), viewedAt: 99 },
        { animeId: 3, malId: 30, anime: anime(3, { episodes: [] }), viewedAt: 20 },
        { animeId: 1, malId: null, anime: anime(1), viewedAt: 50 },
        { animeId: 4, viewedAt: 5 }
      ]
    })
    expect(await r.invoke(CHANNELS.RECENTLY_VIEWED_LIST)).toEqual([
      { animeId: 3, malId: 30, anime: anime(3), viewedAt: 20 },
      { animeId: 1, malId: null, anime: anime(1), viewedAt: 10 }
    ])
    expect(
      (await rig({ recentlyViewed: 'junk' }).invoke(CHANNELS.RECENTLY_VIEWED_LIST)).length
    ).toBe(0)
  })

  it('no handler touches any key other than recentlyViewed', async () => {
    const r = rig()
    const others = PERSISTED_STORE_KEYS.filter((k) => k !== 'recentlyViewed')
    const snapshot = (): string =>
      JSON.stringify(Object.fromEntries(others.map((k) => [k, r.store.get(k)])))
    const before = snapshot()

    await r.invoke(CHANNELS.RECENTLY_VIEWED_LIST)
    await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(9), 90)
    await r.invoke(CHANNELS.RECENTLY_VIEWED_RECORD, anime(1), null)
    await r.invoke(CHANNELS.RECENTLY_VIEWED_REMOVE, 9)
    await r.invoke(CHANNELS.RECENTLY_VIEWED_CLEAR)

    expect(snapshot()).toBe(before)
  })
})
