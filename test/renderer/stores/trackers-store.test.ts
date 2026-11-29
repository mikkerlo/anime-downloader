import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { watch } from 'vue'
import { useTrackersStore } from '../../../src/renderer/src/stores/trackers'

type Listener<T> = (data: T) => void

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

let listeners: {
  rateUpdated: Listener<TrackerRateUpdatedEvent>[]
  ratesRefreshed: Listener<TrackerRatesRefreshedEvent>[]
  syncStatus: Listener<TrackerSyncStatusEvent>[]
  queueChanged: Listener<TrackerOfflineQueueChangedEvent>[]
  accountsChanged: Listener<TrackerAccountsState>[]
  detailsUpdated: Listener<TrackerDetailsUpdatedEvent>[]
  friendsRefreshed: Listener<TrackerFriendsRefreshedEvent>[]
  recommendationsRefreshed: Listener<TrackerRecommendationsRefreshedEvent>[]
  reconcileProgress: Listener<TrackerReconcileProgressEvent>[]
}

let api: {
  trackerListAccounts: ReturnType<typeof vi.fn>
  trackerGetRates: ReturnType<typeof vi.fn>
  trackerGetSyncStatus: ReturnType<typeof vi.fn>
  trackerGetRate: ReturnType<typeof vi.fn>
  trackerGetFriends: ReturnType<typeof vi.fn>
  trackerGetRecommendations: ReturnType<typeof vi.fn>
}

function values(episodes: number, status: ShikiUserRateStatus = 'watching'): TrackerRateValues {
  return { episodes, status, score: 0, rewatches: 0 }
}

function entry(trackerId: TrackerId, malId: number, episodes: number): TrackerRateEntry {
  return {
    trackerId,
    malId,
    remoteId: malId + 1000,
    values: values(episodes),
    updatedAt: 1,
    anime: {
      title: `Title ${malId}`,
      poster: null,
      kind: 'tv',
      episodes: 12,
      episodesAired: 12,
      status: 'released'
    },
    smotretAnime: null
  }
}

function account(
  trackerId: TrackerId,
  userId: number | null,
  opts: { hasCredentials?: boolean; sessionExpired?: boolean; needsSetup?: boolean } = {}
): TrackerAccount {
  const hasCredentials = opts.hasCredentials ?? userId !== null
  return {
    trackerId,
    user: userId === null ? null : { id: userId, nickname: `u${userId}`, avatar: null },
    hasCredentials,
    sessionExpired: opts.sessionExpired ?? (userId !== null && !hasCredentials),
    needsSetup: opts.needsSetup ?? false,
    credentialState: hasCredentials ? 'ok' : 'none'
  }
}

function accountsState(
  accounts: TrackerAccount[],
  primary: TrackerId | null = accounts.find((a) => a.user !== null)?.trackerId ?? null
): TrackerAccountsState {
  const ids: TrackerId[] = ['shikimori', 'anilist', 'mal']
  const byId = new Map(accounts.map((a) => [a.trackerId, a]))
  return {
    accounts: ids.map((id) => byId.get(id) ?? account(id, null)),
    primary,
    mirror: {},
    featureSources: {},
    newTrackerCardsEnabled: false
  }
}

function status(over: Partial<TrackerSyncStatus> = {}): TrackerSyncStatus {
  return {
    state: 'idle',
    queueLength: 0,
    lastSyncAt: 0,
    lastSyncError: null,
    sessionExpired: false,
    needsSetup: false,
    ...over
  }
}

function snapshot(
  trackerId: TrackerId,
  entries: TrackerRateEntry[] = [],
  queuedAfter: Record<number, TrackerRateValues> = {}
): TrackerRatesSnapshot {
  return { trackerId, entries, queuedAfter }
}

function installApi(opts: {
  accounts?: TrackerAccountsState | Promise<TrackerAccountsState>
  rates?: Partial<Record<TrackerId, TrackerRatesSnapshot>>
  statuses?: Partial<Record<TrackerId, TrackerSyncStatus>>
  friends?: TrackerFriendsResult | Promise<TrackerFriendsResult>
  recommendations?: TrackerRecommendationsResult
}): void {
  listeners = {
    rateUpdated: [],
    ratesRefreshed: [],
    syncStatus: [],
    queueChanged: [],
    accountsChanged: [],
    detailsUpdated: [],
    friendsRefreshed: [],
    recommendationsRefreshed: [],
    reconcileProgress: []
  }
  api = {
    trackerListAccounts: vi.fn(async () => opts.accounts ?? accountsState([])),
    trackerGetRates: vi.fn(async (id: TrackerId) => opts.rates?.[id] ?? snapshot(id)),
    trackerGetSyncStatus: vi.fn(async (id: TrackerId) => opts.statuses?.[id] ?? status()),
    trackerGetRate: vi.fn(async (id: TrackerId, malId: number) => ({
      values: values(malId % 100),
      stale: false,
      tag: `${id}:${malId}`
    })),
    trackerGetFriends: vi.fn(async () => opts.friends ?? { cards: [], sources: {} }),
    trackerGetRecommendations: vi.fn(
      async () => opts.recommendations ?? { trackerId: null, entries: null }
    )
  }
  const sub =
    <T>(list: Listener<T>[]) =>
    (cb: Listener<T>) => {
      list.push(cb)
      return () => {}
    }
  ;(globalThis as { window?: { api: unknown } }).window = {
    api: {
      ...api,
      onTrackerRateUpdated: sub(listeners.rateUpdated),
      onTrackerRatesRefreshed: sub(listeners.ratesRefreshed),
      onTrackerSyncStatus: sub(listeners.syncStatus),
      onTrackerOfflineQueueChanged: sub(listeners.queueChanged),
      onTrackerAccountsChanged: sub(listeners.accountsChanged),
      onTrackerDetailsUpdated: sub(listeners.detailsUpdated),
      onTrackerFriendsRefreshed: sub(listeners.friendsRefreshed),
      onTrackerRecommendationsRefreshed: sub(listeners.recommendationsRefreshed),
      onTrackerReconcileProgress: sub(listeners.reconcileProgress)
    }
  }
}

const emit = {
  rateUpdated: (e: TrackerRateUpdatedEvent) => listeners.rateUpdated.forEach((l) => l(e)),
  ratesRefreshed: (e: TrackerRatesRefreshedEvent) => listeners.ratesRefreshed.forEach((l) => l(e)),
  syncStatus: (e: TrackerSyncStatusEvent) => listeners.syncStatus.forEach((l) => l(e)),
  queueChanged: (e: TrackerOfflineQueueChangedEvent) => listeners.queueChanged.forEach((l) => l(e)),
  accountsChanged: (e: TrackerAccountsState) => listeners.accountsChanged.forEach((l) => l(e)),
  detailsUpdated: (e: TrackerDetailsUpdatedEvent) => listeners.detailsUpdated.forEach((l) => l(e)),
  friendsRefreshed: (e: TrackerFriendsRefreshedEvent) =>
    listeners.friendsRefreshed.forEach((l) => l(e)),
  recommendationsRefreshed: (e: TrackerRecommendationsRefreshedEvent) =>
    listeners.recommendationsRefreshed.forEach((l) => l(e)),
  reconcileProgress: (e: TrackerReconcileProgressEvent) =>
    listeners.reconcileProgress.forEach((l) => l(e))
}

async function makeStore(): Promise<ReturnType<typeof useTrackersStore>> {
  setActivePinia(createPinia())
  const store = useTrackersStore()
  await flush()
  return store
}

const getRateCalls = (): [TrackerId, number][] =>
  api.trackerGetRate.mock.calls.map((c) => [c[0] as TrackerId, c[1] as number])

const getRatesCalls = (): unknown[][] => api.trackerGetRates.mock.calls

beforeEach(() => {
  installApi({})
})

describe('useTrackersStore — queued overlay', () => {
  it('a primary switch with a pending queue shows the queued values', async () => {
    const both = [account('shikimori', 1), account('anilist', 2)]
    installApi({
      accounts: accountsState(both, 'shikimori'),
      rates: { anilist: snapshot('anilist', [entry('anilist', 100, 7)], { 100: values(8) }) }
    })
    const store = await makeStore()
    expect(store.primary).toBe('shikimori')
    expect(store.primaryRates).toEqual([])

    emit.accountsChanged(accountsState(both, 'anilist'))

    expect(store.primary).toBe('anilist')
    expect(store.primaryRates.map((e) => e.values.episodes)).toEqual([8])
    expect(store.rateFor('anilist', 100)?.episodes).toBe(8)
    // The cache row itself is untouched; only the read is overlaid.
    expect(store.ratesByTracker.anilist?.[0].values.episodes).toBe(7)
  })

  // #707: the list page reads any connected tracker's rows this way.
  it('ratesFor overlays a non-primary tracker’s own queue, and is [] for one with no rows', async () => {
    const both = [account('shikimori', 1), account('anilist', 2)]
    installApi({
      accounts: accountsState(both, 'shikimori'),
      rates: {
        anilist: snapshot('anilist', [entry('anilist', 100, 7), entry('anilist', 200, 1)], {
          100: values(8)
        })
      }
    })
    const store = await makeStore()
    expect(store.ratesFor('anilist').map((e) => [e.malId, e.values.episodes])).toEqual([
      [100, 8],
      [200, 1]
    ])
    expect(store.ratesFor('mal')).toEqual([])
    expect(store.ratesByTracker.anilist?.[0].values.episodes).toBe(7)
  })

  it('the drain, in main emit order (rate first, then queue), never reads the cache-only value', async () => {
    installApi({
      accounts: accountsState([account('anilist', 2)]),
      rates: { anilist: snapshot('anilist', [entry('anilist', 100, 7)], { 100: values(8) }) }
    })
    const store = await makeStore()
    const seen: (number | undefined)[] = []
    const seenPrimary: (number | undefined)[] = []
    watch(
      () => store.rateFor('anilist', 100)?.episodes,
      (v) => seen.push(v),
      { flush: 'sync' }
    )
    watch(
      () => store.primaryRates.find((e) => e.malId === 100)?.values.episodes,
      (v) => seenPrimary.push(v),
      { flush: 'sync' }
    )
    expect(store.rateFor('anilist', 100)?.episodes).toBe(8)

    emit.rateUpdated({ trackerId: 'anilist', entry: entry('anilist', 100, 8) })
    expect(store.rateFor('anilist', 100)?.episodes).toBe(8)
    expect(store.primaryRates[0].values.episodes).toBe(8)

    emit.queueChanged({ trackerId: 'anilist', length: 0, queuedAfter: {} })
    expect(store.rateFor('anilist', 100)?.episodes).toBe(8)
    expect(store.primaryRates[0].values.episodes).toBe(8)

    expect(seen).not.toContain(7)
    expect(seenPrimary).not.toContain(7)
  })

  it('a queue-only title reads its queued values, then null once its create settles, until a wholesale refresh', async () => {
    installApi({
      accounts: accountsState([account('anilist', 2)]),
      rates: { anilist: snapshot('anilist', [entry('anilist', 100, 1)], { 200: values(3) }) }
    })
    const store = await makeStore()
    expect(store.rateFor('anilist', 200)).toEqual(values(3))
    expect(store.primaryRates.map((e) => e.malId)).toEqual([100])

    // The create branch emits no rate update, only the queue change.
    emit.queueChanged({ trackerId: 'anilist', length: 0, queuedAfter: {} })
    expect(store.rateFor('anilist', 200)).toBeNull()
    emit.rateUpdated({ trackerId: 'anilist', entry: entry('anilist', 100, 2) })
    expect(store.rateFor('anilist', 200)).toBeNull()
    expect(store.primaryRates.map((e) => e.malId)).toEqual([100])

    emit.ratesRefreshed({
      trackerId: 'anilist',
      entries: [entry('anilist', 100, 2), entry('anilist', 200, 3)]
    })
    expect(store.rateFor('anilist', 200)?.episodes).toBe(3)
    expect(store.primaryRates.map((e) => e.malId)).toEqual([100, 200])
  })
})

