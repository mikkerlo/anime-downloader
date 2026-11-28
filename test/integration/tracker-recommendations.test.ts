// For You from AniList and MyAnimeList (#711), through `tracker:get-recommendations`:
// the real AniList provider, client and limiter against a fixture world, the
// real MAL tracker against the fake MAL, the real lifecycle, sync instances,
// fan-out and `trackerRates`, the builder as `index.ts` builds it, and the
// `tracker:*` and `shikimori:*` routers on the mocked `ipcMain`. AniList's
// three id spaces all differ: MAL id `m`, media id `100 + m`, list-entry id
// `9000 + m`, so a batch keyed on MAL ids or on `remoteId` fails.
import { describe, it, expect, afterEach, beforeEach, vi, type Mock } from 'vitest'
import { ipcMain } from 'electron'
import { CHANNELS, EVENT_CHANNELS } from '../../src/shared/ipc/channels'
import { STORE_DEFAULTS } from '../../src/main/store/defaults'
import { createCredentialVault } from '../../src/main/trackers/credential-vault'
import { createTrackerLifecycle } from '../../src/main/trackers/lifecycle'
import { createTrackerFanOut } from '../../src/main/services/trackers/fan-out'
import { createTrackerRates } from '../../src/main/services/trackers/rates'
import type { TrackerSyncService } from '../../src/main/services/trackers/sync'
import { createAniListLimiter } from '../../src/main/trackers/anilist/limiter'
import { deadTokenError } from '../../src/main/trackers/anilist/client'
import {
  createAniListProvider,
  type AniListRecommendationMedia,
  type AniListUser
} from '../../src/main/trackers/anilist/provider'
import { createAniListSyncService } from '../../src/main/trackers/anilist/sync'
import { createAniListRecommendationSource } from '../../src/main/trackers/anilist/recommendations'
import { createMalTracker } from '../../src/main/trackers/mal'
import { createMalClient } from '../../src/main/trackers/mal/client'
import { malRateCache, type MalCachedRow } from '../../src/main/trackers/mal/provider'
import { createMalRecommendationSource } from '../../src/main/trackers/mal/recommendations'
import { shikimoriRateCache } from '../../src/main/trackers/shikimori.provider'
import {
  createTrackerRecommendations,
  RECS_ENRICH_LIMIT,
  type TrackerRecommendations
} from '../../src/main/trackers/recommendations'
import { register as registerTrackers } from '../../src/main/ipc/trackers.ipc'
import type { AppDeps } from '../../src/main/ipc/index'
import {
  ALICE,
  createAniListWorld,
  type AniListWorld,
  type WorldEntry
} from '../helpers/anilist-server'
import { api, installFakeMal, type FakeMal, type MalCall } from '../helpers/fake-mal'
import { MAL_USER, malCreds } from '../helpers/mal-tracker'
import { createFakeSafeStorage } from '../helpers/fake-safe-storage'
import { InMemoryStorage } from '../helpers/in-memory-storage'

const shiki = {
  ensureFreshToken: vi.fn(),
  getSimilar: vi.fn(),
  getFranchise: vi.fn(),
  getAnimeDetails: vi.fn(),
  getOngoingRanked: vi.fn()
}

vi.mock('../../src/main/shikimori', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/shikimori')>(
    '../../src/main/shikimori'
  )
  return {
    ...actual,
    ensureFreshToken: (...a: unknown[]) => shiki.ensureFreshToken(...a),
    getSimilar: (...a: unknown[]) => shiki.getSimilar(...a),
    getFranchise: (...a: unknown[]) => shiki.getFranchise(...a),
    getAnimeDetails: (...a: unknown[]) => shiki.getAnimeDetails(...a),
    getOngoingRanked: (...a: unknown[]) => shiki.getOngoingRanked(...a)
  }
})

import { register as registerShikimori } from '../../src/main/ipc/shikimori.ipc'

const quiet = { log: () => {}, warn: () => {} }
const channels = {
  rateUpdated: EVENT_CHANNELS.TRACKER_RATE_UPDATED,
  ratesRefreshed: EVENT_CHANNELS.TRACKER_RATES_REFRESHED,
  syncStatus: EVENT_CHANNELS.TRACKER_SYNC_STATUS,
  offlineQueueChanged: EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED
}

// ---- AniList's world ---------------------------------------------------------

const mediaId = (mal: number): number => 100 + mal

/** A list entry: MAL id `mal`, media id `100 + mal`, list-entry id `9000 + mal`. */
const alEntry = (mal: number, score: number, status = 'COMPLETED'): WorldEntry => ({
  id: 9000 + mal,
  mediaId: mediaId(mal),
  idMal: mal,
  status,
  score,
  progress: 12,
  repeat: 0,
  updatedAt: 1
})

type Edge = { relationType: string; node: { id?: number; idMal: number; type: string } }

/** A recommendation / airing media with MAL id `mal`. */
const alMedia = (
  mal: number,
  over: Partial<AniListRecommendationMedia> & { continues?: number[] } = {}
): AniListRecommendationMedia => {
  const { continues = [], ...rest } = over
  return {
    id: mediaId(mal),
    idMal: mal,
    type: 'ANIME',
    title: { romaji: `Rec ${mal}`, english: null },
    coverImage: { large: `https://s4.anilist.co/cover/${mal}.jpg` },
    format: 'TV',
    averageScore: 70,
    genres: ['Action'],
    isAdult: false,
    relations: {
      edges: continues.map((m) => ({
        relationType: 'PREQUEL',
        node: { idMal: m, type: 'ANIME' }
      }))
    },
    ...rest
  }
}

