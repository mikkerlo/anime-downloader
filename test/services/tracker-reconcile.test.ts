// The reconcile review's service (#708): `createTrackerReconcile` over the
// real Shikimori sync service and primary branch (`fake-shikimori.ts`), and
// AniList and MyAnimeList generic sync instances over `fake-tracker.ts`, on
// the real fan-out. AniList's `hasTitle` and the review's lookups use the real
// id map over a stub client. The rows: the queue entry's key set, `before`
// from the target's projection, the enqueue-time recompute (the data-loss
// case), consolidation, discard and Forget, paging, the id-map lookups, the
// priority class, failure isolation, "remove" and "resumable".
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'

vi.mock('../../src/main/shikimori', async (orig) => ({
  ...(await orig<typeof import('../../src/main/shikimori')>()),
  ...(await import('../helpers/fake-shikimori')).fakeApi
}))

import { EVENT_CHANNELS } from '../../src/shared/ipc/channels'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import { T0, fakeApi, iso, server } from '../helpers/fake-shikimori'
import { ANILIST_MEDIA_IDS, createFakeTracker, type FakeTracker } from '../helpers/fake-tracker'
import { testRateCodec } from '../helpers/test-rate-codec'
import { createShikimoriSyncService } from '../../src/main/services/shikimori-sync'
import {
  createTrackerSyncService,
  type TrackerItemSettled,
  type TrackerSyncService
} from '../../src/main/services/trackers/sync'
import { createTrackerFanOut } from '../../src/main/services/trackers/fan-out'
import { createShikimoriPrimary } from '../../src/main/services/trackers/shikimori-primary'
import {
  createTrackerReconcile,
  type TrackerReconcileDeps
} from '../../src/main/services/trackers/reconcile'
import { createAniListIdMap } from '../../src/main/trackers/anilist/id-map'
import { ANILIST_KEYS, MYANIMELIST_KEYS, SHIKIMORI_KEYS } from '../../src/main/trackers/keys'
import { TrackerApiError } from '../../src/main/trackers/errors'
import type { TrackerCallOptions, TrackerRef } from '../../src/main/trackers/types'
import { stripProvenance, type QueuedTrackerUpdate } from '../../src/main/lib/shikimori-queue'
import type { RateValues } from '../../src/main/lib/shikimori-rate'
import type { ReconcileDecision } from '../../src/main/lib/tracker-reconcile-diff'

type Svc = TrackerSyncService<unknown, unknown>

const SHIKI_USER = { id: 7, nickname: 'me', avatar: '' }
const AL_USER = { id: 1, nickname: 'al', avatar: null }
// The fakes' sessions are user 1 (`fake-tracker.ts`), so both accounts are too.
const MAL_USER = { id: 1, nickname: 'mal', avatar: null }
const KEYS = { shikimori: SHIKIMORI_KEYS, anilist: ANILIST_KEYS, mal: MYANIMELIST_KEYS }
const PROGRESS = EVENT_CHANNELS.TRACKER_RECONCILE_PROGRESS

const rv = (over: Partial<RateValues> = {}): RateValues => ({
  episodes: 5,
  status: 'watching',
  score: 8,
  rewatches: 0,
  ...over
})

const shikiRow = (malId: number, v: RateValues) => ({
  rate: { id: malId * 10, target_id: malId, ...v, updated_at: iso(T0) },
  shikiAnime: { id: malId, name: `#${malId}` },
  smotretAnime: null
})

interface ProviderCall {
  trackerId: TrackerId
  member: 'getEntry' | 'upsertEntry'
  malId: number
  priority: TrackerCallOptions['priority'] | undefined
}

function rig(opts: { pageSize?: number; mal?: boolean } = {}) {
  const store = new InMemoryStorage({
    installId: 'pc',
    shikimoriUser: SHIKI_USER,
    shikimoriCredentials: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer' },
    shikimoriUserRates: [],
    shikimoriUpdateQueue: [],
    shikimoriParkedQueues: {},
    shikimoriAnimeDetails: {},
    shikimoriRecommendations: [],
    shikimoriSessionExpired: false,
    anilistCredentials: { v: 1, enc: 'plain', data: 'blob' },
    anilistUser: { ...AL_USER, scoreFormat: 'POINT_100' },
    anilistUserRates: [],
    anilistUpdateQueue: [],
    anilistParkedQueues: {},
    anilistSessionExpired: false,
    anilistIdMap: {},
    myanimelistCredentials: opts.mal ? { v: 1, enc: 'plain', data: 'blob' } : null,
    myanimelistUser: opts.mal ? MAL_USER : null,
    myanimelistUserRates: [],
    myanimelistUpdateQueue: [],
    myanimelistParkedQueues: {},
    myanimelistSessionExpired: false,
    trackerPrimary: 'shikimori',
    trackerMirror: {},
    syncMeta: { titles: {}, rates: {} }
  })
  const broadcast = vi.fn()
  const offline = { value: false }
  const isOffline = () => offline.value
  const shiki = createShikimoriSyncService({
    store: store as never,
    broadcast,
    syncStatusChannel: EVENT_CHANNELS.TRACKER_SYNC_STATUS,
    offlineQueueChangedChannel: EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED,
    rateUpdatedChannel: EVENT_CHANNELS.TRACKER_RATE_UPDATED,
    animeDetailsUpdatedChannel: EVENT_CHANNELS.SHIKIMORI_ANIME_DETAILS_UPDATED,
    ratesRefreshedChannel: EVENT_CHANNELS.TRACKER_RATES_REFRESHED,
    isOffline
  })

  // The `idMal_in` lookup: answers the fake's media ids, records each chunk and its class.
  const lookups: { ids: number[]; priority: string }[] = []
  const lookup = { fail: null as Error | null }
  const idMap = createAniListIdMap({
    store: store as never,
    client: {
      request: async (_q: string, vars: Record<string, unknown>, o: { priority: string }) => {
        const ids = vars.ids as number[]
        lookups.push({ ids, priority: o.priority })
        if (lookup.fail) throw lookup.fail
        return {
          Page: {
            media: ids.flatMap((m) =>
              ANILIST_MEDIA_IDS[m] ? [{ id: ANILIST_MEDIA_IDS[m], idMal: m }] : []
            )
          }
        }
      }
    } as never
  })

  const calls: ProviderCall[] = []
  const generic = <P extends 'anilist' | 'mal'>(id: P, fake: FakeTracker<P>): Svc =>
    createTrackerSyncService(
      {
        ...fake.provider,
        getEntry: (s: never, ref: TrackerRef, o?: TrackerCallOptions) => {
          calls.push({ trackerId: id, member: 'getEntry', malId: ref.malId, priority: o?.priority })
          return fake.provider.getEntry(s, ref)
        },
        upsertEntry: (
          s: never,
          ref: TrackerRef,
          v: RateValues,
          f: readonly SyncRateField[],
          o?: TrackerCallOptions
        ) => {
          calls.push({
            trackerId: id,
            member: 'upsertEntry',
            malId: ref.malId,
            priority: o?.priority
          })
          return fake.provider.upsertEntry(s, ref, v, f)
        },
        rateCache: testRateCodec(id),
        isSessionGone: (err: unknown) => err instanceof TrackerApiError && err.status === 401,
        ...(id === 'anilist' ? { hasTitle: (malId: number) => idMap.known(malId) !== null } : {})
      } as never,
      KEYS[id],
      {
        store: store as never,
        broadcast,
        syncStatusChannel: `${id}:status`,
        offlineQueueChangedChannel: `${id}:queue`,
        rateUpdatedChannel: `${id}:rate`,
        ratesRefreshedChannel: `${id}:refreshed`,
        isOffline
      }
    ) as Svc
  const alFake = createFakeTracker('anilist')
  const malFake = createFakeTracker('mal')
  const anilist = generic('anilist', alFake)
  const mal = generic('mal', malFake)
  const fan = createTrackerFanOut({
    store: store as never,
    trackers: [{ sync: shiki.tracker as Svc }, { sync: anilist }, { sync: mal }],
    log: { warn: () => {} }
  })
  const primary = createShikimoriPrimary({
    store: store as never,
    sync: shiki,
    broadcast,
    rateUpdatedChannel: EVENT_CHANNELS.TRACKER_RATE_UPDATED,
    offlineQueueChangedChannel: EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED,
    maybeBroadcastCleanupPrompt: vi.fn(async () => {}),
    invalidateRecommendations: () => shiki.invalidateRecommendations(),
    refreshRatesInBackground: vi.fn()
  })
  fan.setPrimaryWriter('shikimori', primary.write)

  const removed: { trackerId: TrackerId; ref: TrackerRef }[] = []
  const removeFail = { value: null as Error | null }
  const deps = (): TrackerReconcileDeps => ({
    store: store as never,
    trackers: fan,
    broadcast,
    progressChannel: PROGRESS,
    isOffline,
    idMap: {
      trackerId: 'anilist',
      known: (m) => idMap.known(m),
      resolve: (ids) => idMap.resolve(ids, { priority: 'reconcile' })
    },
    removers: {
      anilist: async (ref) => {
        removed.push({ trackerId: 'anilist', ref })
        if (removeFail.value) throw removeFail.value
        alFake.rows.delete(ref.malId)
      },
      mal: async (ref) => {
        removed.push({ trackerId: 'mal', ref })
        malFake.rows.delete(ref.malId)
      }
    },
    rateLimits: { anilist: () => 30 },
    pageSize: opts.pageSize,
    log: { warn: () => {} }
  })
  let reconcile = createTrackerReconcile(deps())

  const queueOf = (id: TrackerId) => store.get(KEYS[id].updateQueue) as QueuedTrackerUpdate[]
  const settled: { trackerId: TrackerId; e: TrackerItemSettled<unknown> }[] = []
  for (const s of fan.syncServices()) {
    s.onItemSettled((e) => settled.push({ trackerId: s.trackerId, e }))
  }

  return {
    store,
    broadcast,
    offline,
    shiki: shiki.tracker as Svc,
    anilist,
    mal,
    alFake,
    malFake,
    fan,
    idMap,
    lookups,
    lookup,
    calls,
    removed,
    removeFail,
    settled,
    queueOf,
    get reconcile() {
      return reconcile
    },
    /** A new service on the same store: an app restart, as far as the review knows. */
    restart() {
      reconcile = createTrackerReconcile(deps())
    },
    /** Shikimori's cache and server both hold `rows`. */
    shikiHas(...rows: [number, RateValues][]) {
      store.set(
        SHIKIMORI_KEYS.userRates,
        rows.map(([m, v]) => shikiRow(m, v))
      )
      for (const [m, v] of rows) server.set(m, v)
    },
    /** That tracker's server holds `rows`; the review's list read caches them. */
    has(id: 'anilist' | 'mal', ...rows: [number, RateValues, { scoreRaw?: number }?][]) {
      const fake = id === 'anilist' ? alFake : malFake
      for (const [m, v, o] of rows) fake.set(m, v, o)
    },
    userEdit: (malId: number, values: RateValues) =>
      fan.applyChange(malId, { kind: 'set', values }, { target: 'shikimori', cause: 'user' }),
    progress: () =>
      broadcast.mock.calls
        .filter(([c]) => c === PROGRESS)
        .map(([, e]) => e as TrackerReconcileProgressEvent),
    stopTimers() {
      for (const t of fan.syncServices()) t.stopSyncTimer()
    }
  }
}

