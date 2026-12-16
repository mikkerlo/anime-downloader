// The availability poller (#581). Electron has no mount event, and a drive's
// letter or path changes between plugs, so every 10 s and on window focus:
//
// 1. each attached library's last root is checked for its manifest: a `stat`,
//    and a re-read (the service's `reopenAt`) only when it changed or the
//    library was unavailable. Gone means unavailable, with `lastSeenAt` kept.
// 2. the mount candidates (`mount-candidates.ts`, network mounts dropped) are
//    scanned: a newly mounted one once, to offer the unknown libraries on it,
//    and every one while an attached library is unavailable. A newly mounted
//    `local` one gets `discoverLibrariesDeep` (#787), down to three folders
//    below it, once per mount: its roots are kept in `deepRoots`, so a scan
//    that ran past the budget isn't walked again. Every other scan is
//    `discoverLibraries`, at the root and one level below, plus the mount's
//    kept deep roots. An unavailable known `libraryId` found at a new path
//    moves there and becomes available. Matching is by `libraryId`, never by
//    path.
// 3. for each unavailable library at least two folders below its old mount
//    (`relativeToOldMount`), each candidate's job also checks that relative
//    path under the candidate: one `stat` of its manifest, then `identify`
//    (cached by signature), and `reopenAt` only when it holds that
//    `libraryId`. This re-finds a library exported into a subfolder after a
//    drive-letter or mount-name change (#620).
// 4. the newer replica of each available library whose root is an older copy
//    (#789): one `stat` of its last path, at any depth, plus step 3's probe and
//    step 2's finds for it. A find holding that `libraryId` at a `generation`
//    at least the newest's is flagged (`markNewer`); the root never moves.
//
// Steps 2 and 3 never move a library onto a find whose `generation` is below
// the newest one this PC has read (#789): the user opens an older copy through
// Open, after its confirm.
//
// The cost guard is async. Every filesystem call is `fs.promises`; each check
// races a 1 s budget, so a sleeping disk or a hung mount never blocks the main
// process. A call past its budget still holds one of libuv's four threadpool
// threads, so its path stays in `inFlight` and is skipped until the call
// settles, and no more than `MAX_OUTSTANDING` calls are ever pending. No sync
// fs here: `attached-library-poller.test.ts` reads this file to check.

import { promises as fsp } from 'fs'
import * as path from 'path'
import {
  discoverLibraries,
  discoverLibrariesDeep,
  type DeepScan
} from '../../lib/shared-library/discover'
import {
  CANDIDATE_BUDGET_MS,
  mountParents,
  pathFlavour,
  relativeToOldMount,
  withBudget,
  type MountCandidates
} from '../../lib/shared-library/mount-candidates'
import { LIBRARY_DIR, MANIFEST } from '../../lib/shared-library/read'

export const POLL_INTERVAL_MS = 10_000
export const MAX_OUTSTANDING = 2

export interface KnownLibrary {
  libraryId: string
  root: string
  available: boolean
}

/** An available library whose root is an older copy (#789), and where to look for the newer one. */
export interface NewerReplica {
  libraryId: string
  // Where the newer copy was last seen, else `newestReplica.root`.
  root: string
  // Seen there on the last check.
  available: boolean
}

/** What the poller needs from `AttachedLibraryService`. */
export interface PollerTarget {
  known(): KnownLibrary[]
  /** Re-reads `root` as `libraryId`'s; true when it holds it and is now its root. */
  reopenAt(libraryId: string, root: string): Promise<boolean>
  /** A no-op unless `root` is still the library's root. */
  markUnavailable(libraryId: string, root: string): void
  markSeen(libraryId: string): void
  /** The library at `root`, as the open flow lists it; null when there is none. */
  identify(root: string): Promise<SharedLibraryCandidate | null>
  isDismissed(libraryId: string): boolean
  /** Every available library whose root is an older copy (#789). */
  newerReplicas(): NewerReplica[]
  /** The newer replica is (or is no longer) at `root`; it only flags, never moves the root. */
  markNewer(libraryId: string, root: string, available: boolean): void
  /** The highest manifest `generation` this PC has read for the library; null without one. */
  newestGeneration(libraryId: string): number | null
}

