import { test, expect, type Page } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'

/**
 * A second `openPlayer()` while a player is open (#790). App.vue used to patch
 * the open PlayerView's props instead of mounting a new one: the element went
 * on decoding the first title's file while every save read the new title's
 * `animeId`, so `watchProgress["B:3"]` got A's position, duration and
 * translation. With PlayerView keyed per open request, the first instance
 * unmounts (saving under A) and a fresh one plays B.
 *
 * The second case is the focus half: the views under the full-window player are
 * `inert`, so Tab never reaches the Sidebar or the view behind it.
 *
 * No network: smotret and Shikimori point at a closed port, prefetch is off,
 * and the profile is muted.
 */

const CLIP_SECONDS = 45
const NO_NETWORK = {
  ANIME_DL_SMOTRET_API_BASE: 'http://127.0.0.1:9/api',
  ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9'
}

const A = { animeId: 7201, malId: 9201, name: 'Reopen Show A', translationId: 91, episodeIndex: 2 }
const B = { animeId: 7202, malId: 9202, name: 'Reopen Show B', translationId: 92, episodeIndex: 0 }

/** A tiny H.264 clip (as `two-trackers.spec.ts` builds it). */
function makeClip(file: string, seconds: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const r = spawnSync(
    'ffmpeg',
    [
      ...['-hide_banner', '-loglevel', 'error', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=5'],
      ...['-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast'],
      ...['-g', '5', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file]
    ],
    { encoding: 'utf-8' }
  )
  if (r.status !== 0) throw new Error(`ffmpeg failed to build ${file}: ${r.stderr}`)
}

type Title = typeof A

/** Opens `t` through the e2e hook, episodes 1-3 with `t`'s one translation. */
function openTestPlayer(page: Page, t: Title, filePath: string): Promise<void> {
  return page.evaluate(
    ({ t, filePath }) => {
      const tr = { id: t.translationId, label: 'Sub', type: 'subRu', height: 720 }
      const episodes = [1, 2, 3].map((ep) => ({
        id: t.animeId * 100 + ep,
        episodeInt: String(ep),
        episodeFull: `${ep} серия`,
        translations: [tr],
        downloadedTrIds: [t.translationId]
      }))
      ;(window as unknown as { __openTestPlayer(p: unknown): void }).__openTestPlayer({
        filePath,
        streamUrl: '',
        subtitleContent: '',
        animeName: t.name,
        episodeLabel: String(t.episodeIndex + 1),
        availableStreams: [],
        translationId: t.translationId,
        translations: [tr],
        downloadedTrIds: [t.translationId],
        allEpisodes: episodes,
        episodeIndex: t.episodeIndex,
        animeId: t.animeId,
        malId: t.malId
      })
    },
    { t, filePath }
  )
}

/** The `<video>`'s source, decoded, for matching a file name in it. */
const currentSrc = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const v = document.querySelector('video')
    return v ? decodeURIComponent(v.currentSrc) : ''
  })

/** Waits for a decodable frame, then seeks to `at` and plays, muted. */
async function playFrom(page: Page, at: number): Promise<void> {
  const video = page.locator('video').first()
  await expect
    .poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(2)
  await video.evaluate((v, at) => {
    const el = v as HTMLVideoElement
    el.muted = true
    el.volume = 0
    el.currentTime = at
    return el.play()
  }, at)
}

type Row = { position: number; duration: number; translationId?: number } | null

const progress = (page: Page, animeId: number, ep: string): Promise<Row> =>
  page.evaluate(
    ({ animeId, ep }) =>
      (
        window as unknown as {
          api: { watchProgressGet(id: number, ep: string): Promise<Row> }
        }
      ).api.watchProgressGet(animeId, ep),
    { animeId, ep }
  )

const allProgress = (page: Page, animeId: number): Promise<Record<string, NonNullable<Row>>> =>
  page.evaluate(
    (animeId) =>
      (
        window as unknown as {
          api: { watchProgressGetAll(id: number): Promise<Record<string, NonNullable<Row>>> }
        }
      ).api.watchProgressGetAll(animeId),
    animeId
  )