type Rig = ReturnType<typeof rig>

const decide = (
  r: Rig,
  id: TrackerId,
  malId: number,
  choice: TrackerReconcileChoice
): ReconcileDecision => {
  const row = r.reconcile.get(id)!.rows.find((x) => x.malId === malId)!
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

/** Every drain and page played out: the drain sleeps 250 ms between items, the timer is 60 s. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(20_000)
}

const rowsOf = (r: Rig, id: TrackerId) =>
  r.reconcile.get(id)!.rows.map((x) => [x.malId, x.category, x.fields])

let current: Rig | null = null
const make = (opts?: Parameters<typeof rig>[0]): Rig => (current = rig(opts))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0 + 5_000_000)
  server.reset()
  fakeApi.ensureFreshToken.mockReset().mockResolvedValue('tok')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  current?.stopTimers()
  current = null
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the queue entry: via, fields, no origin', () => {
  it('a "primary wins" entry in anilistUpdateQueue is exactly { malId, rateId, before, after, queuedAt, fields, via }', async () => {
    const r = make()
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })])
    r.offline.value = false
    await r.reconcile.start('anilist')
    expect(rowsOf(r, 'anilist')).toEqual([[1, 'differs', ['episodes']]])

    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'primary')])
    await vi.advanceTimersByTimeAsync(0)

    const queue = r.queueOf('anilist')
    expect(queue).toHaveLength(1)
    expect(Object.keys(queue[0]).sort()).toEqual(
      ['after', 'before', 'fields', 'malId', 'queuedAt', 'rateId', 'via'].sort()
    )
    expect(queue[0]).toMatchObject({
      malId: 1,
      before: rv({ episodes: 3 }),
      after: rv({ episodes: 5 }),
      fields: ['episodes'],
      via: 'reconcile'
    })
    expect(queue[0]).not.toHaveProperty('origin')
  })

  it('a Shikimori-targeted winner ("AniList wins") has the same key set and never carries origin', async () => {
    const r = make()
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'other')])
    await vi.advanceTimersByTimeAsync(0)
    const queue = r.queueOf('shikimori')
    expect(queue).toHaveLength(1)
    expect(Object.keys(queue[0]).sort()).toEqual(
      ['after', 'before', 'fields', 'malId', 'queuedAt', 'rateId', 'via'].sort()
    )
    expect(queue[0]).toMatchObject({
      fields: ['episodes'],
      via: 'reconcile',
      after: { episodes: 3 }
    })
    expect(queue[0]).not.toHaveProperty('origin')
    expect(r.queueOf('anilist')).toEqual([])
  })

  it('an add sends every intended field; an empty changedFields makes no call and queues nothing', async () => {
    const r = make()
    r.shikiHas([1, rv()], [2, rv({ status: 'completed', episodes: 12 })])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    const stale = decide(r, 'anilist', 1, 'primary')
    r.offline.value = true
    // The pair stops differing before its page: nothing is left to send.
    await r.fan.applyChange(
      1,
      { kind: 'set', values: rv(), fields: ['episodes'] },
      { target: 'anilist', cause: 'mirror' }
    )
    r.reconcile.apply('anilist', [stale, decide(r, 'anilist', 2, 'add-to-other')])
    await vi.advanceTimersByTimeAsync(0)
    const queue = r.queueOf('anilist')
    expect(queue.map((q) => [q.malId, q.via, q.fields])).toEqual([
      [1, 'mirror', ['episodes']],
      [2, 'reconcile', ['episodes', 'status', 'score', 'rewatches']]
    ])
    expect(queue[1].before).toEqual({ episodes: 0, status: 'planned', score: 0, rewatches: 0 })
  })

  it('before is the target’s projection, a queued after included: a queued user edit, then a winner', async () => {
    const r = make()
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3, score: 6 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    // The user's own AniList edit, queued and not drained: its score is in the projection.
    await r.fan.applyChange(
      1,
      { kind: 'set', values: rv({ episodes: 3, score: 7 }) },
      {
        target: 'anilist',
        cause: 'user'
      }
    )
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'primary')])
    await vi.advanceTimersByTimeAsync(0)
    const winner = r.queueOf('anilist').find((q) => q.via === 'reconcile')!
    expect(winner.before).toEqual(rv({ episodes: 3, score: 7 }))
  })
})

describe('the enqueue-time recompute (the data-loss case)', () => {
  it('primary wins on episodes at 5, then the user watches ep 6 (mirrored and drained): AniList never gets 5', async () => {
    const r = make()
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    const decided = decide(r, 'anilist', 1, 'primary')
    expect(decided.values.episodes).toBe(5)

    await r.userEdit(1, rv({ episodes: 6 }))
    await settle()
    expect(r.alFake.rows.get(1)!.values.episodes).toBe(6)
    const sentBefore = r.alFake.upserts.length

    r.reconcile.apply('anilist', [decided])
    await settle()

    expect(r.alFake.upserts.slice(sentBefore)).toEqual([])
    expect(r.alFake.upserts.map((u) => u.values.episodes)).not.toContain(5)
    expect(r.alFake.rows.get(1)!.values.episodes).toBe(6)
    expect(server.get(1)!.episodes).toBe(6)
    // Both sides agree now, so the row is gone rather than shown again.
    expect(r.reconcile.get('anilist')!.rows).toEqual([])
  })

  it('a decided field whose winner moved while the pair still differs returns the row to undecided, with the fresh values', async () => {
    const r = make()
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    const decided = decide(r, 'anilist', 1, 'primary')
    // The user edits the primary with the mirror off: AniList keeps 3.
    r.store.set('trackerMirror', { anilist: false })
    await r.userEdit(1, rv({ episodes: 6 }))
    await settle()

    r.reconcile.apply('anilist', [decided])
    await settle()
    expect(r.alFake.upserts).toEqual([])
    const row = r.reconcile.get('anilist')!.rows[0]
    expect(row).toMatchObject({
      malId: 1,
      category: 'differs',
      returned: true,
      primary: rv({ episodes: 6 }),
      other: rv({ episodes: 3 })
    })
    expect(row.decision).toBeUndefined()
  })

  it('the "<new> wins" mirror image: a user edit on the primary after the decision survives the apply', async () => {
    const r = make()
    r.shikiHas([1, rv({ episodes: 5 })])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    const decided = decide(r, 'anilist', 1, 'other')
    expect(decided.values.episodes).toBe(3)
    // The user's edit on the primary, mirrored to AniList and drained: the winner moved to 6.
    await r.userEdit(1, rv({ episodes: 6 }))
    await settle()
    expect(server.get(1)!.episodes).toBe(6)
    expect(r.alFake.rows.get(1)!.values.episodes).toBe(6)
    const shikiWrites = fakeApi.updateUserRate.mock.calls.length

    r.reconcile.apply('anilist', [decided])
    await settle()
    expect(fakeApi.updateUserRate.mock.calls.length).toBe(shikiWrites)
    expect(server.get(1)!.episodes).toBe(6)
    expect(r.queueOf('shikimori')).toEqual([])
    expect(r.reconcile.get('anilist')!.rows).toEqual([])
  })

  it('the loser moved: "AniList wins" at 5, then the app marks ep 6 on Shikimori with the mirror off; the edit survives (#758)', async () => {
    const r = make()
    r.shikiHas([1, rv({ episodes: 3 })])
    r.has('anilist', [1, rv({ episodes: 5 })])
    await r.reconcile.start('anilist')
    const decided = decide(r, 'anilist', 1, 'other')
    expect(decided).toMatchObject({ values: { episodes: 5 }, loser: { episodes: 3 } })
    // Mirroring to AniList off: only the loser (the primary) moves.
    r.store.set('trackerMirror', { anilist: false })
    await r.userEdit(1, rv({ episodes: 6 }))
    await settle()
    expect(server.get(1)!.episodes).toBe(6)
    const shikiWrites = fakeApi.updateUserRate.mock.calls.length

    r.reconcile.apply('anilist', [decided])
    await settle()
    expect(server.get(1)!.episodes).toBe(6)
    expect(fakeApi.updateUserRate.mock.calls.length).toBe(shikiWrites)
    expect(r.queueOf('shikimori')).toEqual([])
    expect(r.reconcile.get('anilist')!.rows[0]).toMatchObject({
      malId: 1,
      category: 'differs',
      returned: true,
      primary: { episodes: 6 },
      other: { episodes: 5 }
    })
  })

  it('a decided field whose pair no longer differs is dropped; the entry’s other decided fields are still queued', async () => {
    const r = make()
    r.shikiHas([1, rv({ episodes: 5, score: 9 })])
    r.has('anilist', [1, rv({ episodes: 3, score: 6 })])
    await r.reconcile.start('anilist')
    const decided = decide(r, 'anilist', 1, 'primary')
    expect(decided.fields).toEqual(['episodes', 'score'])
    r.offline.value = true
    // AniList's episodes reach 5 on their own (a mirror of another edit).
    await r.fan.applyChange(
      1,
      { kind: 'set', values: rv({ episodes: 5, score: 6 }), fields: ['episodes'] },
      { target: 'anilist', cause: 'mirror' }
    )
    r.reconcile.apply('anilist', [decided])
    await vi.advanceTimersByTimeAsync(0)
    const winner = r.queueOf('anilist').find((q) => q.via === 'reconcile')!
    expect(winner.fields).toEqual(['score'])
    expect(winner.after).toEqual(rv({ episodes: 5, score: 9 }))
  })
})

describe('the edge of the projection: field-scoped entries keep a site edit made after the page was queued', () => {
  it('primary wins on episodes; the user then changes the score on AniList’s site: the drain writes episodes and keeps the site’s score', async () => {
    const r = make()
    r.shikiHas([1, rv({ episodes: 5, score: 6 })])
    r.has('anilist', [1, rv({ episodes: 3, score: 6 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'primary')])
    await vi.advanceTimersByTimeAsync(0)
    const queued = r.queueOf('anilist')[0]
    // On the website, after the page was queued.
    r.alFake.set(1, { score: 9 })
    r.offline.value = false
    await settle()
    expect(r.alFake.rows.get(1)!.values).toMatchObject({ episodes: 5, score: 9 })
    expect(queued).toMatchObject({ fields: ['episodes'] })
  })
})

describe('T2b’s rules on real reconcile entries', () => {
  it('consolidation: a user edit queued during the review and a winner for one title stay two work items, each settled with its own via', async () => {
    const r = make()
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3, score: 6 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'primary')])
    await vi.advanceTimersByTimeAsync(0)
    // The user's edit on the primary, mirrored to AniList behind the winner.
    await r.userEdit(1, rv({ episodes: 7 }))
    expect(r.queueOf('anilist').map((q) => q.via ?? null)).toEqual(['reconcile', 'mirror'])
    r.offline.value = false
    await settle()
    const vias = r.settled.filter((s) => s.trackerId === 'anilist').map((s) => s.e.via)
    expect(vias).toEqual(['reconcile', 'mirror'])
    expect(r.alFake.rows.get(1)!.values.episodes).toBe(7)
  })

  it('discardQueue(anilist) keeps the reconcile winners', async () => {
    const r = make()
    r.shikiHas([1, rv()], [2, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'primary')])
    await vi.advanceTimersByTimeAsync(0)
    await r.userEdit(2, rv({ episodes: 7 }))
    expect(r.queueOf('anilist').map((q) => q.via)).toEqual(['reconcile', 'mirror'])
    expect(await r.fan.discardQueue('anilist')).toBe(1)
    expect(r.queueOf('anilist').map((q) => [q.malId, q.via])).toEqual([[1, 'reconcile']])
  })

  it('Forget for a library leaves reconcile winners untouched and doesn’t throw on them', async () => {
    const r = make()
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'other')])
    await vi.advanceTimersByTimeAsync(0)
    const queue = r.queueOf('shikimori')
    expect(queue).toHaveLength(1)
    expect(stripProvenance(queue, 'lib-1')).toEqual(queue)
  })

  it('a reconcile write never fans out again: "AniList wins" reaches Shikimori only, not MyAnimeList', async () => {
    const r = make({ mal: true })
    r.shikiHas([1, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'other')])
    await settle()
    expect(server.get(1)!.episodes).toBe(3)
    expect(r.queueOf('mal')).toEqual([])
    expect(r.malFake.upserts).toEqual([])
  })
})

describe('paging', () => {
  it('60 winners in pages of 25: at most 25 queued at once, the next page only after the previous settled', async () => {
    const r = make({ mal: true })
    const titles = Array.from({ length: 60 }, (_, i) => 100 + i)
    r.shikiHas(...titles.map((m): [number, RateValues] => [m, rv({ episodes: m % 12 })]))
    await r.reconcile.start('mal')
    const decisions = titles.map((m) => decide(r, 'mal', m, 'add-to-other'))
    let peak = 0
    r.broadcast.mockImplementation((channel: string) => {
      if (channel === 'mal:queue') peak = Math.max(peak, r.queueOf('mal').length)
    })
    r.offline.value = true
    r.reconcile.apply('mal', decisions)
    // The page yields a macrotask between its decisions (#773); a 0 ms timer
    // set inside a fake tick runs 1 ms on.
    await vi.advanceTimersByTimeAsync(100)
    expect(r.queueOf('mal')).toHaveLength(25)
    expect(r.reconcile.get('mal')!.targets).toEqual([
      {
        trackerId: 'mal',
        sent: 0,
        failed: 0,
        total: 60,
        etaMs: null,
        error: 'Offline: sends once you reconnect',
        settled: false
      }
    ])
    r.offline.value = false
    await settle()
    await settle()
    expect(peak).toBe(25)
    expect(r.malFake.upserts).toHaveLength(60)
    expect(r.queueOf('mal')).toEqual([])
    expect(r.reconcile.get('mal')!.targets[0]).toMatchObject({ sent: 60, total: 60 })
    const applied = r.progress().filter((e) => e.phase === 'apply')
    expect(applied.at(-1)).toMatchObject({ trackerId: 'mal', target: 'mal', done: 60, total: 60 })
    expect(applied.every((e) => e.etaMs === null)).toBe(true)
  })

  it('a user edit queued behind a page is sent once that page settles, before the next page is queued', async () => {
    const r = make({ mal: true, pageSize: 2 })
    r.shikiHas([1, rv()], [2, rv()], [3, rv()], [4, rv()], [5, rv({ episodes: 1 })])
    r.has('mal', [5, rv({ episodes: 1 })])
    await r.reconcile.start('mal')
    r.offline.value = true
    r.reconcile.apply(
      'mal',
      [1, 2, 3, 4].map((m) => decide(r, 'mal', m, 'add-to-other'))
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(r.queueOf('mal').map((q) => q.malId)).toEqual([1, 2])
    // The user's edit while page 1 is queued: mirrored to MAL behind it.
    await r.userEdit(5, rv({ episodes: 2 }))
    expect(r.queueOf('mal').map((q) => q.malId)).toEqual([1, 2, 5])
    r.offline.value = false
    await settle()
    expect(r.malFake.upserts.map((u) => u.ref.malId)).toEqual([1, 2, 5, 3, 4])
  })

  it('an AniList target’s ETA: remaining items × 2 requests ÷ the limiter’s rate', async () => {
    const r = make()
    r.shikiHas([1, rv()], [2, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })], [2, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply(
      'anilist',
      [1, 2].map((m) => decide(r, 'anilist', m, 'primary'))
    )
    await vi.advanceTimersByTimeAsync(0)
    // 2 items × 2 requests at 30/min: 8 s.
    expect(r.reconcile.get('anilist')!.targets[0]).toMatchObject({
      trackerId: 'anilist',
      sent: 0,
      total: 2,
      etaMs: 8_000
    })
  })
})

describe('the id-map lookups in the read phase', () => {
  it('AniList as the new tracker: unseeded primary titles are looked up at reconcile, in chunks of 50, counted in the read progress', async () => {
    const r = make()
    // 1–3 are on AniList (mapped by the fake's media ids); 1000–1119 are not.
    const unseeded = [2, 3, ...Array.from({ length: 118 }, (_, i) => 1000 + i)]
    r.shikiHas(...[1, ...unseeded].map((m): [number, RateValues] => [m, rv()]))
    r.has('anilist', [1, rv()])
    const state = await r.reconcile.start('anilist')
    expect(r.lookups.map((l) => [l.ids.length, l.priority])).toEqual([
      [50, 'reconcile'],
      [50, 'reconcile'],
      [20, 'reconcile']
    ])
    const read = r.progress().filter((e) => e.phase === 'read')
    expect(read.at(-1)).toMatchObject({ trackerId: 'anilist', done: 4, total: 4, etaMs: null })
    expect(state.phase).toBe('ready')
    const byCategory = (c: string) => state.rows.filter((x) => x.category === c).length
    expect(byCategory('only-primary')).toBe(2)
    expect(byCategory('unmatched')).toBe(118)
    expect(state.rows.find((x) => x.malId === 1000)).toMatchObject({ reason: 'not-on-anilist' })
  })

  it('a lookup that fails with network leaves its rows retryable; a second start looks them up again', async () => {
    const r = make()
    r.shikiHas([2, rv()], [5000, rv()])
    r.lookup.fail = new TypeError('fetch failed')
    const first = await r.reconcile.start('anilist')
    expect(first.rows.map((x) => [x.malId, x.category, x.error])).toEqual([
      [2, 'pending-lookup', 'fetch failed'],
      [5000, 'pending-lookup', 'fetch failed']
    ])
    expect(r.store.get('anilistIdMap')).toEqual({})

    r.lookup.fail = null
    const second = await r.reconcile.start('anilist')
    expect(r.lookups).toHaveLength(2)
    expect(second.rows.map((x) => [x.malId, x.category])).toEqual([
      [2, 'only-primary'],
      [5000, 'unmatched']
    ])
  })
})

describe('priority: reconcile items run at the limiter’s reconcile class', () => {
  it('the drain sends a via: reconcile item’s getEntry and upsertEntry at reconcile; a user item’s carry no class', async () => {
    const r = make()
    r.shikiHas([1, rv()], [2, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })], [2, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'primary')])
    await vi.advanceTimersByTimeAsync(0)
    await r.userEdit(2, rv({ episodes: 4 }))
    r.offline.value = false
    await settle()
    expect(r.calls.filter((c) => c.trackerId === 'anilist')).toEqual([
      { trackerId: 'anilist', member: 'getEntry', malId: 1, priority: 'reconcile' },
      { trackerId: 'anilist', member: 'upsertEntry', malId: 1, priority: 'reconcile' },
      { trackerId: 'anilist', member: 'getEntry', malId: 2, priority: undefined },
      { trackerId: 'anilist', member: 'upsertEntry', malId: 2, priority: undefined }
    ])
  })
})

describe('failure isolation', () => {
  it.each([['rate-limit-429'], ['auth']] as const)(
    'an AniList %s pauses only the AniList pages; the Shikimori winners still drain',
    async (reply) => {
      const r = make()
      r.shikiHas([1, rv()], [2, rv()])
      r.has('anilist', [1, rv({ episodes: 3 })], [2, rv({ episodes: 2 })])
      await r.reconcile.start('anilist')
      r.alFake.fail(reply, { times: 50 })
      r.reconcile.apply('anilist', [
        decide(r, 'anilist', 1, 'primary'),
        decide(r, 'anilist', 2, 'other')
      ])
      await settle()
      expect(server.get(2)!.episodes).toBe(2)
      expect(r.queueOf('shikimori')).toEqual([])
      expect(r.queueOf('anilist').map((q) => [q.malId, q.via])).toEqual([[1, 'reconcile']])
      const targets = r.reconcile.get('anilist')!.targets
      expect(targets.find((t) => t.trackerId === 'shikimori')).toMatchObject({
        sent: 1,
        total: 1,
        error: null
      })
      const al = targets.find((t) => t.trackerId === 'anilist')!
      expect(al).toMatchObject({ sent: 0, total: 1 })
      expect(al.error).toBeTruthy()
    }
  )
})

describe('a dropped reconcile item is not sent (#758)', () => {
  async function primaryWinsDrops(
    r: Rig,
    arrange: () => void
  ): Promise<TrackerReconcileTarget | undefined> {
    r.shikiHas([1, rv()], [2, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })], [2, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply(
      'anilist',
      [1, 2].map((m) => decide(r, 'anilist', m, 'primary'))
    )
    await vi.advanceTimersByTimeAsync(0)
    arrange()
    r.offline.value = false
    await settle()
    return r.reconcile.get('anilist')!.targets.find((t) => t.trackerId === 'anilist')
  }

  it('an item-class error on the reconcile upsert: 1 of 2 sent, 1 not sent, and the row comes back with its error', async () => {
    const r = make()
    // The first upsert (title 1) answers AniList's 404: an `item`-class drop.
    const target = await primaryWinsDrops(r, () =>
      r.alFake.fail('item', { member: 'upsertEntry', times: 1 })
    )
    expect(target).toMatchObject({ sent: 1, failed: 1, total: 2, error: null })
    expect(target!.sent).toBeLessThan(target!.total)
    expect(r.alFake.rows.get(1)!.values.episodes).toBe(3)
    expect(r.alFake.rows.get(2)!.values.episodes).toBe(5)
    const rows = r.reconcile.get('anilist')!.rows
    expect(rows).toEqual([
      expect.objectContaining({
        malId: 1,
        category: 'differs',
        returned: true,
        error: 'AniList API error: 404'
      })
    ])
  })

  it('24 h of 5xx: the drain drops the item; it counts as not sent, and the row comes back with the error', async () => {
    const r = make()
    const target = await primaryWinsDrops(r, () => {
      // Title 1's entry has been failing for a day; one more 500 expires it.
      const now = Date.now()
      r.store.set(
        ANILIST_KEYS.updateQueue,
        r
          .queueOf('anilist')
          .map((q) =>
            q.malId === 1
              ? { ...q, firstServerErrorAt: now - 25 * 3_600_000, lastServerErrorAt: now - 60_000 }
              : q
          )
      )
      r.alFake.fail('server', { member: 'getEntry', times: 1 })
    })
    expect(target).toMatchObject({ sent: 1, failed: 1, total: 2 })
    expect(r.reconcile.get('anilist')!.rows).toEqual([
      expect.objectContaining({
        malId: 1,
        returned: true,
        error: 'AniList API error: 500'
      })
    ])
  })

  it('the re-read after a drop fails: the row stays visible with its error, and the next start re-reads it (#758)', async () => {
    const r = make()
    const target = await primaryWinsDrops(r, () => {
      r.alFake.fail('item', { member: 'upsertEntry', times: 1 })
      r.alFake.fail('network', { member: 'listEntries', times: 1 })
    })
    expect(target).toMatchObject({ sent: 1, failed: 1, total: 2 })
    // The enqueue patch still says 5, so the diff alone would list nothing.
    expect(r.anilist.cachedRate(1)!.values.episodes).toBe(5)
    expect(r.reconcile.get('anilist')!.rows).toEqual([
      expect.objectContaining({
        malId: 1,
        category: 'differs',
        returned: true,
        error: 'AniList API error: 404',
        fields: ['episodes'],
        primary: rv(),
        other: rv({ episodes: 3 })
      })
    ])
    // The next start retries the re-read: the row is the diff's again.
    const resumed = await r.reconcile.start('anilist')
    expect(r.anilist.cachedRate(1)!.values.episodes).toBe(3)
    expect(resumed.rows).toEqual([
      expect.objectContaining({
        malId: 1,
        category: 'differs',
        returned: true,
        error: 'AniList API error: 404',
        other: rv({ episodes: 3 })
      })
    ])
  })

  it('once the re-read lands and the server holds the winner’s value, no stale rebuilt row remains (#758)', async () => {
    const r = make()
    await primaryWinsDrops(r, () => {
      r.alFake.fail('item', { member: 'upsertEntry', times: 1 })
      r.alFake.fail('network', { member: 'listEntries', times: 1 })
    })
    expect(r.reconcile.get('anilist')!.rows.map((x) => x.malId)).toEqual([1])
    // The title reached 5 on AniList meanwhile (a 5xx write that landed, or an edit elsewhere).
    r.alFake.set(1, { episodes: 5 })
    const resumed = await r.reconcile.start('anilist')
    expect(r.anilist.cachedRate(1)!.values.episodes).toBe(5)
    expect(resumed.rows).toEqual([])
    // Nothing is left to retry, so nothing reads as not sent: the server holds the winner.
    expect(resumed.targets.find((t) => t.trackerId === 'anilist')).toMatchObject({
      sent: 2,
      failed: 0,
      total: 2,
      error: null
    })
  })

  it('a retry of the dropped row leaves the not-sent count, and it can then be sent', async () => {
    const r = make()
    await primaryWinsDrops(r, () => r.alFake.fail('item', { member: 'upsertEntry', times: 1 }))
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'primary')])
    await settle()
    expect(r.reconcile.get('anilist')!.targets[0]).toMatchObject({
      sent: 2,
      failed: 0,
      total: 2
    })
    expect(r.alFake.rows.get(1)!.values.episodes).toBe(5)
    expect(r.reconcile.get('anilist')!.rows).toEqual([])
  })
})

describe('remove', () => {
  async function onlyOnAniList(r: Rig): Promise<void> {
    r.shikiHas([2, rv()])
    r.has('anilist', [2, rv()], [1, rv({ status: 'dropped' })])
    await r.reconcile.start('anilist')
    expect(rowsOf(r, 'anilist')).toEqual([[1, 'only-other', []]])
  }

  it('calls deleteEntry with the AniList list-entry id, writes no queue, and drops the cached entry', async () => {
    const r = make()
    await onlyOnAniList(r)
    expect(r.reconcile.get('anilist')!.canRemove).toBe(true)
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.removed).toEqual([
      { trackerId: 'anilist', ref: { malId: 1, remoteId: ANILIST_MEDIA_IDS[1] * 10 } }
    ])
    for (const id of ['shikimori', 'anilist', 'mal'] as const) expect(r.queueOf(id)).toEqual([])
    expect(r.anilist.cachedRate(1)).toBeNull()
    expect(r.fan.projection('anilist', 1)).toBeNull()
    expect(r.reconcile.get('anilist')!.rows).toEqual([])
    r.reconcile.cancel('anilist')
    expect((await r.reconcile.start('anilist')).rows).toEqual([])
  })

  it('is refused offline: the row stays with its error, and nothing is called', async () => {
    const r = make()
    await onlyOnAniList(r)
    r.offline.value = true
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.removed).toEqual([])
    expect(r.reconcile.get('anilist')!.rows[0]).toMatchObject({
      malId: 1,
      category: 'only-other',
      error: expect.stringContaining('offline')
    })
  })

  it('a failed remove stays pending with its error and can be retried', async () => {
    const r = make()
    await onlyOnAniList(r)
    r.removeFail.value = new Error('AniList API error: 500')
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.reconcile.get('anilist')!.rows[0]).toMatchObject({ error: 'AniList API error: 500' })
    expect(r.anilist.cachedRate(1)).not.toBeNull()
    r.removeFail.value = null
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.anilist.cachedRate(1)).toBeNull()
  })

  it('is refused on Shikimori: the review of Shikimori against an AniList primary can’t remove', async () => {
    const r = make()
    r.store.set('trackerPrimary', 'anilist')
    r.shikiHas([1, rv()])
    r.has('anilist', [2, rv()])
    const state = await r.reconcile.start('shikimori')
    expect(state.canRemove).toBe(false)
    expect(() => r.reconcile.apply('shikimori', [decide(r, 'shikimori', 1, 'remove')])).toThrow(
      /isn't available/
    )
    expect(r.removed).toEqual([])
  })
})

describe('remove: the primary’s live check (#866)', () => {
  const ON_SHIKIMORI =
    /^It's on your Shikimori list\. The list read missed it, so nothing was deleted$/

  /** Title 2 is on both lists; `missed` are on Shikimori's server, not in its cache, and on AniList. */
  async function missedByTheList(r: Rig, ...missed: number[]): Promise<void> {
    r.shikiHas([2, rv()])
    for (const m of missed) server.set(m, rv({ status: 'planned', episodes: 0 }))
    r.has(
      'anilist',
      [2, rv()],
      ...missed.map((m): [number, RateValues] => [m, rv({ status: 'planned', episodes: 0 })])
    )
    await r.reconcile.start('anilist')
    expect(rowsOf(r, 'anilist')).toEqual(missed.map((m) => [m, 'only-other', []]))
  }

  /** The next Shikimori live read, held until `resolve`. */
  function holdShikimoriRead(): { resolve: (v: null) => void } {
    const held = { resolve: (_v: null) => {} }
    fakeApi.getUserRate.mockImplementationOnce(
      () => new Promise((res) => (held.resolve = res as (v: null) => void))
    )
    return held
  }

  async function untilLiveRead(): Promise<void> {
    for (let i = 0; i < 20 && fakeApi.getUserRate.mock.calls.length === 0; i++) {
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(fakeApi.getUserRate).toHaveBeenCalledTimes(1)
  }

  const listReads = (): number => fakeApi.getUserAnimeRates.mock.calls.length

  it('a title the primary’s list read missed but its live read has is not deleted', async () => {
    const r = make()
    server.listHidden.add(1)
    await missedByTheList(r, 1)
    const check = vi.spyOn(r.shiki, 'fetchEntry')
    const reads = listReads()
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.removed).toEqual([])
    expect(check.mock.calls).toEqual([[1, { priority: 'reconcile' }]])
    expect(r.anilist.cachedRate(1)).not.toBeNull()
    // The re-read still leaves it out, so the row keeps its error and count.
    expect(listReads() - reads).toBe(1)
    const state = r.reconcile.get('anilist')!
    expect(state.rows).toEqual([
      expect.objectContaining({
        malId: 1,
        category: 'only-other',
        error: expect.stringMatching(ON_SHIKIMORI)
      })
    ])
    expect(state.targets).toEqual([
      expect.objectContaining({ trackerId: 'anilist', sent: 0, failed: 1, total: 1 })
    ])
  })

  it('two removes stopped in one page re-read Shikimori once; an equal pair leaves no row and no "not sent"', async () => {
    const r = make()
    await missedByTheList(r, 1, 3)
    const reads = listReads()
    r.reconcile.apply(
      'anilist',
      [1, 3].map((m) => decide(r, 'anilist', m, 'remove'))
    )
    await settle()
    expect(r.removed).toEqual([])
    expect(listReads() - reads).toBe(1)
    const state = r.reconcile.get('anilist')!
    expect(state.rows).toEqual([])
    expect(state.targets).toEqual([
      expect.objectContaining({ trackerId: 'anilist', sent: 0, failed: 0, total: 0, error: null })
    ])
    expect(r.progress().at(-1)).toMatchObject({ phase: 'apply', failed: 0, total: 0, final: true })
  })

  it('a stopped remove whose title the re-read brings back with other values moves to Differs, without the error', async () => {
    const r = make()
    await missedByTheList(r, 1)
    server.set(1, rv({ status: 'watching', episodes: 3 }))
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.removed).toEqual([])
    const [row] = r.reconcile.get('anilist')!.rows
    expect(row).toMatchObject({ malId: 1, category: 'differs' })
    expect(row).not.toHaveProperty('error')
  })

  it('the primary’s re-read after a stopped remove fails: the row keeps its error, and the next start re-reads it', async () => {
    const r = make()
    await missedByTheList(r, 1)
    server.readError = new Error('Shikimori API error: 502')
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.reconcile.get('anilist')!.rows[0]).toMatchObject({
      malId: 1,
      error: expect.stringMatching(ON_SHIKIMORI)
    })
    server.readError = null
    const state = await r.reconcile.start('anilist')
    expect(r.removed).toEqual([])
    expect(state.rows).toEqual([])
    expect(state.targets).toEqual([expect.objectContaining({ failed: 0, total: 0 })])
  })

  it('a live check that fails deletes nothing and leaves a retryable error', async () => {
    const r = make()
    r.shikiHas([2, rv()])
    r.has('anilist', [2, rv()], [1, rv({ status: 'dropped' })])
    await r.reconcile.start('anilist')
    fakeApi.getUserRate.mockRejectedValueOnce(new Error('Shikimori API error: 503'))
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.removed).toEqual([])
    expect(r.reconcile.get('anilist')!.rows[0]).toMatchObject({
      malId: 1,
      error: "Couldn't check Shikimori: Shikimori API error: 503"
    })
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await settle()
    expect(r.removed.map((x) => x.ref.malId)).toEqual([1])
    expect(r.reconcile.get('anilist')!.rows).toEqual([])
  })

  it('End review during the live check: a null answer deletes nothing', async () => {
    const r = make()
    r.shikiHas([2, rv()])
    r.has('anilist', [2, rv()], [1, rv({ status: 'dropped' })])
    await r.reconcile.start('anilist')
    const held = holdShikimoriRead()
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await untilLiveRead()
    r.reconcile.cancel('anilist')
    held.resolve(null)
    await settle()
    expect(r.removed).toEqual([])
    expect(r.anilist.cachedRate(1)).not.toBeNull()
  })

  it('a primary switch during the live check: a null answer deletes nothing', async () => {
    const r = make()
    r.shikiHas([2, rv()])
    r.has('anilist', [2, rv()], [1, rv({ status: 'dropped' })])
    await r.reconcile.start('anilist')
    const held = holdShikimoriRead()
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await untilLiveRead()
    r.store.set('trackerPrimary', 'anilist')
    held.resolve(null)
    await settle()
    expect(r.removed).toEqual([])
    expect(r.anilist.cachedRate(1)).not.toBeNull()
  })

  it('the title reaching Shikimori’s cache during the live check returns the row: nothing is deleted', async () => {
    const r = make()
    r.shikiHas([2, rv()])
    r.has('anilist', [2, rv()], [1, rv({ status: 'dropped' })])
    await r.reconcile.start('anilist')
    const held = holdShikimoriRead()
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await untilLiveRead()
    // A list refresh lands while the live read is out, and the read answers null.
    r.store.set(SHIKIMORI_KEYS.userRates, [
      shikiRow(2, rv()),
      shikiRow(1, rv({ status: 'planned' }))
    ])
    held.resolve(null)
    await settle()
    expect(r.removed).toEqual([])
    const state = r.reconcile.get('anilist')!
    expect(state.rows.find((x) => x.malId === 1)).toMatchObject({ returned: true })
    expect(state.targets).toEqual([expect.objectContaining({ sent: 0, failed: 0, total: 0 })])
  })

  it('the delete takes the AniList entry id read after the live check, not before it', async () => {
    const r = make()
    r.shikiHas([2, rv()])
    r.has('anilist', [2, rv()], [1, rv({ status: 'dropped' })])
    await r.reconcile.start('anilist')
    const held = holdShikimoriRead()
    r.reconcile.apply('anilist', [decide(r, 'anilist', 1, 'remove')])
    await untilLiveRead()
    const rows = r.store.get(ANILIST_KEYS.userRates) as { malId: number; remoteId: number }[]
    r.store.set(
      ANILIST_KEYS.userRates,
      rows.map((x) => (x.malId === 1 ? { ...x, remoteId: 4242 } : x))
    )
    held.resolve(null)
    await settle()
    expect(r.removed).toEqual([{ trackerId: 'anilist', ref: { malId: 1, remoteId: 4242 } }])
  })

  it('MyAnimeList primary: a title 404 counts as not on the list, and any other failure deletes nothing', async () => {
    const r = make({ mal: true })
    r.store.set('trackerPrimary', 'mal')
    r.has('mal', [2, rv()])
    await r.mal.refreshRates({ keepQueued: true })
    r.has('anilist', [2, rv()], [1, rv({ status: 'dropped' })], [3, rv({ status: 'dropped' })])
    await r.reconcile.start('anilist')
    expect(rowsOf(r, 'anilist')).toEqual([
      [1, 'only-other', []],
      [3, 'only-other', []]
    ])
    const check = vi
      .spyOn(r.mal, 'fetchEntry')
      .mockRejectedValueOnce(new TrackerApiError('MyAnimeList API error: 404', 'mal', 404))
      .mockRejectedValueOnce(new TrackerApiError('MyAnimeList API error: 500', 'mal', 500))
    r.reconcile.apply(
      'anilist',
      [1, 3].map((m) => decide(r, 'anilist', m, 'remove'))
    )
    await settle()
    expect(check.mock.calls).toEqual([
      [1, { priority: 'reconcile' }],
      [3, { priority: 'reconcile' }]
    ])
    expect(r.removed.map((x) => x.ref.malId)).toEqual([1])
    expect(r.reconcile.get('anilist')!.rows).toEqual([
      expect.objectContaining({
        malId: 3,
        error: "Couldn't check MyAnimeList: MyAnimeList API error: 500"
      })
    ])
  })
})

