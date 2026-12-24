// The Shikimori broadcast bridge (#694, #717): the emit table. Each Shikimori
// emitter of the four rate, queue and status broadcasts, wired as `index.ts`
// wires it (the bridge as its `broadcast`), sends its raw payload on the
// `tracker:*` channel, and the bridge shapes it with `trackerId: 'shikimori'`,
// exactly once each; no `shikimori:*` twin goes out since #717. The
// sync-runner's rows are in `sync-runner.test.ts` and
// `sync-runner-resolve.test.ts` (`makePc({ bridge })`); the last block pins the
// `index.ts` wiring itself, which no test can boot.
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { ipcMain } from 'electron'

const auth = vi.hoisted(() => ({ exchangeCode: vi.fn(), getUser: vi.fn() }))

vi.mock('../../src/main/shikimori', async (orig) => ({
  ...(await orig<typeof import('../../src/main/shikimori')>()),
  ...(await import('../helpers/fake-shikimori')).fakeApi,
  exchangeCode: (...a: unknown[]) => auth.exchangeCode(...a),
  getUser: (...a: unknown[]) => auth.getUser(...a)
}))

import { EVENT_CHANNELS, CHANNELS } from '../../src/shared/ipc/channels'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import { T0, fakeApi, iso, server } from '../helpers/fake-shikimori'
import {
  REMOVED_SHIKIMORI_EVENTS,
  TRACKER_EVENTS,
  eventsOf,
  expectQueueEvent,
  expectRateEvent,
  onlyEvent
} from '../helpers/tracker-events'
import { shikimoriOnlyTrackers } from '../helpers/tracker-fan-out'
import { register } from '../../src/main/ipc/shikimori.ipc'
import { register as registerTrackers } from '../../src/main/ipc/trackers.ipc'
import type { AppDeps } from '../../src/main/ipc/index'
import { createShikimoriSyncService } from '../../src/main/services/shikimori-sync'
import { createRunnerRateRefresh } from '../../src/main/services/sync-runner/rate-refresh'
import { createMalIdLookup } from '../../src/main/lib/mal-id-lookup'
import { queuedAfterOf } from '../../src/main/services/trackers/rates'
import { createShikimoriEventBridge } from '../../src/main/trackers/events'
import { shikimoriRateCache } from '../../src/main/trackers/shikimori.provider'
import type { RateValues } from '../../src/main/lib/shikimori-rate'
import type { QueuedShikimoriUpdate } from '../../src/main/lib/shikimori-queue'

const USER = { id: 7, nickname: 'me', avatar: '' }
const OTHER = { id: 8, nickname: 'other', avatar: '' }
const MAL = 42
const SR = EVENT_CHANNELS.TRACKER_RATE_UPDATED
const SRR = EVENT_CHANNELS.TRACKER_RATES_REFRESHED
const SS = EVENT_CHANNELS.TRACKER_SYNC_STATUS
const SQ = EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED

const rv = (episodes: number, score = 7): RateValues => ({
  episodes,
  status: 'watching',
  score,
  rewatches: 0
})

const shikiRow = (malId: number, v: RateValues) => ({
  rate: { id: malId * 10, target_id: malId, ...v, updated_at: iso(T0) },
  shikiAnime: { id: malId, name: `#${malId}` },
  smotretAnime: null
})

const queueOf = (store: InMemoryStorage) =>
  store.get('shikimoriUpdateQueue') as QueuedShikimoriUpdate[]

