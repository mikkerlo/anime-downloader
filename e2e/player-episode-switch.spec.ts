import { test, expect, type Page } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { FFMPEG } from './helpers/tick-fixture'

/**
 * The two source changes inside one open player, on downloaded MP4s (#823): a
 * translation switch at 2:00 goes on from 2:00, and Next while playing starts
 * the new episode at 0, playing. Then `watchProgress` holds one row for each
 * episode, with that episode's own position and translation. Closing the paused
 * player more than 60 s after Next marks the previous episode watched.
 *
 * Pinned on the built-in player first, because another engine has to reproduce
 * exactly this flow. No network, muted profile.
 */

const NO_NETWORK = {
  ANIME_DL_SMOTRET_API_BASE: 'http://127.0.0.1:9/api',
  ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9'
}
const CLIP_SECONDS = 200
const SWITCH_AT = 120
const SHOW = { animeId: 7301, malId: 9301, name: 'Switch Show' }
const TRANSLATIONS = [
  { id: 91, label: 'Studio', type: 'subRu', height: 720 },
  { id: 92, label: 'Other', type: 'subRu', height: 720 }
]

function makeClip(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const r = spawnSync(
    FFMPEG,
    [
      ...['-hide_banner', '-loglevel', 'error', '-y'],
      ...['-f', 'lavfi', '-i', `testsrc2=size=64x48:rate=5:duration=${CLIP_SECONDS}`],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '5', '-pix_fmt', 'yuv420p'],
      ...['-movflags', '+faststart', file]
    ],
    { encoding: 'utf-8' }
  )
  if (r.status !== 0) throw new Error(`ffmpeg failed to build ${file}: ${r.stderr}`)
}

interface Sample {
  type: string
  t: number
  src: string
}

/** Records the element's clock on every event, with the file it is on. */
function installRecorder(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as { __clock: { type: string; t: number; src: string }[] }
    w.__clock = []
    const v = document.querySelector('video') as HTMLVideoElement
    for (const type of ['loadstart', 'loadedmetadata', 'timeupdate', 'seeked', 'play', 'playing'])
      v.addEventListener(type, () =>
        w.__clock.push({ type, t: v.currentTime, src: decodeURIComponent(v.currentSrc) })
      )
  })
}

/** The recorded samples since the last `loadstart`. */
const sinceLoad = (page: Page): Promise<Sample[]> =>
  page.evaluate(() => {
    const log = (window as unknown as { __clock: Sample[] }).__clock
    return log.slice(log.map((e) => e.type).lastIndexOf('loadstart'))
  })

/** Waits until the element plays `file`, past any seek, and has walked on a little. */
async function untilPlaying(page: Page, file: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate((name) => {
          const v = document.querySelector('video') as HTMLVideoElement
          const on = decodeURIComponent(v.currentSrc).endsWith(name)
          return on && !v.paused && !v.seeking && v.readyState >= 3
        }, path.basename(file)),
      { timeout: 30_000 }
    )
    .toBe(true)
  await page.waitForTimeout(1000)
}

type Row = { position: number; translationId?: number; watched?: boolean }

const rows = (page: Page): Promise<Record<string, Row>> =>
  page.evaluate(
    (id) =>
      (
        window as unknown as {
          api: { watchProgressGetAll(id: number): Promise<Record<string, Row>> }
        }
      ).api.watchProgressGetAll(id),
    SHOW.animeId
  )

