// #652: a spawn errno Node doesn't route through the callback is thrown from
// `execFile` / `spawn` synchronously. On an Apple Silicon Mac without Rosetta 2
// the x86_64 ffmpeg, ffprobe and fpcalc fail that way with errno -86
// (EBADARCH), and the throw used to land inside promise bodies that only ever
// resolve: `verifyBinary` rejected, the binaries step aborted before fpcalc,
// the integrity step's ffprobe probe threw, and `ffmpeg:check` rejected, so the
// Shared Library warning said ffmpeg "isn't installed".
//
// No Mac here, so the throw is injected: `child_process` is the real module
// except for the paths a test arms, whose `execFile` / `spawn` throw the error
// Node builds for that errno, synchronously, before any child exists.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { verifyBinary, checkFfmpegAt, type BinaryCheck } from '../../src/main/ffmpeg-binaries'
import { probeDuration } from '../../src/main/lib/probe-duration'
import { FfmpegCommand, probeMedia } from '../../src/main/lib/ffmpeg-command'
import { NEEDS_ROSETTA } from '../../src/main/lib/spawn-failure'
import {
  createBinariesStep,
  type BinariesStepDeps
} from '../../src/main/services/prepare-offline/steps/binaries'
import { createLocalIntegrityStep } from '../../src/main/services/prepare-offline/steps/local-integrity'
import type { PrepareStepContext } from '../../src/main/services/prepare-offline'
import { createStreamingService } from '../../src/main/streaming'

type Errno = 'EBADARCH' | 'ETXTBSY'

const armed = vi.hoisted(() => ({
  paths: new Map<string, Errno>(),
  /** A path armed only for a call whose first argument is this one. */
  onlyArg: new Map<string, string>(),
  calls: [] as string[]
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  // What Node throws (`errnoException(err, 'spawn')`): -86 has no name in
  // libuv, so its code is the "Unknown system error" text mikkerlo's log shows.
  const thrown = (errno: Errno): Error =>
    errno === 'EBADARCH'
      ? Object.assign(new Error('spawn Unknown system error -86'), {
          errno: -86,
          code: 'Unknown system error -86',
          syscall: 'spawn'
        })
      : Object.assign(new Error('spawn ETXTBSY'), {
          errno: -26,
          code: 'ETXTBSY',
          syscall: 'spawn'
        })
  const guard = (file: string, args: unknown): void => {
    const errno = armed.paths.get(file)
    if (!errno) return
    const only = armed.onlyArg.get(file)
    if (only && (!Array.isArray(args) || args[0] !== only)) return
    armed.calls.push(file)
    throw thrown(errno)
  }
  return {
    ...actual,
    execFile: (file: string, ...rest: unknown[]) => {
      guard(file, rest[0])
      return (actual.execFile as (...a: unknown[]) => unknown)(file, ...rest)
    },
    spawn: (file: string, ...rest: unknown[]) => {
      guard(file, rest[0])
      return (actual.spawn as (...a: unknown[]) => unknown)(file, ...rest)
    }
  }
})

const realPlatform = process.platform
function onPlatform(p: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: p, configurable: true })
}

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-throw-'))
  armed.paths.clear()
  armed.onlyArg.clear()
  armed.calls.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  onPlatform(realPlatform)
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** A file at `name` whose spawn throws `errno`. */
function armedBinary(name: string, errno: Errno): string {
  const p = path.join(dir, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, 'not run', { mode: 0o755 })
  armed.paths.set(p, errno)
  return p
}

