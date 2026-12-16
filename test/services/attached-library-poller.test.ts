// The availability poller (#581): known roots by `libraryId`, mount candidates
// one level deep, the relative-path probe for an unavailable library in a
// subfolder (#620), the found-on-a-drive event once per mount, the async budget
// with its in-flight set and 2-call cap, network mounts dropped, no sync fs,
// and the one deep scan of a newly mounted local drive (#787).
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import {
  createAvailabilityPoller,
  MAX_OUTSTANDING,
  volumeLabel,
  type AvailabilityPollerDeps,
  type PollerTarget
} from '../../src/main/services/attached-library/poller'
import {
  createAttachedLibraryService,
  type AttachedLibraryServiceDeps
} from '../../src/main/services/attached-library'
import {
  createClassifyMounts,
  createMountCandidates,
  mountParents,
  type MountCandidates,
  type MountKind
} from '../../src/main/lib/shared-library/mount-candidates'
import type { DeepScan } from '../../src/main/lib/shared-library/discover'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import { cleanup, tempRoot } from '../helpers/shared-library'
import {
  FIXTURE_LIBRARY_ID,
  copyFixtureLibrary,
  setManifestGeneration
} from '../helpers/attached-library'

const L = 'aaaaaaaa-0000-4000-8000-000000000001'
const U = 'bbbbbbbb-0000-4000-8000-000000000002'
const U2 = 'cccccccc-0000-4000-8000-000000000003'

const never = <T>(): Promise<T> => new Promise<T>(() => {})

/**
 * A fake drive world: `drive` maps a library root to the `libraryId` in its
 * manifest. `statManifest`, `discover` and `identify` read it, as the real
 * ones read the disk; `target` is a minimal attached-library service.
 */
function world(known: Record<string, { root: string; available: boolean }>) {
  const drive = new Map<string, string>()
  const state = structuredClone(known)
  const dismissed = new Set<string>()
  // A root's manifest `generation` (1 unless set), and each library's newest one (#789).
  const gens = new Map<string, number>()
  const newest = new Map<string, number>()
  const cand = (root: string): SharedLibraryCandidate => ({
    root,
    libraryId: drive.get(root)!,
    name: `Lib ${drive.get(root)!.slice(0, 4)}`,
    ownerNickname: 'nick',
    ownerProvider: 'shikimori',
    mode: 'metadata',
    titleCount: 1,
    identity: 'choose',
    generation: gens.get(root) ?? 1
  })
  const target: PollerTarget = {
    known: () => Object.entries(state).map(([libraryId, s]) => ({ libraryId, ...s })),
    reopenAt: vi.fn(async (id: string, root: string) => {
      if (drive.get(root) !== id || !state[id]) return false
      state[id] = { root, available: true }
      return true
    }),
    markUnavailable: vi.fn((id: string, root: string) => {
      if (state[id]?.root === root) state[id].available = false
    }),
    markSeen: vi.fn(),
    identify: vi.fn(async (root: string) => (drive.has(root) ? cand(root) : null)),
    isDismissed: (id) => dismissed.has(id),
    newerReplicas: () => [],
    markNewer: vi.fn(),
    newestGeneration: (id) => newest.get(id) ?? null
  }
  const sep = (dir: string): string => (/[\\/]$/.test(dir) ? dir : `${dir}/`)
  const deps = {
    statManifest: vi.fn(async (root: string) =>
      drive.has(root) ? `sig:${drive.get(root)}` : null
    ),
    discover: vi.fn(async (dir: string) =>
      [...drive.keys()].filter(
        (r) => r === dir || (r.startsWith(sep(dir)) && !/[\\/]/.test(r.slice(sep(dir).length)))
      )
    ),
    // Up to three folders below `dir`, as `discoverLibrariesDeep` reads the disk.
    discoverDeep: vi.fn(
      async (dir: string): Promise<DeepScan> => ({
        roots: [...drive.keys()].filter(
          (r) =>
            r === dir ||
            (r.startsWith(sep(dir)) && r.slice(sep(dir).length).split(/[\\/]/).length <= 3)
        ),
        stoppedBy: null
      })
    )
  }
  return { drive, state, dismissed, gens, newest, target, deps }
}

/** A candidates list that also gives a verdict, as `createMountCandidates` does. */
const classified = (
  mounts: () => string[],
  kindOf: (dir: string) => MountKind | undefined = () => 'local'
): MountCandidates => Object.assign(async () => mounts(), { kindOf })

function poller(
  w: ReturnType<typeof world>,
  mounts: () => string[],
  over: Partial<AvailabilityPollerDeps> = {}
) {
  const onFound = vi.fn()
  const p = createAvailabilityPoller({
    target: w.target,
    candidates: async () => mounts(),
    mountParents: mountParents({ platform: 'linux', user: 'u' }),
    onFound,
    ...w.deps,
    log: { warn: vi.fn() },
    ...over
  })
  return { p, onFound }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  cleanup()
})