interface AniListRecsWorld {
  /** Each seed's own edges and recommendations, by its MAL id. */
  seeds: Map<number, { edges: Edge[]; recs: (AniListRecommendationMedia | null)[] }>
  airing: AniListRecommendationMedia[]
  /** Set to hold the next `Recommendations` reply until `release()`. */
  hold: boolean
  release: () => void
  airingFails: boolean
}

// ---- MAL's world -------------------------------------------------------------

const malRow = (id: number, score: number, status = 'completed'): MalCachedRow => ({
  node: { id, title: `MAL ${id}` },
  list_status: { status: status as never, score, num_episodes_watched: 12, is_rewatching: false },
  smotretAnime: null
})

interface MalRecsWorld {
  seeds: Map<number, { recs: number[]; related?: { id: number; relation_type: string }[] }>
  airing: { id: number; genres: string[]; mean: number }[]
  details: Map<number, { genres: string[]; mean: number }>
  list: MalCachedRow[]
  hold: boolean
  release: () => void
}

// ---- The rig -----------------------------------------------------------------

let world: AniListWorld | null = null
let fakeMal: FakeMal | null = null
afterEach(() => {
  world?.server.restore()
  world = null
  fakeMal?.restore()
  fakeMal = null
})

beforeEach(() => {
  shiki.ensureFreshToken.mockReset().mockResolvedValue('access-token')
  shiki.getFranchise.mockReset().mockResolvedValue({ links: [], nodes: [], current_id: 0 })
  shiki.getSimilar.mockReset().mockResolvedValue([])
  shiki.getAnimeDetails.mockReset().mockResolvedValue({ genres: [] })
  shiki.getOngoingRanked.mockReset().mockResolvedValue([])
})

interface RigOptions {
  seed?: Record<string, unknown>
  /** AniList signed in with these list entries (the world answers the list read). */
  anilist?: WorldEntry[]
  anilistUser?: AniListUser | Omit<AniListUser, 'displayAdultContent'>
  /** MAL signed in with these list rows. */
  mal?: MalCachedRow[]
  /** Shikimori signed in with these MAL ids rated. */
  shikimori?: { malId: number; score?: number; status?: string }[]
}