// #783: the grids' card pills read this index.
describe('useTrackersStore — cardRateFor', () => {
  function listed(
    trackerId: TrackerId,
    malId: number,
    smotretId: number,
    status: ShikiUserRateStatus,
    opts: { episodes?: number; updatedAt?: number | null; total?: number | null } = {}
  ): TrackerRateEntry {
    const e = entry(trackerId, malId, opts.episodes ?? 0)
    return {
      ...e,
      values: values(opts.episodes ?? 0, status),
      updatedAt: opts.updatedAt === undefined ? 1 : opts.updatedAt,
      anime: { ...e.anime, episodes: opts.total === undefined ? 12 : opts.total },
      smotretAnime: {
        id: smotretId,
        title: `Smotret ${smotretId}`,
        titles: {},
        posterUrlSmall: '',
        numberOfEpisodes: 12,
        type: 'tv',
        typeTitle: 'TV',
        year: 2020,
        season: 'spring'
      }
    }
  }

  it('finds a listed title by smotret id, with the tracker and its episode total', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1)]),
      rates: {
        shikimori: snapshot('shikimori', [
          listed('shikimori', 9001, 101, 'watching', { episodes: 5 }),
          listed('shikimori', 9002, 102, 'planned', { total: null })
        ])
      }
    })
    const store = await makeStore()
    expect(store.cardRateFor(101)).toEqual({
      trackerId: 'shikimori',
      status: 'watching',
      episodes: 5,
      total: 12
    })
    expect(store.cardRateFor(102)).toEqual({
      trackerId: 'shikimori',
      status: 'planned',
      episodes: 0,
      total: null
    })
    expect(store.cardRateFor(103)).toBeNull()
    // The MAL id path reaches the same row.
    expect(store.cardRateFor(999, 9001)).toBe(store.cardRateFor(101))
  })

  it('a queued after over a cached row wins, by either key', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1)]),
      rates: {
        shikimori: snapshot('shikimori', [listed('shikimori', 9001, 101, 'planned')], {
          9001: values(12, 'completed')
        })
      }
    })
    const store = await makeStore()
    expect(store.cardRateFor(101)?.status).toBe('completed')
    expect(store.cardRateFor(101)?.episodes).toBe(12)
    expect(store.cardRateFor(101, 9001)?.status).toBe('completed')

    emit.queueChanged({
      trackerId: 'shikimori',
      length: 1,
      queuedAfter: { 9001: values(3, 'watching') }
    })
    expect(store.cardRateFor(101)).toEqual({
      trackerId: 'shikimori',
      status: 'watching',
      episodes: 3,
      total: 12
    })
    // The MAL id path reads the overlaid row, keeping the tracker's total.
    expect(store.cardRateFor(101, 9001)).toBe(store.cardRateFor(101))
  })

  it('a queued-only title is found by MAL id, not by smotret id, with no total', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1)]),
      rates: { shikimori: snapshot('shikimori', [], { 9005: values(2, 'watching') }) }
    })
    const store = await makeStore()
    expect(store.cardRateFor(105, 9005)).toEqual({
      trackerId: 'shikimori',
      status: 'watching',
      episodes: 2,
      total: null
    })
    expect(store.cardRateFor(105)).toBeNull()
    expect(store.cardRateFor(105, null)).toBeNull()
  })

  it('a row only on a non-primary tracker gives null', async () => {
    const both = [account('shikimori', 1), account('anilist', 2)]
    installApi({
      accounts: accountsState(both, 'shikimori'),
      rates: {
        anilist: snapshot('anilist', [listed('anilist', 9001, 101, 'watching')], {
          9002: values(1)
        })
      }
    })
    const store = await makeStore()
    expect(store.cardRateFor(101)).toBeNull()
    expect(store.cardRateFor(101, 9001)).toBeNull()
    expect(store.cardRateFor(102, 9002)).toBeNull()
  })

  it('no primary gives null', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1)], null),
      rates: { shikimori: snapshot('shikimori', [listed('shikimori', 9001, 101, 'planned')]) }
    })
    const store = await makeStore()
    expect(store.primary).toBeNull()
    expect(store.cardRateFor(101)).toBeNull()
    expect(store.cardRateFor(101, 9001)).toBeNull()
  })

  it('follows a primary switch to the new primary’s rows', async () => {
    const both = [account('shikimori', 1), account('anilist', 2)]
    installApi({
      accounts: accountsState(both, 'shikimori'),
      rates: {
        shikimori: snapshot('shikimori', [
          listed('shikimori', 9001, 101, 'planned'),
          listed('shikimori', 9003, 103, 'completed')
        ]),
        anilist: snapshot('anilist', [listed('anilist', 9001, 101, 'watching', { episodes: 3 })])
      }
    })
    const store = await makeStore()
    expect(store.cardRateFor(101)?.status).toBe('planned')
    expect(store.cardRateFor(103)?.status).toBe('completed')

    emit.accountsChanged(accountsState(both, 'anilist'))

    expect(store.cardRateFor(101)).toEqual({
      trackerId: 'anilist',
      status: 'watching',
      episodes: 3,
      total: 12
    })
    expect(store.cardRateFor(103)).toBeNull()
  })

  it('two rows on one smotret id: the later updatedAt wins in either order, and null loses', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1)]),
      rates: {
        shikimori: snapshot('shikimori', [
          listed('shikimori', 9001, 101, 'completed', { updatedAt: 200 }),
          listed('shikimori', 9002, 101, 'planned', { updatedAt: 100 }),
          listed('shikimori', 9003, 102, 'dropped', { updatedAt: 100 }),
          listed('shikimori', 9004, 102, 'watching', { updatedAt: 300 }),
          listed('shikimori', 9005, 103, 'on_hold', { updatedAt: null }),
          listed('shikimori', 9006, 103, 'planned', { updatedAt: 5 }),
          listed('shikimori', 9007, 104, 'completed', { updatedAt: 50 }),
          listed('shikimori', 9008, 104, 'dropped', { updatedAt: 50 })
        ])
      }
    })
    const store = await makeStore()
    expect(store.cardRateFor(101)?.status).toBe('completed')
    expect(store.cardRateFor(102)?.status).toBe('watching')
    expect(store.cardRateFor(103)?.status).toBe('planned')
    // Each MAL id still reads its own row.
    expect(store.cardRateFor(101, 9002)?.status).toBe('planned')
    // A tie keeps the first row in list order.
    expect(store.cardRateFor(104)?.status).toBe('completed')
  })

  it('returns the stored object: repeated calls are identical until the index changes', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1)]),
      rates: {
        shikimori: snapshot('shikimori', [listed('shikimori', 9001, 101, 'planned')], {
          9005: values(2)
        })
      }
    })
    const store = await makeStore()
    const first = store.cardRateFor(101)
    expect(first).not.toBeNull()
    expect(store.cardRateFor(101)).toBe(first)
    expect(store.cardRateFor(101, 9001)).toBe(first)
    expect(store.cardRateFor(105, 9005)).toBe(store.cardRateFor(105, 9005))

    emit.rateUpdated({
      trackerId: 'shikimori',
      entry: listed('shikimori', 9001, 101, 'watching', { episodes: 1 })
    })
    const next = store.cardRateFor(101)
    expect(next).not.toBe(first)
    expect(next?.status).toBe('watching')
    expect(store.cardRateFor(101)).toBe(next)
  })
})