describe('known libraries, matched by libraryId', () => {
  it('a library moving from E:\\ to F:\\ is found by libraryId and its root updates', async () => {
    const w = world({ [L]: { root: 'E:\\Anime', available: true } })
    w.drive.set('E:\\Anime', L)
    let mounts = ['E:\\']
    const { p } = poller(w, () => mounts)
    await p.tick()
    expect(w.state[L]).toEqual({ root: 'E:\\Anime', available: true })

    // Unplugged, re-plugged as F:.
    w.drive.delete('E:\\Anime')
    w.drive.set('F:\\Anime', L)
    mounts = ['F:\\']
    await p.tick()
    expect(w.target.markUnavailable).toHaveBeenCalledWith(L, 'E:\\Anime')
    expect(w.target.reopenAt).toHaveBeenCalledWith(L, 'F:\\Anime')
    expect(w.state[L]).toEqual({ root: 'F:\\Anime', available: true })
  })

  it('moved to another folder on a drive already scanned: searched while unavailable, and found', async () => {
    const w = world({ [L]: { root: '/media/u/STICK/Anime', available: true } })
    w.drive.set('/media/u/STICK/Anime', L)
    const { p } = poller(w, () => ['/media/u/STICK'])
    await p.tick()
    await p.tick()
    expect(w.deps.discover).toHaveBeenCalledTimes(1)
    w.drive.delete('/media/u/STICK/Anime')
    w.drive.set('/media/u/STICK/Renamed', L)
    await p.tick()
    expect(w.state[L]).toEqual({ root: '/media/u/STICK/Renamed', available: true })
  })

  it('an unchanged known root is not re-read; the first tick takes the startup read as current', async () => {
    const w = world({ [L]: { root: '/media/u/STICK', available: true } })
    w.drive.set('/media/u/STICK', L)
    const { p } = poller(w, () => ['/media/u/STICK'])
    await p.tick()
    await p.tick()
    expect(w.target.reopenAt).not.toHaveBeenCalled()
    expect(w.target.markSeen).toHaveBeenCalledTimes(2)
  })

  it('back at the same root after an unplug: re-read and available', async () => {
    const w = world({ [L]: { root: '/mnt/usb/Anime', available: true } })
    const { p } = poller(w, () => [])
    await p.tick()
    expect(w.state[L].available).toBe(false)
    w.drive.set('/mnt/usb/Anime', L)
    await p.tick()
    expect(w.target.reopenAt).toHaveBeenCalledWith(L, '/mnt/usb/Anime')
    expect(w.state[L]).toEqual({ root: '/mnt/usb/Anime', available: true })
  })

  it('a different library at the old root is read once, not on every tick', async () => {
    const w = world({ [L]: { root: '/mnt/usb/Anime', available: false } })
    w.drive.set('/mnt/usb/Anime', U)
    w.dismissed.add(U)
    const { p } = poller(w, () => [])
    await p.tick()
    await p.tick()
    await p.tick()
    expect(w.target.reopenAt).toHaveBeenCalledTimes(1)
    expect(w.state[L].available).toBe(false)
  })
})

describe('unknown libraries on a newly mounted drive', () => {
  it('emit SHARED_LIBRARY_FOUND once per mount, one event listing every library on it', async () => {
    const w = world({})
    w.drive.set('/media/u/STICK/A', U)
    w.drive.set('/media/u/STICK/B', U2)
    let mounts = ['/media/u/STICK']
    const { p, onFound } = poller(w, () => mounts)
    await p.tick()
    await p.tick()
    await p.tick()
    expect(onFound).toHaveBeenCalledTimes(1)
    expect(onFound.mock.calls[0][0]).toMatchObject({
      volume: 'STICK',
      dir: '/media/u/STICK',
      candidates: [{ libraryId: U }, { libraryId: U2 }]
    })
    // Unmounted, mounted again: offered again.
    mounts = []
    await p.tick()
    mounts = ['/media/u/STICK']
    await p.tick()
    expect(onFound).toHaveBeenCalledTimes(2)
  })

  it('once per mount even while an unplugged library keeps every mount scanned', async () => {
    const w = world({ [L]: { root: '/mnt/gone/Anime', available: false } })
    w.drive.set('/media/u/STICK', U)
    const { p, onFound } = poller(w, () => ['/media/u/STICK'])
    await p.tick()
    await p.tick()
    await p.tick()
    expect(w.deps.discover).toHaveBeenCalledTimes(3)
    expect(onFound).toHaveBeenCalledTimes(1)
  })

  it('a dismissed libraryId emits nothing', async () => {
    const w = world({})
    w.drive.set('/media/u/STICK', U)
    w.dismissed.add(U)
    const { p, onFound } = poller(w, () => ['/media/u/STICK'])
    await p.tick()
    expect(onFound).not.toHaveBeenCalled()
  })

  it('an attached library on a new mount is not offered', async () => {
    const w = world({ [L]: { root: '/media/u/STICK', available: true } })
    w.drive.set('/media/u/STICK', L)
    const { p, onFound } = poller(w, () => ['/media/u/STICK'])
    await p.tick()
    expect(onFound).not.toHaveBeenCalled()
  })

  it('with every library available, a mount already offered is not scanned again', async () => {
    const w = world({})
    w.drive.set('/media/u/STICK', U)
    const { p } = poller(w, () => ['/media/u/STICK'])
    await p.tick()
    await p.tick()
    await p.tick()
    expect(w.deps.discover).toHaveBeenCalledTimes(1)
  })

  it('volume labels: a drive letter, or the mount folder', () => {
    expect(volumeLabel('f:\\')).toBe('F:')
    expect(volumeLabel('/run/media/u/KINGSTON')).toBe('KINGSTON')
  })
})

