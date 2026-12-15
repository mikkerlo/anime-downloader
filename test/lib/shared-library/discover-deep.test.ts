// The poller's bounded deep scan (#787): depth 0 and 1 as `discoverLibraries`,
// then breadth first to `MAX_DEPTH`, sequential, capped by entries per listing,
// folders per scan and a deadline, and never into a library or a skipped folder.
import * as fs from 'fs'
import * as path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEEP_SCAN_LIMITS,
  MAX_DEPTH,
  deepScanFs,
  discoverLibraries,
  discoverLibrariesDeep,
  isSkippedFolder,
  type DeepScanFs,
  type DirEntry
} from '../../../src/main/lib/shared-library/discover'
import { cleanup, tempRoot } from '../../helpers/shared-library'

afterEach(cleanup)

function lib(dir: string, name = 'manifest.json'): void {
  fs.mkdirSync(path.join(dir, '.anime-dl'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.anime-dl', name), '{}')
}

/**
 * An in-memory drive under `/d`: `dirs` and `libs` are paths relative to it,
 * listed in insertion order (a filesystem's, not sorted); `files` adds plain
 * files to a folder. Every call is recorded with the clock at its start, the
 * clock advances `tickMs` per call, and each call stays pending for a turn so
 * overlapping calls show in `maxPending`.
 */
function fakeDrive(opts: { libs?: string[]; dirs?: string[]; tickMs?: number } = {}) {
  const D = '/d'
  const kids = new Map<string, Map<string, boolean>>([[D, new Map()]])
  const manifests = new Set<string>()
  const addDir = (abs: string): void => {
    if (kids.has(abs)) return
    addDir(path.dirname(abs))
    kids.get(path.dirname(abs))!.set(path.basename(abs), true)
    kids.set(abs, new Map())
  }
  const addFile = (abs: string): void => {
    addDir(path.dirname(abs))
    kids.get(path.dirname(abs))!.set(path.basename(abs), false)
  }
  const addLib = (rel: string): void => {
    const m = path.join(D, rel, '.anime-dl', 'manifest.json')
    addFile(m)
    manifests.add(m)
  }
  for (const d of opts.dirs ?? []) addDir(path.join(D, d))
  for (const l of opts.libs ?? []) addLib(l)
  let t = 0
  let pending = 0
  const rec = {
    maxPending: 0,
    calls: [] as { op: string; p: string; at: number }[],
    pulled: new Map<string, number>(),
    closed: new Map<string, number>(),
    failReadAt: new Map<string, number>()
  }
  const call = async <T>(op: string, p: string, fn: () => T): Promise<T> => {
    rec.calls.push({ op, p, at: t })
    t += opts.tickMs ?? 0
    pending++
    rec.maxPending = Math.max(rec.maxPending, pending)
    await null
    pending--
    return fn()
  }
  const entries = (p: string): DirEntry[] => {
    const m = kids.get(p)
    if (!m) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
    return [...m].map(([name, isDir]) => ({ name, isDirectory: () => isDir }))
  }
  const io: DeepScanFs = {
    stat: (p) =>
      call('stat', p, () => {
        if (!manifests.has(p)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
        return { isFile: () => true }
      }),
    readdir: (p) => call('readdir', p, () => entries(p)),
    opendir: (p) =>
      call('opendir', p, () => {
        const list = entries(p)
        let i = 0
        return {
          read: () =>
            call('read', p, () => {
              if (rec.failReadAt.get(p) === i) throw new Error('EIO')
              const e = list[i++] ?? null
              if (e) rec.pulled.set(p, (rec.pulled.get(p) ?? 0) + 1)
              return e
            }),
          close: () => call('close', p, () => void rec.closed.set(p, (rec.closed.get(p) ?? 0) + 1))
        }
      }),
    now: () => t
  }
  return { D, io, rec, addDir, addFile, addLib, at: (rel: string) => path.join(D, rel) }
}

describe('isSkippedFolder', () => {
  it.each([
    ['.Spotlight-V100', true],
    ['.Trashes', true],
    ['.Trash-1000', true],
    ['.anime-dl', true],
    ['$RECYCLE.BIN', true],
    ['$Recycle.Bin', true],
    ['System Volume Information', true],
    ['system volume information', true],
    ['RECYCLER', true],
    ['lost+found', true],
    ['node_modules', true],
    ['WINDOWS', true],
    ['Program Files', true],
    ['program files (x86)', true],
    ['ProgramData', true],
    ['Recovery', true],
    ['PerfLogs', true],
    ['Anime', false],
    ['Media', false],
    ['Windows Backup', false]
  ] as const)('%s → %s', (name, skipped) => {
    expect(isSkippedFolder(name)).toBe(skipped)
  })
})

describe('depth, on a real tree', () => {
  it('finds libraries at depth 1, 2 and 3 in breadth-first, sorted order; not depth 4, not inside a library', async () => {
    const drive = tempRoot()
    const at = (rel: string): string => path.join(drive, ...rel.split('/'))
    lib(at('L1'))
    lib(at('a/L2'))
    lib(at('a/b/L3'))
    lib(at('a/b/c/L4'))
    lib(at('b/L2b'))
    lib(at('b/Torn'), 'manifest.prev.json')
    // Inside a library, within the depth: a depth-1 one's title folder, a depth-2 one itself.
    lib(at('L1/Title/Nested'))
    lib(at('a/L2/Nested'))
    fs.mkdirSync(at('Empty'))

    expect(MAX_DEPTH).toBe(3)
    expect(await discoverLibrariesDeep(drive)).toEqual({
      roots: [at('L1'), at('a/L2'), at('b/L2b'), at('b/Torn'), at('a/b/L3')],
      stoppedBy: null
    })
    // discoverLibraries on the same tree: depth 0 and 1 only.
    expect(await discoverLibraries(drive)).toEqual([at('L1')])
  })

  it('a drive that is itself a library: depth 0 and 1 as today, nothing below', async () => {
    const drive = tempRoot()
    lib(drive)
    lib(path.join(drive, 'Sub'))
    lib(path.join(drive, 'Title', 'Nested'))
    const shallow = await discoverLibraries(drive)
    expect(shallow).toEqual([drive, path.join(drive, 'Sub')])
    expect(await discoverLibrariesDeep(drive)).toEqual({ roots: shallow, stoppedBy: null })
  })

  it('symlinks are not followed, so a loop ends and a linked library is not found', async () => {
    const drive = tempRoot()
    const outside = tempRoot()
    lib(path.join(outside, 'X', 'L'))
    fs.mkdirSync(path.join(drive, 'a'))
    fs.symlinkSync(drive, path.join(drive, 'a', 'loop'), 'dir')
    fs.symlinkSync(path.join(outside, 'X'), path.join(drive, 'a', 'link'), 'dir')
    lib(path.join(drive, 'a', 'Real'))
    expect(await discoverLibrariesDeep(drive)).toEqual({
      roots: [path.join(drive, 'a', 'Real')],
      stoppedBy: null
    })
  })

  it('a missing dir finds nothing', async () => {
    expect(await discoverLibrariesDeep(path.join(tempRoot(), 'nope'))).toEqual({
      roots: [],
      stoppedBy: null
    })
  })
})

describe('hidden and system folders, on a real tree', () => {
  it('are never listed or checked below depth 1, whatever their case; a depth-1 .hidden library is still found', async () => {
    const drive = tempRoot()
    const at = (rel: string): string => path.join(drive, ...rel.split('/'))
    for (const rel of [
      '.Spotlight-V100/x',
      '.Trashes/501',
      '$RECYCLE.BIN/S-1-5-21',
      '$Recycle.Bin/S-1-5-22',
      'System Volume Information/x',
      'node_modules/pkg',
      'lost+found/x',
      'PROGRAM FILES/x',
      'WINDOWS/x',
      'Media/node_modules/pkg',
      'Media/.git'
    ]) {
      lib(at(rel))
    }
    lib(at('.hidden'))
    lib(at('Media/Anime'))
    const io = { ...deepScanFs, opendir: vi.fn(deepScanFs.opendir), stat: vi.fn(deepScanFs.stat) }

    expect(await discoverLibrariesDeep(drive, DEEP_SCAN_LIMITS, io)).toEqual({
      roots: [at('.hidden'), at('Media/Anime')],
      stoppedBy: null
    })
    expect(io.opendir.mock.calls.map(([p]) => path.relative(drive, p))).toEqual(['Media'])
    const statted = io.stat.mock.calls.map(([p]) => path.relative(drive, p))
    expect(statted.filter((p) => p.startsWith(path.join('Media', '.git')))).toEqual([])
    expect(statted.filter((p) => p.startsWith(path.join('Media', 'node_modules')))).toEqual([])
  })
})

describe('the caps and the deadline, on an injected fs and clock', () => {
  it('a depth-1 folder with 10,000 entries: at most maxEntriesPerDir pulled, the folders among them descended, closed', async () => {
    const d = fakeDrive({ libs: ['wide/lib-a'] })
    for (let i = 0; i < 10_000; i++) d.addFile(d.at(`wide/f${String(i).padStart(5, '0')}`))
    // A library listed after the 10,000 files, past the cap.
    d.addLib('wide/lib-z')

    const scan = await discoverLibrariesDeep(d.D, DEEP_SCAN_LIMITS, d.io)
    expect(scan).toEqual({ roots: [d.at('wide/lib-a')], stoppedBy: 'entries' })
    expect(d.rec.pulled.get(d.at('wide'))).toBe(DEEP_SCAN_LIMITS.maxEntriesPerDir)
    expect(d.rec.calls.filter((c) => c.op === 'read' && c.p === d.at('wide'))).toHaveLength(
      DEEP_SCAN_LIMITS.maxEntriesPerDir
    )
    expect(d.rec.calls.some((c) => c.p.startsWith(d.at('wide/lib-z')))).toBe(false)
    // Stopped by the cap, not by the end of the listing: still closed.
    expect(d.rec.closed.get(d.at('wide'))).toBe(1)
  })

  it('a listing whose read throws partway is closed, keeps what it read, and the scan goes on', async () => {
    const d = fakeDrive({ libs: ['a/L', 'b/M', 'a/N'] })
    d.rec.failReadAt.set(d.at('a'), 1)
    const scan = await discoverLibrariesDeep(d.D, DEEP_SCAN_LIMITS, d.io)
    expect(scan).toEqual({ roots: [d.at('a/L'), d.at('b/M')], stoppedBy: null })
    expect(d.rec.closed.get(d.at('a'))).toBe(1)
    expect(d.rec.closed.get(d.at('b'))).toBe(1)
  })

  it('1,000 depth-2 folders: at most maxDeepDirs folders listed or checked below depth 1', async () => {
    const libs = ['A/x0000', 'J/x0099']
    const dirs: string[] = []
    for (const top of 'ABCDEFGHIJ') {
      for (let i = 0; i < 100; i++) dirs.push(`${top}/x${String(i).padStart(4, '0')}`)
    }
    const d = fakeDrive({ libs, dirs })
    const scan = await discoverLibrariesDeep(d.D, DEEP_SCAN_LIMITS, d.io)
    expect(scan).toEqual({ roots: [d.at('A/x0000')], stoppedBy: 'dirs' })

    const depth = (p: string): number => path.relative(d.D, p).split(path.sep).length
    const listed = d.rec.calls.filter((c) => c.op === 'opendir').map((c) => c.p)
    const checked = new Set(
      d.rec.calls
        .filter((c) => c.op === 'stat')
        .map((c) => path.dirname(path.dirname(c.p)))
        .filter((root) => root !== d.D && depth(root) >= 2)
    )
    expect(listed.length + checked.size).toBe(DEEP_SCAN_LIMITS.maxDeepDirs)
  })

  it('a clock 50 ms per call: no call starts after the deadline, the finds before it are kept', async () => {
    const d = fakeDrive({ libs: ['A/lib', 'B/lib'], tickMs: 50 })
    const scan = await discoverLibrariesDeep(d.D, DEEP_SCAN_LIMITS, d.io)
    expect(scan).toEqual({ roots: [d.at('A/lib')], stoppedBy: 'deadline' })
    const opened = d.rec.calls.filter((c) => c.op !== 'close')
    expect(Math.max(...opened.map((c) => c.at))).toBeLessThan(DEEP_SCAN_LIMITS.deadlineMs)
    expect(d.rec.calls.some((c) => c.p.startsWith(d.at('B')) && c.op === 'opendir')).toBe(false)
  })

  it('depth 0 and 1 run to completion past the deadline; nothing below them starts', async () => {
    const tops = Array.from({ length: 20 }, (_, i) => `t${String(i).padStart(2, '0')}`)
    const d = fakeDrive({ libs: ['t19', 't00/deep'], dirs: tops, tickMs: 50 })
    const scan = await discoverLibrariesDeep(d.D, DEEP_SCAN_LIMITS, d.io)
    expect(scan).toEqual({ roots: [d.at('t19')], stoppedBy: 'deadline' })
    expect(d.rec.calls.filter((c) => c.op === 'opendir')).toEqual([])
  })

  it('one call at a time: never more than one pending', async () => {
    const dirs: string[] = []
    for (const top of ['a', 'b', 'c']) {
      for (let i = 0; i < 8; i++) dirs.push(`${top}/s${i}/t${i}`)
    }
    const d = fakeDrive({ libs: ['a/L', 'b/s1/L', 'c/s2/L'], dirs })
    const scan = await discoverLibrariesDeep(d.D, DEEP_SCAN_LIMITS, d.io)
    expect(scan.roots).toEqual([d.at('a/L'), d.at('b/s1/L'), d.at('c/s2/L')])
    expect(d.rec.calls.length).toBeGreaterThan(50)
    expect(d.rec.maxPending).toBe(1)
  })
})
