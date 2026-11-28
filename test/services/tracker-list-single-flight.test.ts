// The list read's single-flight (#767): concurrent `tracker:get-rates` reads
// of one session, status and request class share one `MediaListCollection`
// chain. The real AniList provider on a fresh limiter, its sync instance with
// a test-controlled generation, the real fan-out and `createTrackerRates`,
// against the stateful fixture account. The generic seam, over all three
// trackers' fakes, is pinned in `tracker-sync.test.ts`.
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
  const t = await createTestAniList({
    provider: {
      lookupByMalIds: async (ids) =>
        Object.fromEntries(ids.map((id) => [id, { id: 4200 + id }])) as never
    }
  })
  const gen = { value: 1 }
  const sync = createAniListSyncService(t.provider, {
    store: t.store as never,
    broadcast: () => {},
    syncStatusChannel: 's',
    offlineQueueChangedChannel: 'q',
    rateUpdatedChannel: 'r',
    ratesRefreshedChannel: 'rr',
    ...(opts.generation === false ? {} : { generation: () => gen.value })
  }) as unknown as Svc
  const fan = createTrackerFanOut({
    store: t.store as never,
    trackers: [{ sync }],
    log: { warn: () => {} }
  })
  const rates = createTrackerRates({ store: t.store as never, trackers: fan })
  const lists = () => world!.server.of('MediaListCollection')
  const valuesOf = (rows: unknown[]) =>
    rows.map((row) => t.provider.rateCache.read(row as never).values)
  return { t, sync, rates, gen, lists, valuesOf, world: world! }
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
