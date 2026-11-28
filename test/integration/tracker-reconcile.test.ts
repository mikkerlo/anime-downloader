// The connect-time reconcile review (#708), end to end through the
// `tracker:reconcile-*` router:
//
// - Shikimori (`fake-shikimori.ts`, its real sync service and primary branch)
//   against AniList (`fake-tracker.ts`'s personality behind the generic sync
//   service): the diff, the apply and what each fake received after the
//   drains. Red on main: there is no `tracker:reconcile-start`.
// - The rewatch round trip through the real MyAnimeList provider against a
//   stateful fixture server (`fake-mal.ts`), and through the real AniList
//   provider against `anilist-server.ts`'s world: a winner, then a re-run, and
//   the title no longer differs, in both directions.
// - The real AniList limiter saturated: a live read made during a reconcile
//   drain is sent before the drain's next request.
// - "Remove" through the real providers: a 404 is success, and clears the cache.
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { ipcMain } from 'electron'

vi.mock('../../src/main/shikimori', async (orig) => ({
  ...(await orig<typeof import('../../src/main/shikimori')>()),
  ...(await import('../helpers/fake-shikimori')).fakeApi
}))

import { CHANNELS, EVENT_CHANNELS } from '../../src/shared/ipc/channels'
import { makeHarness } from '../helpers/app-harness'
import { T0, fakeApi, iso, server } from '../helpers/fake-shikimori'
import { ANILIST_MEDIA_IDS, createFakeTracker } from '../helpers/fake-tracker'
import { testRateCodec } from '../helpers/test-rate-codec'
import { trackerAccounts } from '../helpers/tracker-fan-out'
import { installFakeMal, type FakeMal, type MalCall } from '../helpers/fake-mal'
import { malTrackerRig } from '../helpers/mal-tracker'
import {
  ALICE,
  createAniListWorld,
  createTestAniList,
  type AniListWorld,
  type WorldEntry
} from '../helpers/anilist-server'
import { register as registerTrackers } from '../../src/main/ipc/trackers.ipc'
import type { AppDeps } from '../../src/main/ipc/index'
import { createShikimoriSyncService } from '../../src/main/services/shikimori-sync'
import {
  createTrackerSyncService,
  type TrackerSyncService
} from '../../src/main/services/trackers/sync'
import { createTrackerFanOut, type TrackerFanOut } from '../../src/main/services/trackers/fan-out'
import { createTrackerRates } from '../../src/main/services/trackers/rates'
import {
  createTrackerReconcile,
  type TrackerReconcileDeps
} from '../../src/main/services/trackers/reconcile'
import { createAniListIdMap } from '../../src/main/trackers/anilist/id-map'
import { createAniListSyncService } from '../../src/main/trackers/anilist/sync'
import { ANILIST_KEYS, SHIKIMORI_KEYS } from '../../src/main/trackers/keys'
import { TrackerApiError } from '../../src/main/trackers/errors'
import type { MalListStatus } from '../../src/main/trackers/mal/provider'
import type { RateValues } from '../../src/main/lib/shikimori-rate'
import type { StorageService } from '../../src/main/store/types'

type Svc = TrackerSyncService<unknown, unknown>

const SHIKI_USER = { id: 7, nickname: 'me', avatar: '' }
const rv = (over: Partial<RateValues> = {}): RateValues => ({
  episodes: 0,
  status: 'watching',
  score: 0,
  rewatches: 0,
  ...over
})
const shikiRow = (malId: number, v: RateValues) => ({
  rate: { id: malId * 10, target_id: malId, ...v, updated_at: iso(T0) },
  shikiAnime: { id: malId, name: `#${malId}` },
  smotretAnime: null
})

function shikimoriOn(store: StorageService, isOffline: () => boolean) {
  return createShikimoriSyncService({
    store: store as never,
    broadcast: () => {},
    syncStatusChannel: EVENT_CHANNELS.TRACKER_SYNC_STATUS,
    offlineQueueChangedChannel: EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED,
    rateUpdatedChannel: EVENT_CHANNELS.TRACKER_RATE_UPDATED,
    animeDetailsUpdatedChannel: EVENT_CHANNELS.SHIKIMORI_ANIME_DETAILS_UPDATED,
    ratesRefreshedChannel: EVENT_CHANNELS.TRACKER_RATES_REFRESHED,
    isOffline
  })
}

