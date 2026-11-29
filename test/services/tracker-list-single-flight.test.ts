// The list read's single-flight (#767): concurrent `tracker:get-rates` reads
// of one session, status and request class share one `MediaListCollection`
// chain. The real AniList provider on a fresh limiter, its sync instance with
// a test-controlled generation, the real fan-out and `createTrackerRates`,
// against the stateful fixture account. The generic seam, over all three
// trackers' fakes, is pinned in `tracker-sync.test.ts`.
//
// The cache-hit refresh's cooldown (#769) runs on the same rig, with a test
// clock and the generation passed to `createTrackerRates` too: a cache hit
// starts no refresh while one of its session is in flight or settled under
// 60 s ago, and the one it starts goes out at `background`.
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  ALICE,
  createAniListWorld,
  createTestAniList,
  type AniListCall,
  type AniListWorld,
  type WorldEntry
} from '../helpers/anilist-server'
import { createAniListSyncService } from '../../src/main/trackers/anilist/sync'
import { createTrackerFanOut } from '../../src/main/services/trackers/fan-out'
import { createTrackerRates } from '../../src/main/services/trackers/rates'
import type { TrackerSyncService } from '../../src/main/services/trackers/sync'
import type { AniListUser } from '../../src/main/trackers/anilist/provider'
import type { AniListPriority } from '../../src/main/trackers/anilist/limiter'
import type { RateValues } from '../../src/main/lib/shikimori-rate'

type Svc = TrackerSyncService<unknown, unknown>

let world: AniListWorld | null = null
afterEach(() => {
  world?.server.restore()
  world = null
})

const v = (
  episodes: number,
  score: number,
  status: RateValues['status'] = 'watching'
): RateValues => ({ episodes, status, score, rewatches: 0 })

const ENTRY: WorldEntry = {
  id: 9001,
  mediaId: 101,
  idMal: 1,
  status: 'CURRENT',
  score: 90,
  progress: 7,
  repeat: 0,
  updatedAt: 1
}

const UNKEYED: WorldEntry = {
  id: 9002,
  mediaId: 102,
  idMal: null,
  status: 'PLANNING',
  score: 0,
  progress: 0,
  repeat: 0,
  updatedAt: 1
}

const BOB: AniListUser = { ...ALICE, id: 5002, nickname: 'bob' }

const OPERATION_RE = /^\s*(?:query|mutation)\s+(\w+)/

/**
 * Holds the next request of `operation` at the fetch boundary, before the
 * world records or answers it. The limiter keeps one request in flight, so
 * nothing else reaches the server while it is held: assert after `release`.
 */
function holdNext(operation: string): { reached: Promise<void>; release: () => void } {
  let reach!: () => void
  const reached = new Promise<void>((r) => (reach = r))
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const inner = globalThis.fetch
  let armed = true
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const query = (JSON.parse(String(init?.body ?? '{}')) as { query?: string }).query ?? ''
    if (armed && OPERATION_RE.exec(query)?.[1] === operation) {
      armed = false
      reach()
      await gate
    }
    return inner(input, init)
  }) as typeof fetch
  return { reached, release }
}

// Bob's list is empty, so a write of Alice's list over his cache is visible.
const BOB_EMPTY = (call: AniListCall) =>
  call.operation === 'MediaListCollection' && call.variables.userId === BOB.id
    ? { body: { data: { MediaListCollection: { hasNextChunk: false, lists: [] } } } }
    : undefined