describe('resumable', () => {
  it('decide, skip one, apply a page, cancel, restart, re-run: applied titles stay gone; undecided and skipped ones come back; no store key', async () => {
    const r = make({ mal: true, pageSize: 2 })
    r.shikiHas([1, rv()], [2, rv()], [3, rv()], [4, rv()], [5, rv()])
    // Every key the review's run writes must already exist: it adds none.
    const fresh: string[] = []
    const set = r.store.set.bind(r.store)
    r.store.set = (key: string, value: unknown) => {
      if (!r.store.has(key)) fresh.push(key)
      set(key, value)
    }
    await r.reconcile.start('mal')
    // 1, 2: applied. 3: skipped (never sent). 4, 5: undecided.
    r.reconcile.apply(
      'mal',
      [1, 2].map((m) => decide(r, 'mal', m, 'add-to-other'))
    )
    await settle()
    expect(r.malFake.upserts.map((u) => u.ref.malId)).toEqual([1, 2])
    r.reconcile.cancel('mal')
    expect(r.reconcile.get('mal')).toBeNull()

    r.restart()
    const again = await r.reconcile.start('mal')
    expect(again.rows.map((x) => [x.malId, x.category])).toEqual([
      [3, 'only-primary'],
      [4, 'only-primary'],
      [5, 'only-primary']
    ])
    expect(fresh).toEqual([])
  })

  it('closing keeps the held review: a second start resumes it, decisions and applied counts included, without re-reading', async () => {
    const r = make({ mal: true })
    r.shikiHas([1, rv()], [2, rv()])
    expect((await r.reconcile.start('mal')).readError).toBeNull()
    r.offline.value = true
    r.reconcile.apply('mal', [decide(r, 'mal', 1, 'add-to-other')])
    await vi.advanceTimersByTimeAsync(0)
    const listReads = r.progress().filter((e) => e.phase === 'read').length
    const resumed = await r.reconcile.start('mal')
    expect(r.progress().filter((e) => e.phase === 'read').length).toBe(listReads)
    expect(resumed.targets).toEqual([
      {
        trackerId: 'mal',
        sent: 0,
        failed: 0,
        total: 1,
        etaMs: null,
        error: 'Offline: sends once you reconnect',
        settled: false
      }
    ])
  })

  it('a primary change ends the held review', async () => {
    const r = make({ mal: true })
    r.shikiHas([1, rv()])
    await r.reconcile.start('mal')
    r.store.set('trackerPrimary', 'anilist')
    expect(r.reconcile.get('mal')).toBeNull()
  })
})