describe('verifyBinary with a synchronous spawn throw (#652)', () => {
  it('errno -86 on macOS resolves, not rejects, with the Rosetta reason', async () => {
    onPlatform('darwin')
    const bin = armedBinary('ffmpeg', 'EBADARCH')
    await expect(verifyBinary(bin)).resolves.toEqual({
      ok: false,
      error: NEEDS_ROSETTA,
      needsRosetta: true
    })
    expect(armed.calls).toEqual([bin])
  })

  it('errno -86 off macOS resolves with the message: the Rosetta mapping is darwin-only', async () => {
    onPlatform('linux')
    const bin = armedBinary('ffmpeg', 'EBADARCH')
    await expect(verifyBinary(bin)).resolves.toEqual({
      ok: false,
      error: 'spawn Unknown system error -86'
    })
  })

  it('any other errno resolves ok: false with the message, on macOS too', async () => {
    onPlatform('darwin')
    const bin = armedBinary('ffmpeg', 'ETXTBSY')
    await expect(verifyBinary(bin)).resolves.toEqual({ ok: false, error: 'spawn ETXTBSY' })
  })
})

describe('checkFfmpegAt (ffmpeg:check) with a synchronous spawn throw (#652)', () => {
  it('errno -86 on macOS: unavailable, carrying needsRosetta, and never rejects', async () => {
    onPlatform('darwin')
    const bin = armedBinary('ffmpeg', 'EBADARCH')
    await expect(checkFfmpegAt(bin)).resolves.toEqual({
      available: false,
      needsRosetta: true,
      version: '',
      path: bin,
      encoders: []
    })
  })

  it('any other errno: unavailable, without needsRosetta', async () => {
    onPlatform('darwin')
    const bin = armedBinary('ffmpeg', 'ETXTBSY')
    await expect(checkFfmpegAt(bin)).resolves.toEqual({
      available: false,
      version: '',
      path: bin,
      encoders: []
    })
  })

  it.skipIf(process.platform === 'win32')(
    'a throw on the -encoders call after -version passed: available, with no encoders',
    async () => {
      const bin = path.join(dir, 'ffmpeg')
      fs.writeFileSync(bin, '#!/bin/sh\necho "ffmpeg version 6.1 Copyright"\n', { mode: 0o755 })
      armed.paths.set(bin, 'ETXTBSY')
      armed.onlyArg.set(bin, '-encoders')
      await expect(checkFfmpegAt(bin)).resolves.toEqual({
        available: true,
        version: '6.1',
        path: bin,
        encoders: []
      })
      expect(armed.calls).toEqual([bin])
    }
  )
})

describe('probeDuration with a synchronous spawn throw (#652)', () => {
  it('errno -86 on macOS resolves with the Rosetta reason', async () => {
    onPlatform('darwin')
    const bin = armedBinary('ffprobe', 'EBADARCH')
    await expect(probeDuration(bin, '/x.mp4')).resolves.toEqual({
      error: NEEDS_ROSETTA,
      needsRosetta: true
    })
  })

  it('any other errno resolves with the message', async () => {
    onPlatform('darwin')
    const bin = armedBinary('ffprobe', 'ETXTBSY')
    await expect(probeDuration(bin, '/x.mp4')).resolves.toEqual({ error: 'spawn ETXTBSY' })
  })
})

function ctxFor(): PrepareStepContext {
  return { signal: new AbortController().signal, isOffline: () => false, progress: () => {} }
}

/** The binaries step on real files and the real `verifyBinary`; downloads are stubs. */
function binariesRig(errno: Errno | Record<'ffmpeg' | 'ffprobe' | 'fpcalc', Errno>) {
  const paths = {
    ffmpeg: path.join(dir, 'ffmpeg', 'ffmpeg'),
    ffprobe: path.join(dir, 'ffmpeg', 'ffprobe'),
    fpcalc: path.join(dir, 'fpcalc', 'fpcalc')
  }
  // A download installs the same build again, which throws the same way.
  const install = (...names: (keyof typeof paths)[]): void => {
    for (const n of names) {
      armedBinary(path.relative(dir, paths[n]), typeof errno === 'string' ? errno : errno[n])
    }
  }
  install('ffmpeg', 'ffprobe', 'fpcalc')
  const deps: BinariesStepDeps = {
    ensureFfmpeg: vi.fn(async () => {
      if (!fs.existsSync(paths.ffmpeg) || !fs.existsSync(paths.ffprobe))
        install('ffmpeg', 'ffprobe')
      return paths.ffmpeg
    }),
    ensureFpcalc: vi.fn(async () => {
      if (!fs.existsSync(paths.fpcalc)) install('fpcalc')
      return paths.fpcalc
    }),
    paths: () => paths,
    exists: (p) => fs.existsSync(p),
    verify: vi.fn((p: string): Promise<BinaryCheck> => verifyBinary(p)),
    remove: vi.fn(async (p: string) => fs.rmSync(p)),
    clearFfmpegPaths: vi.fn(),
    refreshFfmpegStatus: vi.fn(async () => {}),
    ffmpegUser: () => null,
    isPlayerOpen: () => false,
    isSkipAnalysisRunning: () => false
  }
  return { deps, paths }
}

