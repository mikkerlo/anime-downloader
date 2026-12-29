// The Activity history service (#864): one tracker's page, its page 1
// snapshot, and its states, over fake providers and the real snapshot files.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createTrackerHistory } from '../../src/main/services/trackers/history'
import {
  createDisplaySnapshots,
  type SnapshotRecord
} from '../../src/main/trackers/display-snapshots'
import type { ShikiUserHistoryRow } from '../../src/main/shikimori'
import { STORE_DEFAULTS } from '../../src/main/store/defaults'
import { InMemoryStorage } from '../helpers/in-memory-storage'

const ME = { id: 7, nickname: 'me', avatar: '' }
const AL_ME = { id: 5001, nickname: 'alice', avatar: '' }

type Sections = { history: SnapshotRecord<TrackerHistoryEntry[]> }

function shikiRow(id: number, over: Partial<ShikiUserHistoryRow> = {}): ShikiUserHistoryRow {
  return {
    id,
    createdAt: '2026-12-20T10:00:00.000+03:00',
    description: 'Добавлено в список',
    malId: 100 + id,
    animeName: `Аниме ${id}`,
    names: { ru: `Аниме ${id}`, romaji: `Anime ${id}` },
    animeImage: 'https://shikimori.io/i.jpg',
    ...over
  }
}

const alRow = (id: number, idMal: number | null) => ({
  id,
  status: 'watched episode',
  progress: '1 - 3',
  createdAt: 1764100000,
  media: { id: 900 + id, idMal, title: { romaji: `Romaji ${id}` }, coverImage: { large: 'c.jpg' } }
})

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-history-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function rig(seed: Record<string, unknown> = {}) {
  const store = new InMemoryStorage({
    ...(structuredClone(STORE_DEFAULTS) as Record<string, unknown>),
    shikimoriUser: ME,
    anilistUser: AL_ME,
    ...seed
  })
  const snapshotsOf = (key: string) =>
    createDisplaySnapshots<Sections>({
      path: path.join(dir, `${key}.json`),
      sections: ['history'],
      currentUserId: () => (store.get(key) as { id: number } | null)?.id,
      label: '[test]',
      revive: { history: (s, userId) => ({ ...s, userId }) }
    })
  const shSnapshots = snapshotsOf('shikimoriUser')
  const alSnapshots = snapshotsOf('anilistUser')
  const shikimori = {
    auth: vi.fn(async () => ({ token: 's', userId: ME.id })),
    getHistory: vi.fn(async (_s: unknown, _page: number) => ({
      rows: [shikiRow(2), shikiRow(1)],
      hasMore: true
    }))
  }
  const anilist = {
    auth: vi.fn(async () => ({ token: 'a', userId: AL_ME.id })),
    getHistory: vi.fn(async (_s: unknown, _page: number) => ({
      rows: [alRow(2, 21), alRow(1, null)] as unknown[],
      hasMore: false
    }))
  }
  const state = { offline: false }
  const lookupByMalIds = vi.fn(async (ids: number[]) =>
    Object.fromEntries(ids.map((id) => [id, { id: id * 10 } as unknown as AnimeSearchResult]))
  )
  const warn = vi.fn()
  const history = createTrackerHistory({
    store: store as never,
    shikimori: {
      provider: shikimori as never,
      sync: {
        getCachedHistory: () => shSnapshots.get('history'),
        setCachedHistory: (userId, data) => {
          const record = { data, fetchedAt: Date.now(), userId }
          shSnapshots.put('history', record)
          return record
        }
      }
    },
    anilist: { provider: anilist as never, snapshots: alSnapshots as never },
    lookupByMalIds,
    isOffline: () => state.offline,
    log: { warn }
  })
  const file = (key: string): string => path.join(dir, `${key}.json`)
  return { store, shikimori, anilist, state, lookupByMalIds, warn, history, file }
}