async function rig(opts: { entries?: WorldEntry[]; generation?: boolean } = {}) {
  world = createAniListWorld({ entries: opts.entries ?? [ENTRY], route: BOB_EMPTY })
  // `holdLookup()` holds the next list read's smotret lookup, its last step,
  // outside the limiter: a later read can then settle first.
  let lookupGate: Promise<void> | null = null
  let lookupReached: (() => void) | null = null
  const holdLookup = (): { reached: Promise<void>; release: () => void } => {
    let release!: () => void
    lookupGate = new Promise<void>((r) => (release = r))
    const reached = new Promise<void>((r) => (lookupReached = r))
    return { reached, release }
  }
  const t = await createTestAniList({
    provider: {
      lookupByMalIds: async (ids) => {
        const gate = lookupGate
        lookupGate = null
        if (gate) {
          lookupReached?.()
          await gate
        }
        return Object.fromEntries(ids.map((id) => [id, { id: 4200 + id }])) as never
      }
    }
  })
  const gen = { value: 1 }
  const clock = { value: 1_000_000 }
  const offline = { value: false }
  const refreshed = { count: 0 }
  const generation = opts.generation === false ? {} : { generation: () => gen.value }
  const sync = createAniListSyncService(t.provider, {
    store: t.store as never,
    broadcast: (channel) => {
      if (channel === 'rr') refreshed.count++
    },
    syncStatusChannel: 's',
    offlineQueueChangedChannel: 'q',
    rateUpdatedChannel: 'r',
    ratesRefreshedChannel: 'rr',
    ...generation
  }) as unknown as Svc
  const fan = createTrackerFanOut({
    store: t.store as never,
    trackers: [{ sync }],
    log: { warn: () => {} }
  })
  const rates = createTrackerRates({
    store: t.store as never,
    trackers: fan,
    isOffline: () => offline.value,
    now: () => clock.value,
    log: { warn: () => {} },
    ...generation
  })
  const lists = () => world!.server.of('MediaListCollection')
  const valuesOf = (rows: unknown[]) =>
    rows.map((row) => t.provider.rateCache.read(row as never).values)
  return {
    t,
    sync,
    rates,
    gen,
    clock,
    offline,
    refreshed,
    holdLookup,
    lists,
    valuesOf,
    world: world!
  }
}

async function signIn(
  t: Awaited<ReturnType<typeof createTestAniList>>,
  user: AniListUser,
  token: string
): Promise<void> {
  t.store.set('anilistUser', user)
  await t.vault.write('anilistCredentials', { accessToken: token, expiresAt: null })
}