async function rig(opts: RigOptions) {
  const store = new InMemoryStorage({
    ...(structuredClone(STORE_DEFAULTS) as Record<string, unknown>),
    installId: 'pc',
    ...opts.seed
  })
  const safe = createFakeSafeStorage({ async: false })
  const vault = createCredentialVault({ store, safeStorage: safe.holder, warn: () => {} })
  const broadcast = vi.fn()
  const lookupByMalIds = vi.fn(async () => ({}))

  // AniList's For You operations, on top of the world's list and id map.
  const al: AniListRecsWorld = {
    seeds: new Map(),
    airing: [],
    hold: false,
    release: () => {},
    airingFails: false
  }
  if (opts.anilist) {
    world = createAniListWorld({
      entries: opts.anilist,
      route: (call) => {
        if (call.operation === 'Recommendations') {
          const ids = (call.variables.ids as number[]) ?? []
          const media = ids.flatMap((id) => {
            const mal = id - 100
            const s = al.seeds.get(mal)
            if (!s) return []
            return [
              {
                id,
                idMal: mal,
                relations: { edges: s.edges },
                recommendations: { nodes: s.recs.map((r) => ({ mediaRecommendation: r })) }
              }
            ]
          })
          const reply = { body: { data: { Page: { media } } } }
          if (!al.hold) return reply
          al.hold = false
          return new Promise((resolve) => {
            al.release = () => resolve(reply)
          })
        }
        if (call.operation === 'AiringPool') {
          if (al.airingFails)
            return { status: 500, body: { errors: [{ message: 'boom', status: 500 }] } }
          return { body: { data: { Page: { media: al.airing } } } }
        }
        return undefined
      }
    })
    store.set('anilistUser', opts.anilistUser ?? ALICE)
    await vault.write('anilistCredentials', { accessToken: 'tok-alice', expiresAt: null })
  }

  // MAL's: per-seed reads, details reads and the airing ranking.
  const ml: MalRecsWorld = {
    seeds: new Map(),
    airing: [],
    details: new Map(),
    list: opts.mal ?? [],
    hold: false,
    release: () => {}
  }
  if (opts.mal) {
    fakeMal = installFakeMal()
    fakeMal.on('GET', /\/v2\/anime\/\d+$/, (call: MalCall) => {
      const id = Number(call.url.pathname.split('/').pop())
      const fields = call.url.searchParams.get('fields') ?? ''
      if (fields === 'recommendations,related_anime') {
        const s = ml.seeds.get(id) ?? { recs: [] }
        const reply = {
          json: {
            id,
            recommendations: s.recs.map((r) => ({ node: { id: r, title: `MAL rec ${r}` } })),
            related_anime: (s.related ?? []).map((r) => ({
              node: { id: r.id, title: `MAL ${r.id}` },
              relation_type: r.relation_type
            }))
          }
        }
        if (!ml.hold) return reply
        ml.hold = false
        return new Promise((resolve) => {
          ml.release = () => resolve(reply)
        })
      }
      const d = ml.details.get(id) ?? { genres: [], mean: 0 }
      return {
        json: {
          id,
          title: `MAL ${id}`,
          mean: d.mean,
          media_type: 'tv',
          genres: d.genres.map((name, i) => ({ id: i + 1, name }))
        }
      }
    })
    fakeMal.on('GET', api('/anime/ranking'), () => ({
      json: {
        data: ml.airing.map((a) => ({
          node: {
            id: a.id,
            title: `Airing ${a.id}`,
            mean: a.mean,
            media_type: 'tv',
            genres: a.genres.map((name, i) => ({ id: i + 1, name }))
          }
        }))
      }
    }))
    fakeMal.on('GET', api('/users/@me/animelist'), () => ({
      json: { data: ml.list.map(({ node, list_status }) => ({ node, list_status })) }
    }))
    fakeMal.on('PATCH', /\/my_list_status$/, (call: MalCall) => ({
      json: {
        status: call.form?.status ?? 'watching',
        score: 0,
        num_episodes_watched: Number(call.form?.num_watched_episodes ?? 0),
        is_rewatching: false
      }
    }))
    store.set('myanimelistUser', MAL_USER)
    store.set('myanimelistClientConfig', { clientId: 'cid-123' })
    store.set('myanimelistUserRates', ml.list)
    vault.commit('myanimelistCredentials', await vault.encrypt(malCreds()))
  }

  if (opts.shikimori) {
    store.set('shikimoriUser', { id: 1, nickname: 'shiki' })
    store.set('shikimoriCredentials', { access_token: 't', refresh_token: 'r' })
    store.set(
      'shikimoriUserRates',
      opts.shikimori.map(({ malId, score = 8, status = 'completed' }) => ({
        rate: { id: malId, target_id: malId, status, score, episodes: 12, rewatches: 0 },
        shikiAnime: { id: malId, name: `Shiki ${malId}`, russian: `Шики ${malId}` },
        smotretAnime: null
      }))
    )
  }

  const limiter = createAniListLimiter({ deadTokenError })
  const anilistProvider = createAniListProvider({
    store: store as never,
    vault,
    limiter,
    log: quiet
  })
  const late: { recs?: TrackerRecommendations } = {}
  const mal = createMalTracker({
    store,
    vault,
    broadcast,
    channels,
    isOffline: () => false,
    generation: () => lifecycle.generation('mal'),
    notifyAccountsChanged: () => {},
    queuedAfter: () => ({}),
    port: 0,
    client: createMalClient({ spacingMs: 0, sleep: async () => {} }),
    onRateUpdated: (id, malId) => late.recs!.syncHooks('mal').onRateUpdated(id, malId),
    onRatesRefreshed: (id) => late.recs!.syncHooks('mal').onRatesRefreshed(id)
  })
  const codecs: Record<TrackerId, { malIdOf(row: unknown): number | undefined }> = {
    shikimori: shikimoriRateCache as never,
    anilist: anilistProvider.rateCache as never,
    mal: malRateCache as never
  }
  const recs = createTrackerRecommendations({
    store,
    sources: {
      anilist: createAniListRecommendationSource({ store, provider: anilistProvider }),
      mal: createMalRecommendationSource({ store, provider: mal.provider, log: quiet })
    },
    generation: (id) => lifecycle.generation(id),
    rateCache: (id) => codecs[id],
    lookupByMalIds,
    broadcast,
    refreshedChannel: EVENT_CHANNELS.TRACKER_RECOMMENDATIONS_REFRESHED,
    log: quiet
  })
  late.recs = recs
  const anilistSync = createAniListSyncService(anilistProvider, {
    store,
    broadcast,
    syncStatusChannel: channels.syncStatus,
    offlineQueueChangedChannel: channels.offlineQueueChanged,
    rateUpdatedChannel: channels.rateUpdated,
    ratesRefreshedChannel: channels.ratesRefreshed,
    ...recs.syncHooks('anilist')
  })
  const fan = createTrackerFanOut({
    store,
    trackers: [
      { sync: anilistSync as unknown as TrackerSyncService<unknown, unknown> },
      { sync: mal.sync as TrackerSyncService<unknown, unknown> }
    ],
    log: { warn: () => {} }
  })
  const trackerRates = createTrackerRates({ store, trackers: fan })
  const lifecycle = createTrackerLifecycle({
    store,
    vault,
    trackerRates,
    newTrackerCardsEnabled: true,
    secondTrackerEnabled: true
  })
  // The list read seeds `anilistIdMap`, as the app's refresh does (#703 § 4).
  if (opts.anilist) await anilistSync.fetchAndCacheRates()
  ;(ipcMain.handle as unknown as Mock).mockClear()
  registerTrackers({
    store,
    trackerRates,
    trackerLifecycle: lifecycle,
    trackerAuth: { cancel: vi.fn() },
    trackerChoices: {},
    newTrackerCardsEnabled: true,
    trackerRecommendations: recs
  } as unknown as AppDeps)
  registerShikimori({
    store,
    shikimoriSyncService: {
      setOnDetailsPrefetched: vi.fn(),
      syncShikimoriQueue: vi.fn(async () => undefined),
      prefetchShikimoriDetails: vi.fn(async () => undefined),
      abortPrefetch: vi.fn(),
      clearOfflineSnapshots: vi.fn(),
      stopSyncTimer: vi.fn(),
      startSyncTimer: vi.fn(),
      broadcastSyncStatus: vi.fn(),
      invalidateRecommendations: vi.fn()
    },
    trackers: fan,
    trackerRates,
    trackerLifecycle: lifecycle,
    trackerAuth: { cancel: vi.fn() },
    lookupByMalIds,
    maybeBroadcastCleanupPrompt: vi.fn(),
    runAutoDownloadTick: vi.fn(async () => undefined),
    broadcast,
    trackerRecommendations: recs
  } as unknown as AppDeps)
  const handlers = new Map<string, (...args: unknown[]) => unknown>(
    (ipcMain.handle as unknown as Mock).mock.calls.map(([c, h]) => [c, h])
  )
  const invoke = async <T>(channel: string, ...args: unknown[]): Promise<T> =>
    (await handlers.get(channel)!({}, ...args)) as T
  const get = (opts?: { force?: boolean }) =>
    invoke<TrackerRecommendationsResult>(CHANNELS.TRACKER_GET_RECOMMENDATIONS, opts)
  const malIds = (r: TrackerRecommendationsResult) => (r.entries ?? []).map((e) => e.malId)
  const refreshedEvents = () =>
    broadcast.mock.calls
      .filter(([c]) => c === EVENT_CHANNELS.TRACKER_RECOMMENDATIONS_REFRESHED)
      .map(([, p]) => p as TrackerRecommendationsRefreshedEvent)
  const alCalls = (op: string) => world?.server.of(op) ?? []
  const malReads = (fields: string) =>
    (fakeMal?.calls ?? []).filter((c) => c.url.searchParams.get('fields') === fields)
  return {
    store,
    vault,
    broadcast,
    al,
    ml,
    limiter,
    anilistProvider,
    anilistSync,
    mal,
    recs,
    lifecycle,
    invoke,
    get,
    malIds,
    refreshedEvents,
    alCalls,
    malReads
  }
}