/** `index.ts`'s Shikimori wiring on one store: the bridge into the sync service and the router. */
function rig(initial: Record<string, unknown> = {}) {
  const store = new InMemoryStorage({
    shikimoriUser: USER,
    shikimoriCredentials: { access_token: 'a', refresh_token: 'r', token_type: 'Bearer' },
    shikimoriUserRates: [],
    shikimoriUpdateQueue: [],
    shikimoriParkedQueues: {},
    shikimoriAnimeDetails: {},
    shikimoriRecommendations: [],
    shikimoriProfile: null,
    shikimoriFriends: [],
    shikimoriSessionExpired: false,
    trackerPrimary: null,
    trackerMirror: {},
    syncMeta: { titles: {}, rates: {} },
    ...initial
  })
  const raw = vi.fn()
  const offline = { value: false }
  const bridge = createShikimoriEventBridge({
    broadcast: raw,
    channels: TRACKER_EVENTS,
    needsSetup: () => sync.tracker.needsSetup(),
    queuedAfter: () => queuedAfterOf(queueOf(store))
  })
  const sync = createShikimoriSyncService({
    store: store as never,
    broadcast: bridge,
    syncStatusChannel: SS,
    offlineQueueChangedChannel: SQ,
    rateUpdatedChannel: SR,
    animeDetailsUpdatedChannel: EVENT_CHANNELS.SHIKIMORI_ANIME_DETAILS_UPDATED,
    ratesRefreshedChannel: SRR,
    isOffline: () => offline.value
  })
  const wiring = shikimoriOnlyTrackers(store as never, sync, () => offline.value)
  ;(ipcMain.handle as unknown as Mock).mockClear()
  const deps = {
    store,
    shikimoriSyncService: sync,
    ...wiring,
    lookupByMalIds: async () => ({}),
    maybeBroadcastCleanupPrompt: async () => {},
    runAutoDownloadTick: async () => ({}),
    broadcast: bridge,
    offlineService: { isOffline: () => offline.value }
  } as unknown as AppDeps
  register(deps)
  registerTrackers(deps)
  const handlers = new Map<string, (...args: unknown[]) => unknown>(
    (ipcMain.handle as unknown as Mock).mock.calls.map(([c, h]) => [c, h])
  )
  return {
    store,
    raw,
    bridge,
    sync,
    offline,
    ...wiring,
    invoke: async (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args),
    calls: () => raw.mock.calls as unknown[][]
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0 + 5_000_000)
  server.reset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.clearAllMocks()
  vi.resetAllMocks() // the shared fake API's `mockRejectedValue`s
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the bridge: what each event carries', () => {
  const bridgeOn = (opts: { needsSetup?: boolean; queue?: QueuedShikimoriUpdate[] } = {}) => {
    const raw = vi.fn()
    const bridge = createShikimoriEventBridge({
      broadcast: raw,
      channels: TRACKER_EVENTS,
      needsSetup: () => opts.needsSetup ?? false,
      queuedAfter: () => queuedAfterOf(opts.queue ?? [])
    })
    return { raw, bridge }
  }

  it('a status with "Needs setup" set: the event carries needsSetup: true over the five-field status', () => {
    const { raw, bridge } = bridgeOn({ needsSetup: true })
    const status = {
      state: 'idle',
      queueLength: 2,
      lastSyncAt: 5,
      lastSyncError: null,
      sessionExpired: false
    }
    bridge(SS, status)
    expect(raw.mock.calls).toEqual([
      [SS, { trackerId: 'shikimori', status: { ...status, needsSetup: true } }]
    ])
  })

  it("the queue event's overlay is read from the store at emit time, the last after per title; the length is the payload's", () => {
    const entry = (malId: number, episodes: number, queuedAt: number) =>
      ({ malId, rateId: null, before: rv(0), after: rv(episodes), queuedAt }) as never
    const { raw, bridge } = bridgeOn({ queue: [entry(1, 3, 1), entry(2, 9, 2), entry(1, 4, 3)] })
    bridge(SQ, { length: 3 })
    expectQueueEvent(onlyEvent(raw.mock.calls, SQ), { 1: rv(4), 2: rv(9) })
    expect(raw.mock.calls).toHaveLength(1)
  })

  it('a rates refresh: the event has every row normalized, and the rows themselves as raw', () => {
    const { raw, bridge } = bridgeOn()
    const rows = [shikiRow(1, rv(3)), shikiRow(2, rv(5))]
    bridge(SRR, rows)
    const { event } = onlyEvent(raw.mock.calls, SRR)
    expect(event).toEqual({
      trackerId: 'shikimori',
      entries: rows.map((r) => shikimoriRateCache.entryOf(r as never)),
      raw: rows
    })
    expect(event.raw).toBe(rows)
    expect((event.entries as { values: RateValues }[])[1].values).toEqual(rv(5))
  })

  it('a rate update: one event, the row normalized and the row itself as raw', () => {
    const { raw, bridge } = bridgeOn()
    const row = shikiRow(1, rv(3))
    bridge(SR, row)
    expect(raw.mock.calls).toHaveLength(1)
    const shaped = onlyEvent(raw.mock.calls, SR)
    expectRateEvent(shaped)
    expect(shaped.event.raw).toBe(row)
  })

  it('pass-through: shikimori:anime-details-updated goes out once, with no tracker:* event; so does any other channel', () => {
    const { raw, bridge } = bridgeOn()
    const payload = { malId: 1, details: { id: 1 } }
    bridge(EVENT_CHANNELS.SHIKIMORI_ANIME_DETAILS_UPDATED, payload)
    bridge(EVENT_CHANNELS.SYNC_RUN_FINISHED, { ok: true })
    expect(raw.mock.calls).toEqual([
      [EVENT_CHANNELS.SHIKIMORI_ANIME_DETAILS_UPDATED, payload],
      [EVENT_CHANNELS.SYNC_RUN_FINISHED, { ok: true }]
    ])
  })

  it('a payload the mapping cannot read: nothing goes out, and the emitter sees no throw', () => {
    const { raw, bridge } = bridgeOn()
    expect(() => bridge(SR, null)).not.toThrow()
    expect(raw.mock.calls).toEqual([])
  })

  // #763 review: `AppDeps.broadcast` is the bridge, so another tracker's
  // already-shaped event must pass through, never relabelled as Shikimori's.
  it('an already-shaped event (it carries trackerId) passes through untouched', () => {
    const { raw, bridge } = bridgeOn()
    bridge(SQ, { trackerId: 'anilist', length: 1 })
    expect(raw.mock.calls).toEqual([[SQ, { trackerId: 'anilist', length: 1 }]])
  })

  // #717: the four `shikimori:*` twins are gone; a raw payload on one of
  // their old names would pass through unshaped, so nothing may send them.
  it.each(REMOVED_SHIKIMORI_EVENTS)(
    '%s is not shaped: it is no Shikimori channel any more',
    (c) => {
      const { raw, bridge } = bridgeOn()
      bridge(c, { length: 1 })
      expect(raw.mock.calls).toEqual([[c, { length: 1 }]])
    }
  )
})