async function withApp(
  prefix: string,
  run: (page: Page, file: (name: string) => string) => Promise<void>
): Promise<void> {
  const profile = makeProfile({ prefix, config: { prefetchNextEpisode: 'off' } })
  const clips = path.join(profile.root, 'clips')
  const file = (name: string): string => path.join(clips, `${name}.mp4`)
  try {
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
      await run(page, file)
      assertNoDownloads(launched)
    } finally {
      await app.close()
    }
  } finally {
    profile.cleanup()
  }
}

test('a second open while one plays saves nothing under the new title (#790)', async () => {
  test.setTimeout(3 * 60_000)
  await withApp('anime-dl-player-reopen-', async (page, file) => {
    const fileA = file('reopen-a-ep3')
    const fileB = file('reopen-b-ep1')
    makeClip(fileA, CLIP_SECONDS)
    makeClip(fileB, CLIP_SECONDS)

    // The renderer's clock 6× fast, so the 5 s save interval passes in under a second.
    await page.evaluate(() => {
      const w = window as unknown as { __realNow?: () => number }
      const real = w.__realNow ?? Date.now.bind(Date)
      w.__realNow = real
      const t0 = real()
      Date.now = () => t0 + (real() - t0) * 6
    })
    try {
      await openTestPlayer(page, A, fileA)
      await playFrom(page, 20)
      await expect
        .poll(async () => (await progress(page, A.animeId, '3'))?.position ?? 0, {
          timeout: 30_000
        })
        .toBeGreaterThanOrEqual(15)

      await openTestPlayer(page, B, fileB)
      // A props patch keeps the element on A's file, and this times out.
      await expect.poll(() => currentSrc(page), { timeout: 30_000 }).toContain('reopen-b-ep1.mp4')
      await playFrom(page, 20)
      // B's own instance saves under B, its own episode and translation: the
      // save interval has passed with B playing.
      await expect
        .poll(async () => (await progress(page, B.animeId, '1'))?.translationId ?? null, {
          timeout: 30_000
        })
        .toBe(B.translationId)
    } finally {
      await page
        .locator('.close-btn')
        .first()
        .click()
        .catch(() => {})
      await page.evaluate(() => {
        const w = window as unknown as { __realNow?: () => number }
        if (w.__realNow) Date.now = w.__realNow
      })
    }
    await expect(page.locator('video')).toHaveCount(0)

    expect(await progress(page, B.animeId, '3')).toBeNull()
    const rowsB = await allProgress(page, B.animeId)
    const foreign = Object.entries(rowsB).filter(([, r]) => r.translationId === A.translationId)
    expect(foreign, JSON.stringify(rowsB)).toEqual([])
    // And A's position stayed A's: the first instance's teardown save kept its key.
    const rowA = await progress(page, A.animeId, '3')
    expect(rowA?.translationId).toBe(A.translationId)
    expect(rowA?.position ?? 0).toBeGreaterThanOrEqual(15)
  })
})

test('Tab never lands behind an open player (#790)', async () => {
  test.setTimeout(2 * 60_000)
  await withApp('anime-dl-player-tab-', async (page, file) => {
    const fileA = file('tab-a-ep3')
    makeClip(fileA, CLIP_SECONDS)
    // The opener: a control behind the player, focused by keyboard before the open.
    const opener = page.locator('.sidebar').getByRole('button', { name: 'Library', exact: true })
    await opener.focus()
    await expect(opener).toBeFocused()
    await openTestPlayer(page, A, fileA)
    await playFrom(page, 0)

    let behind = 0
    const landed: string[] = []
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab')
      const where = await page.evaluate(() => {
        const el = document.activeElement
        if (!el || !el.closest('.sidebar, .app-main')) return null
        return `${el.tagName.toLowerCase()}.${(el as HTMLElement).className}`
      })
      if (where) {
        behind++
        if (landed.length < 5) landed.push(where)
      }
    }
    expect(behind, `Tab stops behind the player, first few: ${landed.join(' | ')}`).toBe(0)
    await page.locator('.close-btn').first().click()
    await expect(page.locator('video')).toHaveCount(0)
    // Once the inert lifts, focus is handed back to the opener, not left on <body>.
    await expect(opener).toBeFocused()
  })
})