const MAL_DETAILS_FIELDS = (call: MalCall) =>
  (call.url.searchParams.get('fields') ?? '').includes('synopsis')

// ---- AniList ---------------------------------------------------------------------

describe('AniList as the forYou source (#711)', () => {
  it('AniList-only: tracker:get-recommendations ranks the AniList feed', async () => {
    const r = await rig({ anilist: [alEntry(1, 90), alEntry(2, 80)] })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31), alMedia(32, { averageScore: 90 })] })
    r.al.seeds.set(2, { edges: [], recs: [alMedia(31)] })

    const res = await r.get()
    expect(res.trackerId).toBe('anilist')
    // 31 has two seeds' consensus; 32 one.
    expect(r.malIds(res)).toEqual([31, 32])
    expect(res.entries![0]).toMatchObject({
      title: 'Rec 31',
      kind: 'tv',
      communityScore: 7,
      reason: 'Because you liked «#1»'
    })
    expect(r.store.get('anilistRecommendations')).toEqual(res.entries)
  })

  it('seeds from anilistUserRates, never shikimoriUserRates, and keys the batch on AniList media ids', async () => {
    const r = await rig({
      anilist: [alEntry(1, 90), alEntry(3, 70), alEntry(4, 0)],
      shikimori: [{ malId: 77, score: 10 }],
      seed: { trackerFeatureSource: { forYou: 'anilist' } }
    })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
    await r.get()
    const batch = r.alCalls('Recommendations')
    expect(batch).toHaveLength(1)
    // Media ids 101 and 103: not MAL ids (1, 3), not list-entry ids (9001,
    // 9003), and not Shikimori's 77 (or 177).
    expect(batch[0].variables.ids).toEqual([101, 103])
    expect(batch[0].token).toBeNull()
  })

  it('a candidate rated on the Shikimori list is left out of the AniList feed (the union)', async () => {
    const r = await rig({
      anilist: [alEntry(1, 90)],
      shikimori: [{ malId: 31 }],
      seed: { trackerFeatureSource: { forYou: 'anilist' } }
    })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31), alMedia(32)] })
    expect(r.malIds(await r.get())).toEqual([32])
    // The read-time re-filter uses the union too: a cached 33 rated on
    // Shikimori since is scrubbed.
    r.store.set('anilistRecommendations', [
      { malId: 32, title: 'Rec 32', reason: 'x' },
      { malId: 33, title: 'Rec 33', reason: 'x' }
    ])
    r.store.set('shikimoriUserRates', [
      ...(r.store.get('shikimoriUserRates') as unknown[]),
      {
        rate: { id: 33, target_id: 33, status: 'planned', score: 0, episodes: 0, rewatches: 0 },
        shikiAnime: { id: 33, name: 'x', russian: 'x' },
        smotretAnime: null
      }
    ])
    expect(r.malIds(await r.get())).toEqual([32])
  })

  // T11d left the Shikimori feed on its own list; #717 gives it the union.
  it('no asymmetry: a title rated only on AniList is left out of the Shikimori-sourced feed too (#717)', async () => {
    shiki.getSimilar.mockResolvedValue([
      {
        id: 31,
        name: 'Similar 31',
        russian: 'Похожее 31',
        image: { original: '/o.jpg', preview: '/p.jpg', x96: '', x48: '' },
        kind: 'tv',
        score: '7.5'
      }
    ])
    const r = await rig({ anilist: [alEntry(31, 80)], shikimori: [{ malId: 1, score: 9 }] })
    const res = await r.get()
    expect(res.trackerId).toBe('shikimori')
    expect(shiki.getSimilar).toHaveBeenCalled()
    expect(r.malIds(res)).toEqual([])
  })

  it("a seed's direct SEQUEL, PARENT, SIDE_STORY and COMPILATION are excluded; CHARACTER, OTHER, ADAPTATION and SOURCE are not", async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    const edge = (relationType: string, mal: number): Edge => ({
      relationType,
      node: { id: mediaId(mal), idMal: mal, type: 'ANIME' }
    })
    const edges = [
      edge('SEQUEL', 41),
      edge('PARENT', 42),
      edge('SIDE_STORY', 43),
      edge('COMPILATION', 44),
      edge('CHARACTER', 45),
      edge('OTHER', 46),
      edge('ADAPTATION', 47),
      edge('SOURCE', 48)
    ]
    r.al.seeds.set(1, { edges, recs: [41, 42, 43, 44, 45, 46, 47, 48].map((m) => alMedia(m)) })
    expect(r.malIds(await r.get()).sort()).toEqual([45, 46, 47, 48])
  })

  describe('an airing sequel of a rated title that is not a seed', () => {
    // S1 (1) is a seed; S2 (2) is rated but unscored, so not a seed; S3 (3)
    // airs with a PREQUEL edge to S2, which no seed's edges reach.
    const airingRig = async (opts: RigOptions) => {
      const r = await rig(opts)
      r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
      r.al.airing = [alMedia(3, { continues: [2] }), alMedia(50)]
      return r
    }

    it('S3 is absent from the airing row, and from the feed', async () => {
      const r = await airingRig({ anilist: [alEntry(1, 90), alEntry(2, 0)] })
      const ids = r.malIds(await r.get())
      expect(ids).not.toContain(3)
      expect(ids).toContain(50)
    })

    it('the same when S2 is rated only on Shikimori: the drop reads the union', async () => {
      const r = await airingRig({
        anilist: [alEntry(1, 90)],
        shikimori: [{ malId: 2, score: 0 }],
        seed: { trackerFeatureSource: { forYou: 'anilist' } }
      })
      const ids = r.malIds(await r.get())
      expect(ids).not.toContain(3)
      expect(ids).toContain(50)
    })
  })

  it('mediaRecommendation: null is skipped, as are a non-anime and a node with no MAL id', async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    r.al.seeds.set(1, {
      edges: [],
      recs: [null, alMedia(31), alMedia(34, { type: 'MANGA' }), alMedia(35, { idMal: null })]
    })
    expect(r.malIds(await r.get())).toEqual([31])
  })

  it('an adult candidate is dropped with displayAdultContent false, and with no cached value', async () => {
    for (const user of [
      { ...ALICE, displayAdultContent: false },
      (({ displayAdultContent: _drop, ...rest }) => rest)(ALICE)
    ]) {
      const r = await rig({ anilist: [alEntry(1, 90)], anilistUser: user })
      r.al.seeds.set(1, { edges: [], recs: [alMedia(31), alMedia(32, { isAdult: true })] })
      r.al.airing = [alMedia(60, { isAdult: true })]
      expect(r.malIds(await r.get())).toEqual([31])
      world?.server.restore()
    }
    const r = await rig({
      anilist: [alEntry(1, 90)],
      anilistUser: { ...ALICE, displayAdultContent: true }
    })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31), alMedia(32, { isAdult: true })] })
    expect(r.malIds(await r.get()).sort()).toEqual([31, 32])
  })

  it('candidates never reach anilistAnimeDetails', async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31, { genres: ['Drama'] })] })
    r.al.airing = [alMedia(50)]
    const before = structuredClone(r.store.get('anilistAnimeDetails'))
    expect(r.malIds(await r.get())).toEqual(expect.arrayContaining([31, 50]))
    expect(r.store.get('anilistAnimeDetails')).toEqual(before)
    expect(r.alCalls('Details')).toEqual([])
  })

  it('limiter class: a synchronous build at interactive, a cache-hit rebuild at prefetch', async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
    const schedule = vi.spyOn(r.limiter, 'schedule')
    const classes = () => schedule.mock.calls.map(([o]) => o.priority)

    await r.get() // empty cache
    expect(classes()).toEqual(['interactive', 'interactive'])
    schedule.mockClear()
    await r.get({ force: true })
    expect(classes()).toEqual(['interactive', 'interactive'])
    schedule.mockClear()

    // A hit answers from the cache and rebuilds in the background.
    expect(r.malIds(await r.get())).toEqual([31])
    await vi.waitFor(() => expect(r.refreshedEvents()).toHaveLength(1))
    expect(classes()).toEqual(['prefetch', 'prefetch'])
    expect(r.refreshedEvents()[0]).toEqual({
      trackerId: 'anilist',
      entries: r.store.get('anilistRecommendations')
    })
  })

  describe('an account change during an in-flight build drops its result', () => {
    const BOB: AniListUser = { ...ALICE, id: 5002, nickname: 'bob' }

    it('a logout: the synchronous read answers null and anilistRecommendations stays []', async () => {
      const r = await rig({ anilist: [alEntry(1, 90)] })
      r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
      r.al.hold = true
      const pending = r.get()
      await vi.waitFor(() => expect(r.alCalls('Recommendations')).toHaveLength(1))
      await r.invoke(CHANNELS.TRACKER_LOGOUT, 'anilist')
      expect(r.store.get('anilistRecommendations')).toEqual([])
      r.al.release()
      expect((await pending).entries).toBeNull()
      expect(r.store.get('anilistRecommendations')).toEqual([])
      expect(r.refreshedEvents()).toEqual([])
    })

    it('a logout during a cache-hit rebuild: no broadcast, nothing written', async () => {
      const r = await rig({ anilist: [alEntry(1, 90)] })
      r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
      r.store.set('anilistRecommendations', [{ malId: 99, title: 'old', reason: 'x' }])
      r.al.hold = true
      expect(r.malIds(await r.get())).toEqual([99])
      await vi.waitFor(() => expect(r.alCalls('Recommendations')).toHaveLength(1))
      await r.invoke(CHANNELS.TRACKER_LOGOUT, 'anilist')
      r.al.release()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(r.store.get('anilistRecommendations')).toEqual([])
      expect(r.refreshedEvents()).toEqual([])
    })

    it('an account switch: the previous account’s feed is never written', async () => {
      const r = await rig({ anilist: [alEntry(1, 90)] })
      r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
      r.al.hold = true
      const pending = r.get()
      await vi.waitFor(() => expect(r.alCalls('Recommendations')).toHaveLength(1))
      await r.lifecycle.completeLogin('anilist', async () => ({
        credentials: { accessToken: 'tok-bob', expiresAt: null },
        user: BOB
      }))
      expect(r.store.get('anilistRecommendations')).toEqual([])
      r.al.release()
      expect((await pending).entries).toBeNull()
      expect(r.store.get('anilistRecommendations')).toEqual([])
      expect(r.refreshedEvents()).toEqual([])
    })
  })

  it('the airing pool fails: the feed degrades to the seeded pool', async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
    r.al.airingFails = true
    const res = await r.get()
    expect(r.malIds(res)).toEqual([31])
    expect(res.entries![0].airing).toBeUndefined()
  })

  it('an airing candidate with genre affinity lands in the row', async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    r.store.set('anilistAnimeDetails', {
      '1': {
        anilistId: 101,
        description: null,
        genres: ['Drama'],
        status: null,
        episodes: 12,
        episodesAired: 12,
        kind: 'TV',
        at: Date.now()
      }
    })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
    r.al.airing = [alMedia(50, { genres: ['Drama'] })]
    const res = await r.get()
    expect(res.entries![0]).toMatchObject({ malId: 50, airing: true })
    expect(res.entries![0].reason).toMatch(/^Airing now · /)
  })

  it('concurrent reads share one build', async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
    r.al.hold = true
    const a = r.get()
    const b = r.get({ force: true })
    await vi.waitFor(() => expect(r.alCalls('Recommendations')).toHaveLength(1))
    r.al.release()
    const [ra, rb] = await Promise.all([a, b])
    expect(r.alCalls('Recommendations')).toHaveLength(1)
    expect(rb.entries).toEqual(ra.entries)
  })

  it('the read-time re-filter empties the cache: a synchronous rebuild, no empty flash', async () => {
    const r = await rig({ anilist: [alEntry(1, 90), alEntry(99, 0, 'PLANNING')] })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
    r.store.set('anilistRecommendations', [{ malId: 99, title: 'now listed', reason: 'x' }])
    expect(r.malIds(await r.get())).toEqual([31])
    expect(r.alCalls('Recommendations')).toHaveLength(1)
  })

  it('a source with no scored titles answers [] and stores []', async () => {
    const r = await rig({ anilist: [alEntry(1, 0, 'PLANNING')] })
    expect(await r.get()).toEqual({ trackerId: 'anilist', entries: [] })
    expect(r.alCalls('Recommendations')).toEqual([])
  })
})

