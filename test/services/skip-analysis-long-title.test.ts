import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFingerprintCache } from '../../src/main/services/skip-analysis/fingerprint-cache'
import { inProcessSkipMatcher } from '../helpers/in-process-skip-matcher'
import * as fs from 'fs'
import * as os from 'os'
import { join } from 'path'
import { legacySanitizeFilename, sanitizeFilename } from '../../src/shared/filename'
import { createSkipAnalysisService } from '../../src/main/services/skip-analysis'
import { createEpisodeFileScanner } from '../../src/main/lib/episode-file-scan'
import { InMemoryStorage } from '../helpers/in-memory-storage'

// Titles long enough to be cut by `sanitizeFilename`.
const LONG = 'M'.repeat(210)
const LONG_TAIL = `${'M'.repeat(210)} - 2`

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(join(os.tmpdir(), 'skip-long-title-'))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function build(title: string, sanitize: (n: string) => string) {
  const files: Record<string, { size: number; mtimeMs: number }> = {}
  const dir = join(root, sanitize(title))
  fs.mkdirSync(dir, { recursive: true })
  for (const ep of ['01', '02']) {
    const fp = join(dir, `${sanitize(`${title} - ${ep}`)} [Crunchy].mkv`)
    fs.writeFileSync(fp, `episode ${ep}`)
    const st = fs.statSync(fp)
    files[String(Number(ep))] = { size: st.size, mtimeMs: st.mtimeMs }
  }
  const cache: Record<string, { hashes: number[]; fileSize: number; fileMtimeMs: number }> = {}
  for (const [ep, f] of Object.entries(files)) {
    cache[`1:${ep}:1000:1700000000000`] = {
      hashes: [1],
      fileSize: f.size,
      fileMtimeMs: f.mtimeMs
    }
  }
  const store = new InMemoryStorage({
    skipFingerprintCache: cache,
    skipDetections: {},
    downloadedAnime: { '1': { title } }
  })
  const scanner = createEpisodeFileScanner({
    getDirsToScan: () => [root],
    sanitizeFilename,
    onEpisodesChanged: () => {}
  })
  return createSkipAnalysisService({
    store,
    scanEpisodeFiles: scanner.scanEpisodeFilesAsync,
    fingerprints: createFingerprintCache({ dir: join(root, '.fp'), store }),
    matcher: inProcessSkipMatcher,
    sanitizeFilename,
    broadcast: () => {},
    signatureUpdatedChannel: 's',
    analyzeProgressChannel: 'a',
    getFpcalcPath: () => '',
    getFfmpegPath: () => '',
    getFfprobePath: () => ''
  })
}

describe('skip analysis on a title long enough to be cut', () => {
  it('finds episodes written by 7.11.0 under the uncut name', async () => {
    expect(sanitizeFilename(LONG)).not.toBe(legacySanitizeFilename(LONG))
    const svc = build(LONG, legacySanitizeFilename)
    expect((await svc.buildAutoSkipEpisodes(LONG)).map((e) => e.episodeInt)).toEqual(['1', '2'])
    expect(await svc.sweepFingerprintCache()).toEqual({ kept: 2, dropped: 0 })
  })

  it('finds episodes under the current name when the cut title itself ends in " - <digits>"', async () => {
    const svc = build(LONG_TAIL, sanitizeFilename)
    expect((await svc.buildAutoSkipEpisodes(LONG_TAIL)).map((e) => e.episodeInt)).toEqual([
      '1',
      '2'
    ])
    expect(await svc.sweepFingerprintCache()).toEqual({ kept: 2, dropped: 0 })
  })

  it('still finds a short title’s episodes', async () => {
    const svc = build('Show', sanitizeFilename)
    expect((await svc.buildAutoSkipEpisodes('Show')).map((e) => e.episodeInt)).toEqual(['1', '2'])
  })
})