describe('the list read is single-flight (#767)', () => {
  it('five concurrent get-rates on an empty cache share one MediaListCollection chain', async () => {
    const r = await rig()
    const hold = holdNext('MediaListCollection')
    const reads = [1, 2, 3, 4, 5].map(() => r.rates.getRates('anilist'))
    await hold.reached
    hold.release()
    const answers = await Promise.all(reads)

    expect(r.lists()).toHaveLength(1)
    expect(r.valuesOf(answers[0]!)).toEqual([v(7, 9)])
    for (const answer of answers) expect(answer).toEqual(answers[0])
  })

  it('a read after an account switch starts its own, on the new session', async () => {
    const r = await rig()
    const hold = holdNext('MediaListCollection')
    const alice = r.rates.getRates('anilist')
    await hold.reached
    await signIn(r.t, BOB, 'tok-bob')
    r.gen.value++
    const bob = r.rates.getRates('anilist')
    hold.release()

    // Alice's read answers through the owner check's null path: nothing written.
    await expect(alice).resolves.toEqual([])
    expect(r.t.store.get('anilistUserRates')).toEqual([])
    await expect(bob).resolves.toEqual([])
    expect(r.lists()).toHaveLength(2)
    expect(r.lists()[1].variables.userId).toBe(BOB.id)
    expect(r.lists()[1].token).toBe('tok-bob')
  })

  it('the same account’s re-login starts its own read: the generation moved, the user did not', async () => {
    const r = await rig()
    const hold = holdNext('MediaListCollection')
    const before = r.rates.getRates('anilist')
    await hold.reached
    // A logout and a login each bump the generation.
    r.t.store.set('anilistUser', null)
    r.gen.value++
    await signIn(r.t, ALICE, 'tok-alice')
    r.gen.value++
    const after = r.rates.getRates('anilist')
    hold.release()
    await Promise.all([before, after])

    expect(r.lists()).toHaveLength(2)
    expect(r.lists()[1].variables.userId).toBe(ALICE.id)
  })

  it('without generation wired, a switch still never joins: the user id is in the key', async () => {
    const r = await rig({ generation: false })
    const hold = holdNext('MediaListCollection')
    const alice = r.rates.getRates('anilist')
    await hold.reached
    await signIn(r.t, BOB, 'tok-bob')
    const bob = r.rates.getRates('anilist')
    hold.release()
    await Promise.all([alice, bob])

    expect(r.lists()).toHaveLength(2)
    expect(r.lists()[1].variables.userId).toBe(BOB.id)
    expect(r.lists()[1].token).toBe('tok-bob')
  })

  it('a filtered read never shares with an unfiltered one', async () => {
    const r = await rig()
    const hold = holdNext('MediaListCollection')
    const all = r.rates.getRates('anilist')
    const planned = r.rates.getRates('anilist', 'planned')
    await hold.reached
    hold.release()
    await Promise.all([all, planned])

    expect(r.lists()).toHaveLength(2)
    expect(r.lists().map((c) => c.variables.status ?? null)).toEqual([null, 'PLANNING'])
  })

  it('an interactive read never joins a reconcile read', async () => {
    const r = await rig()
    const classes: AniListPriority[] = []
    const schedule = r.t.limiter.schedule.bind(r.t.limiter)
    vi.spyOn(r.t.limiter, 'schedule').mockImplementation((o, send) => {
      classes.push(o.priority)
      return schedule(o, send)
    })
    const hold = holdNext('MediaListCollection')
    const reconcile = r.sync.refreshRates({ keepQueued: true, priority: 'reconcile' })
    await hold.reached
    const interactive = r.rates.getRates('anilist')
    hold.release()
    await Promise.all([reconcile, interactive])

    expect(r.lists()).toHaveLength(2)
    expect(classes).toEqual(['reconcile', 'interactive'])
  })

  describe('a joiner still gets onUnkeyed', () => {
    it('each caller’s callback is called once with the unkeyed row', async () => {
      const r = await rig({ entries: [ENTRY, UNKEYED] })
      const first = vi.fn()
      const second = vi.fn()
      const hold = holdNext('MediaListCollection')
      const a = r.sync.refreshRates({ keepQueued: true, priority: 'reconcile', onUnkeyed: first })
      const b = r.sync.refreshRates({ keepQueued: true, priority: 'reconcile', onUnkeyed: second })
      await hold.reached
      hold.release()
      await Promise.all([a, b])

      expect(r.lists()).toHaveLength(1)
      const row = expect.objectContaining({ remoteId: UNKEYED.id })
      expect(first.mock.calls).toEqual([[[row]]])
      expect(second.mock.calls).toEqual([[[row]]])
    })

    it('with no unkeyed rows, each caller’s callback is called once with []', async () => {
      const r = await rig()
      const first = vi.fn()
      const second = vi.fn()
      const hold = holdNext('MediaListCollection')
      const a = r.sync.refreshRates({ keepQueued: true, priority: 'reconcile', onUnkeyed: first })
      const b = r.sync.refreshRates({ keepQueued: true, priority: 'reconcile', onUnkeyed: second })
      await hold.reached
      hold.release()
      await Promise.all([a, b])

      expect(r.lists()).toHaveLength(1)
      expect(first.mock.calls).toEqual([[[]]])
      expect(second.mock.calls).toEqual([[[]]])
    })
  })

  it('every caller on a failed read rejects, and the next read starts fresh', async () => {
    const r = await rig()
    r.world.inject('MediaListCollection', {
      status: 500,
      body: { data: null, errors: [{ message: 'Internal Server Error', status: 500 }] }
    })
    const reads = [1, 2, 3].map(() => r.rates.getRates('anilist'))
    for (const read of reads) await expect(read).rejects.toThrow(/500/)
    expect(r.lists()).toHaveLength(1)

    const next = await r.rates.getRates('anilist')
    expect(r.valuesOf(next!)).toEqual([v(7, 9)])
    expect(r.lists()).toHaveLength(2)
  })

  it('keepQueued stays per caller: only the read is shared, not the write', async () => {
    const r = await rig()
    await r.sync.refreshRates({ keepQueued: false })
    const hold = holdNext('MediaListCollection')
    const keep = r.sync.refreshRates({ keepQueued: true })
    const drop = r.sync.refreshRates({ keepQueued: false })
    await hold.reached
    r.sync.enqueue({
      malId: 1,
      rateId: ENTRY.id,
      before: v(7, 9),
      after: v(8, 9),
      queuedAt: 1,
      fields: ['episodes']
    })
    hold.release()
    const [kept, dropped] = await Promise.all([keep, drop])

    expect(r.lists()).toHaveLength(2)
    expect(kept?.waitingMalIds).toEqual([1])
    expect(r.valuesOf(kept!.entries)).toEqual([v(8, 9)])
    expect(dropped?.waitingMalIds).toEqual([])
    expect(r.valuesOf(dropped!.entries)).toEqual([v(7, 9)])
  })
})