test('a translation switch keeps the position, and Next starts at 0, under the right episodes (#823)', async () => {
  test.setTimeout(3 * 60_000)
  const profile = makeProfile({ prefix: 'anime-dl-player-switch-' })
  const downloads = path.join(profile.root, 'downloads')
  const file = (ep: number, author: string): string =>
    path.join(downloads, SHOW.name, `${SHOW.name} - 0${ep} [${author}].mp4`)
  try {
    makeClip(file(1, 'Studio'))
    for (const other of [file(1, 'Other'), file(2, 'Other')])
      fs.copyFileSync(file(1, 'Studio'), other)

    const config = path.join(profile.userData, 'config.json')
    const meta = (author: string, translationId: number): object => ({
      translationType: 'subRu',
      author,
      quality: 720,
      translationId
    })
    fs.writeFileSync(
      config,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(config, 'utf8')),
        playerMode: 'builtin',
        prefetchNextEpisode: 'off',
        downloadDir: downloads,
        downloadedEpisodes: {
          [`${SHOW.animeId}:1:91`]: meta('Studio', 91),
          [`${SHOW.animeId}:1:92`]: meta('Other', 92),
          [`${SHOW.animeId}:2:92`]: meta('Other', 92)
        }
      }),
      { mode: 0o600 }
    )

    const launched = await launchApp(profile, {
      args: [
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling'
      ],
      env: NO_NETWORK
    })
    const { app } = launched
    try {
      await assertUserData(app, profile)
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.waitForFunction(() => typeof (window as any).__openTestPlayer === 'function')
      await page.evaluate(
        ({ show, translations, filePath }) => {
          const episodes = [1, 2].map((ep) => ({
            id: show.animeId * 100 + ep,
            episodeInt: String(ep),
            episodeFull: `${ep} серия`,
            translations,
            downloadedTrIds: ep === 1 ? [91, 92] : [92]
          }))
          ;(window as any).__openTestPlayer({
            filePath,
            streamUrl: '',
            subtitleContent: '',
            animeName: show.name,
            episodeLabel: '1',
            availableStreams: [],
            translationId: 91,
            translations,
            downloadedTrIds: [91, 92],
            allEpisodes: episodes,
            episodeIndex: 0,
            animeId: show.animeId,
            malId: show.malId
          })
        },
        { show: SHOW, translations: TRANSLATIONS, filePath: file(1, 'Studio') }
      )

      // The first load starts by itself: `autoplay`, no `play()` call.
      await untilPlaying(page, file(1, 'Studio'))
      await installRecorder(page)
      await page.evaluate((at) => {
        ;(document.querySelector('video') as HTMLVideoElement).currentTime = at
      }, SWITCH_AT)
      await untilPlaying(page, file(1, 'Studio'))

      // The translation switch, at 2:00.
      await page.mouse.move(300, 300)
      await page.mouse.move(310, 310)
      await page.locator('.translation-btn').click()
      await page.locator('.translation-menu .preset-option', { hasText: 'Other' }).click()
      await untilPlaying(page, file(1, 'Other'))
      const switched = await sinceLoad(page)
      const landed = switched.filter((e) => e.type === 'seeked')
      expect(landed.length, JSON.stringify(switched)).toBeGreaterThan(0)
      for (const e of switched.slice(switched.indexOf(landed[0]))) {
        expect(e.t, JSON.stringify(e)).toBeGreaterThanOrEqual(SWITCH_AT)
        expect(e.t, JSON.stringify(e)).toBeLessThan(SWITCH_AT + 30)
      }

      // Next, while playing.
      await page.mouse.move(300, 300)
      await page.mouse.move(310, 310)
      await page.locator('.ep-nav-btn[title^="Next episode"]').click()
      await untilPlaying(page, file(2, 'Other'))
      const next = await sinceLoad(page)
      expect(next.map((e) => e.type)).toContain('playing')
      for (const e of next) expect(e.t, JSON.stringify(e)).toBeLessThan(10)

      // Far enough into episode 2 for a row of its own (15 s), short of watched.
      await page.evaluate(() => {
        ;(document.querySelector('video') as HTMLVideoElement).currentTime = 40
      })
      await untilPlaying(page, file(2, 'Other'))
      // Paused, then a minute later closed: no `timeupdate` in between, so the
      // close itself has to mark episode 1.
      await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).pause())
      await page.waitForTimeout(500)
      const left = (await rows(page))['1']
      expect(left.position).toBeGreaterThanOrEqual(SWITCH_AT)
      expect(left.position).toBeLessThan(SWITCH_AT + 30)
      expect(left.watched ?? false).toBe(false)
      await page.evaluate(() => {
        const now = Date.now.bind(Date)
        Date.now = () => now() + 61_000
      })
      // The title bar has hidden itself by now.
      await page.mouse.move(300, 300)
      await page.mouse.move(310, 310)
      await page.locator('.close-btn').first().click()
      await expect(page.locator('video')).toHaveCount(0)

      await expect.poll(async () => (await rows(page))['2']?.position ?? 0).toBeGreaterThan(39)
      await expect.poll(async () => (await rows(page))['1'].watched).toBe(true)
      const saved = await rows(page)
      expect(Object.keys(saved).sort(), JSON.stringify(saved)).toEqual(['1', '2'])
      expect(saved['1'].translationId).toBe(92)
      expect(saved['2'].position).toBeLessThan(70)
      expect(saved['2'].translationId).toBe(92)
      assertNoDownloads(launched)
    } finally {
      await app.close()
    }
  } finally {
    profile.cleanup()
  }
})