describe('the binaries step with a synchronous spawn throw (#652)', () => {
  it('errno -86 on macOS: each binary needs Rosetta 2, nothing is deleted or downloaded, and fpcalc is still checked', async () => {
    onPlatform('darwin')
    const r = binariesRig('EBADARCH')
    const out = await createBinariesStep(r.deps).run(ctxFor())
    expect(out).toEqual({
      status: 'failed',
      details: [
        { text: `ffmpeg: ${NEEDS_ROSETTA}`, status: 'failed' },
        { text: `ffprobe: ${NEEDS_ROSETTA}`, status: 'failed' },
        { text: `fpcalc: ${NEEDS_ROSETTA}`, status: 'failed' }
      ]
    })
    expect(armed.calls).toEqual([r.paths.ffmpeg, r.paths.ffprobe, r.paths.fpcalc])
    expect(r.deps.remove).not.toHaveBeenCalled()
    expect(r.deps.clearFfmpegPaths).not.toHaveBeenCalled()
    expect(r.deps.ensureFfmpeg).toHaveBeenCalledTimes(1)
    expect(r.deps.ensureFpcalc).toHaveBeenCalledTimes(1)
    expect(r.deps.refreshFfmpegStatus).toHaveBeenCalledTimes(1)
  })

  it('any other errno: the step resolves and repairs as before, deleting and downloading once more', async () => {
    onPlatform('darwin')
    const r = binariesRig('ETXTBSY')
    const out = await createBinariesStep(r.deps).run(ctxFor())
    expect(out).toEqual({
      status: 'failed',
      details: ['ffmpeg', 'ffprobe', 'fpcalc'].map((n) => ({
        text: `${n} failed its check after a fresh download: spawn ETXTBSY`,
        status: 'failed'
      }))
    })
    expect(vi.mocked(r.deps.remove).mock.calls.map(([p]) => p)).toEqual([
      r.paths.ffmpeg,
      r.paths.ffprobe,
      r.paths.fpcalc
    ])
    expect(r.deps.clearFfmpegPaths).toHaveBeenCalledTimes(1)
    expect(r.deps.ensureFfmpeg).toHaveBeenCalledTimes(2)
    expect(r.deps.ensureFpcalc).toHaveBeenCalledTimes(2)
  })

  it('a group with one of each: only the other binary is repaired, and the Rosetta one has one line', async () => {
    onPlatform('darwin')
    const r = binariesRig({ ffmpeg: 'EBADARCH', ffprobe: 'ETXTBSY', fpcalc: 'EBADARCH' })
    const out = await createBinariesStep(r.deps).run(ctxFor())
    expect(out.details).toEqual([
      { text: `ffmpeg: ${NEEDS_ROSETTA}`, status: 'failed' },
      { text: 'ffprobe failed its check after a fresh download: spawn ETXTBSY', status: 'failed' },
      { text: `fpcalc: ${NEEDS_ROSETTA}`, status: 'failed' }
    ])
    expect(vi.mocked(r.deps.remove).mock.calls.map(([p]) => p)).toEqual([r.paths.ffprobe])
    expect(r.deps.ensureFfmpeg).toHaveBeenCalledTimes(2)
    expect(r.deps.ensureFpcalc).toHaveBeenCalledTimes(1)
  })
})