describe("AniList's cache: invalidation and reset (#711)", () => {
  const seeded = async () => {
    const r = await rig({ anilist: [alEntry(1, 90)] })
    r.al.seeds.set(1, { edges: [], recs: [alMedia(31)] })
    await r.get()
    expect(r.store.get('anilistRecommendations')).not.toEqual([])
    return r
  }

  it('a write to AniList clears it', async () => {
    const r = await seeded()
    r.anilistSync.patchCachedRate(ALICE.id, 1, {
      episodes: 12,
      status: 'completed',
      score: 9,
      rewatches: 0
    })
    expect(r.store.get('anilistRecommendations')).toEqual([])
  })

  it('a rate refresh with no change keeps it; one that moved a score clears it', async () => {
    const r = await seeded()
    await r.anilistSync.refreshRates({ keepQueued: false })
    expect(r.store.get('anilistRecommendations')).not.toEqual([])
    world!.entries.get(101)!.score = 60
    await r.anilistSync.refreshRates({ keepQueued: false })
    expect(r.store.get('anilistRecommendations')).toEqual([])
  })

  it('an AniList logout resets it', async () => {
    const r = await seeded()
    await r.invoke(CHANNELS.TRACKER_LOGOUT, 'anilist')
    expect(r.store.get('anilistRecommendations')).toEqual([])
  })
})