describe('the cache-hit refresh is rate-capped (#769)', () => {
  const BACKGROUND = { keepQueued: false, priority: 'background' }

  // The cache is seeded straight through the instance, which `rates.ts` never
  // stamps. Each step waits out every refresh it started, so #767's
  // single-flight can't absorb one into another: what is left is the cooldown.
  async function capped(opts: { generation?: boolean } = {}) {
    const r = await rig(opts)
    await r.sync.refreshRates({ keepQueued: false })
    r.refreshed.count = 0
    const refresh = vi.spyOn(r.sync, 'refreshRates')
    const settled = async (): Promise<void> => {
      await Promise.allSettled(refresh.mock.results.map((x) => x.value))
    }
    /** One cache-hit get-rates after `advanceMs`, its refresh (if any) settled. */
    const hit = async (advanceMs: number): Promise<void> => {
      r.clock.value += advanceMs
      await expect(r.rates.getRates('anilist')).resolves.toHaveLength(1)
      await settled()
    }
    return { ...r, refresh, settled, hit }
  }

  it('five cache-hit get-rates inside the window start one background refresh', async () => {
    const r = await capped()
    for (let i = 0; i < 5; i++) await r.hit(5_000)

    expect(r.refresh.mock.calls).toEqual([[BACKGROUND]])
    expect(r.lists()).toHaveLength(2)
    expect(r.refreshed.count).toBe(1)
  })

  it('a cache hit while the refresh is in flight adds nothing', async () => {
    const r = await capped()
    const hold = holdNext('MediaListCollection')
    void r.rates.getRates('anilist')
    await hold.reached
    for (let i = 0; i < 3; i++) await r.rates.getRates('anilist')
    hold.release()
    await r.settled()

    expect(r.refresh.mock.calls).toEqual([[BACKGROUND]])
    expect(r.lists()).toHaveLength(2)
    expect(r.refreshed.count).toBe(1)
  })

  it('a write queued behind a pending cache-hit refresh goes out first', async () => {
    const r = await capped()
    const read = holdNext('MediaList')
    const live = r.rates.readRate('anilist', 1)
    await read.reached
    // The limiter's one slot is busy: the refresh's chunk 1 queues, then the drain's read.
    void r.rates.getRates('anilist')
    r.sync.enqueue({
      malId: 1,
      rateId: ENTRY.id,
      before: v(7, 9),
      after: v(8, 9),
      queuedAt: 1,
      fields: ['episodes']
    })
    const drain = r.sync.syncQueue()
    await vi.waitFor(() => expect(r.t.limiter.pending()).toBe(2))
    read.release()
    await Promise.all([live, drain, r.settled()])

    const ops = r.world.server.calls.map((c) => c.operation)
    const afterRead = ops.slice(ops.indexOf('MediaList') + 1)
    expect(afterRead).toContain('MediaListCollection')
    expect(afterRead[0]).toBe('MediaList')
  })

  it('a cache hit after the window refreshes again, and one just inside it doesn’t', async () => {
    const r = await capped()
    for (let i = 0; i < 5; i++) await r.hit(5_000)
    // The one refresh settled at the first hit's clock.
    const settledAt = 1_000_000 + 5_000

    r.clock.value = settledAt + 59_999
    await r.hit(0)
    expect(r.refresh).toHaveBeenCalledTimes(1)
    r.clock.value = settledAt + 60_001
    await r.hit(0)
    expect(r.refresh.mock.calls).toEqual([[BACKGROUND], [BACKGROUND]])
  })

  it('the window runs from the settle, not the start', async () => {
    const r = await capped()
    const hold = holdNext('MediaListCollection')
    void r.rates.getRates('anilist')
    await hold.reached
    r.clock.value += 30_000
    hold.release()
    await r.settled()
    // 70 s after the refresh started, 40 s after it settled.
    await r.hit(40_000)

    expect(r.refresh).toHaveBeenCalledTimes(1)
  })

  it('a new session isn’t gated: a generation bump refreshes inside the window', async () => {
    const r = await capped()
    await r.hit(5_000)
    await r.hit(5_000)
    expect(r.refresh).toHaveBeenCalledTimes(1)
    r.gen.value++
    await r.hit(5_000)

    expect(r.refresh.mock.calls).toEqual([[BACKGROUND], [BACKGROUND]])
  })

  it('without generation wired, an account switch isn’t gated: the user id is in the key', async () => {
    const r = await capped({ generation: false })
    await r.hit(5_000)
    await r.hit(5_000)
    expect(r.refresh).toHaveBeenCalledTimes(1)
    await signIn(r.t, BOB, 'tok-bob')
    await r.hit(5_000)

    expect(r.refresh).toHaveBeenCalledTimes(2)
    expect(r.lists().at(-1)?.variables.userId).toBe(BOB.id)
  })

  it('an old session’s read settling leaves the new session’s window alone', async () => {
    const r = await capped()
    const old = holdNext('MediaListCollection')
    void r.rates.getRates('anilist')
    await old.reached
    r.gen.value++
    const next = holdNext('MediaListCollection')
    // The login kick, ungated: it queues behind the held read at the limiter.
    r.rates.refreshInBackground('anilist')
    old.release()
    await next.reached
    await r.refresh.mock.results[0].value

    // The new session's read is still in flight, so even past a window a cache hit skips.
    r.clock.value += 60_001
    await expect(r.rates.getRates('anilist')).resolves.toHaveLength(1)
    expect(r.refresh).toHaveBeenCalledTimes(2)

    next.release()
    await r.settled()
    await r.hit(59_999)
    expect(r.refresh).toHaveBeenCalledTimes(2)
    await r.hit(2)
    expect(r.refresh).toHaveBeenCalledTimes(3)
  })

  it('an old session’s read settling after the new one’s doesn’t restart the new window', async () => {
    const r = await capped()
    const old = r.holdLookup()
    void r.rates.getRates('anilist')
    await old.reached
    r.gen.value++
    r.rates.refreshInBackground('anilist')
    await r.refresh.mock.results[1].value
    const newSettledAt = r.clock.value

    r.clock.value += 50_000
    old.release()
    await r.settled()
    expect(r.refresh).toHaveBeenCalledTimes(2)
    // 60 s after the new session's read settled, 10 s after the old one's.
    r.clock.value = newSettledAt + 60_001
    await r.hit(0)

    expect(r.refresh).toHaveBeenCalledTimes(3)
  })

  it('the cold fetch counts: the first cache hit after a cold load waits out the window', async () => {
    const r = await rig()
    const refresh = vi.spyOn(r.sync, 'refreshRates')
    const coldAt = r.clock.value
    await expect(r.rates.getRates('anilist')).resolves.toHaveLength(1)
    r.clock.value += 5_000
    await expect(r.rates.getRates('anilist')).resolves.toHaveLength(1)

    expect(refresh).not.toHaveBeenCalled()
    expect(r.lists()).toHaveLength(1)
    r.clock.value = coldAt + 60_001
    await expect(r.rates.getRates('anilist')).resolves.toHaveLength(1)
    await Promise.allSettled(refresh.mock.results.map((x) => x.value))
    expect(refresh.mock.calls).toEqual([[BACKGROUND]])
  })

  it('offline, a cache hit neither counts as in flight nor stamps: back online, one refreshes', async () => {
    const r = await capped()
    r.offline.value = true
    await r.hit(5_000)
    expect(r.refresh).not.toHaveBeenCalled()
    r.offline.value = false
    await r.hit(1)

    expect(r.refresh.mock.calls).toEqual([[BACKGROUND]])
  })

  it('the event-driven kicks aren’t gated: refreshInBackground runs at interactive inside the window', async () => {
    const r = await capped()
    await r.hit(5_000)
    const classes: AniListPriority[] = []
    const schedule = r.t.limiter.schedule.bind(r.t.limiter)
    vi.spyOn(r.t.limiter, 'schedule').mockImplementation((o, send) => {
      classes.push(o.priority)
      return schedule(o, send)
    })
    r.clock.value += 5_000
    r.rates.refreshInBackground('anilist')
    await r.settled()

    expect(r.refresh.mock.calls).toEqual([[BACKGROUND], [{ keepQueued: false }]])
    expect(r.lists()).toHaveLength(3)
    expect(classes).toEqual(['interactive'])
    // It is still tracked: a cache hit right after it skips.
    await r.hit(5_000)
    expect(r.refresh).toHaveBeenCalledTimes(2)
  })
})