describe('the integrity step with a synchronous ffprobe throw (#652)', () => {
  function integrityRig(errno: Errno) {
    const hot = path.join(dir, 'hot')
    fs.mkdirSync(path.join(hot, 'Show'), { recursive: true })
    fs.writeFileSync(path.join(hot, 'Show', 'Show - 01 [A].mp4'), 'video')
    fs.writeFileSync(path.join(hot, 'Show', 'Show - 02 [A].mp4'), 'video')
    const ffprobe = armedBinary('ffprobe', errno)
    const record = { id: 10, title: 'Show', titles: { romaji: 'Show' } } as AnimeSearchResult
    return createLocalIntegrityStep({
      downloadedEpisodes: () => ({
        '10:1': { author: 'A', translationId: 1 },
        '10:2': { author: 'A', translationId: 1 }
      }),
      downloadedAnime: () => ({ '10': record }),
      animeRecords: () => [record],
      playerRecord: () => record,
      subscriptionName: () => null,
      displayName: (a) => a.title,
      sanitizeFilename: (n) => n,
      roots: () => [hot],
      missingRoots: () => [],
      probeDuration: (f, signal) => probeDuration(ffprobe, f, signal),
      isActivePart: () => false
    })
  }

  it('errno -86 on macOS: the step resolves with one Rosetta line, and no episode is blamed', async () => {
    onPlatform('darwin')
    const out = await integrityRig('EBADARCH').run(ctxFor())
    expect(out).toEqual({
      status: 'warning',
      details: [
        { text: '2 of 2 episodes ok', status: 'ok' },
        {
          text: `ffprobe ${NEEDS_ROSETTA}, so durations weren't checked`,
          status: 'warning'
        }
      ]
    })
  })

  it("any other errno: the step resolves, and each episode reports ffprobe's message", async () => {
    onPlatform('darwin')
    const out = await integrityRig('ETXTBSY').run(ctxFor())
    expect(out.status).toBe('warning')
    expect(out.details.map((d) => d.text)).toEqual([
      '0 of 2 episodes ok',
      "Show episode 1: ffprobe can't read it (spawn ETXTBSY)",
      "Show episode 2: ffprobe can't read it (spawn ETXTBSY)"
    ])
  })
})

describe('the copy-seek timestamp probes with a synchronous spawn throw (#652)', () => {
  it('readFirstProbeLine and probeFileHead resolve, so the offset falls back to the request', async () => {
    onPlatform('darwin')
    const ffmpeg = armedBinary('ffmpeg', 'EBADARCH')
    const ffprobe = armedBinary('ffprobe', 'EBADARCH')
    const svc = createStreamingService({
      tmpDir: dir,
      getFfmpegPath: () => ffmpeg,
      getFfprobePath: () => ffprobe,
      channels: { streamChunk: 'sc', streamEnd: 'se', streamError: 'sx', streamProgress: 'sp' }
    })
    await expect(svc.probeCopyTimestampOffset('/x.mkv', 12, 'h264')).resolves.toBe(12)
    // Both readFirstProbeLine runs (ffmpeg throws first) and both probeFileHead runs.
    expect(armed.calls.filter((p) => p === ffmpeg)).toHaveLength(3)
    expect(armed.calls.filter((p) => p === ffprobe)).toHaveLength(2)
  })
})

describe('FfmpegCommand and probeMedia with a synchronous spawn throw', () => {
  it('run() returns, then reports one error and no start; probeMedia rejects', async () => {
    onPlatform('darwin')
    const ffmpeg = armedBinary('ffmpeg', 'EBADARCH')
    const ffprobe = armedBinary('ffprobe', 'EBADARCH')
    const events: string[] = []
    const err = await new Promise<Error>((resolve) => {
      new FfmpegCommand('/x.mp4', ffmpeg)
        .output('/x.mkv')
        .on('start', () => events.push('start'))
        .on('error', (e) => {
          events.push('error')
          resolve(e)
        })
        .run()
      events.push('returned')
    })
    expect(events).toEqual(['returned', 'error'])
    expect(err.message).toBe('spawn Unknown system error -86')
    await expect(probeMedia(ffprobe, '/x.mkv')).rejects.toThrow('spawn Unknown system error -86')
  })
})