// ---- MyAnimeList ---------------------------------------------------------------

describe('MyAnimeList as the forYou source (#711)', () => {
  it('builds from myanimelistUserRates: per-seed reads with related_anime, franchise edges excluded', async () => {
    const r = await rig({ mal: [malRow(5114, 10), malRow(21, 8)] })
    r.ml.seeds.set(5114, {
      recs: [11061, 121, 9135, 6421],
      related: [
        { id: 121, relation_type: 'alternative_version' },
        { id: 9135, relation_type: 'side_story' },
        { id: 6421, relation_type: 'other' }
      ]
    })
    r.ml.seeds.set(21, { recs: [11061] })
    const res = await r.get()
    expect(res.trackerId).toBe('mal')
    expect(r.malIds(res)).toEqual([11061, 6421])
    expect(r.malReads('recommendations,related_anime').map((c) => c.url.pathname)).toEqual([
      api('/anime/5114'),
      api('/anime/21')
    ])
    expect(r.malReads('recommendations,related_anime')[0].url.searchParams.get('nsfw')).toBe('true')
  })

  it('a cache hit returns the filtered cache and makes no MAL request; force rebuilds', async () => {
    const r = await rig({ mal: [malRow(5114, 10)] })
    r.ml.seeds.set(5114, { recs: [11061] })
    r.store.set('myanimelistRecommendations', [
      { malId: 11061, title: 'cached', reason: 'x' },
      { malId: 5114, title: 'now listed', reason: 'x' }
    ])
    const before = fakeMal!.calls.length
    expect(r.malIds(await r.get())).toEqual([11061])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fakeMal!.calls.length - before).toBe(0)
    expect(r.store.get('myanimelistRecommendations')).toEqual([
      { malId: 11061, title: 'cached', reason: 'x' }
    ])

    const forced = await r.get({ force: true })
    expect(r.malIds(forced)).toEqual([11061])
    expect(forced.entries![0].title).toBe('MAL rec 11061')
    expect(r.malReads('recommendations,related_anime')).toHaveLength(1)
  })

  it('airing candidates arrive with genres and trigger no getDetails; enrichment stops at the limit; a rebuild with them cached reads none', async () => {
    const r = await rig({ mal: [malRow(5114, 10)] })
    const recIds = Array.from({ length: 30 }, (_, i) => 30000 + i)
    r.ml.seeds.set(5114, { recs: recIds })
    for (const id of recIds) r.ml.details.set(id, { genres: ['Action'], mean: 7 })
    r.ml.airing = [{ id: 52991, genres: ['Action'], mean: 9.3 }]

    const res = await r.get()
    const details = () => (fakeMal!.calls ?? []).filter(MAL_DETAILS_FIELDS)
    expect(details()).toHaveLength(RECS_ENRICH_LIMIT)
    expect(details().map((c) => c.url.pathname)).not.toContain(api('/anime/52991'))
    expect(res.entries!.find((e) => e.malId === 52991)).toMatchObject({ communityScore: 9.3 })
    // The enriched ones carry `mean` and `media_type` from the details read.
    const enriched = res.entries!.find(
      (e) => e.malId === Number(details()[0].url.pathname.split('/').pop())
    )
    expect(enriched).toMatchObject({ communityScore: 7, kind: 'tv' })

    const reads = details().length
    await r.get({ force: true })
    expect(details().length - reads).toBe(0)
  })

  it('a write queued during a held build is sent after at most one build request', async () => {
    const r = await rig({ mal: [malRow(5114, 10), malRow(21, 9), malRow(1535, 8)] })
    r.ml.seeds.set(5114, { recs: [11061] })
    r.ml.seeds.set(21, { recs: [11061] })
    r.ml.seeds.set(1535, { recs: [11061] })
    r.ml.hold = true
    const build = r.get()
    await vi.waitFor(() => expect(r.malReads('recommendations,related_anime')).toHaveLength(1))
    const session = await r.mal.provider.auth()
    const write = r.mal.provider.upsertEntry(
      session,
      { malId: 21, remoteId: 21 },
      { episodes: 3, status: 'watching', score: 9, rewatches: 0 },
      ['episodes']
    )
    r.ml.release()
    await Promise.all([build, write])
    const order = fakeMal!.calls.map((c) => `${c.method} ${c.url.pathname}`)
    const patchAt = order.indexOf(`PATCH ${api('/anime/21/my_list_status')}`)
    const seedReads = order
      .map((o, i) => [o, i] as const)
      .filter(([o]) => o.startsWith('GET /v2/anime/') && !o.includes('ranking'))
    // Only the held seed read went out before the write.
    expect(seedReads.filter(([, i]) => i < patchAt)).toHaveLength(1)
  })

  it('a rate refresh with no change keeps the feed; a write clears it', async () => {
    const r = await rig({ mal: [malRow(5114, 10)] })
    r.ml.seeds.set(5114, { recs: [11061] })
    await r.get()
    await r.mal.sync.refreshRates({ keepQueued: false })
    expect(r.store.get('myanimelistRecommendations')).not.toEqual([])
    r.ml.list = [malRow(5114, 7)]
    await r.mal.sync.refreshRates({ keepQueued: false })
    expect(r.store.get('myanimelistRecommendations')).toEqual([])

    await r.get()
    r.mal.sync.patchCachedRate(MAL_USER.id, 5114, {
      episodes: 12,
      status: 'completed',
      score: 8,
      rewatches: 0
    })
    expect(r.store.get('myanimelistRecommendations')).toEqual([])
  })

  it('a forced rebuild while every seed read fails keeps the cached feed, served and stored', async () => {
    const r = await rig({ mal: [malRow(5114, 10), malRow(21, 8)] })
    const cachedFeed = [{ malId: 11061, title: 'cached', reason: 'x' }]
    r.store.set('myanimelistRecommendations', cachedFeed)
    fakeMal!.on('GET', /\/v2\/anime\/\d+$/, () => ({ status: 404, json: { error: 'not_found' } }))
    const res = await r.get({ force: true })
    expect(r.malReads('recommendations,related_anime')).toHaveLength(2)
    expect(res.entries).toEqual(cachedFeed)
    expect(r.store.get('myanimelistRecommendations')).toEqual(cachedFeed)
  })

  it('a MAL outage on a forced Refresh after a good build keeps the built feed (review r4727685163)', async () => {
    // The reviewer's repro: a good build, then `/anime/{id}` and
    // `/anime/ranking` answer 503 (retries spent), then Refresh.
    const r = await rig({ mal: [malRow(5114, 10), malRow(21, 8)] })
    r.ml.seeds.set(5114, { recs: [11061] })
    r.ml.seeds.set(21, { recs: [1575] })
    const built = await r.get()
    expect(r.malIds(built)).toEqual([11061, 1575])
    const outage = () => ({ status: 503, json: { error: 'unavailable' } })
    fakeMal!.on('GET', /\/v2\/anime\/\d+$/, outage)
    fakeMal!.on('GET', api('/anime/ranking'), outage)
    const res = await r.get({ force: true })
    expect(res.entries).not.toEqual([])
    expect(res.entries).toEqual(built.entries)
    expect(r.store.get('myanimelistRecommendations')).toEqual(built.entries)
  })

  it('a read after a re-login starts its own build instead of joining the old account’s', async () => {
    // MAL, whose client lets a second request start while the held one is in
    // flight (AniList's limiter would queue it behind the held read).
    const r = await rig({ mal: [malRow(5114, 10)] })
    r.ml.seeds.set(5114, { recs: [11061] })
    r.ml.hold = true
    const first = r.get()
    const seedReads = () => r.malReads('recommendations,related_anime').length
    await vi.waitFor(() => expect(seedReads()).toBe(1))
    await r.invoke(CHANNELS.TRACKER_LOGOUT, 'mal')
    await r.lifecycle.completeLogin('mal', async () => ({
      credentials: malCreds({ access_token: 'fake-access-token-mal-2' }),
      user: MAL_USER
    }))
    r.store.set('myanimelistUserRates', [malRow(5114, 10)])
    const second = r.get()
    await vi.waitFor(() => expect(seedReads()).toBe(2), { timeout: 2000 })
    expect(r.malIds(await second)).toEqual([11061])
    r.ml.release()
    expect((await first).entries).toBeNull()
    expect(
      (r.store.get('myanimelistRecommendations') as RecommendationEntry[]).map((e) => e.malId)
    ).toEqual([11061])
  })

  it('a MAL logout resets it', async () => {
    const r = await rig({ mal: [malRow(5114, 10)] })
    r.ml.seeds.set(5114, { recs: [11061] })
    await r.get()
    await r.invoke(CHANNELS.TRACKER_LOGOUT, 'mal')
    expect(r.store.get('myanimelistRecommendations')).toEqual([])
  })
})