/** Shikimori's cache and its server hold `rows`. */
function shikimoriHas(store: StorageService, ...rows: [number, RateValues][]): void {
  store.set(
    SHIKIMORI_KEYS.userRates,
    rows.map(([m, v]) => shikiRow(m, v))
  )
  for (const [m, v] of rows) server.set(m, v)
}

// Fresh per rig: the queues are pushed to in place.
const shikimoriSeed = () => ({
  shikimoriUser: SHIKI_USER,
  shikimoriCredentials: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer' },
  shikimoriUserRates: [],
  shikimoriUpdateQueue: [],
  shikimoriParkedQueues: {},
  shikimoriAnimeDetails: {},
  shikimoriRecommendations: [],
  shikimoriSessionExpired: false,
  trackerPrimary: 'shikimori',
  trackerMirror: {}
})

/** The `tracker:*` router over `deps`, and an `invoke` on the mocked `ipcMain`. */
function routerOn(deps: Partial<AppDeps>) {
  ;(ipcMain.handle as unknown as Mock).mockClear()
  registerTrackers({ newTrackerCardsEnabled: true, ...deps } as unknown as AppDeps)
  const handlers = new Map<string, (...args: unknown[]) => unknown>(
    (ipcMain.handle as unknown as Mock).mock.calls.map(([c, h]) => [c, h])
  )
  return async <T>(channel: string, ...args: unknown[]): Promise<T> =>
    (await handlers.get(channel)!({}, ...args)) as T
}

function decisionFor(
  state: TrackerReconcileState,
  malId: number,
  choice: TrackerReconcileChoice
): TrackerReconcileDecision {
  const row = state.rows.find((r) => r.malId === malId)!
  const winner = choice === 'primary' || choice === 'add-to-other' ? row.primary : row.other
  const loser = choice === 'primary' ? row.other : choice === 'other' ? row.primary : null
  return {
    malId,
    choice,
    fields: [...row.fields],
    values: { ...winner! },
    loser: loser ? { ...loser } : null
  }
}

const reconcileDeps = (
  store: StorageService,
  fan: TrackerFanOut,
  over: Partial<TrackerReconcileDeps> = {}
): TrackerReconcileDeps => ({
  store,
  trackers: fan,
  broadcast: () => {},
  progressChannel: EVENT_CHANNELS.TRACKER_RECONCILE_PROGRESS,
  log: { warn: () => {} },
  ...over
})