describe('the relative-path probe for a library in a subfolder (#620)', () => {
  const WIN = mountParents({ platform: 'win32' })
  const statted = (w: ReturnType<typeof world>): string[] =>
    w.deps.statManifest.mock.calls.map(([r]) => r)

  it('Windows paths: D:\\Anime\\Lib, unplugged and re-plugged as K:, is found at K:\\Anime\\Lib', async () => {
    const w = world({ [L]: { root: 'D:\\Anime\\Lib', available: true } })
    w.drive.set('D:\\Anime\\Lib', L)
    let mounts = ['D:\\']
    const { p } = poller(w, () => mounts, { mountParents: WIN })
    await p.tick()
    w.drive.delete('D:\\Anime\\Lib')
    mounts = []
    await p.tick()
    expect(w.state[L]).toEqual({ root: 'D:\\Anime\\Lib', available: false })

    w.drive.set('K:\\Anime\\Lib', L)
    mounts = ['K:\\']
    await p.tick()
    expect(w.deps.discover).toHaveBeenCalledWith('K:\\')
    expect(w.target.reopenAt).toHaveBeenCalledWith(L, 'K:\\Anime\\Lib')
    expect(w.state[L]).toEqual({ root: 'K:\\Anime\\Lib', available: true })
  })

  it('Linux paths: /media/u/STICK/Anime/Lib, re-plugged as STICK2, is found at /media/u/STICK2/Anime/Lib', async () => {
    const w = world({ [L]: { root: '/media/u/STICK/Anime/Lib', available: true } })
    w.drive.set('/media/u/STICK/Anime/Lib', L)
    let mounts = ['/media/u/STICK']
    const { p } = poller(w, () => mounts)
    await p.tick()
    w.drive.delete('/media/u/STICK/Anime/Lib')
    mounts = []
    await p.tick()
    expect(w.state[L].available).toBe(false)

    w.drive.set('/media/u/STICK2/Anime/Lib', L)
    mounts = ['/media/u/STICK2']
    await p.tick()
    expect(w.target.reopenAt).toHaveBeenCalledWith(L, '/media/u/STICK2/Anime/Lib')
    expect(w.state[L]).toEqual({ root: '/media/u/STICK2/Anime/Lib', available: true })
  })

  it('a different library at the same relative path is refused: identified once while unchanged, never re-opened there', async () => {
    const w = world({ [L]: { root: 'D:\\Anime\\Lib', available: false } })
    w.drive.set('K:\\Anime\\Lib', U)
    const { p, onFound } = poller(w, () => ['K:\\'], { mountParents: WIN })
    await p.tick()
    await p.tick()
    expect(vi.mocked(w.target.identify).mock.calls).toEqual([['K:\\Anime\\Lib']])
    expect(w.target.reopenAt).not.toHaveBeenCalled()
    expect(w.state[L]).toEqual({ root: 'D:\\Anime\\Lib', available: false })
    expect(onFound).not.toHaveBeenCalled()

    // Its manifest changes to this library's: identified again, and re-found.
    w.drive.set('K:\\Anime\\Lib', L)
    await p.tick()
    expect(w.target.identify).toHaveBeenCalledTimes(2)
    expect(w.state[L]).toEqual({ root: 'K:\\Anime\\Lib', available: true })
  })

  it('two mounts holding it at that path in one tick: re-opened once, at the first', async () => {
    const w = world({ [L]: { root: '/media/u/OLD/Anime/Lib', available: false } })
    w.drive.set('/media/u/A/Anime/Lib', L)
    w.drive.set('/media/u/B/Anime/Lib', L)
    const { p } = poller(w, () => ['/media/u/A', '/media/u/B'])
    await p.tick()
    expect(w.target.reopenAt).toHaveBeenCalledTimes(1)
    expect(w.state[L]).toEqual({ root: '/media/u/A/Anime/Lib', available: true })
  })

  it('no probe for an available library', async () => {
    const w = world({
      [L]: { root: '/media/u/STICK/Anime/Lib', available: true },
      // Unavailable but one level below its mount, so every mount is scanned on every tick.
      [U]: { root: '/mnt/gone/Anime', available: false }
    })
    w.drive.set('/media/u/STICK/Anime/Lib', L)
    w.drive.set('/media/u/OTHER/Anime/Lib', L)
    const { p } = poller(w, () => ['/media/u/STICK', '/media/u/OTHER'])
    await p.tick()
    await p.tick()
    expect(w.deps.discover).toHaveBeenCalledTimes(4)
    expect(new Set(statted(w))).toEqual(new Set(['/media/u/STICK/Anime/Lib', '/mnt/gone/Anime']))
    expect(w.state[L]).toEqual({ root: '/media/u/STICK/Anime/Lib', available: true })
  })

  it.each([
    ['a root under no candidate parent', '/home/u/Anime/Lib', 'linux', ['/media/u/STICK']],
    ['a C: root', 'C:\\Users\\u\\Anime\\Lib', 'win32', ['K:\\']],
    ['a UNC root', '\\\\server\\share\\Anime\\Lib', 'win32', ['K:\\']]
  ] as const)('no probe for %s', async (_, root, platform, mounts) => {
    const w = world({ [L]: { root, available: false } })
    const { p } = poller(w, () => [...mounts], {
      mountParents: mountParents({ platform, user: 'u' })
    })
    await p.tick()
    await p.tick()
    expect(w.deps.discover).toHaveBeenCalledTimes(2)
    expect(statted(w)).toEqual([root, root])
  })

  it('no probe at the old root itself: the known-root check covers it', async () => {
    const w = world({ [L]: { root: '/media/u/STICK/Anime/Lib', available: false } })
    const { p } = poller(w, () => ['/media/u/STICK'])
    await p.tick()
    await p.tick()
    expect(statted(w)).toEqual(['/media/u/STICK/Anime/Lib', '/media/u/STICK/Anime/Lib'])
  })

  it("a probe whose stat hangs holds only its own candidate's slot: the others go on, and its offer comes on the tick after it settles", async () => {
    vi.useFakeTimers()
    const w = world({ [L]: { root: '/media/u/OLD/Anime/Lib', available: false } })
    w.drive.set('/media/u/NEW/A', U)
    w.drive.set('/media/u/B/X', U2)
    w.drive.set('/media/u/C/Anime/Lib', L)
    const real = w.deps.statManifest.getMockImplementation()!
    const hung: { release?: (sig: string | null) => void } = {}
    w.deps.statManifest.mockImplementation((root: string) =>
      root === '/media/u/NEW/Anime/Lib' && !hung.release
        ? new Promise<string | null>((resolve) => (hung.release = resolve))
        : real(root)
    )
    const { p, onFound } = poller(w, () => ['/media/u/NEW', '/media/u/B', '/media/u/C'])
    const ticked = async (): Promise<void> => {
      const t = p.tick()
      await vi.advanceTimersByTimeAsync(1000)
      await t
    }

    await ticked()
    expect(hung.release).toBeDefined()
    // B is offered and C re-finds the library, past the hung probe on NEW.
    expect(onFound.mock.calls.map(([f]) => f.dir)).toEqual(['/media/u/B'])
    expect(w.state[L]).toEqual({ root: '/media/u/C/Anime/Lib', available: true })

    // Still pending: NEW stays in flight and isn't asked again.
    await ticked()
    expect(w.deps.discover.mock.calls.filter(([d]) => d === '/media/u/NEW')).toHaveLength(1)
    expect(onFound).toHaveBeenCalledTimes(1)

    // Settled: the abandoned job does nothing more; the next tick offers NEW.
    hung.release!(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(onFound).toHaveBeenCalledTimes(1)
    await ticked()
    expect(onFound).toHaveBeenCalledTimes(2)
    expect(onFound.mock.calls[1][0]).toMatchObject({
      dir: '/media/u/NEW',
      candidates: [{ libraryId: U }]
    })
  })
})

describe('the async budget', () => {
  it('a candidate whose stat never settles is abandoned after 1 s; the tick completes and later ticks skip it', async () => {
    vi.useFakeTimers()
    const w = world({ [L]: { root: '/mnt/hung', available: true } })
    w.deps.statManifest.mockImplementation((root: string) =>
      root === '/mnt/hung' ? never<string | null>() : Promise.resolve(null)
    )
    const { p } = poller(w, () => [])
    let done = false
    void p.tick().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    // Abandoned, not judged: still available.
    expect(w.target.markUnavailable).not.toHaveBeenCalled()

    for (let i = 0; i < 3; i++) {
      const t = p.tick()
      await vi.advanceTimersByTimeAsync(1000)
      await t
    }
    expect(w.deps.statManifest.mock.calls.filter(([r]) => r === '/mnt/hung')).toHaveLength(1)
  })

  it('no more than 2 calls are ever outstanding, across ticks', async () => {
    vi.useFakeTimers()
    const known: Record<string, { root: string; available: boolean }> = {}
    for (let i = 0; i < 4; i++) known[`lib-${i}`] = { root: `/mnt/k${i}`, available: true }
    const w = world(known)
    let outstanding = 0
    let max = 0
    const settle: (() => void)[] = []
    const track = <T>(value: T) =>
      new Promise<T>((resolve) => {
        outstanding++
        max = Math.max(max, outstanding)
        settle.push(() => {
          outstanding--
          resolve(value)
        })
      })
    w.deps.statManifest.mockImplementation(() => track<string | null>(null))
    w.deps.discover.mockImplementation(() => track<string[]>([]))
    const { p } = poller(w, () => ['/media/u/A', '/media/u/B', '/media/u/C'])

    for (let i = 0; i < 4; i++) {
      const t = p.tick()
      await vi.advanceTimersByTimeAsync(2000)
      await t
    }
    expect(MAX_OUTSTANDING).toBe(2)
    expect(max).toBe(2)
    expect(w.deps.statManifest).toHaveBeenCalledTimes(2)
    expect(w.deps.discover).not.toHaveBeenCalled()

    // One settles: the next tick takes exactly one more call.
    settle.shift()!()
    await vi.advanceTimersByTimeAsync(0)
    const t = p.tick()
    await vi.advanceTimersByTimeAsync(2000)
    await t
    expect(max).toBe(2)
    expect(w.deps.statManifest).toHaveBeenCalledTimes(3)
  })

  it('the interval and window focus both tick; stop ends it', async () => {
    vi.useFakeTimers()
    const w = world({ [L]: { root: '/mnt/usb', available: true } })
    w.drive.set('/mnt/usb', L)
    const { p } = poller(w, () => [], { intervalMs: 50 })
    p.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(w.deps.statManifest).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(50)
    expect(w.deps.statManifest).toHaveBeenCalledTimes(2)
    p.poke()
    await vi.advanceTimersByTimeAsync(0)
    expect(w.deps.statManifest).toHaveBeenCalledTimes(3)
    p.stop()
    p.poke()
    await vi.advanceTimersByTimeAsync(500)
    expect(w.deps.statManifest).toHaveBeenCalledTimes(3)
  })
})

describe('the deep scan of a newly mounted local drive (#787)', () => {
  const STICK = '/media/u/STICK'
  const DEEP = '/media/u/STICK/anime/X'

  it("a local mount's first scan is deep; while an unplugged library keeps searching on, the next 3 ticks are shallow", async () => {
    const w = world({ [L]: { root: '/mnt/gone/Anime', available: false } })
    w.drive.set(DEEP, U)
    const { p, onFound } = poller(w, () => [], { candidates: classified(() => [STICK]) })
    for (let i = 0; i < 4; i++) await p.tick()
    expect(w.deps.discoverDeep.mock.calls).toEqual([[STICK]])
    expect(w.deps.discover).toHaveBeenCalledTimes(3)
    expect(onFound).toHaveBeenCalledTimes(1)
    expect(onFound.mock.calls[0][0]).toMatchObject({
      volume: 'STICK',
      dir: STICK,
      candidates: [{ libraryId: U, root: DEEP }]
    })
  })

  it.each([
    ['no verdict (kindOf undefined)', () => undefined],
    ["a 'network' verdict (synthetic: candidates() never lists one)", () => 'network' as const]
  ])('%s: never deep, only the shallow scan', async (_, kindOf) => {
    const w = world({})
    w.drive.set(DEEP, U)
    const { p, onFound } = poller(w, () => [], { candidates: classified(() => [STICK], kindOf) })
    await p.tick()
    expect(w.deps.discoverDeep).not.toHaveBeenCalled()
    expect(w.deps.discover.mock.calls).toEqual([[STICK]])
    expect(onFound).not.toHaveBeenCalled()
  })

  it('candidates without kindOf (export and import resume, the fake worlds) stay shallow', async () => {
    const w = world({})
    w.drive.set(DEEP, U)
    const { p } = poller(w, () => [STICK])
    await p.tick()
    expect(w.deps.discoverDeep).not.toHaveBeenCalled()
  })

  it('unmounted and mounted again: deep again, once', async () => {
    const w = world({})
    w.drive.set(DEEP, U)
    let mounts = [STICK]
    const { p, onFound } = poller(w, () => [], { candidates: classified(() => mounts) })
    await p.tick()
    await p.tick()
    mounts = []
    await p.tick()
    mounts = [STICK]
    await p.tick()
    await p.tick()
    expect(w.deps.discoverDeep).toHaveBeenCalledTimes(2)
    expect(onFound).toHaveBeenCalledTimes(2)
  })

  it('a deep scan that runs past the budget is not walked again: the next tick offers its finds from the kept roots, and logs the stop once', async () => {
    vi.useFakeTimers()
    const w = world({})
    w.drive.set(DEEP, U)
    w.deps.discoverDeep.mockImplementation(
      (dir: string) =>
        new Promise<DeepScan>((resolve) =>
          setTimeout(() => resolve({ roots: [`${dir}/anime/X`], stoppedBy: 'deadline' }), 1500)
        )
    )
    const warn = vi.fn()
    const { p, onFound } = poller(w, () => [], {
      candidates: classified(() => [STICK]),
      log: { warn }
    })
    const ticked = async (): Promise<void> => {
      const t = p.tick()
      await vi.advanceTimersByTimeAsync(2000)
      await t
    }

    // Late: the budget fires at 1 s, the walk resolves at 1.5 s; no offer.
    await ticked()
    expect(w.deps.discoverDeep).toHaveBeenCalledTimes(1)
    expect(onFound).not.toHaveBeenCalled()

    await ticked()
    expect(w.deps.discoverDeep).toHaveBeenCalledTimes(1)
    expect(w.deps.discover.mock.calls).toEqual([[STICK]])
    expect(onFound).toHaveBeenCalledTimes(1)
    expect(onFound.mock.calls[0][0]).toMatchObject({ candidates: [{ libraryId: U, root: DEEP }] })

    await ticked()
    const stops = warn.mock.calls.filter(([m]) => String(m).includes('stopped at'))
    expect(stops).toEqual([[`[shared-library] scan of ${STICK} stopped at deadline`]])
  })

  it('a deep scan that outlives its drive keeps nothing: another drive at the same path gets its own deep scan', async () => {
    vi.useFakeTimers()
    const w = world({})
    w.drive.set(DEEP, U)
    // The first drive's walk resolves at 15 s; later walks read the drive at once.
    w.deps.discoverDeep.mockImplementationOnce(
      () =>
        new Promise<DeepScan>((resolve) =>
          setTimeout(() => resolve({ roots: [DEEP], stoppedBy: null }), 15_000)
        )
    )
    let mounts = [STICK]
    const { p, onFound } = poller(w, () => [], { candidates: classified(() => mounts) })
    const ticked = async (): Promise<void> => {
      const t = p.tick()
      await vi.advanceTimersByTimeAsync(2000)
      await t
    }

    await ticked()
    // Unplugged while the walk is still running, then another drive at the same path.
    mounts = []
    await ticked()
    w.drive.delete(DEEP)
    const other = `${STICK}/media/Y`
    w.drive.set(other, U2)
    mounts = [STICK]
    // Skipped while the first walk holds the in-flight slot, until it settles at 15 s
    // (two ticks of 2 s so far, six more reach 16 s).
    for (let i = 0; i < 6; i++) await ticked()
    expect(w.deps.discoverDeep).toHaveBeenCalledTimes(1)
    await ticked()
    expect(w.deps.discoverDeep).toHaveBeenCalledTimes(2)
    expect(onFound).toHaveBeenCalledTimes(1)
    expect(onFound.mock.calls[0][0]).toMatchObject({ candidates: [{ libraryId: U2, root: other }] })
  })

  it('a mount offered before it was classified gets no deep scan until a re-plug, even while searching', async () => {
    const w = world({ [L]: { root: '/mnt/gone/Anime', available: false } })
    w.drive.set(DEEP, U)
    const verdict: { kind?: MountKind } = {}
    let mounts = [STICK]
    const { p, onFound } = poller(w, () => [], {
      candidates: classified(
        () => mounts,
        () => verdict.kind
      )
    })
    await p.tick()
    // The 60 s retry classifies it; the mount was already offered.
    verdict.kind = 'local'
    for (let i = 0; i < 3; i++) await p.tick()
    expect(w.deps.discoverDeep).not.toHaveBeenCalled()
    expect(w.deps.discover).toHaveBeenCalledTimes(4)
    expect(onFound).not.toHaveBeenCalled()

    mounts = []
    await p.tick()
    mounts = [STICK]
    await p.tick()
    expect(w.deps.discoverDeep).toHaveBeenCalledTimes(1)
    expect(onFound).toHaveBeenCalledTimes(1)
  })
})

describe('network mounts are never probed', () => {
  it('cifs and nfs4 under /mnt: no discover call there; classifyMounts runs once per candidate-set change', async () => {
    const w = world({})
    w.drive.set('/mnt/usb/A', U)
    const mountinfo = [
      '22 1 8:1 / / rw - ext4 /dev/sda1 rw',
      '41 22 0:44 / /mnt/nas rw - cifs //nas/share rw',
      '42 22 0:45 / /mnt/nfs rw - nfs4 srv:/x rw',
      '44 22 8:17 / /mnt/usb rw - vfat /dev/sdb1 rw'
    ].join('\n')
    const classify = vi.fn(
      createClassifyMounts({ platform: 'linux', readMountinfo: async () => mountinfo })
    )
    let names = ['nas', 'nfs', 'usb']
    const candidates = createMountCandidates({
      platform: 'linux',
      user: 'u',
      listDirs: async (dir) => (dir === '/mnt' ? names : []),
      classifyMounts: classify
    })
    const { p, onFound } = poller(w, () => [], { candidates })
    for (let i = 0; i < 3; i++) await p.tick()
    // The vfat stick is `local`, so its one scan is the deep one (#787).
    expect(w.deps.discover).not.toHaveBeenCalled()
    expect(w.deps.discoverDeep.mock.calls.map(([d]) => d)).toEqual(['/mnt/usb'])
    expect(onFound).toHaveBeenCalledTimes(1)
    expect(classify).toHaveBeenCalledTimes(1)
    names = ['nas', 'nfs', 'usb', 'usb2']
    for (let i = 0; i < 3; i++) await p.tick()
    expect(classify).toHaveBeenCalledTimes(2)
  })
})

describe('no sync fs in poller.ts', () => {
  it('uses none of existsSync, accessSync, statSync, readdirSync (or any *Sync)', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/services/attached-library/poller.ts'),
      'utf8'
    )
    for (const name of ['existsSync', 'accessSync', 'statSync', 'readdirSync']) {
      expect(src).not.toContain(name)
    }
    expect(src).not.toMatch(/\b\w+Sync\s*\(/)
  })
})