describe('useTrackersStore — account predicates', () => {
  it('session expired: anyAccount stays true, anyActiveSession turns false', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1, { hasCredentials: false })]) })
    let store = await makeStore()
    expect(store.anyAccount).toBe(true)
    expect(store.anyActiveSession).toBe(false)

    installApi({ accounts: accountsState([account('anilist', 2, { hasCredentials: false })]) })
    store = await makeStore()
    expect(store.anyAccount).toBe(true)
    expect(store.anyActiveSession).toBe(false)

    installApi({ accounts: accountsState([]) })
    store = await makeStore()
    expect(store.anyAccount).toBe(false)
    expect(store.anyActiveSession).toBe(false)

    installApi({
      accounts: accountsState([
        account('shikimori', 1),
        account('anilist', 2, { hasCredentials: false })
      ])
    })
    store = await makeStore()
    expect(store.anyAccount).toBe(true)
    expect(store.anyActiveSession).toBe(true)
  })

  it('"connected" is user !== null: a null-user row loads nothing and is not aggregated; an expired one is', async () => {
    installApi({
      accounts: accountsState([
        account('shikimori', 1, { hasCredentials: false }),
        account('anilist', null)
      ]),
      statuses: { shikimori: status({ sessionExpired: true }) }
    })
    const store = await makeStore()
    expect(store.accounts).toHaveLength(3)
    expect(store.connected).toEqual(['shikimori'])
    expect(getRatesCalls()).toEqual([['shikimori']])
    expect(api.trackerGetSyncStatus).toHaveBeenCalledTimes(1)
    expect(api.trackerGetSyncStatus).toHaveBeenCalledWith('shikimori')
    expect(store.aggregateSyncState.trackers.map((r) => r.trackerId)).toEqual(['shikimori'])
    expect(store.aggregateSyncState.state).toBe('session-expired')
  })
})

describe('useTrackersStore — aggregateSyncState', () => {
  it('one tracker reproduces the four sidebar labels', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1)]) })
    const store = await makeStore()
    expect(store.aggregateSyncState.label).toBe('Synced')
    expect(store.aggregateSyncState.state).toBe('synced')

    emit.syncStatus({ trackerId: 'shikimori', status: status({ queueLength: 3 }) })
    expect(store.aggregateSyncState.label).toBe('3 pending')
    expect(store.aggregateSyncState.state).toBe('pending')

    // The queue-changed length moves the count, as offlineQueueLength does today.
    emit.queueChanged({ trackerId: 'shikimori', length: 4, queuedAfter: {} })
    expect(store.aggregateSyncState.label).toBe('4 pending')

    emit.syncStatus({
      trackerId: 'shikimori',
      status: status({ state: 'syncing', queueLength: 4 })
    })
    expect(store.aggregateSyncState.label).toBe('Syncing…')

    emit.syncStatus({
      trackerId: 'shikimori',
      status: status({ state: 'syncing', queueLength: 4, sessionExpired: true })
    })
    expect(store.aggregateSyncState.label).toBe('Session expired')

    emit.syncStatus({ trackerId: 'shikimori', status: status() })
    expect(store.aggregateSyncState.label).toBe('Synced')
  })

  it('two trackers: expired wins, pending counts are summed, needs setup ranks between', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1), account('anilist', 2)]),
      statuses: {
        shikimori: status({ queueLength: 2 }),
        anilist: status({ queueLength: 3 })
      }
    })
    const store = await makeStore()
    expect(store.aggregateSyncState).toMatchObject({
      state: 'pending',
      label: '5 pending',
      queueLength: 5
    })

    emit.syncStatus({ trackerId: 'shikimori', status: status({ state: 'syncing' }) })
    expect(store.aggregateSyncState.state).toBe('syncing')

    emit.syncStatus({ trackerId: 'anilist', status: status({ needsSetup: true }) })
    expect(store.aggregateSyncState.state).toBe('needs-setup')
    expect(store.aggregateSyncState.label).toBe('Needs setup')

    emit.syncStatus({ trackerId: 'shikimori', status: status({ sessionExpired: true }) })
    expect(store.aggregateSyncState.state).toBe('session-expired')
    expect(store.aggregateSyncState.label).toBe('Session expired')
    expect(store.aggregateSyncState.trackers).toEqual([
      {
        trackerId: 'shikimori',
        state: 'session-expired',
        queueLength: 0,
        sessionExpired: true,
        needsSetup: false
      },
      {
        trackerId: 'anilist',
        state: 'needs-setup',
        queueLength: 0,
        sessionExpired: false,
        needsSetup: true
      }
    ])
  })

  it('the breakdown follows syncByTracker, not the account row', async () => {
    installApi({
      accounts: accountsState([account('anilist', 2, { sessionExpired: false, needsSetup: true })]),
      statuses: { anilist: status({ sessionExpired: true, needsSetup: false }) }
    })
    const store = await makeStore()
    expect(store.aggregateSyncState.trackers[0]).toMatchObject({
      trackerId: 'anilist',
      state: 'session-expired',
      sessionExpired: true,
      needsSetup: false
    })
  })
})

describe('useTrackersStore — accounts lifecycle', () => {
  it('the creation-time pull fills accounts and primary, then loads each connected tracker with no status', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1), account('mal', 3)], 'mal'),
      rates: { mal: snapshot('mal', [entry('mal', 5, 2)]) }
    })
    const store = await makeStore()
    expect(store.primary).toBe('mal')
    expect(store.connected).toEqual(['shikimori', 'mal'])
    expect(getRatesCalls()).toEqual([['shikimori'], ['mal']])
    expect(store.primaryRates.map((e) => e.malId)).toEqual([5])
  })

  it('loads a newly connected tracker, drops a disconnected one, ignores an unconnected tracker', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1)]),
      rates: {
        shikimori: snapshot('shikimori', [entry('shikimori', 1, 1)], { 1: values(2) }),
        anilist: snapshot('anilist', [entry('anilist', 9, 4)], { 9: values(5) })
      }
    })
    const store = await makeStore()
    expect(getRatesCalls()).toEqual([['shikimori']])

    emit.rateUpdated({ trackerId: 'mal', entry: entry('mal', 77, 1) })
    emit.queueChanged({ trackerId: 'mal', length: 1, queuedAfter: { 77: values(2) } })
    emit.syncStatus({ trackerId: 'mal', status: status({ queueLength: 1 }) })
    expect(store.ratesByTracker.mal).toBeUndefined()
    expect(store.rateFor('mal', 77)).toBeNull()
    expect(store.syncByTracker.mal).toBeUndefined()

    emit.accountsChanged(
      accountsState([account('shikimori', 1), account('anilist', 2)], 'shikimori')
    )
    await flush()
    expect(getRatesCalls()).toEqual([['shikimori'], ['anilist']])
    expect(api.trackerGetSyncStatus).toHaveBeenCalledWith('anilist')
    expect(store.rateFor('anilist', 9)?.episodes).toBe(5)

    emit.accountsChanged(accountsState([account('anilist', 2)], 'anilist'))
    expect(store.ratesByTracker.shikimori).toBeUndefined()
    expect(store.queuedAfterByTracker.shikimori).toBeUndefined()
    expect(store.rateFor('shikimori', 1)).toBeNull()
    expect(store.primaryRates.map((e) => e.malId)).toEqual([9])
  })

  it('an account switch on a tracker that stays connected drops at once, then reloads', async () => {
    const second = deferred<TrackerRatesSnapshot>()
    installApi({
      accounts: accountsState([account('shikimori', 1)]),
      rates: { shikimori: snapshot('shikimori', [entry('shikimori', 50, 3)], { 50: values(4) }) }
    })
    const store = await makeStore()
    store.holdTitle(50)
    await flush()
    expect(store.rateFor('shikimori', 50)?.episodes).toBe(4)
    expect(store.rateStateFor('shikimori', 50)).not.toBeNull()
    expect(getRateCalls()).toEqual([['shikimori', 50]])

    api.trackerGetRates.mockReturnValueOnce(second.promise)
    emit.accountsChanged(accountsState([account('shikimori', 7)]))

    // Before B's snapshot arrives, A's state is gone.
    expect(store.ratesByTracker.shikimori).toBeUndefined()
    expect(store.rateFor('shikimori', 50)).toBeNull()
    expect(store.rateStateFor('shikimori', 50)).toBeNull()
    expect(getRatesCalls()).toEqual([['shikimori'], ['shikimori']])
    await flush()
    expect(getRateCalls()).toEqual([
      ['shikimori', 50],
      ['shikimori', 50]
    ])

    second.resolve(snapshot('shikimori', [entry('shikimori', 60, 1)]))
    await flush()
    expect(store.primaryRates.map((e) => e.malId)).toEqual([60])
  })

  it('an ACCOUNTS_CHANGED that lands before the first list read wins over the older read', async () => {
    const first = deferred<TrackerAccountsState>()
    installApi({ accounts: first.promise })
    const store = await makeStore()
    emit.accountsChanged(accountsState([account('anilist', 2)]))
    first.resolve(accountsState([]))
    await flush()
    expect(store.primary).toBe('anilist')
    expect(store.anyAccount).toBe(true)
  })

  it('tolerates failing init pulls', async () => {
    installApi({ accounts: accountsState([account('anilist', 2)]) })
    api.trackerGetRates.mockRejectedValue(new Error('no instance'))
    api.trackerGetSyncStatus.mockRejectedValue(new Error('no instance'))
    const store = await makeStore()
    expect(store.anyAccount).toBe(true)
    expect(store.ratesByTracker.anilist).toBeUndefined()

    installApi({})
    api.trackerListAccounts.mockRejectedValue(new Error('not ready'))
    const empty = await makeStore()
    expect(empty.accounts).toEqual([])
    expect(empty.primary).toBeNull()
  })
})