describe('a snapshot reads each cache once (#773)', () => {
  // AniList holds a title only with a media id: the fake knows four, so these get their own.
  const titlesOf = (n: number) => Array.from({ length: n }, (_, i) => 5_000 + i)
  beforeAll(() => {
    for (const m of titlesOf(60)) ANILIST_MEDIA_IDS[m] = 50_000 + m
  })
  afterAll(() => {
    for (const m of titlesOf(60)) delete ANILIST_MEDIA_IDS[m]
  })

  const CACHE_KEYS = [
    SHIKIMORI_KEYS.userRates,
    ANILIST_KEYS.userRates,
    SHIKIMORI_KEYS.updateQueue,
    ANILIST_KEYS.updateQueue
  ]

  /** `n` titles on both sides, every one differing. */
  function seeded(n: number): Rig {
    current?.stopTimers()
    const r = make()
    const titles = titlesOf(n)
    r.shikiHas(...titles.map((m): [number, RateValues] => [m, rv()]))
    r.has('anilist', ...titles.map((m): [number, RateValues] => [m, rv({ episodes: 3 })]))
    return r
  }

  /** The reads of each cache key while `run` runs (its synchronous part). */
  async function readsDuring(r: Rig, run: () => unknown): Promise<Record<string, number>> {
    const get = vi.spyOn(r.store, 'get')
    get.mockClear()
    await run()
    const counts = Object.fromEntries(
      CACHE_KEYS.map((k) => [k, get.mock.calls.filter((c) => c[0] === k).length])
    )
    get.mockRestore()
    return counts
  }

  it('a row’s title is the primary’s first cached row for it, else the reviewed tracker’s', async () => {
    const r = make()
    const named = (malId: number, v: RateValues, name: string) => ({
      ...shikiRow(malId, v),
      shikiAnime: { id: malId, name }
    })
    r.store.set(SHIKIMORI_KEYS.userRates, [
      named(1, rv(), 'Shiki first'),
      named(1, rv({ episodes: 9 }), 'Shiki second')
    ])
    r.has('anilist', [1, rv({ episodes: 3 })], [2, rv()])
    const state = await r.reconcile.start('anilist')
    expect(state.rows.map((x) => [x.malId, x.category, x.title])).toEqual([
      [1, 'differs', 'Shiki first'],
      [2, 'only-other', '#2']
    ])
    expect(state.rows[0].primary).toEqual(rv())
  })

  const allPrimary = (r: Rig): ReconcileDecision[] =>
    r.reconcile.get('anilist')!.rows.map((row) => decide(r, 'anilist', row.malId!, 'primary'))

  it('one get reads each cache at most twice, the same at 6 titles and at 60', async () => {
    const counts: Record<string, number>[] = []
    for (const n of [6, 60]) {
      const r = seeded(n)
      await r.reconcile.start('anilist')
      let rows = 0
      counts.push(await readsDuring(r, () => (rows = r.reconcile.get('anilist')!.rows.length)))
      expect(rows).toBe(n)
    }
    for (const k of CACHE_KEYS) expect(counts[1][k], k).toBeLessThanOrEqual(2)
    expect(counts[1]).toEqual(counts[0])
  })

  it('start reads each cache the same number of times at 6 titles and at 60', async () => {
    const counts: Record<string, number>[] = []
    for (const n of [6, 60]) {
      const r = seeded(n)
      let rows = 0
      counts.push(
        await readsDuring(r, async () => (rows = (await r.reconcile.start('anilist')).rows.length))
      )
      expect(rows).toBe(n)
    }
    expect(counts[1]).toEqual(counts[0])
  })

  it('apply reads each cache the same number of times at 6 titles and at 60', async () => {
    const counts: Record<string, number>[] = []
    for (const n of [6, 60]) {
      const r = seeded(n)
      await r.reconcile.start('anilist')
      const decisions = allPrimary(r)
      r.offline.value = true
      let total = 0
      counts.push(
        await readsDuring(r, () => {
          total = r.reconcile.apply('anilist', decisions).targets[0].total
        })
      )
      expect(total).toBe(n)
    }
    expect(counts[1]).toEqual(counts[0])
  })
})