describe('the emit table: the router and the sync service (#694, #717)', () => {
  it('sendRate (a live update-rate): one rate event with the patched row', async () => {
    const r = rig({ shikimoriUserRates: [shikiRow(MAL, rv(3))] })
    server.set(MAL, rv(3))

    await r.invoke(CHANNELS.TRACKER_UPDATE_RATE, MAL, rv(4))

    const patch = onlyEvent(r.calls(), SR)
    expect(patch.raw).toEqual((r.store.get('shikimoriUserRates') as unknown[])[0])
    expect((patch.raw as { rate: RateValues }).rate.episodes).toBe(4)
    expectRateEvent(patch)
  })

  it('queueRate, live queue (offline): the patch, the queue change with the overlay and the status, one event each', async () => {
    const r = rig({ shikimoriUserRates: [shikiRow(MAL, rv(3))] })
    fakeApi.ensureFreshToken.mockRejectedValueOnce(new TypeError('fetch failed'))

    await r.invoke(CHANNELS.TRACKER_UPDATE_RATE, MAL, rv(4))

    expect(queueOf(r.store)).toHaveLength(1)
    const calls = r.calls()
    expectRateEvent(onlyEvent(calls, SR))
    const changed = onlyEvent(calls, SQ)
    expect(changed.raw).toEqual({ length: 1 })
    expectQueueEvent(changed, { [MAL]: rv(4) })
    const status = onlyEvent(calls, SS)
    expect(status.event).toEqual({
      trackerId: 'shikimori',
      status: { ...(status.raw as object), needsSetup: false }
    })
    r.sync.stopSyncTimer()
  })

  it("queueRate, parked (a switch during the read): the live queue's length, one event", async () => {
    const r = rig({ shikimoriUserRates: [shikiRow(MAL, rv(3))] })
    fakeApi.getUserRate.mockImplementationOnce(async () => {
      r.store.set('shikimoriUser', OTHER)
      throw new TypeError('fetch failed')
    })

    await r.invoke(CHANNELS.TRACKER_UPDATE_RATE, MAL, rv(4))

    expect(Object.keys(r.store.get('shikimoriParkedQueues') as object)).toEqual(['7'])
    const changed = onlyEvent(r.calls(), SQ)
    expect(changed.raw).toEqual({ length: 0 })
    expectQueueEvent(changed, {})
    expect(eventsOf(r.calls(), SR)).toEqual([])
  })

  it('exchange-code: the restored queue length and the status, one event each', async () => {
    const r = rig({
      shikimoriUser: null,
      shikimoriCredentials: null,
      shikimoriParkedQueues: {
        '7': {
          nickname: 'me',
          parkedAt: 1,
          entries: [{ malId: MAL, rateId: null, before: rv(0), after: rv(2), queuedAt: 1 }]
        }
      }
    })
    auth.exchangeCode.mockResolvedValue({ access_token: 'b', refresh_token: 'r2' })
    auth.getUser.mockResolvedValue(USER)
    // The restore's background refresh: an empty list, which keeps the restored entry.
    fakeApi.ensureFreshToken.mockRejectedValue(new TypeError('fetch failed'))

    await r.invoke(CHANNELS.SHIKIMORI_EXCHANGE_CODE, 'code')

    const changed = onlyEvent(r.calls(), SQ)
    expect(changed.raw).toEqual({ length: 1 })
    expectQueueEvent(changed, { [MAL]: rv(2) })
    expect(eventsOf(r.calls(), SS).length).toBeGreaterThan(0)
    r.sync.stopSyncTimer()
  })

  it('logout: the emptied queue and the status, one event each', async () => {
    const r = rig()
    await r.invoke(CHANNELS.TRACKER_LOGOUT, 'shikimori')
    const changed = onlyEvent(r.calls(), SQ)
    expect(changed.raw).toEqual({ length: 0 })
    expectQueueEvent(changed, {})
    expect(onlyEvent(r.calls(), SS).event).toMatchObject({
      trackerId: 'shikimori',
      status: { queueLength: 0, needsSetup: false }
    })
  })

  it("the drain: reconcileCacheFromRate's patch, then dropConsumedEntries' queue change, one event each, in that order", async () => {
    const r = rig({
      shikimoriUserRates: [shikiRow(MAL, rv(4))],
      shikimoriUpdateQueue: [
        { malId: MAL, rateId: MAL * 10, before: rv(3), after: rv(4), queuedAt: 1 }
      ]
    })
    server.set(MAL, rv(3))

    await r.sync.drainNow()

    const calls = r.calls()
    const patch = onlyEvent(calls, SR)
    expectRateEvent(patch)
    const changed = onlyEvent(calls, SQ)
    expectQueueEvent(changed, {})
    expect(changed.raw).toEqual({ length: 0 })
    const at = (ch: string) => calls.findIndex(([c]) => c === ch)
    expect(at(SR)).toBeLessThan(at(SQ))
    // The drain's syncing and idle statuses, one event each.
    expect(eventsOf(calls, SS)).toHaveLength(2)
  })

  it("refreshRates (the sync service's): one event with the new rows normalized, raw being those rows", async () => {
    const r = rig()
    server.set(MAL, rv(6))

    await r.sync.refreshRates({ keepQueued: false })

    const refreshed = onlyEvent(r.calls(), SRR)
    expect(refreshed.raw).toEqual(r.store.get('shikimoriUserRates'))
    expect(refreshed.event.entries).toEqual([
      expect.objectContaining({ trackerId: 'shikimori', malId: MAL, values: rv(6) })
    ])
  })

  it('broadcastSyncStatus: one event, the five-field status with needsSetup', () => {
    const r = rig()
    r.sync.broadcastSyncStatus()
    const { event } = onlyEvent(r.calls(), SS)
    expect(Object.keys(event.status as object)).toEqual([
      'state',
      'queueLength',
      'lastSyncAt',
      'lastSyncError',
      'sessionExpired',
      'needsSetup'
    ])
    expect(event).toMatchObject({ trackerId: 'shikimori', status: { needsSetup: false } })
  })

  it("the runner's wholesale refresh (createRunnerRateRefresh, index.ts's): one event with the rows", async () => {
    const r = rig()
    server.set(MAL, rv(6))

    await createRunnerRateRefresh({
      store: r.store as never,
      lookupByMalIds: async () => ({}),
      broadcast: r.bridge
    })()

    const refreshed = onlyEvent(r.calls(), SRR)
    expect(refreshed.raw).toEqual(r.store.get('shikimoriUserRates'))
    expect(refreshed.event).toEqual({
      trackerId: 'shikimori',
      entries: [expect.objectContaining({ malId: MAL, values: rv(6) })],
      raw: refreshed.raw
    })
  })

  // #744: through the real shared lookup with smotret rejecting. Red on main:
  // the rejection failed the whole rate write and only logged.
  it('the runner’s refresh with smotret down still writes the rows and broadcasts them', async () => {
    const r = rig({ malIdMap: {}, recentAnimeMeta: {} })
    server.set(MAL, rv(6))
    const warn = vi.fn()
    const lookupByMalIds = createMalIdLookup({
      store: r.store as never,
      smotretApi: {
        lookupByMalIds: async () => {
          throw new Error('API error: 404 Not Found')
        },
        getAnime: async () => {
          throw new Error('unused')
        }
      },
      rememberAnimeMeta: () => {},
      log: { warn }
    })

    await createRunnerRateRefresh({
      store: r.store as never,
      lookupByMalIds,
      broadcast: r.bridge,
      log: { warn }
    })()

    expect(warn.mock.calls.map(([m]) => String(m))).not.toContain('[sync] the rate refresh failed:')
    const rows = r.store.get('shikimoriUserRates') as { smotretAnime: unknown }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].smotretAnime).toBeNull()
    expect(onlyEvent(r.calls(), SRR).raw).toEqual(rows)
  })

  it('a write through services/trackers (applyChange) emits exactly one tracker:rate-updated: the instance and the bridge never both do', async () => {
    const r = rig({ shikimoriUserRates: [shikiRow(MAL, rv(3))] })
    server.set(MAL, rv(3))

    await r.trackers.applyChange(
      MAL,
      { kind: 'set', values: rv(5) },
      { target: 'shikimori', cause: 'user' }
    )

    expect(r.calls().filter(([c]) => c === EVENT_CHANNELS.TRACKER_RATE_UPDATED)).toHaveLength(1)
    expectRateEvent(onlyEvent(r.calls(), SR))
  })
})