// ---- Shikimori ---------------------------------------------------------------------

describe('Shikimori as the forYou source (#711)', () => {
  const similar = (id: number) => ({
    id,
    name: `Similar ${id}`,
    russian: `Похожее ${id}`,
    image: { original: `/o/${id}.jpg`, preview: `/p/${id}.jpg`, x96: '', x48: '' },
    kind: 'tv',
    score: '7.5'
  })

  it("tracker:get-recommendations answers Shikimori's own build, and caches it in shikimoriRecommendations", async () => {
    shiki.getSimilar.mockResolvedValue([similar(200)])
    const r = await rig({ shikimori: [{ malId: 1, score: 9 }] })
    const viaTracker = await r.get({ force: true })
    expect(viaTracker.trackerId).toBe('shikimori')
    expect(r.malIds(viaTracker)).toEqual([200])
    expect(r.store.get('shikimoriRecommendations')).toEqual(viaTracker.entries)
  })

  it('the background refresh emits tracker:recommendations-refreshed once, and no shikimori:* twin (#717)', async () => {
    shiki.getSimilar.mockResolvedValue([similar(200)])
    const r = await rig({
      shikimori: [{ malId: 1, score: 9 }],
      seed: {
        shikimoriRecommendations: [
          {
            malId: 300,
            animeId: null,
            title: 'cached',
            posterUrl: '',
            kind: 'tv',
            communityScore: 7,
            reason: 'x'
          }
        ]
      }
    })
    expect(r.malIds(await r.get())).toEqual([300])
    await vi.waitFor(() => expect(r.refreshedEvents()).toHaveLength(1))
    const legacy = r.broadcast.mock.calls.filter(
      ([c]) => c === 'shikimori:recommendations-refreshed'
    )
    expect(legacy).toEqual([])
    const event = r.refreshedEvents()[0]
    expect(event.trackerId).toBe('shikimori')
    expect((event.entries as RecommendationEntry[]).map((e) => e.malId)).toEqual([200])
    expect(r.store.get('shikimoriRecommendations')).toEqual(event.entries)
  })
})

describe('no account', () => {
  it('trackerId null, entries null, and no request', async () => {
    const r = await rig({})
    expect(await r.get()).toEqual({ trackerId: null, entries: null })
  })

  it('an invalid force is refused', async () => {
    const r = await rig({})
    await expect(r.get({ force: 'yes' as never })).rejects.toThrow(/Invalid force/)
  })
})