describe('a page yields between its decisions (#773)', () => {
  const titles = Array.from({ length: 25 }, (_, i) => 6_000 + i)
  beforeAll(() => {
    for (const m of titles) ANILIST_MEDIA_IDS[m] = 60_000 + m
  })
  afterAll(() => {
    for (const m of titles) delete ANILIST_MEDIA_IDS[m]
  })

  async function ready(): Promise<{ r: Rig; decisions: ReconcileDecision[] }> {
    const r = make()
    r.shikiHas(...titles.map((m): [number, RateValues] => [m, rv()]))
    r.has('anilist', ...titles.map((m): [number, RateValues] => [m, rv({ episodes: 3 })]))
    await r.reconcile.start('anilist')
    const decisions = titles.map((m) => decide(r, 'anilist', m, 'primary'))
    r.offline.value = true
    return { r, decisions }
  }

  it('a timer set before apply runs after the first of 25 winners is queued and before the 25th', async () => {
    const { r, decisions } = await ready()
    let atTimer = -1
    setTimeout(() => (atTimer = r.queueOf('anilist').length), 0)
    r.reconcile.apply('anilist', decisions)
    await settle()
    expect(atTimer).toBeGreaterThanOrEqual(1)
    expect(atTimer).toBeLessThan(25)
    expect(r.queueOf('anilist')).toHaveLength(25)
  })

  it('a get during the yield shows every row of the page not yet queued with its decision (#779 review)', async () => {
    const { r, decisions } = await ready()
    let seen: { queued: number; rows: number; undecided: number[] } | null = null
    setTimeout(() => {
      const state = r.reconcile.get('anilist')!
      seen = {
        queued: r.queueOf('anilist').length,
        rows: state.rows.length,
        undecided: state.rows.filter((x) => x.decision !== 'primary').map((x) => x.malId!)
      }
    }, 0)
    r.reconcile.apply('anilist', decisions)
    await settle()
    expect(seen!.queued).toBeGreaterThanOrEqual(1)
    expect(seen!.queued).toBeLessThan(25)
    // A queued winner no longer differs; every other row of the page is still held.
    expect(seen!.rows).toBe(25 - seen!.queued)
    expect(seen!.undecided).toEqual([])
  })

  it('a logout of the target during the yield ends the page: nothing is queued after it (#773 review)', async () => {
    const { r, decisions } = await ready()
    let atLogout = -1
    setTimeout(() => {
      atLogout = r.queueOf('anilist').length
      r.store.set(ANILIST_KEYS.user, null)
    }, 0)
    r.reconcile.apply('anilist', decisions)
    await settle()
    expect(atLogout).toBeGreaterThanOrEqual(1)
    expect(atLogout).toBeLessThan(25)
    expect(r.queueOf('anilist')).toHaveLength(atLogout)
    expect(r.reconcile.get('anilist')).toBeNull()
  })
})

