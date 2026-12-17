import { test, expect, type Page } from '@playwright/test'
import { spawnSync } from 'child_process'
import { join } from 'path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { FFMPEG, FFPROBE, hasRealFfmpeg } from './helpers/tick-fixture'

/**
 * The player's arrow keys still seek ±5 s after the seek bar or volume slider
 * has been clicked (#803). A click focuses the `<input type="range">`; the
 * keyboard handler used to skip every INPUT target, so Chromium ran the
 * slider's own arrow step instead: 0.1 s on the seek bar, committed through
 * `onSeekEnd`, and a 1 % volume nudge on the volume slider. Each case reads
 * the playhead at keydown (capture phase, before the player's listener) and
 * asserts the settled position, never the first `seeking` event: with the
 * player's `preventDefault()` dropped both writes run, and the native step
 * lands last.
 *
 * One fixture per playback path: the MP4 plays over `anime-video://`, the MKV
 * remux of the same file over MSE.
 */

const DURATION_S = 60
const TOL = 0.1
const NO_NETWORK = {
  ANIME_DL_SMOTRET_API_BASE: 'http://127.0.0.1:9/api',
  ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9'
}

function ffmpeg(args: string[]): void {
  const run = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf-8'
  })
  if (run.status !== 0) throw new Error(`fixture build failed (exit ${run.status}): ${run.stderr}`)
}