describe('a page', () => {
  it('Shikimori: typed actions, one smotret lookup, and page 1 kept for the user', async () => {
    const r = rig()
    const res = await r.history.get('shikimori', 1)
    expect(res).toMatchObject({
      trackerId: 'shikimori',
      page: 1,
      hasMore: true,
      stale: false,
      status: 'ok'
    })
    expect(res.data[0]).toEqual({
      source: 'shikimori',
      id: 2,
      createdAt: '2026-12-20T10:00:00.000+03:00',
      action: { kind: 'added' },
      malId: 102,
      animeName: 'Аниме 2',
      names: { ru: 'Аниме 2', romaji: 'Anime 2' },
      animeImage: 'https://shikimori.io/i.jpg',
      smotretAnime: { id: 1020 },
      titleUrl: 'https://shikimori.io/animes/102'
    })
    expect(r.lookupByMalIds.mock.calls).toEqual([[[102, 101]]])
    const saved = JSON.parse(fs.readFileSync(r.file('shikimoriUser'), 'utf8'))
    expect(saved).toMatchObject({ userId: ME.id, history: { fetchedAt: res.fetchedAt } })
    expect(saved.history.data).toHaveLength(2)
  })

  it('AniList: unix seconds, a title without a MAL id kept and not looked up', async () => {
    const r = rig()
    const res = await r.history.get('anilist', 1)
    expect(res.data).toMatchObject([
      { id: 2, malId: 21, action: { kind: 'episode-range', from: 1, to: 3 } },
      { id: 1, malId: null, smotretAnime: null, titleUrl: 'https://anilist.co/anime/901' }
    ])
    expect(res.data[0].createdAt).toBe(new Date(1764100000 * 1000).toISOString())
    expect(r.lookupByMalIds.mock.calls).toEqual([[[21]]])
  })

  it('later pages are never kept', async () => {
    const r = rig()
    await r.history.get('shikimori', 2)
    expect(r.shikimori.getHistory).toHaveBeenCalledWith({ token: 's', userId: ME.id }, 2)
    expect(fs.existsSync(r.file('shikimoriUser'))).toBe(false)
  })

  it('a failed smotret lookup costs only the join', async () => {
    const r = rig()
    r.lookupByMalIds.mockRejectedValue(new Error('down'))
    const res = await r.history.get('shikimori', 1)
    expect(res.status).toBe('ok')
    expect(res.data.map((e) => e.smotretAnime)).toEqual([null, null])
  })

  it('logs an unknown wording once, whatever its numbers', async () => {
    const r = rig()
    r.shikimori.getHistory.mockResolvedValue({
      rows: [
        shikiRow(2, { description: 'Новое действие <b>5</b>' }),
        shikiRow(1, { description: 'Новое действие <b>6</b>' })
      ],
      hasMore: false
    })
    const res = await r.history.get('shikimori', 1)
    expect(res.data[0].action).toEqual({ kind: 'other', text: 'Новое действие 5' })
    expect(r.warn.mock.calls).toEqual([
      ['[shikimori] history: unknown description "Новое действие N"']
    ])
  })
})

describe('the sources', () => {
  it('MyAnimeList and a disconnected tracker answer empty, with no request', async () => {
    const r = rig({ anilistUser: null, myanimelistUser: { id: 3, nickname: 'mal' } })
    expect(r.history.sources()).toEqual(['shikimori'])
    for (const id of ['mal', 'anilist'] as const) {
      expect(await r.history.get(id, 1)).toEqual({
        trackerId: id,
        page: 1,
        data: [],
        hasMore: false,
        fetchedAt: null,
        stale: false,
        status: 'ok'
      })
    }
    expect(r.anilist.auth).not.toHaveBeenCalled()
  })
})

describe('when page 1 can’t be read', () => {
  it('offline: the snapshot, stale and with nothing known after it, and no request', async () => {
    const r = rig()
    const fresh = await r.history.get('shikimori', 1)
    r.state.offline = true
    r.shikimori.auth.mockClear()
    expect(await r.history.get('shikimori', 1)).toEqual({ ...fresh, stale: true, hasMore: false })
    expect(r.shikimori.auth).not.toHaveBeenCalled()
  })

  it('offline with no snapshot: an empty stale answer', async () => {
    const r = rig()
    r.state.offline = true
    expect(await r.history.get('shikimori', 1)).toMatchObject({
      data: [],
      fetchedAt: null,
      stale: true,
      status: 'ok'
    })
  })

  it.each(['shikimori', 'anilist'] as const)(
    '%s, a failed fetch: the snapshot and the error',
    async (id) => {
      const r = rig()
      r[id].getHistory.mockRejectedValueOnce(new Error('first'))
      expect(await r.history.get(id, 1)).toMatchObject({
        data: [],
        fetchedAt: null,
        stale: true,
        status: 'error',
        error: 'first'
      })
      const fresh = await r.history.get(id, 1)
      r[id].getHistory.mockRejectedValueOnce(new Error('boom'))
      expect(await r.history.get(id, 1)).toEqual({
        ...fresh,
        stale: true,
        hasMore: false,
        status: 'error',
        error: 'boom'
      })
    }
  )

  it('an expired session says so next to what the cache served', async () => {
    const r = rig()
    await r.history.get('shikimori', 1)
    // The refused refresh inside `auth` is what sets the flag.
    r.shikimori.auth.mockImplementation(async () => {
      r.store.set('shikimoriSessionExpired', true)
      throw new Error('expired')
    })
    const res = await r.history.get('shikimori', 1)
    expect(res).toMatchObject({ status: 'error', sessionExpired: true, stale: true })
    expect(res.data).toHaveLength(2)
  })
})

describe('when a later page can’t be read', () => {
  it('offline or failed: no rows and an error, never the snapshot', async () => {
    const r = rig()
    await r.history.get('shikimori', 1)
    r.shikimori.getHistory.mockRejectedValueOnce(new Error('boom'))
    const failed = { data: [], fetchedAt: null, hasMore: false, stale: false, status: 'error' }
    expect(await r.history.get('shikimori', 2)).toMatchObject({ ...failed, error: 'boom' })
    r.state.offline = true
    expect(await r.history.get('shikimori', 2)).toMatchObject({
      ...failed,
      error: 'You are offline'
    })
  })
})

it('an account switch during the read keeps and shows nothing of the old user’s', async () => {
  const r = rig()
  r.shikimori.getHistory.mockImplementation(async () => {
    r.store.set('shikimoriUser', { ...ME, id: 8 })
    return { rows: [shikiRow(1)], hasMore: true }
  })
  expect(await r.history.get('shikimori', 1)).toMatchObject({ data: [], hasMore: false })
  expect(fs.existsSync(r.file('shikimoriUser'))).toBe(false)
})