// The detail panel's `!accountsLoaded` gate half (#704): the flag, `accounts`
// and `primary` must settle in one step, or the panel pops in late.
describe('useTrackersStore — accountsLoaded', () => {
  it('is false until the first list read resolves, then true in the same step that fills accounts and primary', async () => {
    const first = deferred<TrackerAccountsState>()
    installApi({ accounts: first.promise })
    setActivePinia(createPinia())
    const store = useTrackersStore()
    const seen: { primary: TrackerId | null; anyAccount: boolean }[] = []
    watch(
      () => store.accountsLoaded,
      (loaded) => {
        if (loaded) seen.push({ primary: store.primary, anyAccount: store.anyAccount })
      },
      { flush: 'sync' }
    )
    await flush()
    expect(store.accountsLoaded).toBe(false)
    expect(store.primary).toBeNull()

    first.resolve(accountsState([account('anilist', 2)]))
    await flush()
    expect(store.accountsLoaded).toBe(true)
    expect(seen).toEqual([{ primary: 'anilist', anyAccount: true }])
  })

  it('flips on an ACCOUNTS_CHANGED that lands before the first read, and stays true when the accounts empty', async () => {
    const first = deferred<TrackerAccountsState>()
    installApi({ accounts: first.promise })
    const store = await makeStore()
    expect(store.accountsLoaded).toBe(false)
    emit.accountsChanged(accountsState([account('shikimori', 1)]))
    expect(store.accountsLoaded).toBe(true)
    expect(store.primary).toBe('shikimori')

    emit.accountsChanged(accountsState([]))
    expect(store.accountsLoaded).toBe(true)
    expect(store.anyAccount).toBe(false)
  })

  it('flips with no accounts when the first read fails', async () => {
    installApi({})
    api.trackerListAccounts.mockRejectedValue(new Error('not ready'))
    const store = await makeStore()
    expect(store.accountsLoaded).toBe(true)
    expect(store.anyAccount).toBe(false)
    expect(store.primary).toBeNull()
  })
})

describe('useTrackersStore — per-tracker sync accessors', () => {
  it('syncStatusFor / queueLengthFor read one tracker, and the refreshes and triggerSync name it', async () => {
    installApi({
      accounts: accountsState([account('shikimori', 1), account('anilist', 2)], 'anilist'),
      statuses: { anilist: status({ queueLength: 3, sessionExpired: true }) }
    })
    const queueLength = vi.fn(async (id: TrackerId) => (id === 'anilist' ? 5 : 0))
    const triggerSync = vi.fn(async () => {})
    Object.assign((window as unknown as { api: object }).api, {
      trackerGetOfflineQueueLength: queueLength,
      trackerTriggerSync: triggerSync
    })
    const store = await makeStore()
    expect(store.syncStatusFor('anilist').sessionExpired).toBe(true)
    expect(store.queueLengthFor('anilist')).toBe(3)
    expect(store.syncStatusFor('shikimori').sessionExpired).toBe(false)
    expect(store.syncStatusFor(null).state).toBe('idle')
    expect(store.queueLengthFor(null)).toBe(0)

    await store.refreshOfflineQueueLength('anilist')
    expect(queueLength).toHaveBeenCalledWith('anilist')
    expect(store.queueLengthFor('anilist')).toBe(5)

    // A tracker that isn't connected keeps nothing.
    await store.refreshOfflineQueueLength('mal')
    expect(store.queueLengthFor('mal')).toBe(0)

    api.trackerGetSyncStatus.mockResolvedValueOnce(status({ queueLength: 1 }))
    await store.refreshSyncStatus('anilist')
    expect(store.syncStatusFor('anilist').sessionExpired).toBe(false)
    expect(store.queueLengthFor('anilist')).toBe(1)

    await store.triggerSync('anilist')
    expect(triggerSync).toHaveBeenCalledWith('anilist')
  })
})

describe('useTrackersStore — refreshRates(trackerId)', () => {
  it('applies the reply itself (cold cache, no broadcast) and reuses an in-flight load', async () => {
    installApi({ accounts: accountsState([account('anilist', 2)]) })
    const pending = deferred<TrackerRatesSnapshot>()
    api.trackerGetRates.mockReturnValueOnce(pending.promise)
    setActivePinia(createPinia())
    const store = useTrackersStore()
    await flush()
    expect(getRatesCalls()).toEqual([['anilist']])

    // Pinia wraps actions, so the two promises aren't identical; both settle on
    // the one pending request.
    const a = store.refreshRates('anilist')
    const b = store.refreshRates('anilist')
    expect(getRatesCalls()).toEqual([['anilist']])

    pending.resolve(snapshot('anilist', [entry('anilist', 10, 1), entry('anilist', 11, 2)]))
    await Promise.all([a, b])
    expect(store.ratesByTracker.anilist?.map((e) => e.malId)).toEqual([10, 11])
    expect(store.primaryRates.map((e) => e.malId)).toEqual([10, 11])

    await store.refreshRates('anilist')
    expect(getRatesCalls()).toEqual([['anilist'], ['anilist']])
  })

  it('a queue event during the creation-time pull survives the snapshot', async () => {
    installApi({ accounts: accountsState([account('anilist', 2)]) })
    const pending = deferred<TrackerRatesSnapshot>()
    api.trackerGetRates.mockReturnValueOnce(pending.promise)
    setActivePinia(createPinia())
    const store = useTrackersStore()
    await flush()

    emit.queueChanged({ trackerId: 'anilist', length: 1, queuedAfter: { 10: values(9) } })
    pending.resolve(snapshot('anilist', [entry('anilist', 10, 1)], { 10: values(5) }))
    await flush()
    expect(store.ratesByTracker.anilist?.map((e) => e.malId)).toEqual([10])
    expect(store.rateFor('anilist', 10)?.episodes).toBe(9)
  })

  it('a queue event during a newly connected tracker load survives the snapshot', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1)]) })
    const store = await makeStore()
    const pending = deferred<TrackerRatesSnapshot>()
    api.trackerGetRates.mockReturnValueOnce(pending.promise)
    emit.accountsChanged(accountsState([account('shikimori', 1), account('anilist', 2)]))
    expect(getRatesCalls()).toEqual([['shikimori'], ['anilist']])

    emit.queueChanged({ trackerId: 'anilist', length: 0, queuedAfter: {} })
    pending.resolve(snapshot('anilist', [entry('anilist', 10, 1)], { 10: values(5) }))
    await flush()
    expect(store.rateFor('anilist', 10)?.episodes).toBe(1)
  })

  it('a switch or a disconnect while the pull is pending sends a fresh request; the stale reply changes nothing', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1), account('anilist', 2)]) })
    const stale = deferred<TrackerRatesSnapshot>()
    const fresh = deferred<TrackerRatesSnapshot>()
    api.trackerGetRates.mockReturnValueOnce(stale.promise)
    setActivePinia(createPinia())
    const store = useTrackersStore()
    await flush()
    expect(getRatesCalls()).toEqual([['shikimori'], ['anilist']])

    // Switch: Shikimori A → B while A's pull is pending.
    api.trackerGetRates.mockReturnValueOnce(fresh.promise)
    emit.accountsChanged(accountsState([account('shikimori', 9), account('anilist', 2)]))
    expect(getRatesCalls()).toEqual([['shikimori'], ['anilist'], ['shikimori']])
    stale.resolve(snapshot('shikimori', [entry('shikimori', 1, 1)], { 1: values(2) }))
    await flush()
    expect(store.ratesByTracker.shikimori).toBeUndefined()
    expect(store.rateFor('shikimori', 1)).toBeNull()
    fresh.resolve(snapshot('shikimori', [entry('shikimori', 2, 1)]))
    await flush()
    expect(store.ratesByTracker.shikimori?.map((e) => e.malId)).toEqual([2])

    // Disconnect: AniList leaves while a refresh is pending.
    const pendingAnilist = deferred<TrackerRatesSnapshot>()
    api.trackerGetRates.mockReturnValueOnce(pendingAnilist.promise)
    const inflight = store.refreshRates('anilist')
    emit.accountsChanged(accountsState([account('shikimori', 9)]))
    pendingAnilist.resolve(snapshot('anilist', [entry('anilist', 3, 1)], { 3: values(2) }))
    await inflight
    expect(store.ratesByTracker.anilist).toBeUndefined()
    expect(store.queuedAfterByTracker.anilist).toBeUndefined()

    // Reconnecting sends a fresh request rather than reusing the dropped one.
    emit.accountsChanged(accountsState([account('shikimori', 9), account('anilist', 2)]))
    expect(getRatesCalls().filter((c) => c[0] === 'anilist')).toHaveLength(3)
  })
})