function buildFixtures(dir: string): { mp4: string; mkv: string } {
  const mp4 = join(dir, 'seek-keys.mp4')
  const mkv = join(dir, 'seek-keys.mkv')
  ffmpeg([
    ...['-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${DURATION_S}`],
    ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${DURATION_S}`],
    ...['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'],
    ...['-g', '240', '-keyint_min', '240', '-sc_threshold', '0'],
    ...['-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', mp4]
  ])
  ffmpeg(['-i', mp4, '-c', 'copy', mkv])
  return { mp4, mkv }
}

interface Press {
  key: string
  pre: number
  settled: number
  seekingEvents: number
  active: string
}

/** Records `currentTime` at keydown, before the player's `document` listener runs. */
function installProbe(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as { __seekKeys: { pre: number; seeking: number } }
    w.__seekKeys = { pre: NaN, seeking: 0 }
    const v = document.querySelector('video') as HTMLVideoElement
    window.addEventListener(
      'keydown',
      () => {
        w.__seekKeys.pre = v.currentTime
        w.__seekKeys.seeking = 0
      },
      { capture: true }
    )
    v.addEventListener('seeking', () => w.__seekKeys.seeking++)
  })
}

async function settle(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const v = document.querySelector('video') as HTMLVideoElement
      return !v.seeking && v.readyState >= 2
    },
    null,
    { timeout: 15_000 }
  )
}

/** `.seek-input`, `.volume-slider` or `BODY`. */
function activeElement(page: Page): Promise<string> {
  return page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null
    if (!a) return ''
    return a.tagName === 'INPUT' ? `.${a.className}` : a.tagName
  })
}

async function press(page: Page, key: string, settleMs = 400): Promise<Press> {
  const active = await activeElement(page)
  await page.keyboard.press(key)
  await page.waitForTimeout(settleMs)
  await settle(page)
  const r = await page.evaluate(() => {
    const w = window as unknown as { __seekKeys: { pre: number; seeking: number } }
    return {
      pre: w.__seekKeys.pre,
      seekingEvents: w.__seekKeys.seeking,
      settled: (document.querySelector('video') as HTMLVideoElement).currentTime
    }
  })
  const p = { key, active, ...r }
  test.info().annotations.push({ type: 'press', description: JSON.stringify(p) })
  return p
}

// Soft, so a red run reports every case, not just the first; each case is
// measured from its own `pre`.
function expectSeek(p: Press, delta: number): void {
  const msg = `${p.key} from ${p.active}: ${JSON.stringify(p)}`
  expect.soft(p.settled, msg).toBeGreaterThan(p.pre + delta - TOL)
  expect.soft(p.settled, msg).toBeLessThan(p.pre + delta + TOL)
}

async function showControls(page: Page): Promise<void> {
  await page.mouse.move(300, 300)
  await page.mouse.move(310, 310)
  await expect(page.locator('.controls-bar')).toBeVisible()
}

async function clickRange(page: Page, selector: string, fraction: number): Promise<void> {
  await showControls(page)
  const box = await page.locator(selector).boundingBox()
  if (!box) throw new Error(`${selector} has no box`)
  await page.mouse.click(box.x + box.width * fraction, box.y + box.height / 2)
}

function videoState(page: Page): Promise<{ volume: number; muted: boolean; slider: string }> {
  return page.evaluate(() => {
    const v = document.querySelector('video') as HTMLVideoElement
    const s = document.querySelector('.volume-slider') as HTMLInputElement
    return { volume: v.volume, muted: v.muted, slider: s.value }
  })
}

async function withPlayer(file: 'mp4' | 'mkv', run: (page: Page) => Promise<void>): Promise<void> {
  test.skip(process.platform !== 'linux', `the fixture is built with ${FFMPEG} on PATH`)
  const ffmpegReady = hasRealFfmpeg()
  // CI installs ffmpeg on PATH before the e2e step; a missing binary there must fail.
  test.skip(!ffmpegReady && !process.env.CI, `${FFMPEG} with libx264 not found on PATH`)
  expect(ffmpegReady, `CI must put ${FFMPEG} (with libx264) and ${FFPROBE} on PATH`).toBe(true)
  test.setTimeout(90_000)

  const profile = makeProfile({
    prefix: 'anime-dl-seek-keys-',
    config: { prefetchNextEpisode: 'off' }
  })
  try {
    const fixtures = buildFixtures(profile.root)
    const launched = await launchApp(profile, { env: NO_NETWORK })
    const { app } = launched
    try {
      await assertUserData(app, profile)
      const page = await app.firstWindow()
      await page.waitForFunction(() => typeof (window as any).__openTestPlayer === 'function')
      await page.evaluate((filePath) => {
        ;(window as any).__openTestPlayer({
          filePath,
          streamUrl: '',
          subtitleContent: '',
          animeName: 'Seek keys fixture',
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
      }, fixtures[file])
      await page.waitForFunction(
        () => {
          const v = document.querySelector('video')
          return !!v && v.readyState >= 2
        },
        null,
        { timeout: 30_000 }
      )
      expect(
        await page.evaluate(() => document.querySelector('video')!.currentSrc),
        `${file} must play over ${file === 'mp4' ? 'anime-video://' : 'MSE'}`
      ).toMatch(file === 'mp4' ? /^anime-video:/ : /^blob:/)
      await installProbe(page)
      await page.evaluate(() => {
        const v = document.querySelector('video') as HTMLVideoElement
        v.currentTime = 20
        void v.play()
      })
      await settle(page)
      await page.waitForFunction(() => !document.querySelector('video')!.paused)
      await run(page)
      assertNoDownloads(launched)
    } finally {
      await app.close()
    }
  } finally {
    profile.cleanup()
  }
}

for (const file of ['mp4', 'mkv'] as const) {
  test(`paused: arrows seek ±5 s from a focused seek bar or volume slider (${file}, #803)`, async () => {
    await withPlayer(file, async (page) => {
      // Paused pins the controls on (onPause clears the hide timer), so the
      // slider keeps focus and `pre` is exact.
      await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).pause())
      await clickRange(page, '.seek-input', 0.5)
      await page.waitForTimeout(300)
      await settle(page)
      // Without focus on the slider this would pass on main for the wrong reason.
      expect(await activeElement(page)).toBe('.seek-input')

      const left = await press(page, 'ArrowLeft')
      expect(left.active).toBe('.seek-input')
      expectSeek(left, -5)

      const right = await press(page, 'ArrowRight')
      expect(right.active).toBe('.seek-input')
      expectSeek(right, 5)

      // The click itself sets the volume to where it landed and clears muted,
      // so the baseline is read after it.
      await clickRange(page, '.volume-slider', 0.3)
      await page.waitForTimeout(200)
      expect(await activeElement(page)).toBe('.volume-slider')
      const volumeBefore = await videoState(page)
      const fromVolume = await press(page, 'ArrowLeft')
      expect(fromVolume.active).toBe('.volume-slider')
      expectSeek(fromVolume, -5)
      expect.soft(await videoState(page), 'volume after ArrowLeft').toEqual(volumeBefore)

      // Control: focus on <body> without clicking the video (a click there
      // toggles playback). Proves the harness measures a 5 s seek at all.
      await page.evaluate(() => (document.activeElement as HTMLElement).blur())
      expect(await activeElement(page)).toBe('BODY')
      expect(await page.evaluate(() => document.querySelector('video')!.paused)).toBe(true)
      const fromBody = await press(page, 'ArrowLeft')
      expect(fromBody.active).toBe('BODY')
      expectSeek(fromBody, -5)
    })
  })

  test(`playing: ArrowLeft seeks −5 s right after a seek-bar click (${file}, #803)`, async () => {
    await withPlayer(file, async (page) => {
      await clickRange(page, '.seek-input', 0.5)
      await settle(page)
      expect(await activeElement(page)).toBe('.seek-input')
      // Within the 3 s auto-hide, while the slider still has focus.
      const p = await press(page, 'ArrowLeft')
      expect(p.active).toBe('.seek-input')
      expect(await page.evaluate(() => document.querySelector('video')!.paused)).toBe(false)
      const delta = p.settled - p.pre
      expect(delta, JSON.stringify(p)).toBeGreaterThanOrEqual(-5.5)
      expect(delta, JSON.stringify(p)).toBeLessThanOrEqual(-4.0)
    })
  })
}
