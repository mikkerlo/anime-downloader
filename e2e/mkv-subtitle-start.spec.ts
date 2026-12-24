import { test, expect, type Page } from '@playwright/test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { buildTickFixture, hasRealFfmpeg } from './helpers/tick-fixture'

/**
 * An `.mkv` with embedded subtitles never starts without them. Extracting the
 * track reads the whole file, so playback used to run bare for the first
 * seconds. The first open now waits behind a spinner; later opens use the cache.
 *
 * The tick fixture has a subtitle on screen from 0 to the end. ffmpeg is
 * wrapped so that the extraction takes EXTRACT_S, as on a big file.
 *
 * Tagged like mkv-seek-sub-sync.spec.ts: it needs the pinned real ffmpeg.
 */
const EXTRACT_S = 3

interface Start {
  /** ms from the open to the first `playing`. */
  playingMs: number | null
  /** The playhead when the first subtitle was on screen. */
  subtitleAtS: number | null
  sawSpinner: boolean
}

async function openAndMeasure(page: Page, filePath: string): Promise<Start> {
  await page.waitForFunction(() => typeof (window as any).__openTestPlayer === 'function')
  return page.evaluate(async (file) => {
    const start: { playingMs: number | null; subtitleAtS: number | null; sawSpinner: boolean } = {
      playingMs: null,
      subtitleAtS: null,
      sawSpinner: false
    }
    const openedAt = performance.now()
    document.addEventListener(
      'playing',
      () => (start.playingMs ??= Math.round(performance.now() - openedAt)),
      { capture: true, once: true }
    )
    ;(window as any).__openTestPlayer({
      filePath: file,
      streamUrl: '',
      subtitleContent: '',
      animeName: 'Tick fixture',
      episodeLabel: '1',
      availableStreams: [],
      translationId: 0,
      translations: [],
      downloadedTrIds: [],
      allEpisodes: [],
      episodeIndex: 0,
      animeId: 0,
      malId: 0
    })
    const painted = (): boolean => {
      const canvas = document.querySelector<HTMLCanvasElement>('.libassjs-canvas')
      if (!canvas || !canvas.width || !canvas.height) return false
      const small = document.createElement('canvas')
      small.width = 64
      small.height = 36
      const ctx = small.getContext('2d', { willReadFrequently: true })!
      ctx.drawImage(canvas, 0, 0, 64, 36)
      return ctx.getImageData(0, 0, 64, 36).data.some((v) => v > 0)
    }
    while (start.subtitleAtS === null && performance.now() - openedAt < 20_000) {
      if (document.querySelector('[data-testid="subtitle-wait"]')) start.sawSpinner = true
      if (painted()) start.subtitleAtS = document.querySelector('video')!.currentTime
      await new Promise((r) => requestAnimationFrame(r))
    }
    return start
  }, filePath)
}

test('an .mkv starts together with its embedded subtitles @mkv-sync', async () => {
  test.skip(process.platform !== 'linux', 'the tick fixture is built with ffmpeg on PATH')
  const ready = hasRealFfmpeg()
  test.skip(!ready && !process.env.CI, 'ffmpeg with libx264 not found on PATH')
  expect(ready, 'CI must put ffmpeg on PATH').toBe(true)
  test.setTimeout(120_000)

  const { mkv } = buildTickFixture()
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'anime-dl-slow-ffmpeg-'))
  const real = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(
    path.join(bin, 'ffmpeg'),
    `#!/bin/sh\ncase "$*" in *"0:s:0"*) sleep ${EXTRACT_S} ;; esac\nexec "${real}" "$@"\n`,
    { mode: 0o755 }
  )
  const PATH = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${PATH}`
  let profile
  try {
    profile = makeProfile({ prefix: 'anime-dl-substart-' })
  } finally {
    process.env.PATH = PATH
  }
  try {
    const launched = await launchApp(profile)
    try {
      await assertUserData(launched.app, profile)
      const page = await launched.app.firstWindow()
      const first = await openAndMeasure(page, mkv)
      console.log(`[sub-start] first open ${JSON.stringify(first)}`)
      await page.reload()
      await page.waitForLoadState('domcontentloaded')
      const second = await openAndMeasure(page, mkv)
      console.log(`[sub-start] second open ${JSON.stringify(second)}`)

      expect(first.sawSpinner).toBe(true)
      expect(first.playingMs).toBeGreaterThan(EXTRACT_S * 1000 - 200)
      expect(first.subtitleAtS).not.toBeNull()
      expect(first.subtitleAtS!).toBeLessThan(0.5)

      expect(second.sawSpinner).toBe(false)
      expect(second.playingMs).toBeLessThan(EXTRACT_S * 1000)
      expect(second.subtitleAtS).not.toBeNull()
      expect(second.subtitleAtS!).toBeLessThan(0.5)
      assertNoDownloads(launched)
    } finally {
      await launched.app.close()
    }
  } finally {
    profile.cleanup()
    fs.rmSync(bin, { recursive: true, force: true })
  }
})