describe('useTrackersStore — held-title rate state', () => {
  async function heldSetup(): Promise<ReturnType<typeof useTrackersStore>> {
    installApi({
      accounts: accountsState([account('shikimori', 1), account('anilist', 2)]),
      rates: { anilist: snapshot('anilist', [entry('anilist', 42, 3)], { 42: values(4) }) }
    })
    const store = await makeStore()
    store.holdTitle(42)
    await flush()
    expect(getRateCalls()).toEqual([
      ['shikimori', 42],
      ['anilist', 42]
    ])
    api.trackerGetRate.mockClear()
    return store
  }

  it('refreshes every connected tracker on a queue-only change', async () => {
    const store = await heldSetup()
    api.trackerGetRate.mockImplementation(async (id: TrackerId) => ({
      values: values(id === 'anilist' ? 4 : 0),
      stale: false,
      round: 2
    }))
    emit.queueChanged({ trackerId: 'anilist', length: 0, queuedAfter: {} })
    await flush()
    expect(getRateCalls()).toEqual([
      ['shikimori', 42],
      ['anilist', 42]
    ])
    expect(store.rateStateFor('anilist', 42)).toMatchObject({ round: 2 })
    expect(store.rateStateFor('shikimori', 42)).toMatchObject({ round: 2 })
  })

  it('refreshes on a RATE_UPDATED for the held title', async () => {
    const store = await heldSetup()
    emit.rateUpdated({ trackerId: 'shikimori', entry: entry('shikimori', 42, 9) })
    await flush()
    expect(getRateCalls()).toEqual([
      ['shikimori', 42],
      ['anilist', 42]
    ])
    expect(store.rateStateFor('anilist', 42)).not.toBeNull()
  })

  it('refreshes on a RATES_REFRESHED on any connected tracker', async () => {
    await heldSetup()
    emit.ratesRefreshed({ trackerId: 'shikimori', entries: [] })
    await flush()
    expect(getRateCalls()).toEqual([
      ['shikimori', 42],
      ['anilist', 42]
    ])
  })

  it('refreshes on a primary change', async () => {
    await heldSetup()
    emit.accountsChanged(accountsState([account('shikimori', 1), account('anilist', 2)], 'anilist'))
    await flush()
    expect(getRateCalls()).toEqual([
      ['shikimori', 42],
      ['anilist', 42]
    ])
  })

  it('coalesces a burst of events into one refetch per tracker', async () => {
    await heldSetup()
    emit.rateUpdated({ trackerId: 'anilist', entry: entry('anilist', 42, 4) })
    emit.queueChanged({ trackerId: 'anilist', length: 0, queuedAfter: {} })
    emit.ratesRefreshed({ trackerId: 'shikimori', entries: [] })
    await flush()
    expect(getRateCalls()).toHaveLength(2)
  })

  it('events for a title nobody holds trigger no trackerGetRate', async () => {
    const store = await heldSetup()
    emit.rateUpdated({ trackerId: 'anilist', entry: entry('anilist', 99, 1) })
    emit.queueChanged({
      trackerId: 'anilist',
      length: 2,
      queuedAfter: { 42: values(4), 99: values(2) }
    })
    emit.rateUpdated({ trackerId: 'mal', entry: entry('mal', 42, 1) })
    await flush()
    expect(getRateCalls()).toEqual([])

    const release = store.holdTitle(7)
    await flush()
    api.trackerGetRate.mockClear()
    release()
    release()
    expect(store.rateStateFor('anilist', 7)).toBeNull()
    emit.rateUpdated({ trackerId: 'anilist', entry: entry('anilist', 7, 1) })
    await flush()
    expect(getRateCalls()).toEqual([])
    // 42 is still held.
    expect(store.rateStateFor('anilist', 42)).not.toBeNull()
  })

  it('the latest round wins: an older round that resolves after a newer one is dropped', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1)]) })
    const store = await makeStore()
    const round1 = deferred<TrackerRateResult | null>()
    api.trackerGetRate.mockReturnValueOnce(round1.promise)
    store.holdTitle(42)
    await flush()
    expect(getRateCalls()).toEqual([['shikimori', 42]])

    api.trackerGetRate.mockResolvedValueOnce({ values: values(2), stale: false, round: 2 })
    emit.rateUpdated({ trackerId: 'shikimori', entry: entry('shikimori', 42, 2) })
    await flush()
    expect(getRateCalls()).toHaveLength(2)
    expect(store.rateStateFor('shikimori', 42)).toMatchObject({ round: 2 })

    round1.resolve({ values: values(1), stale: true, round: 1 } as TrackerRateResult)
    await flush()
    expect(store.rateStateFor('shikimori', 42)).toMatchObject({ round: 2 })
  })

  it('holds are counted, and each release counts once', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1)]) })
    const store = await makeStore()
    const first = store.holdTitle(42)
    const second = store.holdTitle(42)
    await flush()
    expect(getRateCalls()).toEqual([['shikimori', 42]])

    // One of two holders leaves: the title stays held and live.
    first()
    expect(store.rateStateFor('shikimori', 42)).not.toBeNull()
    api.trackerGetRate.mockClear()
    emit.rateUpdated({ trackerId: 'shikimori', entry: entry('shikimori', 42, 5) })
    await flush()
    expect(getRateCalls()).toEqual([['shikimori', 42]])
    expect(store.rateStateFor('shikimori', 42)).not.toBeNull()

    // A repeated release from the holder that already left changes nothing.
    first()
    expect(store.rateStateFor('shikimori', 42)).not.toBeNull()

    second()
    expect(store.rateStateFor('shikimori', 42)).toBeNull()

    // A stale release can't drop a later holder either.
    store.holdTitle(42)
    await flush()
    first()
    second()
    expect(store.rateStateFor('shikimori', 42)).not.toBeNull()
    api.trackerGetRate.mockClear()
    emit.rateUpdated({ trackerId: 'shikimori', entry: entry('shikimori', 42, 6) })
    await flush()
    expect(getRateCalls()).toEqual([['shikimori', 42]])
  })
})

describe('useTrackersStore — feature sources and details (#706)', () => {
  const D = (description: string): TrackerDetails => ({
    description,
    genres: [],
    status: 'ongoing',
    episodes: 12,
    episodesAired: 6,
    kind: 'tv',
    communityScore: null
  })

  it('a tracker:details-updated event upserts detailsFor(trackerId, malId) without touching other trackers', async () => {
    const store = await makeStore()
    emit.detailsUpdated({ trackerId: 'mal', malId: 1, details: D('mal 1') })
    emit.detailsUpdated({ trackerId: 'anilist', malId: 1, details: D('anilist 1') })
    emit.detailsUpdated({ trackerId: 'anilist', malId: 2, details: D('anilist 2') })
    emit.detailsUpdated({ trackerId: 'anilist', malId: 1, details: D('anilist 1 again') })
    expect(store.detailsFor('anilist', 1)?.description).toBe('anilist 1 again')
    expect(store.detailsFor('anilist', 2)?.description).toBe('anilist 2')
    expect(store.detailsFor('mal', 1)?.description).toBe('mal 1')
    expect(store.detailsFor('shikimori', 1)).toBeNull()
    expect(store.detailsFor('mal', 2)).toBeNull()
  })

  it('featureSource resolves over the store state: override, primary, then the fixed order', async () => {
    const all = [account('shikimori', 1), account('anilist', 2), account('mal', 3)]
    installApi({
      accounts: { ...accountsState(all, 'mal'), featureSources: { details: 'anilist' } }
    })
    const store = await makeStore()
    expect(store.featureSource('details')).toBe('anilist')
    expect(store.featureSource('chronology')).toBe('mal')
    expect(store.featureSource('airing')).toBe('shikimori')
    expect(store.canAutoDl).toBe(true)
  })

  it('canAutoDl: an expired session keeps its source; MAL-only and no account resolve null', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1, { hasCredentials: false })]) })
    const expired = await makeStore()
    expect(expired.featureSource('airing')).toBe('shikimori')
    expect(expired.canAutoDl).toBe(true)

    installApi({ accounts: accountsState([account('mal', 3)]) })
    const malOnly = await makeStore()
    expect(malOnly.anyAccount).toBe(true)
    expect(malOnly.featureSource('airing')).toBeNull()
    expect(malOnly.canAutoDl).toBe(false)

    installApi({})
    const none = await makeStore()
    expect(none.canAutoDl).toBe(false)
  })
})

describe('useTrackersStore — multi-account controls (#701)', () => {
  it('secondTrackerEnabled and primaryCapable come from the payload; absent reads as off and none', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1)]) })
    const bare = await makeStore()
    expect(bare.secondTrackerEnabled).toBe(false)
    expect(bare.primaryCapable).toEqual([])

    installApi({
      accounts: {
        ...accountsState([account('shikimori', 1)]),
        secondTrackerEnabled: true,
        primaryCapable: ['shikimori', 'anilist']
      }
    })
    const store = await makeStore()
    expect(store.secondTrackerEnabled).toBe(true)
    expect(store.primaryCapable).toEqual(['shikimori', 'anilist'])
    emit.accountsChanged({
      ...accountsState([account('shikimori', 1)]),
      primaryCapable: ['shikimori']
    })
    expect(store.secondTrackerEnabled).toBe(false)
    expect(store.primaryCapable).toEqual(['shikimori'])
  })

  it('multiAccount needs two connected accounts, an expired one included', async () => {
    installApi({ accounts: accountsState([account('shikimori', 1)]) })
    expect((await makeStore()).multiAccount).toBe(false)
    installApi({
      accounts: accountsState([
        account('shikimori', 1),
        account('anilist', 2, { hasCredentials: false })
      ])
    })
    expect((await makeStore()).multiAccount).toBe(true)
  })

  it("defaultFeatureSource resolves with that feature's own override left out", async () => {
    const two = [account('shikimori', 1), account('anilist', 2)]
    installApi({
      accounts: {
        ...accountsState(two, 'shikimori'),
        featureSources: { chronology: 'anilist', details: 'anilist' }
      }
    })
    const store = await makeStore()
    expect(store.featureSource('chronology')).toBe('anilist')
    expect(store.defaultFeatureSource('chronology')).toBe('shikimori')
    emit.accountsChanged({
      ...accountsState(two, 'anilist'),
      featureSources: { chronology: 'anilist', details: 'anilist' }
    })
    expect(store.defaultFeatureSource('chronology')).toBe('anilist')
    // MAL can't be the airing source, even as the primary.
    emit.accountsChanged(accountsState([account('anilist', 2), account('mal', 3)], 'mal'))
    expect(store.defaultFeatureSource('airing')).toBe('anilist')
  })

  it('the setters call main and never set-setting; openReconcile is set (#708)', async () => {
    const store = await makeStore()
    const w = window as unknown as { api: Record<string, unknown> }
    const setSetting = vi.fn()
    const trackerSetPrimary = vi.fn(async () => accountsState([]))
    const trackerSetMirror = vi.fn(async () => ({ applied: false, pendingMirrorChanges: 2 }))
    const trackerSetFeatureSource = vi.fn(async () => accountsState([]))
    Object.assign(w.api, {
      setSetting,
      trackerSetPrimary,
      trackerSetMirror,
      trackerSetFeatureSource
    })

    await store.setPrimary('anilist')
    expect(await store.setMirror('anilist', false)).toEqual({
      applied: false,
      pendingMirrorChanges: 2
    })
    await store.setMirror('anilist', false, { confirm: true })
    await store.setFeatureSource('details', null)

    expect(trackerSetPrimary.mock.calls).toEqual([['anilist']])
    expect(trackerSetMirror.mock.calls).toEqual([
      ['anilist', false],
      ['anilist', false, { confirm: true }]
    ])
    expect(trackerSetFeatureSource.mock.calls).toEqual([['details', null]])
    expect(setSetting).not.toHaveBeenCalled()
    // #708 sets it to open the review sheet; T5b's offer shows only while it is set.
    expect(typeof store.openReconcile).toBe('function')
  })

  it('mirrorOn: a missing entry is on', async () => {
    installApi({
      accounts: {
        ...accountsState([account('shikimori', 1), account('anilist', 2)]),
        mirror: { mal: false }
      }
    })
    const store = await makeStore()
    expect(store.mirrorOn('anilist')).toBe(true)
    expect(store.mirrorOn('mal')).toBe(false)
  })
})