export interface AvailabilityPollerDeps {
  target: PollerTarget
  candidates: MountCandidates
  /** `mountParents()` with the same overrides as `candidates`; the default is this OS's. */
  mountParents?: string[]
  onFound: (found: SharedLibraryFound) => void
  /** A change signature of `<root>/.anime-dl/manifest.json`, or null when it isn't there. */
  statManifest?: (root: string) => Promise<string | null>
  discover?: (dir: string) => Promise<string[]>
  /** A newly mounted local candidate's first scan; the default is `discoverLibrariesDeep`. */
  discoverDeep?: (dir: string) => Promise<DeepScan>
  budgetMs?: number
  intervalMs?: number
  log?: Pick<Console, 'warn'>
}

export interface AvailabilityPoller {
  start(): void
  stop(): void
  /** A tick now (window focus); coalesced with one already running. */
  poke(): void
  /** One tick; resolves when it is done. */
  tick(): Promise<void>
}

async function defaultStatManifest(root: string): Promise<string | null> {
  try {
    const st = await fsp.stat(path.join(root, LIBRARY_DIR, MANIFEST))
    return st.isFile() ? `${st.size}:${st.mtimeMs}:${st.ino}` : null
  } catch {
    return null
  }
}

/** `E:` for a drive letter, the folder name otherwise. */
export function volumeLabel(dir: string): string {
  if (/^[A-Za-z]:[\\/]?$/.test(dir)) return dir.slice(0, 2).toUpperCase()
  return path.basename(dir) || dir
}

interface Job {
  key: string
  run(late: () => boolean): Promise<void>
}

const TIMED_OUT = Symbol('timed-out')