describe('with the real service (the behaviour difference)', () => {
  function make(over: Partial<AttachedLibraryServiceDeps> = {}) {
    const store = new InMemoryStorage({
      shikimoriUser: null,
      downloadedAnime: {},
      attachedLibraries: {},
      sharedLibraryPromptDismissed: []
    })
    let t = 1_000
    const svc = createAttachedLibraryService({
      store,
      checkFfmpeg: async () => ({ available: true }),
      log: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: () => t,
      ...over
    })
    return { svc, store, setNow: (n: number) => (t = n) }
  }

  async function attached() {
    const m = make()
    const root = copyFixtureLibrary()
    const [c] = await m.svc.discover(root)
    const res = await m.svc.attach(c.libraryId!, 'videos')
    if (!res.ok) throw new Error(res.error)
    return { ...m, root }
  }

  it("a library re-plugged under a new path is found again; S7a's startup re-read alone leaves it unavailable", async () => {
    const first = await attached()
    const { store, root } = first
    const mounts = path.join(tempRoot(), 'mounts')
    fs.mkdirSync(mounts)
    const moved = path.join(mounts, 'KINGSTON')
    fs.renameSync(root, moved)

    // S7a: the only re-read is the startup one, and it reads the old root.
    const svc = createAttachedLibraryService({
      store,
      checkFfmpeg: async () => ({ available: true }),
      log: { log: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
    await svc.init()
    expect(svc.get(FIXTURE_LIBRARY_ID)?.available).toBe(false)
    await svc.init()
    expect(svc.get(FIXTURE_LIBRARY_ID)?.available).toBe(false)

    const p = createAvailabilityPoller({
      target: svc,
      candidates: createMountCandidates({
        parents: [mounts],
        classifyMounts: async () => new Map()
      }),
      onFound: vi.fn()
    })
    await p.tick()
    const info = svc.get(FIXTURE_LIBRARY_ID)!
    expect(info.available).toBe(true)
    expect(info.root).toBe(moved)
    expect(info.titles.length).toBeGreaterThan(0)
    expect(
      (store.get('attachedLibraries') as Record<string, AttachedLibraryRecord>)[FIXTURE_LIBRARY_ID]
        .root
    ).toBe(moved)
  })

  it('a library in a subfolder of a mount, re-plugged under another mount name, is found again (createMountCandidates and mountParents from one override)', async () => {
    const m = make()
    const mounts = path.join(tempRoot(), 'mounts')
    const old = path.join(mounts, 'STICK', 'Anime', 'Fixture library')
    fs.mkdirSync(path.dirname(old), { recursive: true })
    fs.cpSync(copyFixtureLibrary(), old, { recursive: true })
    const [c] = await m.svc.discover(old)
    const res = await m.svc.attach(c.libraryId!, 'videos')
    if (!res.ok) throw new Error(res.error)

    // As index.ts builds them from ANIME_DL_MOUNT_PARENTS.
    const overrides = { parents: [mounts] }
    const p = createAvailabilityPoller({
      target: m.svc,
      candidates: createMountCandidates({ ...overrides, classifyMounts: async () => new Map() }),
      mountParents: mountParents(overrides),
      onFound: vi.fn()
    })
    await p.tick()
    expect(m.svc.get(FIXTURE_LIBRARY_ID)!.available).toBe(true)

    const away = path.join(tempRoot(), 'unplugged')
    fs.renameSync(path.join(mounts, 'STICK'), away)
    await p.tick()
    expect(m.svc.get(FIXTURE_LIBRARY_ID)!.available).toBe(false)

    fs.renameSync(away, path.join(mounts, 'STICK2'))
    await p.tick()
    const moved = path.join(mounts, 'STICK2', 'Anime', 'Fixture library')
    const info = m.svc.get(FIXTURE_LIBRARY_ID)!
    expect(info.available).toBe(true)
    expect(info.root).toBe(moved)
    expect(
      (m.store.get('attachedLibraries') as Record<string, AttachedLibraryRecord>)[
        FIXTURE_LIBRARY_ID
      ].root
    ).toBe(moved)
  })

  it('removing the dir gives unavailable, with lastSeenAt the last time it was seen', async () => {
    const { svc, store, root, setNow } = await attached()
    const p = createAvailabilityPoller({
      target: svc,
      candidates: async () => [],
      onFound: vi.fn()
    })
    setNow(5_000)
    await p.tick()
    setNow(9_000)
    fs.renameSync(root, `${root}-away`)
    await p.tick()
    const info = svc.get(FIXTURE_LIBRARY_ID)!
    expect(info.available).toBe(false)
    expect(info.lastSeenAt).toBe(5_000)
    expect(
      (store.get('attachedLibraries') as Record<string, AttachedLibraryRecord>)[FIXTURE_LIBRARY_ID]
        .lastSeenAt
    ).toBe(5_000)
    // Its in-memory copy stays (S8 greys it), but search drops it (S3b).
    expect(info.titles.length).toBeGreaterThan(0)
    expect(svc.availableSnapshots()).toEqual([])

    fs.renameSync(`${root}-away`, root)
    await p.tick()
    expect(svc.get(FIXTURE_LIBRARY_ID)!.available).toBe(true)
    expect(svc.get(FIXTURE_LIBRARY_ID)!.lastSeenAt).toBe(9_000)
    expect(svc.availableSnapshots()).toHaveLength(1)
  })

  it('quitting saves the time each available library was last seen', async () => {
    const { svc, store, setNow } = await attached()
    const p = createAvailabilityPoller({
      target: svc,
      candidates: async () => [],
      onFound: vi.fn()
    })
    setNow(7_000)
    await p.tick()
    // The in-memory store hands out its own object, so check what is written.
    const set = vi.spyOn(store, 'set')
    svc.saveLastSeen()
    expect(set).toHaveBeenCalledWith(
      'attachedLibraries',
      expect.objectContaining({
        [FIXTURE_LIBRARY_ID]: expect.objectContaining({ lastSeenAt: 7_000 })
      })
    )
  })

  it("a replica the poller finds on another drive doesn't redirect the Attach of a hand-opened one", async () => {
    const m = make()
    const opened = copyFixtureLibrary()
    const mounts = path.join(tempRoot(), 'mounts')
    const replica = path.join(mounts, 'STICK', 'Fixture library')
    fs.mkdirSync(path.dirname(replica), { recursive: true })
    fs.cpSync(opened, replica, { recursive: true })

    // The user opens folder A by hand; the dialog is up.
    const [candidate] = await m.svc.discover(opened)
    expect(candidate.root).toBe(opened)
    // Meanwhile the poller identifies the replica B on a newly mounted stick.
    const onFound = vi.fn()
    const p = createAvailabilityPoller({
      target: m.svc,
      candidates: createMountCandidates({
        parents: [mounts],
        classifyMounts: async () => new Map()
      }),
      onFound
    })
    await p.tick()
    expect((onFound.mock.calls[0][0] as SharedLibraryFound).candidates[0].root).toBe(replica)

    // Attach in the hand-opened dialog opens A.
    const res = await m.svc.attach(FIXTURE_LIBRARY_ID, 'videos')
    expect(res.ok && res.library.root).toBe(opened)
    // The toast's Open would have taken B.
    const viaToast = make().svc
    await createAvailabilityPoller({
      target: viaToast,
      candidates: createMountCandidates({
        parents: [mounts],
        classifyMounts: async () => new Map()
      }),
      onFound: vi.fn()
    }).tick()
    const res2 = await viaToast.attach(FIXTURE_LIBRARY_ID, 'videos', 'found')
    expect(res2.ok && res2.library.root).toBe(replica)
  })

  it('an unknown library found by the poller can be attached from the event', async () => {
    const m = make()
    const mounts = path.join(tempRoot(), 'mounts')
    fs.mkdirSync(mounts)
    const stick = path.join(mounts, 'STICK')
    fs.mkdirSync(stick)
    fs.cpSync(copyFixtureLibrary(), path.join(stick, 'Fixture library'), { recursive: true })
    const onFound = vi.fn()
    const p = createAvailabilityPoller({
      target: m.svc,
      candidates: createMountCandidates({
        parents: [mounts],
        classifyMounts: async () => new Map()
      }),
      onFound
    })
    await p.tick()
    expect(onFound).toHaveBeenCalledTimes(1)
    const found = onFound.mock.calls[0][0] as SharedLibraryFound
    expect(found.volume).toBe('STICK')
    expect(found.candidates.map((c) => c.libraryId)).toEqual([FIXTURE_LIBRARY_ID])
    const res = await m.svc.attach(FIXTURE_LIBRARY_ID, 'videos', 'found')
    expect(res.ok).toBe(true)

    m.svc.dismissPrompt([U])
    expect(m.svc.isDismissed(U)).toBe(true)
    expect(m.store.get('sharedLibraryPromptDismissed')).toEqual([U])
  })

  const allLocal = async (ps: string[]): Promise<Map<string, MountKind>> =>
    new Map(ps.map((p) => [p, 'local']))

  it('an unknown library two folders below a newly mounted local drive raises the found toast (#787)', async () => {
    const m = make()
    const mounts = path.join(tempRoot(), 'mounts')
    const deep = path.join(mounts, 'STICK', 'anime', 'Fixture library')
    fs.mkdirSync(path.dirname(deep), { recursive: true })
    fs.cpSync(copyFixtureLibrary(), deep, { recursive: true })
    const onFound = vi.fn()
    const p = createAvailabilityPoller({
      target: m.svc,
      candidates: createMountCandidates({ parents: [mounts], classifyMounts: allLocal }),
      mountParents: mountParents({ parents: [mounts] }),
      onFound
    })
    await p.tick()
    expect(onFound).toHaveBeenCalledTimes(1)
    const found = onFound.mock.calls[0][0] as SharedLibraryFound
    expect(found.volume).toBe('STICK')
    expect(found.candidates.map((c) => [c.libraryId, c.root])).toEqual([[FIXTURE_LIBRARY_ID, deep]])
    const res = await m.svc.attach(FIXTURE_LIBRARY_ID, 'videos', 'found')
    expect(res.ok && res.library.root).toBe(deep)
  })

  it('a known library opened by hand outside every mount parent is re-found two folders deep on a newly mounted stick (#787)', async () => {
    const m = make()
    const home = path.join(tempRoot(), 'home', 'Anime', 'Lib')
    fs.mkdirSync(path.dirname(home), { recursive: true })
    fs.cpSync(copyFixtureLibrary(), home, { recursive: true })
    const [c] = await m.svc.discover(home)
    const res = await m.svc.attach(c.libraryId!, 'videos')
    if (!res.ok) throw new Error(res.error)

    const mounts = path.join(tempRoot(), 'mounts')
    fs.mkdirSync(mounts)
    const overrides = { parents: [mounts] }
    const p = createAvailabilityPoller({
      target: m.svc,
      candidates: createMountCandidates({ ...overrides, classifyMounts: allLocal }),
      mountParents: mountParents(overrides),
      onFound: vi.fn()
    })
    await p.tick()
    expect(m.svc.get(FIXTURE_LIBRARY_ID)!.available).toBe(true)

    // Unplugged: no probe for it, as it was under no mount parent (#620).
    const away = path.join(tempRoot(), 'unplugged')
    fs.renameSync(home, away)
    await p.tick()
    expect(m.svc.get(FIXTURE_LIBRARY_ID)!.available).toBe(false)

    const moved = path.join(mounts, 'STICK', 'anime', 'Lib')
    fs.mkdirSync(path.dirname(moved), { recursive: true })
    fs.renameSync(away, moved)
    await p.tick()
    const info = m.svc.get(FIXTURE_LIBRARY_ID)!
    expect(info.available).toBe(true)
    expect(info.root).toBe(moved)
    expect(
      (m.store.get('attachedLibraries') as Record<string, AttachedLibraryRecord>)[
        FIXTURE_LIBRARY_ID
      ].root
    ).toBe(moved)
  })
})

describe('an older copy and the newer one (#789), with the real service', () => {
  /**
   * `mounts` is the one mount parent (`/media/u`). The stick, two folders
   * below its mount, is attached at generation 9; a hand copy at generation
   * 6, outside every mount, is opened anyway once the stick is unplugged.
   */
  async function onTheCopy(over: { classify?: ClassifyMountsFn } = {}) {
    const mounts = path.join(tempRoot(), 'mounts')
    const stick = path.join(mounts, 'STICK', 'anime', 'Lib')
    fs.mkdirSync(path.dirname(stick), { recursive: true })
    fs.cpSync(copyFixtureLibrary(), stick, { recursive: true })
    const copy = path.join(tempRoot(), 'home', 'Lib copy')
    fs.cpSync(stick, copy, { recursive: true })
    setManifestGeneration(copy, 6)
    setManifestGeneration(stick, 9)
    const store = new InMemoryStorage({
      shikimoriUser: null,
      downloadedAnime: {},
      attachedLibraries: {},
      sharedLibraryPromptDismissed: []
    })
    const onChanged = vi.fn()
    const parents = mountParents({ parents: [mounts] })
    const svc = createAttachedLibraryService({
      store,
      checkFfmpeg: async () => ({ available: true }),
      log: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      onChanged,
      mountParents: parents
    })
    const [c] = await svc.discover(stick)
    if (!(await svc.attach(c.libraryId!, 'videos')).ok) throw new Error('attach')
    const away = path.join(tempRoot(), 'unplugged')
    fs.renameSync(path.join(mounts, 'STICK'), away)
    await svc.discover(copy)
    const res = await svc.attach(FIXTURE_LIBRARY_ID, 'videos', 'opened', { confirmOlder: true })
    if (!res.ok) throw new Error(res.error)
    const target = { ...svc, identify: vi.fn(svc.identify) }
    const p = createAvailabilityPoller({
      target,
      candidates: createMountCandidates({
        parents: [mounts],
        classifyMounts: over.classify ?? (async () => new Map())
      }),
      mountParents: parents,
      onFound: vi.fn()
    })
    await p.tick()
    return { svc, target, onChanged, p, mounts, stick, copy, away }
  }

  type ClassifyMountsFn = (ps: string[]) => Promise<Map<string, MountKind>>
  const info = (svc: ReturnType<typeof createAttachedLibraryService>) =>
    svc.get(FIXTURE_LIBRARY_ID)!
  async function ticks(p: { tick(): Promise<void> }, n: number): Promise<void> {
    for (let i = 0; i < n; i++) await p.tick()
  }

  it('T9: the newest root reappearing at depth 2 marks newestAvailable and fires onChanged once; the root is unchanged after ten ticks', async () => {
    const { svc, onChanged, p, mounts, copy, away } = await onTheCopy()
    expect(info(svc).olderCopy?.newestAvailable).toBe(false)
    onChanged.mockClear()
    fs.renameSync(away, path.join(mounts, 'STICK'))
    await p.tick()
    expect(info(svc).olderCopy).toMatchObject({ newestAvailable: true, newestVolume: 'STICK' })
    expect(onChanged).toHaveBeenCalledTimes(1)
    await ticks(p, 10)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(info(svc).root).toBe(copy)
    expect(info(svc).available).toBe(true)

    // Unplugged again: the flag clears.
    fs.renameSync(path.join(mounts, 'STICK'), away)
    await p.tick()
    expect(info(svc).olderCopy?.newestAvailable).toBe(false)
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('T10: the same under a new mount name (STICK2) through the relative-path probe; Switch back goes there', async () => {
    const { svc, onChanged, p, mounts, copy, away } = await onTheCopy()
    onChanged.mockClear()
    fs.renameSync(away, path.join(mounts, 'STICK2'))
    await p.tick()
    const moved = path.join(mounts, 'STICK2', 'anime', 'Lib')
    expect(info(svc).olderCopy).toMatchObject({
      newestAvailable: true,
      newestRoot: moved,
      newestVolume: 'STICK2'
    })
    expect(onChanged).toHaveBeenCalledTimes(1)
    await ticks(p, 10)
    expect(info(svc).root).toBe(copy)
    expect(onChanged).toHaveBeenCalledTimes(1)

    const res = await svc.switchToNewest(FIXTURE_LIBRARY_ID)
    expect(res.ok && res.library.root).toBe(moved)
    expect(info(svc).olderCopy).toBeUndefined()
  })

  it('a newer copy that step 2 finds at another path on a new mount is flagged, never moved to', async () => {
    const { svc, p, mounts, copy, away } = await onTheCopy()
    // Depth 1 on a new mount: step 2's find; the probe's `anime/Lib` misses there.
    fs.mkdirSync(path.join(mounts, 'KINGSTON'))
    fs.renameSync(path.join(away, 'anime', 'Lib'), path.join(mounts, 'KINGSTON', 'Lib'))
    await p.tick()
    expect(info(svc).olderCopy).toMatchObject({
      newestAvailable: true,
      newestRoot: path.join(mounts, 'KINGSTON', 'Lib'),
      newestVolume: 'KINGSTON'
    })
    await ticks(p, 10)
    expect(info(svc).root).toBe(copy)
  })

  it('while the newer copy is unseen, a mount already offered is scanned again, so it is found there later', async () => {
    const { svc, p, mounts, away } = await onTheCopy()
    fs.mkdirSync(path.join(mounts, 'KINGSTON'))
    await p.tick()
    // Moved onto the mount offered a tick ago, one folder deep.
    fs.renameSync(path.join(away, 'anime', 'Lib'), path.join(mounts, 'KINGSTON', 'Lib'))
    await p.tick()
    expect(info(svc).olderCopy).toMatchObject({ newestAvailable: true, newestVolume: 'KINGSTON' })
  })

  it('a copy older than the newest one is not flagged as newer', async () => {
    const { svc, p, mounts, away } = await onTheCopy()
    setManifestGeneration(path.join(away, 'anime', 'Lib'), 7)
    fs.renameSync(away, path.join(mounts, 'STICK'))
    await ticks(p, 3)
    expect(info(svc).olderCopy?.newestAvailable).toBe(false)
  })

  it('T16: an unavailable library is never moved onto an older copy; the same stick under a new name still reopens', async () => {
    const mounts = path.join(tempRoot(), 'mounts')
    const stick = path.join(mounts, 'STICK', 'anime', 'Lib')
    fs.mkdirSync(path.dirname(stick), { recursive: true })
    fs.cpSync(copyFixtureLibrary(), stick, { recursive: true })
    setManifestGeneration(stick, 9)
    const store = new InMemoryStorage({
      shikimoriUser: null,
      downloadedAnime: {},
      attachedLibraries: {},
      sharedLibraryPromptDismissed: []
    })
    const parents = mountParents({ parents: [mounts] })
    const svc = createAttachedLibraryService({
      store,
      checkFfmpeg: async () => ({ available: true }),
      log: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      mountParents: parents
    })
    const [c] = await svc.discover(stick)
    if (!(await svc.attach(c.libraryId!, 'videos')).ok) throw new Error('attach')
    const target = { ...svc, identify: vi.fn(svc.identify) }
    const p = createAvailabilityPoller({
      target,
      candidates: createMountCandidates({
        parents: [mounts],
        classifyMounts: async () => new Map()
      }),
      mountParents: parents,
      onFound: vi.fn()
    })
    await p.tick()
    expect(info(svc).available).toBe(true)

    // Unplugged; older copies (generation 6) at step 2's depth 1 and at the probe's path.
    const away = path.join(tempRoot(), 'unplugged')
    fs.renameSync(path.join(mounts, 'STICK'), away)
    const shallow = path.join(mounts, 'OLD', 'Lib')
    const deep = path.join(mounts, 'OLD2', 'anime', 'Lib')
    for (const root of [shallow, deep]) {
      fs.mkdirSync(path.dirname(root), { recursive: true })
      fs.cpSync(path.join(away, 'anime', 'Lib'), root, { recursive: true })
      setManifestGeneration(root, 6)
    }
    await ticks(p, 10)
    expect(info(svc).root).toBe(stick)
    expect(info(svc).available).toBe(false)
    // Refused silently, and identified once each while their manifests are unchanged.
    const identified = (root: string): number =>
      target.identify.mock.calls.filter(([r]) => r === root).length
    expect(identified(shallow)).toBe(1)
    expect(identified(deep)).toBe(1)

    // The stick itself, under a new mount name, is not older: it reopens there.
    fs.renameSync(away, path.join(mounts, 'STICK2'))
    await p.tick()
    expect(info(svc).available).toBe(true)
    expect(info(svc).root).toBe(path.join(mounts, 'STICK2', 'anime', 'Lib'))
  })
})