describe('finishing in the background: failed, queued, final and settled (#774)', () => {
  const applyEvents = (r: Rig, from = 0) =>
    r
      .progress()
      .slice(from)
      .filter((e) => e.phase === 'apply')
  const finals = (r: Rig, from = 0) => applyEvents(r, from).filter((e) => e.final === true)

  /** Titles 1 and 2 differ; both "Shikimori wins", queued to AniList while offline. */
  async function twoToAniList(r: Rig): Promise<void> {
    r.shikiHas([1, rv()], [2, rv()])
    r.has('anilist', [1, rv({ episodes: 3 })], [2, rv({ episodes: 3 })])
    await r.reconcile.start('anilist')
    r.offline.value = true
    r.reconcile.apply(
      'anilist',
      [1, 2].map((m) => decide(r, 'anilist', m, 'primary'))
    )
    await vi.advanceTimersByTimeAsync(100)
  }

  /** `n` titles only on Shikimori, each "Add to MyAnimeList". */
  async function addsToMal(r: Rig, n: number): Promise<ReconcileDecision[]> {
    const titles = Array.from({ length: n }, (_, i) => 100 + i)
    r.shikiHas(...titles.map((m): [number, RateValues] => [m, rv({ episodes: 1 + (m % 11) })]))
    await r.reconcile.start('mal')
    return titles.map((m) => decide(r, 'mal', m, 'add-to-other'))
  }

  it('a dropped winner: the apply events carry failed: 1, and done leaves it out', async () => {
    const r = make()
    await twoToAniList(r)
    r.alFake.fail('item', { member: 'upsertEntry', times: 1 })
    r.offline.value = false
    await settle()
    const events = applyEvents(r)
    expect(events.some((e) => e.failed === 1 && e.done === 1)).toBe(true)
    expect(events.at(-1)).toMatchObject({ final: true, done: 1, failed: 1, total: 2 })
  })

  it('queued is 25 on the event after a page is queued, and 0 on the event after it settles', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 25)
    r.offline.value = true
    r.reconcile.apply('mal', decisions)
    await vi.advanceTimersByTimeAsync(100)
    expect(r.queueOf('mal')).toHaveLength(25)
    expect(applyEvents(r).at(-1)).toMatchObject({ done: 0, queued: 25, failed: 0 })
    const parked = r.progress().length
    r.offline.value = false
    await settle()
    const after = applyEvents(r, parked).filter((e) => e.final !== true)
    expect(after.at(-1)).toMatchObject({ done: 25, queued: 0 })
  })

  it('one final event per run, the run’s last; none while a page is outstanding (offline)', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 60)
    r.offline.value = true
    r.reconcile.apply('mal', decisions)
    await settle()
    expect(r.queueOf('mal')).toHaveLength(25)
    expect(finals(r)).toEqual([])
    expect(r.reconcile.get('mal')!.targets[0].settled).toBe(false)
    r.offline.value = false
    await settle()
    await settle()
    expect(r.malFake.upserts).toHaveLength(60)
    expect(finals(r)).toHaveLength(1)
    expect(applyEvents(r).at(-1)).toMatchObject({ final: true, done: 60, total: 60, queued: 0 })
    expect(r.progress().at(-1)!.final).toBe(true)
  })

  it('a decision held while the run’s last step ran is kicked from .finally, and its own final comes after its page', async () => {
    const r = make({ mal: true })
    const [first, second] = await addsToMal(r, 2)
    // The adds' re-read is the run's last step: a decision held during it waits for `.finally`.
    let held = false
    r.broadcast.mockImplementation((channel: string) => {
      if (channel === 'mal:refreshed' && !held) {
        held = true
        r.reconcile.apply('mal', [second])
      }
    })
    r.reconcile.apply('mal', [first])
    await settle()
    expect(held).toBe(true)
    expect(r.malFake.upserts.map((u) => u.ref.malId)).toEqual([100, 101])
    expect(finals(r)).toHaveLength(1)
    expect(finals(r)[0]).toMatchObject({ done: 2, total: 2 })
    expect(applyEvents(r).at(-1)!.final).toBe(true)
  })

  it('End review with a runner parked on its page: no apply event at all after the cancel', async () => {
    const r = make()
    await twoToAniList(r)
    expect(r.queueOf('anilist')).toHaveLength(2)
    const at = r.progress().length
    r.reconcile.cancel('anilist')
    r.offline.value = false
    await settle()
    // The queued winners still send: End review keeps them.
    expect(r.alFake.rows.get(1)!.values.episodes).toBe(5)
    expect(applyEvents(r, at)).toEqual([])
  })

  it('a primary change with a runner parked: no apply event once it ended the review', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 3)
    r.offline.value = true
    r.reconcile.apply('mal', decisions)
    await vi.advanceTimersByTimeAsync(100)
    r.store.set('trackerPrimary', 'anilist')
    const at = r.progress().length
    expect(r.reconcile.get('mal')).toBeNull()
    r.offline.value = false
    await settle()
    expect(applyEvents(r, at)).toEqual([])
  })

  it('a primary change with a runner parked: its page settling reports nothing, with no get between', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 3)
    r.offline.value = true
    r.reconcile.apply('mal', decisions)
    await vi.advanceTimersByTimeAsync(100)
    r.store.set('trackerPrimary', 'anilist')
    const at = r.progress().length
    r.offline.value = false
    await settle()
    expect(r.malFake.upserts).toHaveLength(3)
    expect(applyEvents(r, at)).toEqual([])
  })

  it('settled: false in the state apply returns, true in a later start once the final was sent', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 2)
    const returned = r.reconcile.apply('mal', decisions)
    expect(returned.targets).toEqual([
      expect.objectContaining({ trackerId: 'mal', settled: false })
    ])
    await settle()
    expect(finals(r)).toHaveLength(1)
    const resumed = await r.reconcile.start('mal')
    expect(resumed.targets).toEqual([
      expect.objectContaining({ trackerId: 'mal', sent: 2, total: 2, settled: true })
    ])
  })

  it('a run that rejects with nothing queued still sends final; the page’s titles are the gap in total − sent − failed', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 3)
    const projection = r.fan.projection.bind(r.fan)
    vi.spyOn(r.fan, 'projection').mockImplementation((id, malId) => {
      if (malId === 100) throw new Error('projection failed')
      return projection(id, malId)
    })
    r.reconcile.apply('mal', decisions)
    await settle()
    expect(r.malFake.upserts).toEqual([])
    expect(finals(r)).toHaveLength(1)
    const t = r.reconcile.get('mal')!.targets[0]
    expect(t).toMatchObject({ sent: 0, failed: 0, total: 3, settled: true })
    expect(t.total - t.sent - t.failed).toBe(3)
  })

  it('a run that rejects after one winner was queued: one final once that winner settles, and settled is false until then', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 3)
    const projection = r.fan.projection.bind(r.fan)
    vi.spyOn(r.fan, 'projection').mockImplementation((id, malId) => {
      if (malId === 101) throw new Error('projection failed')
      return projection(id, malId)
    })
    r.offline.value = true
    r.reconcile.apply('mal', decisions)
    await settle()
    expect(r.queueOf('mal').map((q) => q.malId)).toEqual([100])
    expect(finals(r)).toEqual([])
    expect(r.reconcile.get('mal')!.targets[0].settled).toBe(false)
    r.offline.value = false
    await settle()
    expect(r.malFake.upserts.map((u) => u.ref.malId)).toEqual([100])
    expect(finals(r)).toHaveLength(1)
    expect(applyEvents(r).at(-1)).toMatchObject({ final: true, done: 1, queued: 0, total: 3 })
    const t = r.reconcile.get('mal')!.targets[0]
    expect(t).toMatchObject({ sent: 1, failed: 0, settled: true })
    expect(t.total - t.sent - t.failed).toBe(2)
  })

  it('final comes after landed(): a drop whose re-read finds the winner’s value ends at failed: 0', async () => {
    const r = make()
    // The write failed as far as the drain knows, but the server holds the winner (a 5xx that landed).
    r.anilist.onItemSettled((e) => {
      if (e.outcome === 'dropped') r.alFake.set(e.malId, { episodes: 5 })
    })
    await twoToAniList(r)
    r.alFake.fail('item', { member: 'upsertEntry', times: 1 })
    r.offline.value = false
    await settle()
    const events = applyEvents(r)
    const final = events.findIndex((e) => e.final === true)
    expect(events.slice(0, final).some((e) => e.failed === 1)).toBe(true)
    expect(events[final]).toMatchObject({ failed: 0, done: 2, total: 2 })
    expect(finals(r)).toHaveLength(1)
  })

  it('final comes after the adds’ re-read: its ratesRefreshed broadcast is first', async () => {
    const r = make({ mal: true })
    const decisions = await addsToMal(r, 2)
    r.reconcile.apply('mal', decisions)
    await settle()
    const calls = r.broadcast.mock.calls
    const refreshed = calls.map(([c]) => c).lastIndexOf('mal:refreshed')
    const final = calls.findIndex(
      ([c, e]) => c === PROGRESS && (e as TrackerReconcileProgressEvent).final === true
    )
    expect(refreshed).toBeGreaterThanOrEqual(0)
    expect(final).toBeGreaterThan(refreshed)
  })
})

describe('refusals', () => {
  it('start refuses the primary and a tracker that isn’t connected; apply refuses with no review', async () => {
    const r = make()
    await expect(r.reconcile.start('shikimori')).rejects.toThrow('Shikimori is the primary')
    await expect(r.reconcile.start('mal')).rejects.toThrow("MyAnimeList isn't connected")
    expect(() => r.reconcile.apply('anilist', [])).toThrow('No AniList review is open')
  })
})
