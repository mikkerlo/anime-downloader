import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  createSkipAnalysisService,
  type SkipAnalysisService,
  type SkipAnalysisServiceDeps,
  type SkipAnalysisFileCheckResult
} from '../../src/main/services/skip-analysis'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createFingerprintCache } from '../../src/main/services/skip-analysis/fingerprint-cache'
import { fingerprintCacheKey } from '../../src/main/skip-detector'
import { inProcessSkipMatcher } from '../helpers/in-process-skip-matcher'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import type { ShowSkipDetections, EpisodeSkipDetection } from '../../src/main/skip-detector'

function mkDetections(per: Record<string, unknown>, source?: 'local'): ShowSkipDetections {
  return {
    perEpisode: per,
    algorithm: source ? { source } : undefined
  } as unknown as ShowSkipDetections
}

describe('SkipAnalysisService', () => {
  let store: InMemoryStorage
  let broadcasts: { channel: string; args: unknown[] }[]
  let scanResult: SkipAnalysisFileCheckResult
  let incomplete: string[]
  let svc: SkipAnalysisService
  let dir: string
  let fingerprints: ReturnType<typeof createFingerprintCache>

  const row = { hashes: [1, 2], durationSec: 1, hashesPerSec: 2, cachedAt: 0 }
  const putRows = async (rows: Record<string, { fileSize: number; fileMtimeMs: number }>) => {
    for (const [key, r] of Object.entries(rows)) await fingerprints.set(key, { ...row, ...r })
  }
  const has = async (key: string) => (await fingerprints.get(key)) !== undefined

  beforeEach(() => {
    store = new InMemoryStorage({
      skipFingerprintCache: {},
      skipDetections: {},
      downloadedAnime: {}
    })
    broadcasts = []
    scanResult = {}
    incomplete = []
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-analysis-'))
    fingerprints = createFingerprintCache({ dir: path.join(dir, 'fp'), store })
    svc = createSkipAnalysisService({
      store,
      scanEpisodeFiles: async () => scanResult,
      isIncompleteFile: (p) => incomplete.includes(p),
      fingerprints,
      matcher: inProcessSkipMatcher,
      sanitizeFilename: (s) => s,
      broadcast: (channel, ...args) => broadcasts.push({ channel, args }),
      signatureUpdatedChannel: 'sig-updated',
      analyzeProgressChannel: 'analyze-progress',
      getFpcalcPath: () => '',
      getFfmpegPath: () => '',
      getFfprobePath: () => ''
    })
  })

  afterEach(async () => {
    await fingerprints.count()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  describe('normalizeDetections', () => {
    it('returns null untouched', () => {
      expect(svc.normalizeDetections(null)).toBeNull()
    })
    it('passes through when algorithm.source is already local', () => {
      const d = mkDetections({}, 'local')
      expect(svc.normalizeDetections(d)).toBe(d)
    })
    it('coerces legacy detections to a `local` algorithm block with defaults', () => {
      const out = svc.normalizeDetections(mkDetections({}))!
      expect(out.algorithm).toEqual({
        source: 'local',
        sampleRate: 11025,
        matchBitThreshold: 6,
        minRunSec: 18,
        windowSec: 6,
        refineBitThreshold: 4,
        refineSustainHashes: 5
      })
    })
  })

  describe('pruneCacheForEpisode', () => {
    it('drops only the episode’s rows', async () => {
      await putRows({
        '1:5:1000:1700000000000': { fileSize: 1, fileMtimeMs: 1 },
        '1:5:2000:1700000000000': { fileSize: 1, fileMtimeMs: 1 },
        '1:6:3000:1700000000000': { fileSize: 1, fileMtimeMs: 1 },
        '2:5:4000:1700000000000': { fileSize: 1, fileMtimeMs: 1 }
      })
      expect(await svc.pruneCacheForEpisode(1, '5')).toBe(2)
      expect(await has('1:5:1000:1700000000000')).toBe(false)
      expect(await has('1:6:3000:1700000000000')).toBe(true)
      expect(await has('2:5:4000:1700000000000')).toBe(true)
    })
    it('returns 0 and is a no-op for invalid input', async () => {
      expect(await svc.pruneCacheForEpisode(0, '5')).toBe(0)
      expect(await svc.pruneCacheForEpisode(1, '')).toBe(0)
    })
  })

  describe('pruneCacheForAnime', () => {
    it('drops everything keyed under the anime', async () => {
      await putRows({
        '1:5:1:1': { fileSize: 1, fileMtimeMs: 1 },
        '1:6:1:1': { fileSize: 1, fileMtimeMs: 1 },
        '2:5:1:1': { fileSize: 1, fileMtimeMs: 1 }
      })
      expect(await svc.pruneCacheForAnime(1)).toBe(2)
      expect(await svc.countFingerprints()).toBe(1)
      expect(await has('2:5:1:1')).toBe(true)
    })
  })

  describe('sweepFingerprintCache', () => {
    it('keeps rows whose file is on disk, and drops stale ones and forgotten shows', async () => {
      const file = path.join(dir, 'show - 01.mkv')
      fs.writeFileSync(file, 'video')
      const st = fs.statSync(file)
      store.set('downloadedAnime', { '1': { title: 'show' } })
      scanResult = { 'show - 01': [{ type: 'mkv', filePath: file }] }
      const live = fingerprintCacheKey(1, '1', st.size, st.mtimeMs)
      await putRows({
        [live]: { fileSize: st.size, fileMtimeMs: st.mtimeMs },
        '1:1:999:1': { fileSize: 999, fileMtimeMs: 1 },
        '2:1:5:1': { fileSize: 5, fileMtimeMs: 1 }
      })
      expect(await svc.sweepFingerprintCache()).toEqual({ kept: 1, dropped: 2 })
      expect(await has(live)).toBe(true)
    })
  })

  describe('dropDetectionsForAnime', () => {
    it('removes the row and broadcasts a clear event', () => {
      store.set('skipDetections', { '1': mkDetections({ '1': {} }, 'local') })
      expect(svc.dropDetectionsForAnime(1)).toBe(true)
      expect(store.get<Record<string, unknown>>('skipDetections')).toEqual({})
      expect(broadcasts).toEqual([
        { channel: 'sig-updated', args: [{ animeId: 1, perEpisode: {} }] }
      ])
    })
    it('returns false without broadcasting when nothing matched', () => {
      expect(svc.dropDetectionsForAnime(42)).toBe(false)
      expect(broadcasts).toEqual([])
    })
  })

  describe('dropDetectionsForEpisode', () => {
    it('removes one episode but keeps the show row when others remain', () => {
      store.set('skipDetections', {
        '1': mkDetections({ '1': { a: 1 }, '2': { a: 2 } }, 'local')
      })
      expect(svc.dropDetectionsForEpisode(1, '1')).toBe(true)
      const remaining = store.get<Record<string, ShowSkipDetections>>('skipDetections')!['1']
      expect(Object.keys(remaining.perEpisode)).toEqual(['2'])
      expect(broadcasts[0].args[0]).toMatchObject({ animeId: 1, perEpisode: { '2': { a: 2 } } })
    })
    it('removes the show row when the last episode is dropped', () => {
      store.set('skipDetections', { '1': mkDetections({ '1': { a: 1 } }, 'local') })
      expect(svc.dropDetectionsForEpisode(1, '1')).toBe(true)
      expect(store.get<Record<string, unknown>>('skipDetections')).toEqual({})
    })
    it('returns false without broadcasting when the episode is unknown', () => {
      expect(svc.dropDetectionsForEpisode(1, '9')).toBe(false)
      expect(broadcasts).toEqual([])
    })
  })

  describe('buildAutoSkipEpisodes', () => {
    it('prefers mkv over mp4, deduplicates by episodeInt, sorts numerically', async () => {
      scanResult = {
        'show - 10': [{ type: 'mp4', filePath: '/x/show - 10.mp4' }],
        'show - 02': [
          { type: 'mp4', filePath: '/x/show - 02.mp4' },
          { type: 'mkv', filePath: '/x/show - 02.mkv' }
        ],
        'show - 1': [{ type: 'mp4', filePath: '/x/show - 1.mp4' }]
      }
      const ep = await svc.buildAutoSkipEpisodes('show')
      expect(ep.map((e) => e.episodeInt)).toEqual(['1', '2', '10'])
      expect(ep[1].filePath).toBe('/x/show - 02.mkv') // mkv preferred
    })
    it('leaves out an episode whose file a merge found cut short (#815)', async () => {
      scanResult = {
        'show - 01': [{ type: 'mp4', filePath: '/x/show - 01.mp4' }],
        'show - 02': [{ type: 'mp4', filePath: '/x/show - 02.mp4' }]
      }
      incomplete = ['/x/show - 02.mp4']
      expect((await svc.buildAutoSkipEpisodes('show')).map((e) => e.episodeInt)).toEqual(['1'])
    })
    it('skips entries whose folder name does not match', async () => {
      scanResult = { 'other - 01': [{ type: 'mp4', filePath: '/x/other - 01.mp4' }] }
      expect(await svc.buildAutoSkipEpisodes('show')).toEqual([])
    })
  })

  it('a manual analysis that starts during the auto scan leaves the queued show queued', async () => {
    const files = ['1', '2'].map((n) => path.join(dir, `show - 0${n}.mkv`))
    for (const f of files) fs.writeFileSync(f, 'video')
    let scanned = (): void => {}
    const scan = new Promise<void>((r) => (scanned = r))
    let release = (): void => {}
    const gate = new Promise<void>((r) => (release = r))
    svc = createSkipAnalysisService({
      store,
      scanEpisodeFiles: async () => {
        await scan
        return Object.fromEntries(
          files.map((f) => [path.basename(f, '.mkv'), [{ type: 'mkv' as const, filePath: f }]])
        )
      },
      fingerprints: {
        ...fingerprints,
        get: async () => {
          await gate
          return { ...row, fileSize: 1, fileMtimeMs: 1 }
        }
      },
      matcher: inProcessSkipMatcher,
      sanitizeFilename: (s) => s,
      broadcast: () => {},
      signatureUpdatedChannel: 'sig-updated',
      analyzeProgressChannel: 'analyze-progress',
      getFpcalcPath: () => '/fake/fpcalc',
      getFfmpegPath: () => '',
      getFfprobePath: () => ''
    })
    svc.enqueueAutoSkipAnalysis(1, 'show')
    const manual = svc.runSkipAnalysis(
      2,
      files.map((filePath, i) => ({
        episodeInt: String(i + 1),
        episodeLabel: `${i + 1}`,
        filePath
      }))
    )
    scanned()
    await new Promise((r) => setTimeout(r, 0))
    expect(svc.getAutoSkipQueueStatus()).toEqual({ currentAnimeId: 2, queueLength: 1 })

    // And it runs once the manual one is done.
    release()
    await manual
    await vi.waitFor(() =>
      expect(Object.keys(store.get('skipDetections') as object)).toEqual(['1', '2'])
    )
  })

  // #222 leak backstop. The shared `beforeEach` builds the service with empty
  // binary paths, which makes `runStreamSkipDetection` reject before any
  // deadline can arm — so this nests its own service with non-empty paths and
  // an injected `detectStream` that only settles when its signal aborts.
  describe('runStreamSkipDetection deadline', () => {
    const DEADLINE_MS = 120_000

    function makeService(
      detectStream: (
        animeId: number,
        episodeInt: string,
        streamUrl: string,
        detections: ShowSkipDetections,
        opts: { signal?: AbortSignal }
      ) => Promise<EpisodeSkipDetection | null>
    ): SkipAnalysisService {
      return createSkipAnalysisService({
        store,
        scanEpisodeFiles: async () => scanResult,
        fingerprints,
        matcher: inProcessSkipMatcher,
        sanitizeFilename: (s) => s,
        broadcast: (channel, ...args) => broadcasts.push({ channel, args }),
        signatureUpdatedChannel: 'sig-updated',
        analyzeProgressChannel: 'analyze-progress',
        getFpcalcPath: () => '/fake/fpcalc',
        getFfmpegPath: () => '/fake/ffmpeg',
        getFfprobePath: () => '/fake/ffprobe',
        detectStream: detectStream as unknown as SkipAnalysisServiceDeps['detectStream']
      })
    }

    /** Resolves `null` the moment its signal aborts — how the real `detectStream` behaves. */
    function abortAware(seen: {
      signal?: AbortSignal
    }): (
      ...args: [number, string, string, ShowSkipDetections, { signal?: AbortSignal }]
    ) => Promise<EpisodeSkipDetection | null> {
      return (_a, _e, _u, _d, opts) => {
        seen.signal = opts.signal
        return new Promise<EpisodeSkipDetection | null>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve(null), { once: true })
        })
      }
    }

    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('aborts a run that outlives the deadline', async () => {
      // Muted because the deadline genuinely fires here; the spy doubles as the
      // assertion that it logged rather than aborting silently.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const seen: { signal?: AbortSignal } = {}
      const svc2 = makeService(abortAware(seen))
      const run = svc2.runStreamSkipDetection(
        1,
        42,
        '1',
        'https://cdn/x.mp4',
        mkDetections({}, 'local')
      )

      expect(seen.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1)
      expect(seen.signal?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(seen.signal?.aborted).toBe(true)
      await expect(run).resolves.toBeNull()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('stream detection deadline hit'))
      warn.mockRestore()
    })

    // `controller.abort()` is captured by reference, so a timer left armed past
    // a normal resolution would kill whichever run is live 120 s later.
    it('clears the deadline timer on normal resolution so it cannot abort a later run', async () => {
      const seen: { signal?: AbortSignal } = {}
      const svc2 = makeService((_a, _e, _u, _d, opts) => {
        seen.signal = opts.signal
        return Promise.resolve(null)
      })
      await svc2.runStreamSkipDetection(1, 42, '1', 'https://cdn/x.mp4', mkDetections({}, 'local'))
      // Let the `.finally` cleanup run before checking what is still armed.
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(DEADLINE_MS * 2)
      expect(seen.signal?.aborted).toBe(false)
    })
  })

  // #470. The shared `beforeEach` builds the service with `getFpcalcPath: () => ''`,
  // which is exactly the missing-binary condition both skip paths guard on, so
  // these need no nested service.
  describe('missing fpcalc binary', () => {
    // The literal is duplicated here deliberately: the production copy lives in
    // one `const` so the two call sites cannot drift, and this is the assertion
    // that would notice if someone inlined a different string at one of them.
    const EXPECTED =
      'fpcalc binary not available — it may still be downloading, or the install failed (see the app log)'

    async function messageFrom(p: Promise<unknown>): Promise<string> {
      try {
        await p
      } catch (err) {
        return (err as Error).message
      }
      throw new Error('expected rejection, got resolution')
    }

    it('rejects runSkipAnalysis with the shared message, ahead of the episode-count check', async () => {
      // `[]` would also fail "need at least 2 episodes"; the fpcalc guard runs
      // first, so this pins the order as well as the text.
      expect(await messageFrom(svc.runSkipAnalysis(42, []))).toBe(EXPECTED)
    })

    it('rejects runStreamSkipDetection with the shared message, ahead of the ffmpeg check', async () => {
      // `getFfmpegPath` is also '' here, so this only passes while the fpcalc
      // guard precedes the 'ffmpeg not available' one.
      expect(
        await messageFrom(
          svc.runStreamSkipDetection(1, 42, '1', 'https://cdn/x.mp4', mkDetections({}, 'local'))
        )
      ).toBe(EXPECTED)
    })

    it('uses one identical message at both call sites and no longer advises a restart', async () => {
      const fromAnalysis = await messageFrom(svc.runSkipAnalysis(42, []))
      const fromStream = await messageFrom(
        svc.runStreamSkipDetection(1, 42, '1', 'https://cdn/x.mp4', mkDetections({}, 'local'))
      )

      // The drift property the hoist exists to guarantee.
      expect(fromAnalysis).toBe(fromStream)
      // The behaviour change: a relaunch cannot help when the platform ships no
      // fpcalc asset, nor when the bootstrap download is merely still in flight.
      expect(fromAnalysis).not.toContain('restart')
    })
  })
})