// `index.ts` boots the app, so no test can import it: these pin that every
// Shikimori emitter it builds is handed the bridge, and that none of the four
// broadcasts goes to the bare `broadcastToAll`.
describe('index.ts hands the bridge to every Shikimori emitter (#694)', () => {
  const INDEX = readFileSync(resolve(__dirname, '../../src/main/index.ts'), 'utf8')

  /** The object literal passed to the first `callee({` call. */
  function argsOf(callee: string): string {
    const start = INDEX.indexOf(`${callee}({`)
    expect(start, `${callee}({ in index.ts`).toBeGreaterThan(-1)
    let depth = 0
    for (let i = start + callee.length + 1; i < INDEX.length; i++) {
      if (INDEX[i] === '{') depth++
      else if (INDEX[i] === '}' && --depth === 0) return INDEX.slice(start, i + 1)
    }
    throw new Error(`unbalanced ${callee}`)
  }

  it.each([
    'createShikimoriSyncService',
    'createSyncRunner',
    'createRunnerRateRefresh',
    'registerIpcRouters'
  ])('%s gets broadcast: shikimoriBroadcast', (callee) => {
    const args = argsOf(callee)
    expect(args).toMatch(/\bbroadcast: shikimoriBroadcast\b/)
    expect(args).not.toMatch(/\bbroadcast: broadcastToAll\b/)
  })

  it('the bridge wraps broadcastToAll, and no bridged channel is sent to broadcastToAll directly', () => {
    expect(argsOf('createShikimoriEventBridge')).toMatch(/\bbroadcast: broadcastToAll\b/)
    const direct =
      /broadcastToAll\(\s*EVENT_CHANNELS\.TRACKER_(?:RATE_UPDATED|RATES_REFRESHED|SYNC_STATUS|OFFLINE_QUEUE_CHANGED)\b/
    expect(INDEX).not.toMatch(direct)
  })

  // #717: the Shikimori sync service is configured with the `tracker:*`
  // channels only (its details event stays Shikimori's, #706 § 3).
  it('the Shikimori sync service is configured with tracker:* channels, and its details event', () => {
    const args = argsOf('createShikimoriSyncService')
    for (const [key, channel] of [
      ['syncStatusChannel', 'TRACKER_SYNC_STATUS'],
      ['offlineQueueChangedChannel', 'TRACKER_OFFLINE_QUEUE_CHANGED'],
      ['rateUpdatedChannel', 'TRACKER_RATE_UPDATED'],
      ['ratesRefreshedChannel', 'TRACKER_RATES_REFRESHED'],
      ['animeDetailsUpdatedChannel', 'SHIKIMORI_ANIME_DETAILS_UPDATED']
    ]) {
      expect(args).toMatch(new RegExp(`\\b${key}: EVENT_CHANNELS\\.${channel}\\b`))
    }
  })
})
