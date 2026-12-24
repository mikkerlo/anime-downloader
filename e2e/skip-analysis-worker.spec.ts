import { test, expect } from '@playwright/test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'

/**
 * The OP/ED comparison that follows every merge must not run on the main
 * process: every IPC call, and with it the whole window, waited for it. On
 * real episodes that was 9 s for 12 and 22 s for 18.
 *
 * The fingerprints are seeded through the old `skipFingerprintCache` config
 * key, so this also covers moving them out of the config, and the worker as
 * electron-vite builds it.
 */
const EPISODES = 6 // 15 pairs, about 2 s of comparison
const HASHES = 11_400 // a 24-minute episode
const HASHES_PER_SEC = 8

// Deterministic noise with one 90 s stretch shared by every episode as its OP.
function fingerprint(episode: number): number[] {
  let x = 0x9e3779b9 ^ (episode * 7919)
  let shared = 12345
  const next = (s: number): number => {
    s ^= s << 13
    s ^= s >>> 17
    return s ^ (s << 5)
  }
  const opStart = 800 + episode * 40
  return Array.from({ length: HASHES }, (_, i) => {
    x = next(x)
    if (i < opStart || i >= opStart + 90 * HASHES_PER_SEC) return x >>> 0
    shared = next(shared)
    return shared >>> 0
  })
}

test('the app answers while OP/ED detection compares episodes', async () => {
  test.skip(process.platform === 'win32', 'profile seeding is POSIX-only')
  test.setTimeout(90_000)
  const cache: Record<string, unknown> = {}
  const profile = makeProfile({ prefix: 'anime-dl-skip-worker-' })
  try {
    const episodes = Array.from({ length: EPISODES }, (_, i) => {
      const episodeInt = String(i + 1)
      const filePath = path.join(profile.root, `show - 0${episodeInt}.mkv`)
      fs.writeFileSync(filePath, `episode ${episodeInt}`)
      const { size, mtimeMs } = fs.statSync(filePath)
      cache[`1:${episodeInt}:${size}:${Math.floor(mtimeMs)}`] = {
        hashes: fingerprint(i),
        durationSec: HASHES / HASHES_PER_SEC,
        hashesPerSec: HASHES_PER_SEC,
        fileSize: size,
        fileMtimeMs: mtimeMs,
        cachedAt: 1
      }
      return { episodeInt, episodeLabel: `Episode ${episodeInt}`, filePath }
    })
    const configFile = path.join(profile.userData, 'config.json')
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
    fs.writeFileSync(configFile, JSON.stringify({ ...config, skipFingerprintCache: cache }))

    const launched = await launchApp(profile)
    try {
      await assertUserData(launched.app, profile)
      const page = await launched.app.firstWindow()
      await page.waitForTimeout(2000) // the boot burst has its own slow calls
      const run = await page.evaluate(async (inputs) => {
        const api = (
          window as unknown as {
            api: {
              getSetting: (key: string) => Promise<unknown>
              skipDetectorAnalyzeShow: (
                animeId: number,
                episodes: unknown[]
              ) => Promise<{ perEpisode: Record<string, { op: { startSec: number } | null }> }>
            }
          }
        ).api
        const startedAt = performance.now()
        let done = false
        const analysis = api.skipDetectorAnalyzeShow(1, inputs).finally(() => (done = true))
        let slowestCallMs = 0
        while (!done) {
          const t = performance.now()
          await api.getSetting('playerVolume')
          slowestCallMs = Math.max(slowestCallMs, performance.now() - t)
          await new Promise((r) => setTimeout(r, 5))
        }
        const { perEpisode } = await analysis
        return {
          totalMs: performance.now() - startedAt,
          slowestCallMs,
          opStarts: Object.values(perEpisode).map((e) => e.op?.startSec ?? null)
        }
      }, episodes)
      console.log(`[skip-worker] ${JSON.stringify(run)}`)
      test.info().annotations.push({ type: 'run', description: JSON.stringify(run) })

      // Long enough that running it on main could not pass the next check.
      expect(run.totalMs).toBeGreaterThan(600)
      expect(run.slowestCallMs).toBeLessThan(250)
      // The comparison still finds each episode's own OP start.
      run.opStarts.forEach((start, i) => expect(start).toBeCloseTo((800 + i * 40) / 8, 0))

      expect(fs.readdirSync(path.join(profile.userData, 'skip-fingerprints'))).toEqual(['1.json'])
      assertNoDownloads(launched)
    } finally {
      await launched.app.close()
    }
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'))
    expect(saved.skipFingerprintCache).toEqual({})
    expect(Object.keys(saved.skipDetections)).toEqual(['1'])
  } finally {
    profile.cleanup()
  }
})