describe('useTrackersStore — friends (#712)', () => {
  function card(source: TrackerId, id: number, nickname = `${source}-${id}`): TrackerFriendCard {
    return {
      source,
      id,
      nickname,
      avatar: '',
      presence: source === 'shikimori',
      lastOnlineAt: null,
      online: false,
      titles: 1,
      mean: 7,
      mutual: source === 'shikimori' ? 0 : null,
      watching: null
    }
  }
  const BOTH = accountsState([account('shikimori', 1), account('anilist', 2)])
  const names = (cards: TrackerFriendCard[]): string[] => cards.map((c) => c.nickname)

  it('refreshFriends splits the merged cards by source, Shikimori first', async () => {
    installApi({
      accounts: BOTH,
      friends: {
        cards: [card('anilist', 5), card('shikimori', 5)],
        sources: { shikimori: { status: 'ok' }, anilist: { status: 'ok' } }
      }
    })
    const store = await makeStore()
    await store.refreshFriends()
    expect(names(store.friends)).toEqual(['shikimori-5', 'anilist-5'])
    expect(store.friendsSources).toEqual({ shikimori: { status: 'ok' }, anilist: { status: 'ok' } })
  })

  it('an AniList refresh replaces only the AniList cards, and a Shikimori one only Shikimori’s', async () => {
    installApi({
      accounts: BOTH,
      friends: {
        cards: [card('shikimori', 1), card('anilist', 1)],
        sources: { shikimori: { status: 'ok' }, anilist: { status: 'ok' } }
      }
    })
    const store = await makeStore()
    await store.refreshFriends()

    emit.friendsRefreshed({ trackerId: 'anilist', cards: [card('anilist', 2), card('anilist', 3)] })
    expect(names(store.friends)).toEqual(['shikimori-1', 'anilist-2', 'anilist-3'])

    emit.friendsRefreshed({ trackerId: 'shikimori', cards: [card('shikimori', 9)] })
    expect(names(store.friends)).toEqual(['shikimori-9', 'anilist-2', 'anilist-3'])
  })

  it('a refresh that lands while the read is pending is kept over the older reply', async () => {
    const reply = deferred<TrackerFriendsResult>()
    installApi({ accounts: BOTH, friends: reply.promise })
    const store = await makeStore()
    const pending = store.refreshFriends()
    emit.friendsRefreshed({ trackerId: 'anilist', cards: [card('anilist', 7)] })
    reply.resolve({
      cards: [card('shikimori', 1), card('anilist', 1)],
      sources: { shikimori: { status: 'ok' }, anilist: { status: 'ok' } }
    })
    await pending
    expect(names(store.friends)).toEqual(['shikimori-1', 'anilist-7'])
  })

  it('a disconnected tracker’s cards go, and its refresh is ignored', async () => {
    installApi({
      accounts: BOTH,
      friends: {
        cards: [card('shikimori', 1), card('anilist', 1)],
        sources: { shikimori: { status: 'ok' }, anilist: { status: 'ok' } }
      }
    })
    const store = await makeStore()
    await store.refreshFriends()
    emit.accountsChanged(accountsState([account('shikimori', 1)]))
    expect(names(store.friends)).toEqual(['shikimori-1'])
    emit.friendsRefreshed({ trackerId: 'anilist', cards: [card('anilist', 4)] })
    expect(names(store.friends)).toEqual(['shikimori-1'])
  })
})

describe('useTrackersStore — For You (#711)', () => {
  const rec = (malId: number): RecommendationEntry => ({
    malId,
    animeId: null,
    title: `Rec ${malId}`,
    posterUrl: '',
    kind: 'tv',
    communityScore: 7,
    reason: 'x'
  })
  const ids = (entries: RecommendationEntry[]): number[] => entries.map((e) => e.malId)
  // AniList is the `forYou` source; MAL is connected too.
  const ANILIST_SOURCE = accountsState([account('anilist', 2), account('mal', 3)], 'anilist')

  it('refreshRecommendations passes the options through and keeps the source’s feed', async () => {
    installApi({
      accounts: ANILIST_SOURCE,
      recommendations: { trackerId: 'anilist', entries: [rec(1)] }
    })
    const store = await makeStore()
    await store.refreshRecommendations({ force: true })
    expect(api.trackerGetRecommendations).toHaveBeenCalledWith({ force: true })
    expect(ids(store.recommendations)).toEqual([1])
    expect(store.recommendationsTrackerId).toBe('anilist')
  })

  it('a refreshed event for mal while the source is AniList leaves the feed; one for anilist replaces it', async () => {
    installApi({
      accounts: ANILIST_SOURCE,
      recommendations: { trackerId: 'anilist', entries: [rec(1)] }
    })
    const store = await makeStore()
    await store.refreshRecommendations()
    emit.recommendationsRefreshed({ trackerId: 'mal', entries: [rec(9)] })
    expect(ids(store.recommendations)).toEqual([1])
    emit.recommendationsRefreshed({ trackerId: 'anilist', entries: [rec(2), rec(3)] })
    expect(ids(store.recommendations)).toEqual([2, 3])
  })

  it('a null reply (a failed or dropped build) keeps the feed shown for that tracker (review r4727685175)', async () => {
    installApi({
      accounts: ANILIST_SOURCE,
      recommendations: { trackerId: 'anilist', entries: [rec(1), rec(2)] }
    })
    const store = await makeStore()
    await store.refreshRecommendations()
    api.trackerGetRecommendations.mockResolvedValueOnce({ trackerId: 'anilist', entries: null })
    const res = await store.refreshRecommendations({ force: true })
    expect(res.entries).toBeNull()
    expect(ids(store.recommendations)).toEqual([1, 2])
    // A null for a tracker with nothing shown yet is an empty feed.
    api.trackerGetRecommendations.mockResolvedValueOnce({ trackerId: 'mal', entries: null })
    emit.accountsChanged(accountsState([account('mal', 3)], 'mal'))
    await store.refreshRecommendations()
    expect(store.recommendations).toEqual([])
    expect(store.recommendationsTrackerId).toBe('mal')
  })

  it('no source: an empty feed and no tracker', async () => {
    installApi({ recommendations: { trackerId: null, entries: null } })
    const store = await makeStore()
    await store.refreshRecommendations()
    expect(store.recommendations).toEqual([])
    expect(store.recommendationsTrackerId).toBeNull()
  })

  it('the source tracker disconnecting drops its feed', async () => {
    installApi({
      accounts: ANILIST_SOURCE,
      recommendations: { trackerId: 'anilist', entries: [rec(1)] }
    })
    const store = await makeStore()
    await store.refreshRecommendations()
    emit.accountsChanged(accountsState([account('mal', 3)], 'mal'))
    expect(store.recommendations).toEqual([])
  })
})