export function createAvailabilityPoller(deps: AvailabilityPollerDeps): AvailabilityPoller {
  const { target } = deps
  const statManifest = deps.statManifest ?? defaultStatManifest
  const discover = deps.discover ?? discoverLibraries
  const discoverDeep = deps.discoverDeep ?? ((dir: string) => discoverLibrariesDeep(dir))
  const parents = deps.mountParents ?? mountParents()
  const budgetMs = deps.budgetMs ?? CANDIDATE_BUDGET_MS
  const intervalMs = deps.intervalMs ?? POLL_INTERVAL_MS
  const log = deps.log ?? console

  // A call per path that hasn't settled, abandoned or not.
  const inFlight = new Map<string, Promise<void>>()
  // The manifest signature each available library was last seen with.
  const seen = new Map<string, string>()
  // The manifest signature a known root last failed to match its library with.
  const refused = new Map<string, string>()
  // Mounts already offered, until they disappear: one toast per mount.
  const offered = new Set<string>()
  // Each mount's deep-scan roots, until it disappears: one deep scan per mount,
  // kept even when its job ran past the budget, so the retry doesn't walk again.
  const deepRoots = new Map<string, string[]>()
  // Each mount's deep scan in progress. Dropped when the mount disappears, so
  // a scan that outlives its drive keeps nothing for the next drive at that path.
  const scanning = new Map<string, object>()
  // Each library root found on a mount: its manifest signature and what it held.
  const identified = new Map<string, { sig: string; found: SharedLibraryCandidate | null }>()

  /** Runs `jobs` at most `MAX_OUTSTANDING` calls at a time, each within the budget. */
  function runPool(jobs: Job[]): Promise<void> {
    const queue = jobs.filter((j) => !inFlight.has(j.key))
    return new Promise<void>((resolve) => {
      let waiting = 0
      let done = false
      const pump = (): void => {
        if (done) return
        while (queue.length > 0 && inFlight.size < MAX_OUTSTANDING) {
          const job = queue.shift()!
          if (inFlight.has(job.key)) continue
          let late = false
          const work = job
            .run(() => late)
            .catch((err) => {
              log.warn(`[shared-library] availability check of ${job.key} failed`, err)
            })
          inFlight.set(job.key, work)
          void work.finally(() => {
            inFlight.delete(job.key)
            pump()
          })
          waiting++
          void withBudget<unknown>(() => work, budgetMs, TIMED_OUT).then((r) => {
            if (r === TIMED_OUT) late = true
            waiting--
            pump()
          })
        }
        if (waiting === 0) {
          done = true
          resolve()
        }
      }
      pump()
    })
  }

  function knownJob(k: KnownLibrary): Job {
    return {
      key: k.root,
      run: async (late) => {
        const sig = await statManifest(k.root)
        if (late()) return
        if (sig === null) {
          seen.delete(k.libraryId)
          if (k.available) target.markUnavailable(k.libraryId, k.root)
          return
        }
        if (k.available && (!seen.has(k.libraryId) || seen.get(k.libraryId) === sig)) {
          // Unchanged since the last read (or the startup read this tick follows).
          seen.set(k.libraryId, sig)
          target.markSeen(k.libraryId)
          return
        }
        // A manifest that didn't hold this library is read again only once it changes.
        if (!k.available && refused.get(k.libraryId) === sig) return
        if (await target.reopenAt(k.libraryId, k.root)) {
          seen.set(k.libraryId, sig)
          refused.delete(k.libraryId)
        } else {
          refused.set(k.libraryId, sig)
          if (k.available) target.markUnavailable(k.libraryId, k.root)
        }
      }
    }
  }

  async function identifyBySig(root: string, sig: string): Promise<SharedLibraryCandidate | null> {
    const cached = identified.get(root)
    if (cached && sig !== '' && cached.sig === sig) return cached.found
    const found = await target.identify(root)
    identified.set(root, { sig, found })
    return found
  }

  async function identifyAt(root: string): Promise<SharedLibraryCandidate | null> {
    return identifyBySig(root, (await statManifest(root)) ?? '')
  }

  /** A find below the newest copy this PC has read (#789): never moved onto on its own. */
  function isOlder(c: SharedLibraryCandidate): boolean {
    const newest = c.libraryId ? target.newestGeneration(c.libraryId) : null
    return newest !== null && c.generation !== null && c.generation < newest
  }

  /** `c` holds `libraryId` at a `generation` at least the newest one's. */
  const isNewer = (c: SharedLibraryCandidate | null, libraryId: string): boolean =>
    !!c && c.libraryId === libraryId && c.generation !== null && !isOlder(c)

  /** The newer replica's last path (#789): one `stat`, at any depth. Only flags. */
  function newerJob(n: NewerReplica): Job {
    return {
      key: n.root,
      run: async (late) => {
        const sig = await statManifest(n.root)
        if (late()) return
        if (sig === null) {
          target.markNewer(n.libraryId, n.root, false)
          return
        }
        const c = await identifyBySig(n.root, sig)
        if (late()) return
        target.markNewer(n.libraryId, n.root, isNewer(c, n.libraryId))
      }
    }
  }

  async function rootsOn(dir: string): Promise<string[]> {
    if (!offered.has(dir) && !deepRoots.has(dir) && deps.candidates.kindOf?.(dir) === 'local') {
      const token = {}
      scanning.set(dir, token)
      const scan = await discoverDeep(dir)
      // The mount went away mid-scan (the job is late anyway): nothing is kept.
      if (scanning.get(dir) !== token) return []
      scanning.delete(dir)
      deepRoots.set(dir, scan.roots)
      if (scan.stoppedBy) log.warn(`[shared-library] scan of ${dir} stopped at ${scan.stoppedBy}`)
      return scan.roots
    }
    const roots = [...(await discover(dir))]
    for (const r of deepRoots.get(dir) ?? []) if (!roots.includes(r)) roots.push(r)
    return roots
  }

  function candidateJob(dir: string): Job {
    return {
      key: dir,
      run: async (late) => {
        const found: SharedLibraryCandidate[] = []
        for (const root of await rootsOn(dir)) {
          if (late()) return
          const c = await identifyAt(root)
          if (c?.libraryId) found.push(c)
        }
        if (late()) return
        const known = new Map(target.known().map((k) => [k.libraryId, k]))
        // Older copies whose newer replica hasn't been seen (#789).
        const newer = new Map(
          target
            .newerReplicas()
            .filter((n) => !n.available)
            .map((n) => [n.libraryId, n])
        )
        const unknown: SharedLibraryCandidate[] = []
        for (const c of found) {
          const k = known.get(c.libraryId!)
          if (!k) {
            if (!target.isDismissed(c.libraryId!)) unknown.push(c)
          } else if (!k.available && k.root !== c.root) {
            // Never onto an older copy (#789): Open, with its confirm, picks one.
            if (isOlder(c)) continue
            await target.reopenAt(c.libraryId!, c.root)
          } else if (k.root !== c.root && newer.has(k.libraryId) && isNewer(c, k.libraryId)) {
            target.markNewer(k.libraryId, c.root, true)
          }
        }
        // The relative-path probe: an unavailable library's path below its old
        // mount, here, and an older copy's newer replica's (#789).
        for (const k of target.known()) {
          if (late()) return
          const n = k.available ? newer.get(k.libraryId) : undefined
          if (k.available && !n) continue
          const from = n ? n.root : k.root
          const below = relativeToOldMount(from, parents)
          if (!below) continue
          const probe = pathFlavour(from).join(dir, below.rel)
          if (probe === from || probe === k.root) continue
          const sig = await statManifest(probe)
          if (late()) return
          if (sig === null) continue
          const c = await identifyBySig(probe, sig)
          if (late()) return
          if (c?.libraryId !== k.libraryId) continue
          if (n) {
            if (isNewer(c, k.libraryId)) target.markNewer(k.libraryId, probe, true)
            continue
          }
          if (isOlder(c)) continue
          const now = target.known().find((x) => x.libraryId === k.libraryId)
          if (!now || now.available) continue
          await target.reopenAt(k.libraryId, probe)
        }
        if (late()) return
        if (offered.has(dir)) return
        offered.add(dir)
        if (unknown.length > 0) {
          deps.onFound({ volume: volumeLabel(dir), dir, candidates: unknown })
        }
      }
    }
  }

  async function tickOnce(): Promise<void> {
    const known = target.known()
    const ids = new Set(known.map((k) => k.libraryId))
    for (const map of [seen, refused]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id)
    await runPool(known.map(knownJob))
    const newer = target.newerReplicas()
    await runPool(newer.map(newerJob))

    let mounts: string[] = []
    try {
      mounts = await deps.candidates()
    } catch (err) {
      log.warn('[shared-library] could not list mount candidates', err)
    }
    const present = new Set(mounts)
    for (const dir of offered) if (!present.has(dir)) offered.delete(dir)
    for (const dir of deepRoots.keys()) if (!present.has(dir)) deepRoots.delete(dir)
    for (const dir of scanning.keys()) if (!present.has(dir)) scanning.delete(dir)
    const under = (root: string, dir: string): boolean =>
      root === dir || root.startsWith(/[\\/]$/.test(dir) ? dir : dir + path.sep)
    // A newer replica's root is kept wherever it is, so its manifest is identified once.
    const watched = new Set(newer.map((n) => n.root))
    for (const root of identified.keys()) {
      if (!watched.has(root) && !mounts.some((d) => under(root, d))) identified.delete(root)
    }
    const searching =
      target.known().some((k) => !k.available) || target.newerReplicas().some((n) => !n.available)
    await runPool(mounts.filter((d) => searching || !offered.has(d)).map(candidateJob))
  }

  let running: Promise<void> | null = null
  let again = false

  function tick(): Promise<void> {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        do {
          again = false
          await tickOnce()
        } while (again)
      } catch (err) {
        log.warn('[shared-library] availability tick failed', err)
      } finally {
        running = null
      }
    })()
    return running
  }

  let timer: ReturnType<typeof setInterval> | null = null

  return {
    start() {
      if (timer) return
      timer = setInterval(() => void tick(), intervalMs)
      void tick()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
    poke() {
      if (timer) void tick()
    },
    tick
  }
}
