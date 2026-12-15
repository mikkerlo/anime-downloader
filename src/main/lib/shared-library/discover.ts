// Finding Shared Libraries on a drive (#573): `dir` itself, then each folder
// one level below it. One drive can hold several libraries.
//
// `discoverLibrariesDeep` (#787) is the availability poller's first scan of a
// newly mounted local drive: the same depth 0 and 1, then breadth first down
// to `MAX_DEPTH` folders below `dir`, sequential and capped, so a library kept
// in a subfolder (`/Volumes/X/anime/<name>`, `E:\Media\Anime\<name>`) is found.

import { promises as fsp } from 'fs'
import * as path from 'path'
import { LIBRARY_DIR, MANIFEST, MANIFEST_PREV } from './read'

export const MAX_DEPTH = 3
export const MAX_ENTRIES_PER_DIR = 256
export const MAX_DEEP_DIRS = 200
export const DEEP_SCAN_DEADLINE_MS = 600

export interface DeepScanLimits {
  /** How many folders below `dir` a library root can be. */
  maxDepth: number
  /** The entries, files included, read from one listing below depth 1. */
  maxEntriesPerDir: number
  /** The folders listed or checked below depth 1, per scan. */
  maxDeepDirs: number
  /** From the scan's start; checked before every call below depth 1. */
  deadlineMs: number
}

export const DEEP_SCAN_LIMITS: DeepScanLimits = {
  maxDepth: MAX_DEPTH,
  maxEntriesPerDir: MAX_ENTRIES_PER_DIR,
  maxDeepDirs: MAX_DEEP_DIRS,
  deadlineMs: DEEP_SCAN_DEADLINE_MS
}

export type DeepScanStop = 'entries' | 'dirs' | 'deadline'

export interface DeepScan {
  roots: string[]
  /** What cut the scan short: a listing at the entries cap, or the dirs cap or deadline that ended it. */
  stoppedBy: DeepScanStop | null
}

export interface DirEntry {
  name: string
  isDirectory(): boolean
}

export interface DirHandle {
  read(): Promise<DirEntry | null>
  close(): Promise<void>
}

/** The filesystem calls and the clock the scans use; injectable for tests. */
export interface DeepScanFs {
  stat(p: string): Promise<{ isFile(): boolean }>
  readdir(p: string): Promise<DirEntry[]>
  opendir(p: string): Promise<DirHandle>
  now(): number
}

export const deepScanFs: DeepScanFs = {
  stat: (p) => fsp.stat(p),
  readdir: (p) => fsp.readdir(p, { withFileTypes: true }),
  opendir: (p) => fsp.opendir(p),
  now: () => Date.now()
}

const SKIPPED = new Set([
  'system volume information',
  'recycler',
  'lost+found',
  'node_modules',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'recovery',
  'perflogs'
])

/** A hidden or system folder the deep scan never lists or checks; case-insensitive. */
export function isSkippedFolder(name: string): boolean {
  return name.startsWith('.') || name.startsWith('$') || SKIPPED.has(name.toLowerCase())
}

class Stop extends Error {
  constructor(readonly reason: DeepScanStop) {
    super(reason)
  }
}

async function holdsLibrary(root: string, stat: DeepScanFs['stat']): Promise<boolean> {
  for (const name of [MANIFEST, MANIFEST_PREV]) {
    try {
      if ((await stat(path.join(root, LIBRARY_DIR, name))).isFile()) return true
    } catch (err) {
      if (err instanceof Stop) throw err
      // Not here.
    }
  }
  return false
}

/** Depth 0 and 1: `dir`, then every folder directly inside it, sorted. */
async function shallow(
  dir: string,
  fs: DeepScanFs
): Promise<{ roots: string[]; children: string[] }> {
  const roots: string[] = []
  if (await holdsLibrary(dir, fs.stat)) roots.push(dir)
  let entries: DirEntry[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return { roots, children: [] }
  }
  const children = entries
    .filter((e) => e.isDirectory() && e.name !== LIBRARY_DIR)
    .map((e) => path.join(dir, e.name))
    .sort()
  for (const child of children) {
    if (await holdsLibrary(child, fs.stat)) roots.push(child)
  }
  return { roots, children }
}

/** The roots under `dir` (itself included) holding `.anime-dl/manifest.json`, or its `.prev` alone. */
export async function discoverLibraries(dir: string): Promise<string[]> {
  return (await shallow(dir, deepScanFs)).roots
}

/**
 * `discoverLibraries`, then breadth first down to `limits.maxDepth` folders
 * below `dir`. Depth 0 and 1 always run to completion. Below them, one call at
 * a time: every listing goes through `opendir` and stops at
 * `maxEntriesPerDir`, each listing and each library check counts toward
 * `maxDeepDirs`, and no call starts once `deadlineMs` has passed. Never
 * descends into a library root (its folders are titles), into a skipped
 * folder (`isSkippedFolder`), or through a symlink or junction.
 */
export async function discoverLibrariesDeep(
  dir: string,
  limits: DeepScanLimits = DEEP_SCAN_LIMITS,
  fs: DeepScanFs = deepScanFs
): Promise<DeepScan> {
  const start = fs.now()
  const { roots, children } = await shallow(dir, fs)
  if (roots.includes(dir)) return { roots, stoppedBy: null }

  let truncated = false
  let deepDirs = 0
  const gate = (): void => {
    if (fs.now() - start >= limits.deadlineMs) throw new Stop('deadline')
  }
  const nextDir = (): void => {
    gate()
    if (deepDirs >= limits.maxDeepDirs) throw new Stop('dirs')
    deepDirs++
  }
  const gatedStat: DeepScanFs['stat'] = (p) => {
    gate()
    return fs.stat(p)
  }
  /** The folder names among the first `maxEntriesPerDir` entries of `p`, sorted. */
  const list = async (p: string): Promise<string[]> => {
    nextDir()
    let handle: DirHandle
    try {
      handle = await fs.opendir(p)
    } catch {
      return []
    }
    const names: string[] = []
    try {
      for (let n = 0; ; n++) {
        if (n >= limits.maxEntriesPerDir) {
          truncated = true
          break
        }
        gate()
        const e = await handle.read()
        if (!e) break
        if (e.isDirectory()) names.push(e.name)
      }
    } catch (err) {
      if (err instanceof Stop) throw err
      // An unreadable rest: what was read so far.
    } finally {
      try {
        await handle.close()
      } catch {
        // Already closed.
      }
    }
    return names.sort()
  }

  // Folders to list, each `depth` below `dir`, in breadth-first order.
  const queue = children
    .filter((c) => limits.maxDepth > 1 && !roots.includes(c) && !isSkippedFolder(path.basename(c)))
    .map((p) => ({ p, depth: 1 }))
  try {
    while (queue.length > 0) {
      const { p, depth } = queue.shift()!
      for (const name of await list(p)) {
        if (name === LIBRARY_DIR || isSkippedFolder(name)) continue
        const child = path.join(p, name)
        nextDir()
        if (await holdsLibrary(child, gatedStat)) roots.push(child)
        else if (depth + 1 < limits.maxDepth) queue.push({ p: child, depth: depth + 1 })
      }
    }
  } catch (err) {
    if (err instanceof Stop) return { roots, stoppedBy: err.reason }
    throw err
  }
  return { roots, stoppedBy: truncated ? 'entries' : null }
}