describe('useTrackersStore — the reconcile refresh (#773)', () => {
  function review(over: Partial<TrackerReconcileState> = {}): TrackerReconcileState {
    return {
      trackerId: 'anilist',
      primary: 'shikimori',
      phase: 'ready',
      readError: null,
      canRemove: true,
      rows: [],
      targets: [],
      ...over
    }
  }
  const sent = (n: number): TrackerReconcileState =>
    review({
      targets: [
        {
          trackerId: 'anilist',
          sent: n,
          failed: 0,
          total: 10,
          etaMs: null,
          error: null,
          settled: false
        }
      ]
    })
  const applied = (done: number): TrackerReconcileProgressEvent => ({
    trackerId: 'anilist',
    phase: 'apply',
    done,
    total: 10,
    etaMs: null,
    target: 'anilist'
  })
  const read = (done: number): TrackerReconcileProgressEvent => ({
    trackerId: 'anilist',
    phase: 'read',
    done,
    total: 5,
    etaMs: null
  })

  let reconcileStart: ReturnType<typeof vi.fn>
  let reconcileGet: ReturnType<typeof vi.fn>

  /** A store with the AniList review open on `start`'s answer. */
  async function opened(
    start: TrackerReconcileState = review()
  ): Promise<ReturnType<typeof useTrackersStore>> {
    const store = await makeStore()
    reconcileStart = vi.fn(async () => start)
    let gets = 0
    reconcileGet = vi.fn(async () => sent(++gets))
    Object.assign((window as unknown as { api: Record<string, unknown> }).api, {
      trackerReconcileStart: reconcileStart,
      trackerReconcileGet: reconcileGet,
      trackerReconcileCancel: vi.fn(async () => undefined)
    })
    await store.openReconcileSheet('anilist')
    return store
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a closed sheet asks main for nothing: 5 apply events after Close make no get', async () => {
    const store = await opened()
    store.closeReconcile()
    for (let i = 1; i <= 5; i++) {
      emit.reconcileProgress(applied(i))
      await flush()
    }
    expect(reconcileGet).not.toHaveBeenCalled()
  })

  it('an open sheet: one get in flight, none sooner than a second after the last, and one trailing get after a burst', async () => {
    const store = await opened()
    vi.useFakeTimers()
    let gets = 0
    reconcileGet.mockImplementation(
      () =>
        new Promise<TrackerReconcileState>((resolve) => {
          const n = ++gets
          setTimeout(() => resolve(sent(n)), 300)
        })
    )
    // 10 events 50 ms apart, the first at 0: the burst ends at 450 ms, the
    // first get answers at 300 ms, and the trailing one starts at 1 000 ms.
    for (let i = 1; i <= 10; i++) {
      emit.reconcileProgress(applied(i))
      await vi.advanceTimersByTimeAsync(50)
    }
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(499)
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(reconcileGet).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reconcileGet).toHaveBeenCalledTimes(2)
    expect(store.reconcileStates.anilist).toEqual(sent(2))
  })

  it('a get slower than the spacing: no second get until it answers, then one trailing get', async () => {
    const store = await opened()
    vi.useFakeTimers()
    let gets = 0
    reconcileGet.mockImplementation(
      () =>
        new Promise<TrackerReconcileState>((resolve) => {
          const n = ++gets
          setTimeout(() => resolve(sent(n)), 2_500)
        })
    )
    for (let i = 1; i <= 10; i++) {
      emit.reconcileProgress(applied(i))
      await vi.advanceTimersByTimeAsync(200)
    }
    // 2 000 ms: the first get is still in flight.
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(499)
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(reconcileGet).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reconcileGet).toHaveBeenCalledTimes(2)
    expect(store.reconcileStates.anilist).toEqual(sent(2))
  })

  it('read events move the bar alone: 5 of them make no get', async () => {
    const store = await opened()
    for (let i = 1; i <= 5; i++) {
      emit.reconcileProgress(read(i))
      await flush()
    }
    expect(reconcileGet).not.toHaveBeenCalled()
    expect(store.reconcileReadProgress.anilist).toEqual(read(5))
  })

  it('"Try again": a read event puts a loaded review with a read error back to reading, with no get (#773 review)', async () => {
    const store = await opened(review({ readError: 'fetch failed' }))
    expect(store.reconcileStates.anilist?.phase).toBe('ready')
    const reread = deferred<TrackerReconcileState>()
    reconcileStart.mockReturnValueOnce(reread.promise)
    const retry = store.openReconcileSheet('anilist')
    emit.reconcileProgress(read(0))
    await flush()
    expect(store.reconcileStates.anilist?.phase).toBe('reading')
    reread.resolve(review())
    await retry
    expect(store.reconcileStates.anilist).toEqual(review())
    expect(reconcileGet).not.toHaveBeenCalled()
  })

  it('a read event that lands after start answered leaves the review ready (the reply can overtake the broadcast)', async () => {
    const store = await opened()
    emit.reconcileProgress(read(1))
    await flush()
    expect(store.reconcileStates.anilist?.phase).toBe('ready')
    expect(reconcileGet).not.toHaveBeenCalled()
  })

  it('Close with a get in flight drops its late answer', async () => {
    const store = await opened()
    const late = deferred<TrackerReconcileState>()
    reconcileGet.mockReturnValueOnce(late.promise)
    emit.reconcileProgress(applied(1))
    await flush()
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    store.closeReconcile()
    late.resolve(sent(1))
    await flush()
    expect(store.reconcileStates.anilist).toEqual(review())
  })

  it('a reopen with a get in flight keeps start’s answer over the older get’s', async () => {
    const store = await opened()
    const late = deferred<TrackerReconcileState>()
    reconcileGet.mockReturnValueOnce(late.promise)
    emit.reconcileProgress(applied(1))
    await flush()
    reconcileStart.mockResolvedValueOnce(sent(5))
    await store.openReconcileSheet('anilist')
    late.resolve(sent(1))
    await flush()
    expect(store.reconcileStates.anilist).toEqual(sent(5))
  })

  it('End review with a get in flight: the late answer doesn’t bring the review back, and no trailing get runs', async () => {
    const store = await opened()
    vi.useFakeTimers()
    const late = deferred<TrackerReconcileState>()
    reconcileGet.mockReturnValueOnce(late.promise)
    emit.reconcileProgress(applied(1))
    await vi.advanceTimersByTimeAsync(10)
    emit.reconcileProgress(applied(2))
    await vi.advanceTimersByTimeAsync(10)
    await store.cancelReconcile('anilist')
    late.resolve(sent(1))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store.reconcileStates.anilist).toBeUndefined()
    expect(reconcileGet).toHaveBeenCalledTimes(1)
  })

  it('a trailing get scheduled before Close never runs', async () => {
    const store = await opened()
    vi.useFakeTimers()
    emit.reconcileProgress(applied(1))
    await vi.advanceTimersByTimeAsync(10)
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    // Inside the second: this one waits for the trailing get.
    emit.reconcileProgress(applied(2))
    await vi.advanceTimersByTimeAsync(10)
    store.closeReconcile()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    expect(store.reconcileStates.anilist).toEqual(sent(1))
  })
})