beforeEach(() => {
  server.reset()
  fakeApi.ensureFreshToken.mockReset().mockResolvedValue('tok')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ---- Shikimori + AniList (fake personalities) ----------------------------------

const A = 1
const B = 2
const C = 3
const D = 9001

function fakeRig() {
  const h = makeHarness({
    installId: 'pc',
    ...shikimoriSeed(),
    anilistCredentials: { v: 1, enc: 'plain', data: 'blob' },
    anilistUser: { id: 1, nickname: 'al', avatar: null, scoreFormat: 'POINT_100' },
    anilistUserRates: [],
    anilistUpdateQueue: [],
    anilistParkedQueues: {},
    anilistSessionExpired: false,
    anilistIdMap: {},
    myanimelistUser: null,
    myanimelistUpdateQueue: [],
    myanimelistUserRates: [],
    syncMeta: { titles: {}, rates: {} }
  })
  const store = h.store
  const isOffline = () => false
  const shiki = shikimoriOn(store, isOffline)
  // AniList's `idMal_in` lookup over the fake's media ids.
  const idMap = createAniListIdMap({
    store: store as never,
    client: {
      request: async (_q: string, vars: Record<string, unknown>) => ({
        Page: {
          media: (vars.ids as number[]).flatMap((m) =>
            ANILIST_MEDIA_IDS[m] ? [{ id: ANILIST_MEDIA_IDS[m], idMal: m }] : []
          )
        }
      })
    } as never
  })
  const alFake = createFakeTracker('anilist')
  const anilist = createTrackerSyncService(
    {
      ...alFake.provider,
      rateCache: testRateCodec('anilist'),
      isSessionGone: (err: unknown) => err instanceof TrackerApiError && err.status === 401,
      hasTitle: (malId: number) => idMap.known(malId) !== null
    } as never,
    ANILIST_KEYS,
    {
      store: store as never,
      broadcast: h.broadcast,
      syncStatusChannel: 'anilist:status',
      offlineQueueChangedChannel: 'anilist:queue',
      rateUpdatedChannel: 'anilist:rate',
      ratesRefreshedChannel: 'anilist:refreshed',
      isOffline
    }
  ) as Svc
  const fan = createTrackerFanOut({
    store: store as never,
    trackers: [{ sync: shiki.tracker as Svc }, { sync: anilist }],
    log: { warn: () => {} }
  })
  const trackerRates = createTrackerRates({ store: store as never, trackers: fan, isOffline })
  const trackerReconcile = createTrackerReconcile(
    reconcileDeps(store as never, fan, {
      broadcast: h.broadcast,
      isOffline,
      idMap: {
        trackerId: 'anilist',
        known: (m) => idMap.known(m),
        resolve: (ids) => idMap.resolve(ids, { priority: 'reconcile' })
      },
      removers: { anilist: async () => {} }
    })
  )
  const invoke = routerOn({
    store,
    trackers: fan,
    trackerRates,
    ...trackerAccounts(store as never, trackerRates, isOffline),
    trackerReconcile
  })
  return { h, store, shiki, alFake, anilist, fan, invoke }
}

describe('Shikimori primary, AniList connected: the diff and the apply', () => {
  it('A differs in episodes only, B and C are only on Shikimori, D only on AniList, E can’t be matched; the winners land with nothing mirrored again', async () => {
    const r = fakeRig()
    shikimoriHas(
      r.store,
      [A, rv({ status: 'watching', episodes: 5, score: 8 })],
      [B, rv({ status: 'completed', episodes: 12, score: 9 })],
      [C, rv({ status: 'planned' })]
    )
    // A at POINT_100 80, which reads as the app's 8: no score difference.
    r.alFake.set(A, rv({ status: 'watching', episodes: 3, score: 8 }), { scoreRaw: 80 })
    r.alFake.set(D, rv({ status: 'dropped', episodes: 2 }))
    r.alFake.unkeyed.push({ remoteId: 777, title: 'E (no MAL id)', poster: null, values: rv() })

    const state = await r.invoke<TrackerReconcileState>(CHANNELS.TRACKER_RECONCILE_START, 'anilist')

    expect(state).toMatchObject({ trackerId: 'anilist', primary: 'shikimori', phase: 'ready' })
    expect(state.rows.map((x) => [x.key, x.category, x.fields])).toEqual([
      [`mal:${A}`, 'differs', ['episodes']],
      [`mal:${B}`, 'only-primary', []],
      [`mal:${C}`, 'only-primary', []],
      [`mal:${D}`, 'only-other', []],
      ['unkeyed:0', 'unmatched', []]
    ])
    expect(state.rows[4]).toMatchObject({
      title: 'E (no MAL id)',
      reason: 'no-mal-id',
      malId: null
    })

    const shikiWrites = () =>
      [...fakeApi.createUserRate.mock.calls, ...fakeApi.updateUserRate.mock.calls].length
    expect(shikiWrites()).toBe(0)
    await r.invoke(CHANNELS.TRACKER_RECONCILE_APPLY, 'anilist', [
      decisionFor(state, A, 'primary'),
      decisionFor(state, B, 'add-to-other'),
      // C: skipped, so not sent.
      decisionFor(state, D, 'add-to-primary')
    ])
    // The drains (250 ms between items) and the pages that follow them.
    await vi.waitFor(
      () => {
        expect(r.store.get(ANILIST_KEYS.updateQueue)).toEqual([])
        expect(r.store.get(SHIKIMORI_KEYS.updateQueue)).toEqual([])
        expect(fakeApi.createUserRate).toHaveBeenCalledTimes(1)
      },
      { timeout: 4_000 }
    )

    // AniList: episodes 5 for A, no score; a create for B; nothing for C, D or E.
    const al = r.alFake.upserts.map((u) => [u.ref.malId, u.ref.remoteId, [...u.changedFields]])
    expect(al).toEqual([
      [A, ANILIST_MEDIA_IDS[A] * 10, ['episodes']],
      [B, null, ['episodes', 'status', 'score', 'rewatches']]
    ])
    expect(r.alFake.upserts[0].values.episodes).toBe(5)
    expect(r.alFake.rows.get(A)!.scoreRaw).toBe(80)
    expect(r.alFake.rows.get(B)!.values).toMatchObject({ status: 'completed', episodes: 12 })
    // Shikimori: a create for D only; nothing for A, B or C.
    expect(fakeApi.createUserRate.mock.calls.map((c) => c[2])).toEqual([D])
    expect(fakeApi.updateUserRate).not.toHaveBeenCalled()
    expect(server.get(D)).toMatchObject({ status: 'dropped', episodes: 2 })
    expect(server.get(C)).toMatchObject({ status: 'planned' })

    // The re-run: what was applied is gone; C (skipped) and E come back.
    await r.invoke(CHANNELS.TRACKER_RECONCILE_CANCEL, 'anilist')
    const again = await r.invoke<TrackerReconcileState>(CHANNELS.TRACKER_RECONCILE_START, 'anilist')
    expect(again.rows.map((x) => [x.key, x.category])).toEqual([
      [`mal:${C}`, 'only-primary'],
      ['unkeyed:0', 'unmatched']
    ])
  })

  it('a Shikimori-only user: the reconcile channels refuse, and no store key is written', async () => {
    const h = makeHarness({ installId: 'pc', ...shikimoriSeed() })
    const shiki = shikimoriOn(h.store, () => false)
    const fan = createTrackerFanOut({
      store: h.store as never,
      trackers: [{ sync: shiki.tracker as Svc }]
    })
    const trackerRates = createTrackerRates({ store: h.store as never, trackers: fan })
    const invoke = routerOn({
      store: h.store,
      trackers: fan,
      trackerRates,
      ...trackerAccounts(h.store as never, trackerRates),
      trackerReconcile: createTrackerReconcile(reconcileDeps(h.store as never, fan))
    })
    const set = vi.spyOn(h.store, 'set')
    await expect(invoke(CHANNELS.TRACKER_RECONCILE_START, 'shikimori')).rejects.toThrow(
      'Shikimori is the primary'
    )
    await expect(invoke(CHANNELS.TRACKER_RECONCILE_START, 'anilist')).rejects.toThrow(
      "AniList isn't connected"
    )
    expect(await invoke(CHANNELS.TRACKER_RECONCILE_GET, 'anilist')).toBeNull()
    expect(set).not.toHaveBeenCalled()
  })
})

// ---- The rewatch round trip: the real MyAnimeList provider --------------------

describe('the rewatch round trip through the real MyAnimeList provider (count at completion)', () => {
  let mal: FakeMal
  afterEach(() => mal.restore())

  const TITLE = 5114

  /** A stateful MAL list: `/users/@me/animelist`, the entry read and the PATCH write. */
  function serveList(rows: Map<number, MalListStatus>): void {
    mal.on('GET', '/v2/users/@me/animelist', () => ({
      json: {
        data: [...rows].map(([id, ls]) => ({
          node: { id, title: `#${id}`, num_episodes: 12 },
          list_status: ls
        })),
        paging: {}
      }
    }))
    mal.on('GET', /^\/v2\/anime\/\d+$/, (call) => {
      const id = Number(call.url.pathname.split('/').at(-1))
      return {
        json: { id, num_episodes: 12, ...(rows.has(id) ? { my_list_status: rows.get(id) } : {}) }
      }
    })
    mal.on('PATCH', /^\/v2\/anime\/\d+\/my_list_status$/, (call: MalCall) => {
      const id = Number(call.url.pathname.split('/')[3])
      const f = call.form!
      const prev = rows.get(id) ?? {
        status: 'plan_to_watch',
        score: 0,
        num_episodes_watched: 0,
        is_rewatching: false,
        num_times_rewatched: 0
      }
      const next: MalListStatus = {
        ...prev,
        ...(f.status ? { status: f.status as MalListStatus['status'] } : {}),
        ...(f.is_rewatching !== undefined ? { is_rewatching: f.is_rewatching === 'true' } : {}),
        ...(f.num_watched_episodes ? { num_episodes_watched: Number(f.num_watched_episodes) } : {}),
        ...(f.score ? { score: Number(f.score) } : {}),
        ...(f.num_times_rewatched !== undefined
          ? { num_times_rewatched: Number(f.num_times_rewatched) }
          : {}),
        updated_at: new Date().toISOString()
      }
      rows.set(id, next)
      return { json: next }
    })
  }

  async function malRig(rows: Map<number, MalListStatus>) {
    mal = installFakeMal()
    serveList(rows)
    const r = await malTrackerRig({ seed: shikimoriSeed() })
    const shiki = shikimoriOn(r.store, () => false)
    const fan = createTrackerFanOut({
      store: r.store,
      trackers: [{ sync: shiki.tracker as Svc }, { sync: r.mal.sync as Svc }],
      log: { warn: () => {} }
    })
    const reconcile = createTrackerReconcile(reconcileDeps(r.store, fan))
    const invoke = routerOn({ store: r.store, trackers: fan, trackerReconcile: reconcile })
    return { r, shiki, fan, invoke }
  }

  const rewatching = (n: number): MalListStatus => ({
    status: 'watching',
    is_rewatching: true,
    score: 7,
    num_episodes_watched: 4,
    num_times_rewatched: n
  })

  it('primary wins sends MAL’s native count for the app’s 2; the re-run is clean; then MAL wins the other way and the re-run is clean', async () => {
    const rows = new Map([[TITLE, rewatching(0)]])
    const { r, invoke } = await malRig(rows)
    shikimoriHas(r.store, [
      TITLE,
      rv({ status: 'rewatching', episodes: 4, score: 7, rewatches: 2 })
    ])

    let state = await invoke<TrackerReconcileState>(CHANNELS.TRACKER_RECONCILE_START, 'mal')
    // MAL's native 0 while rewatching reads as the app's 1.
    expect(state.rows.map((x) => [x.malId, x.fields, x.other?.rewatches])).toEqual([
      [TITLE, ['rewatches'], 1]
    ])
    await invoke(CHANNELS.TRACKER_RECONCILE_APPLY, 'mal', [decisionFor(state, TITLE, 'primary')])
    await vi.waitFor(() => expect(r.store.get('myanimelistUpdateQueue')).toEqual([]))
    // The re-run re-reads MAL's list: the title no longer differs.
    await invoke(CHANNELS.TRACKER_RECONCILE_CANCEL, 'mal')
    state = await invoke<TrackerReconcileState>(CHANNELS.TRACKER_RECONCILE_START, 'mal')
    expect(state.rows).toEqual([])
    // Because MAL received its native 1 for the app's 2.
    const patches = mal.callsTo('PATCH', /my_list_status$/)
    expect(patches.map((c) => c.form)).toEqual([{ num_times_rewatched: '1' }])
    expect(rows.get(TITLE)!.num_times_rewatched).toBe(1)

    // The other way: MAL now holds native 3 (the app's 4); MAL wins.
    rows.set(TITLE, rewatching(3))
    await invoke(CHANNELS.TRACKER_RECONCILE_CANCEL, 'mal')
    state = await invoke<TrackerReconcileState>(CHANNELS.TRACKER_RECONCILE_START, 'mal')
    expect(state.rows.map((x) => [x.fields, x.primary?.rewatches, x.other?.rewatches])).toEqual([
      [['rewatches'], 2, 4]
    ])
    await invoke(CHANNELS.TRACKER_RECONCILE_APPLY, 'mal', [decisionFor(state, TITLE, 'other')])
    await vi.waitFor(() => expect(server.get(TITLE)!.rewatches).toBe(4))
    await invoke(CHANNELS.TRACKER_RECONCILE_CANCEL, 'mal')
    expect(
      (await invoke<TrackerReconcileState>(CHANNELS.TRACKER_RECONCILE_START, 'mal')).rows
    ).toEqual([])
  })

  it('remove: a 404 from MAL’s DELETE counts as success and clears the cached entry', async () => {
    const rows = new Map([[TITLE, rewatching(0)]])
    const { r, fan } = await malRig(rows)
    mal.on('DELETE', /my_list_status$/, { status: 404, json: { error: 'not_found' } })
    const reconcile = createTrackerReconcile(
      reconcileDeps(r.store, fan, {
        removers: {
          mal: async (ref) => r.mal.provider.deleteEntry!(await r.mal.provider.auth(), ref)
        }
      })
    )
    const state = await reconcile.start('mal')
    expect(state.rows.map((x) => [x.malId, x.category])).toEqual([[TITLE, 'only-other']])
    reconcile.apply('mal', [decisionFor(state, TITLE, 'remove')])
    await vi.waitFor(() => expect(r.mal.sync.cachedRate(TITLE)).toBeNull())
    expect(mal.callsTo('DELETE', /my_list_status$/)).toHaveLength(1)
    expect(fan.projection('mal', TITLE)).toBeNull()
    expect(reconcile.get('mal')!.rows).toEqual([])
  })
})

// ---- The real AniList provider -------------------------------------------------

describe('the real AniList provider', () => {
  let world: AniListWorld | null = null
  afterEach(() => {
    world?.server.restore()
    world = null
  })

  const TITLE = 1
  const entry = (over: Partial<WorldEntry> = {}): WorldEntry => ({
    id: 9001,
    mediaId: 101,
    idMal: TITLE,
    status: 'REPEATING',
    score: 70,
    progress: 4,
    repeat: 0,
    updatedAt: 1,
    ...over
  })

  async function anilistRig(
    entries: WorldEntry[],
    repeatShift?: number,
    worldOpts: Pick<Parameters<typeof createAniListWorld>[0] & {}, 'statusRules' | 'episodes'> = {}
  ) {
    world = createAniListWorld({ entries, ...worldOpts })
    const t = await createTestAniList({
      user: { ...ALICE, scoreFormat: 'POINT_100' },
      seed: shikimoriSeed(),
      provider: repeatShift === undefined ? {} : { repeatShift }
    })
    const shiki = shikimoriOn(t.store, () => false)
    const anilist = createAniListSyncService(t.provider, {
      store: t.store as never,
      broadcast: () => {},
      syncStatusChannel: 'status',
      offlineQueueChangedChannel: 'queue',
      rateUpdatedChannel: 'rate',
      ratesRefreshedChannel: 'refreshed'
    })
    const fan = createTrackerFanOut({
      store: t.store as never,
      trackers: [{ sync: shiki.tracker as Svc }, { sync: anilist as unknown as Svc }],
      log: { warn: () => {} }
    })
    const reconcile = createTrackerReconcile(
      reconcileDeps(t.store as never, fan, {
        idMap: {
          trackerId: 'anilist',
          known: (m) => t.provider.idMap.known(m),
          resolve: (ids) => t.provider.idMap.resolve(ids, { priority: 'reconcile' })
        },
        removers: {
          anilist: async (ref) =>
            t.provider.deleteEntry!(await t.provider.auth(), ref, { priority: 'reconcile' })
        },
        rateLimits: { anilist: () => t.limiter.limit() }
      })
    )
    return { t, shiki, anilist, fan, reconcile, world: world! }
  }

  it.each([0, 1])(
    'the rewatch round trip on repeat (shift %i): primary wins, re-run clean; AniList wins, re-run clean',
    async (shift) => {
      const r = await anilistRig([entry({ repeat: 0 })], shift)
      shikimoriHas(r.t.store, [
        TITLE,
        rv({ status: 'rewatching', episodes: 4, score: 7, rewatches: 2 })
      ])
      let state = await r.reconcile.start('anilist')
      expect(state.rows.map((x) => [x.fields, x.other?.rewatches])).toEqual([
        [['rewatches'], shift]
      ])
      r.reconcile.apply('anilist', [decisionFor(state, TITLE, 'primary')])
      await vi.waitFor(() => expect(r.t.store.get(ANILIST_KEYS.updateQueue)).toEqual([]))
      // AniList's native `repeat` for the app's 2.
      expect(r.world.saves()).toEqual([{ mediaId: 101, repeat: 2 - shift }])
      r.reconcile.cancel('anilist')
      expect((await r.reconcile.start('anilist')).rows).toEqual([])

      r.world.entries.get(101)!.repeat = 3
      r.reconcile.cancel('anilist')
      state = await r.reconcile.start('anilist')
      expect(state.rows.map((x) => [x.primary?.rewatches, x.other?.rewatches])).toEqual([
        [2, 3 + shift]
      ])
      r.reconcile.apply('anilist', [decisionFor(state, TITLE, 'other')])
      await vi.waitFor(() => expect(server.get(TITLE)!.rewatches).toBe(3 + shift))
      r.reconcile.cancel('anilist')
      expect((await r.reconcile.start('anilist')).rows).toEqual([])
    }
  )

  // BAKI on 2026-11-28 (#764, #765): AniList COMPLETED/12, Shikimori
  // rewatching/12, "Shikimori wins" queues a status-only winner.
  const baki = async (
    statusRules: NonNullable<Parameters<typeof anilistRig>[2]>['statusRules']
  ) => {
    const r = await anilistRig(
      [entry({ status: 'COMPLETED', progress: 12, repeat: 0, score: 0 })],
      undefined,
      { statusRules, episodes: { 101: 26 } }
    )
    shikimoriHas(r.t.store, [TITLE, rv({ status: 'rewatching', episodes: 12 })])
    const state = await r.reconcile.start('anilist')
    expect(state.rows.map((x) => [x.malId, x.category, x.fields])).toEqual([
      [TITLE, 'differs', ['status']]
    ])
    // The review's own list read; a re-read after the apply would add one.
    const listReads = r.world.server.of('MediaListCollection').length
    r.reconcile.apply('anilist', [decisionFor(state, TITLE, 'primary')])
    await vi.waitFor(() => {
      const t = r.reconcile.get('anilist')!.targets.find((x) => x.trackerId === 'anilist')!
      expect(t.sent + t.failed).toBe(1)
    })
    await vi.waitFor(() => expect(r.t.store.get(ANILIST_KEYS.updateQueue)).toEqual([]))
    return { ...r, listReads }
  }

  it('the BAKI replay: Shikimori wins a status-only rewatching, AniList keeps 12, and a re-review is clean (#765)', async () => {
    const r = await baki(true)
    expect(r.world.entries.get(101)).toMatchObject({ status: 'REPEATING', progress: 12, repeat: 0 })
    expect(r.reconcile.get('anilist')!.targets).toEqual([
      expect.objectContaining({ trackerId: 'anilist', sent: 1, failed: 0 })
    ])
    r.reconcile.cancel('anilist')
    expect((await r.reconcile.start('anilist')).rows).toEqual([])
  })

  it('the BAKI replay with a rewrite the correction can’t undo: 0 of 1 sent, 1 failed, and the row comes back with the error (#765)', async () => {
    const r = await baki({ overrideExplicit: true, refuseCorrection: true })
    expect(r.world.entries.get(101)).toMatchObject({ status: 'REPEATING', progress: 0 })
    const state = r.reconcile.get('anilist')!
    expect(state.targets).toEqual([
      expect.objectContaining({ trackerId: 'anilist', sent: 0, failed: 1, total: 1 })
    ])
    expect(state.rows).toEqual([
      expect.objectContaining({
        malId: TITLE,
        category: 'differs',
        fields: ['episodes'],
        returned: true,
        error: 'AniList changed episodes from 12 to 0 after the write'
      })
    ])
    expect(r.anilist.getSyncStatus().lastSyncError).toBe(
      'AniList changed episodes from 12 to 0 after the write'
    )
    // The cache already holds the returned entry, so the row needs no list
    // re-read: not after the page settles, and not on a resumed review.
    await new Promise((resolve) => setTimeout(resolve, 100))
    await r.reconcile.start('anilist')
    expect(r.world.server.of('MediaListCollection')).toHaveLength(r.listReads)
  })

  it('remove: DeleteMediaListEntry takes the list-entry id at reconcile; a 404 counts as success and clears the cache', async () => {
    const r = await anilistRig([entry({ id: 4242, status: 'DROPPED', repeat: 0 })])
    const state = await r.reconcile.start('anilist')
    expect(state.rows.map((x) => [x.malId, x.category])).toEqual([[TITLE, 'only-other']])
    // Already deleted on AniList's site: the delete answers 404.
    r.world.entries.delete(101)
    r.reconcile.apply('anilist', [decisionFor(state, TITLE, 'remove')])
    await vi.waitFor(() => expect(r.anilist.cachedRate(TITLE)).toBeNull())
    expect(r.world.server.of('DeleteMediaListEntry').map((c) => c.variables)).toEqual([
      { id: 4242 }
    ])
    expect(r.reconcile.get('anilist')!.rows).toEqual([])
    expect(r.t.store.get(ANILIST_KEYS.updateQueue)).toEqual([])
  })

  it('with the limiter saturated, a live read made during a reconcile drain is sent before the drain’s next request', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']
    })
    const r = await anilistRig([
      entry({ id: 9001, mediaId: 101, idMal: 1, status: 'CURRENT', progress: 3, repeat: 0 }),
      entry({ id: 9002, mediaId: 102, idMal: 2, status: 'CURRENT', progress: 3, repeat: 0 })
    ])
    // AniList's live 30/min: one request every 2 s.
    const inner = globalThis.fetch
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const res = await inner(...args)
      const headers = new Headers(res.headers)
      headers.set('x-ratelimit-limit', '30')
      return new Response(await res.text(), { status: res.status, headers })
    }) as typeof fetch
    try {
      shikimoriHas(
        r.t.store,
        [1, rv({ status: 'watching', episodes: 5, score: 7 })],
        [2, rv({ status: 'watching', episodes: 3, score: 7 })]
      )
      const started = r.reconcile.start('anilist')
      await vi.advanceTimersByTimeAsync(10_000)
      const state = await started
      expect(state.rows.map((x) => [x.malId, x.fields])).toEqual([[1, ['episodes']]])

      r.reconcile.apply('anilist', [decisionFor(state, 1, 'primary')])
      const ops = () =>
        r.world.server.calls.map((c) => `${c.operation}:${c.variables.mediaId ?? ''}`)
      // The reconcile item's read is sent; its write waits for the next slot.
      for (
        let i = 0;
        i < 100 && !(ops().includes('MediaList:101') && r.t.limiter.pending() > 0);
        i++
      ) {
        await vi.advanceTimersByTimeAsync(50)
      }
      expect(r.t.limiter.pending()).toBe(1)
      const before = r.world.server.calls.length
      // A live read at `interactive`, as `tracker:get-rate` makes it.
      const session = await r.t.provider.auth()
      const live = r.t.provider.getEntry(session, { malId: 2, remoteId: 9002 })
      await vi.advanceTimersByTimeAsync(10_000)
      await live
      expect(ops().slice(before)).toEqual(['MediaList:102', 'SaveMediaListEntry:101'])
    } finally {
      globalThis.fetch = inner
      r.shiki.tracker.stopSyncTimer()
      r.anilist.stopSyncTimer()
    }
  })
})