describe('useTrackersStore — a review finishing in the background (#774)', () => {
  const target = (over: Partial<TrackerReconcileTarget> = {}): TrackerReconcileTarget => ({
    trackerId: 'anilist',
    sent: 0,
    failed: 0,
    total: 10,
    etaMs: null,
    error: null,
    settled: false,
    ...over
  })
  const review = (over: Partial<TrackerReconcileState> = {}): TrackerReconcileState => ({
    trackerId: 'anilist',
    primary: 'shikimori',
    phase: 'ready',
    readError: null,
    canRemove: true,
    rows: [],
    targets: [target()],
    ...over
  })
  const applied = (
    done: number,
    over: Partial<TrackerReconcileProgressEvent> = {}
  ): TrackerReconcileProgressEvent => ({
    trackerId: 'anilist',
    phase: 'apply',
    done,
    total: 10,
    etaMs: null,
    target: 'anilist',
    failed: 0,
    queued: 0,
    ...over
  })
  const row = (malId: number, over: Partial<TrackerReconcileRow> = {}): TrackerReconcileRow => ({
    key: `mal:${malId}`,
    malId,
    category: 'differs',
    title: `T${malId}`,
    poster: null,
    primary: values(5),
    other: values(3),
    fields: ['episodes'],
    ...over
  })

  let reconcileStart: ReturnType<typeof vi.fn>
  let reconcileGet: ReturnType<typeof vi.fn>
  let reconcileApply: ReturnType<typeof vi.fn>
  let reconcileCancel: ReturnType<typeof vi.fn>

  /** Shikimori primary and AniList connected, the AniList review open on `start`'s answer. */
  async function opened(
    opts: { start?: TrackerReconcileState; get?: TrackerReconcileState | null } = {}
  ): Promise<ReturnType<typeof useTrackersStore>> {
    installApi({
      accounts: accountsState([account('shikimori', 1), account('anilist', 2)], 'shikimori')
    })
    const store = await makeStore()
    reconcileStart = vi.fn(async () => opts.start ?? review({ targets: [] }))
    reconcileGet = vi.fn(async () =>
      opts.get === undefined ? review({ targets: [target({ sent: 10, settled: true })] }) : opts.get
    )
    reconcileApply = vi.fn(async () => review())
    reconcileCancel = vi.fn(async () => undefined)
    Object.assign((window as unknown as { api: Record<string, unknown> }).api, {
      trackerReconcileStart: reconcileStart,
      trackerReconcileGet: reconcileGet,
      trackerReconcileApply: reconcileApply,
      trackerReconcileCancel: reconcileCancel
    })
    await store.openReconcileSheet('anilist')
    return store
  }

  /** Apply, then close the sheet with the target still sending. */
  async function inBackground(
    opts: Parameters<typeof opened>[0] = {}
  ): Promise<ReturnType<typeof useTrackersStore>> {
    const store = await opened(opts)
    await store.applyReconcile('anilist', [])
    store.closeReconcile()
    return store
  }

  it('a closed sheet’s target follows every apply event, with no get until the final one, then exactly one', async () => {
    const store = await inBackground()
    expect(store.reconcileBackground).toEqual(['anilist'])
    for (let i = 1; i <= 4; i++) {
      emit.reconcileProgress(applied(i, { queued: 10 - i, etaMs: 1000 * i }))
      await flush()
      expect(store.reconcileTargets.anilist?.anilist).toEqual({
        sent: i,
        failed: 0,
        queued: 10 - i,
        total: 10,
        etaMs: 1000 * i,
        final: false
      })
    }
    expect(reconcileGet).not.toHaveBeenCalled()
    emit.reconcileProgress(applied(10, { final: true }))
    await flush()
    emit.reconcileProgress(applied(10, { final: true }))
    await flush()
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    expect(store.reconcileBackground).toEqual([])
    expect(store.reconcileFinished.anilist).toEqual({ sent: 10, notSent: 0, chooseAgain: 0 })
  })

  it('done + failed === total with no final latches nothing', async () => {
    const store = await inBackground()
    emit.reconcileProgress(applied(9, { failed: 1 }))
    await flush()
    expect(reconcileGet).not.toHaveBeenCalled()
    expect(store.reconcileFinished).toEqual({})
    expect(store.reconcileBackground).toEqual(['anilist'])
  })

  it('a dropped winner counts once, under not sent', async () => {
    const store = await inBackground({
      get: review({
        rows: [row(1, { returned: true, error: 'AniList API error: 404' })],
        targets: [target({ sent: 9, failed: 1, settled: true })]
      })
    })
    emit.reconcileProgress(applied(9, { failed: 1, final: true }))
    await flush()
    expect(store.reconcileFinished.anilist).toEqual({ sent: 9, notSent: 1, chooseAgain: 0 })
  })

  it('after a rejected run the summary still adds up: 20 sent · 5 not sent of 25', async () => {
    const store = await inBackground({
      get: review({ targets: [target({ sent: 20, failed: 2, total: 25, settled: true })] })
    })
    emit.reconcileProgress(applied(20, { failed: 2, total: 25, final: true }))
    await flush()
    const s = store.reconcileFinished.anilist!
    expect(s).toEqual({ sent: 20, notSent: 5, chooseAgain: 0 })
    expect(s.sent + s.notSent).toBe(25)
  })

  it('a final event that lands before the apply reply stays final, and Close leaves nothing in the background', async () => {
    const store = await opened({ start: review({ targets: [target({ settled: true })] }) })
    const reply = deferred<TrackerReconcileState>()
    reconcileApply.mockImplementation(() => reply.promise)
    const applying = store.applyReconcile('anilist', [])
    emit.reconcileProgress(applied(0, { final: true }))
    await flush()
    reply.resolve(review({ targets: [target({ settled: false })] }))
    await applying
    expect(store.reconcileTargets.anilist?.anilist?.final).toBe(true)
    store.closeReconcile()
    expect(store.reconcileBackground).toEqual([])
    expect(store.aggregateSyncState.label).toBe('Synced')
  })

  it('a reopened finished review: settled targets stay final, so Close again leaves no row, no chip lift and no new summary', async () => {
    const store = await inBackground()
    emit.reconcileProgress(applied(10, { final: true }))
    await flush()
    expect(store.reconcileFinished.anilist).toBeDefined()
    reconcileStart.mockResolvedValue(review({ targets: [target({ sent: 10, settled: true })] }))
    await store.openReconcileSheet('anilist')
    expect(store.reconcileFinished).toEqual({})
    store.closeReconcile()
    await flush()
    expect(store.reconcileBackground).toEqual([])
    expect(store.aggregateSyncState.state).toBe('synced')
    expect(store.aggregateSyncState.label).toBe('Synced')
    expect(store.reconcileFinished).toEqual({})
    expect(reconcileGet).toHaveBeenCalledTimes(1)
  })

  it('a row main returned with no error counts under "to choose again"; a pending-lookup error counts nowhere', async () => {
    const store = await inBackground({
      get: review({
        rows: [
          row(1, { returned: true }),
          row(2, { category: 'pending-lookup', error: 'fetch failed' })
        ],
        targets: [target({ sent: 9, total: 9, settled: true })]
      })
    })
    emit.reconcileProgress(applied(9, { total: 9, final: true }))
    await flush()
    expect(store.reconcileFinished.anilist).toEqual({ sent: 9, notSent: 0, chooseAgain: 1 })
  })

  it('a drop the re-read finds landed: no get until final, which reads 0 not sent', async () => {
    const store = await inBackground({
      get: review({ targets: [target({ sent: 10, failed: 0, settled: true })] })
    })
    emit.reconcileProgress(applied(9, { failed: 1 }))
    await flush()
    emit.reconcileProgress(applied(10, { failed: 0 }))
    await flush()
    expect(reconcileGet).not.toHaveBeenCalled()
    emit.reconcileProgress(applied(10, { final: true }))
    await flush()
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    expect(store.reconcileFinished.anilist).toEqual({ sent: 10, notSent: 0, chooseAgain: 0 })
  })

  it('a review that finishes with its sheet open is not in the background and leaves no summary', async () => {
    const store = await opened()
    await store.applyReconcile('anilist', [])
    emit.reconcileProgress(applied(5))
    await flush()
    expect(store.reconcileBackground).toEqual([])
    emit.reconcileProgress(applied(10, { final: true }))
    await flush()
    store.closeReconcile()
    await flush()
    expect(store.reconcileBackground).toEqual([])
    expect(store.reconcileFinished).toEqual({})
  })

  it('a primary change mid-background clears the row, and no summary follows', async () => {
    const store = await inBackground()
    emit.reconcileProgress(applied(3))
    await flush()
    expect(store.reconcileBackground).toEqual(['anilist'])
    emit.accountsChanged(accountsState([account('shikimori', 1), account('anilist', 2)], 'anilist'))
    await flush()
    expect(store.reconcileBackground).toEqual([])
    expect(store.aggregateSyncState.label).not.toMatch(/^Syncing/)
    expect(store.reconcileFinished).toEqual({})
  })

  it('a switch to another account on the primary clears the row too', async () => {
    const store = await inBackground()
    emit.accountsChanged(
      accountsState([account('shikimori', 9), account('anilist', 2)], 'shikimori')
    )
    await flush()
    expect(store.reconcileBackground).toEqual([])
  })

  it('a null completion get (the review is gone in main) clears it, with no summary', async () => {
    const store = await inBackground({ get: null })
    emit.reconcileProgress(applied(10, { final: true }))
    await flush()
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    expect(store.reconcileFinished).toEqual({})
    expect(store.reconcileBackground).toEqual([])
    expect(store.reconcileStates.anilist).toBeUndefined()
  })

  it('End review clears the background row, and an apply event that lands after it brings nothing back', async () => {
    const store = await inBackground()
    await store.cancelReconcile('anilist')
    emit.reconcileProgress(applied(4))
    await flush()
    expect(store.reconcileTargets).toEqual({})
    expect(store.reconcileBackground).toEqual([])
  })

  it('a completion get that answers after the sheet reopened is dropped: no summary, and start’s seed stands (#780 review)', async () => {
    const store = await inBackground()
    const late = deferred<TrackerReconcileState | null>()
    reconcileGet.mockImplementation(() => late.promise)
    emit.reconcileProgress(applied(10, { final: true }))
    await flush()
    expect(reconcileGet).toHaveBeenCalledTimes(1)
    // Open review while the get is in flight: start answers with its own, newer state.
    reconcileStart.mockResolvedValue(
      review({ rows: [row(7)], targets: [target({ sent: 10, settled: true })] })
    )
    await store.openReconcileSheet('anilist')
    late.resolve(
      review({
        rows: [row(1, { returned: true })],
        targets: [target({ sent: 3, failed: 7, settled: true })]
      })
    )
    await flush()
    expect(store.reconcileFinished.anilist).toBeUndefined()
    expect(store.reconcileStates.anilist?.rows.map((r) => r.malId)).toEqual([7])
    expect(store.reconcileTargets.anilist?.anilist).toMatchObject({ sent: 10, final: true })
  })

  it('a completion get that fails is retried a second later, and the summary still comes (#780 review)', async () => {
    const store = await inBackground()
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      reconcileGet.mockRejectedValueOnce(new Error('ipc down'))
      emit.reconcileProgress(applied(10, { final: true }))
      await vi.advanceTimersByTimeAsync(0)
      expect(reconcileGet).toHaveBeenCalledTimes(1)
      expect(store.reconcileFinished).toEqual({})
      expect(warn).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reconcileGet).toHaveBeenCalledTimes(2)
      expect(store.reconcileFinished.anilist).toEqual({ sent: 10, notSent: 0, chooseAgain: 0 })
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a completion get that keeps failing gives up after its retries, with a warning, and leaves nothing stuck (#780 review)', async () => {
    const store = await inBackground()
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      reconcileGet.mockRejectedValue(new Error('ipc down'))
      emit.reconcileProgress(applied(10, { final: true }))
      await vi.advanceTimersByTimeAsync(5_000)
      expect(reconcileGet).toHaveBeenCalledTimes(3)
      expect(warn).toHaveBeenCalledTimes(3)
      expect(store.reconcileFinished).toEqual({})
      expect(store.reconcileBackground).toEqual([])
      expect(store.aggregateSyncState.label).toBe('Synced')
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('Open review and Close inside the retry window: the retry never runs, and no summary toast follows (#780 review)', async () => {
    const store = await inBackground()
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      reconcileGet.mockRejectedValueOnce(new Error('ipc down'))
      emit.reconcileProgress(applied(10, { final: true }))
      await vi.advanceTimersByTimeAsync(0)
      expect(reconcileGet).toHaveBeenCalledTimes(1)
      reconcileStart.mockResolvedValue(
        review({ rows: [], targets: [target({ sent: 10, settled: true })] })
      )
      await store.openReconcileSheet('anilist')
      store.closeReconcile()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reconcileGet).toHaveBeenCalledTimes(1)
      expect(store.reconcileFinished).toEqual({})
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a completion get that fails after the sheet reopened neither warns nor retries (#780 review)', async () => {
    const store = await inBackground()
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const late = deferred<TrackerReconcileState | null>()
      reconcileGet.mockImplementation(() => late.promise)
      emit.reconcileProgress(applied(10, { final: true }))
      await vi.advanceTimersByTimeAsync(0)
      reconcileStart.mockResolvedValue(
        review({ rows: [], targets: [target({ sent: 10, settled: true })] })
      )
      await store.openReconcileSheet('anilist')
      late.reject(new Error('ipc down'))
      await vi.advanceTimersByTimeAsync(0)
      expect(warn).not.toHaveBeenCalled()
      store.closeReconcile()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(reconcileGet).toHaveBeenCalledTimes(1)
      expect(store.reconcileFinished).toEqual({})
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('an apply event that lands while End review waits on main is cleared once it answers: no row, no chip lift (#780 review)', async () => {
    const store = await inBackground()
    const cancelled = deferred<undefined>()
    reconcileCancel.mockImplementation(() => cancelled.promise)
    const ending = store.cancelReconcile('anilist')
    // Sent by main before it handled the cancel: `reconcileStates` is still there.
    emit.reconcileProgress(applied(4, { queued: 6 }))
    await flush()
    expect(store.reconcileTargets.anilist?.anilist).toMatchObject({ sent: 4, final: false })
    cancelled.resolve(undefined)
    await ending
    expect(store.reconcileTargets.anilist).toBeUndefined()
    expect(store.reconcileBackground).toEqual([])
    expect(store.aggregateSyncState.label).not.toMatch(/^Syncing… \d+ left$/)
  })

  describe('the chip', () => {
    it('counts the live queues plus what each unfinished target has yet to queue: Syncing… 300 left', async () => {
      const store = await inBackground()
      emit.queueChanged({ trackerId: 'anilist', length: 25, queuedAfter: {} })
      emit.reconcileProgress(applied(100, { total: 400, queued: 25 }))
      await flush()
      expect(store.aggregateSyncState.state).toBe('syncing')
      expect(store.aggregateSyncState.label).toBe('Syncing… 300 left')
    })

    it('an empty queue between pages still reads Syncing… N left, never Synced', async () => {
      const store = await inBackground()
      emit.reconcileProgress(applied(4))
      await flush()
      expect(store.aggregateSyncState.trackers.every((t) => t.state === 'synced')).toBe(true)
      expect(store.aggregateSyncState.state).toBe('syncing')
      expect(store.aggregateSyncState.label).toBe('Syncing… 6 left')
    })
  })
})
