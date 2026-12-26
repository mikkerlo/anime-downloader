import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertNoDownloads,
  assertUserData,
  launchApp,
  makeProfile,
  type LaunchedApp,
  type Profile
} from '../e2e/helpers/profile'

/**
 * The real mpv in the built app (#835). Every frame of the two episodes carries
 * its number in the picture and in the subtitles (`make-fixtures.py`), so each
 * row reads off the screen what mpv, the shared textures and the page did.
 *
 * It says nothing about smoothness: CI draws in software. It needs no network.
 */

const FPS = 24
const GROUP = 6
const FIXTURES = path.join(__dirname, 'fixtures')
const NO_NETWORK = {
  ANIME_DL_SMOTRET_API_BASE: 'http://127.0.0.1:9/api',
  ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9'
}
// Names that mpv, Windows and the app each have to get right.
const ANIME = 'Сериал; 1 [тест]'
const ANIME_ID = 7301
const TRANSLATION = 91
const SOFTWARE = process.env.MPV_TEST_ADAPTER === 'software'

interface Reading {
  top: number
  bottom: number
  /** The group of frames the subtitle on screen belongs to. */
  subtitle: number
}

let profile: Profile
let launched: LaunchedApp
let page: Page
let episodes: [string, string]

test.skip(process.platform !== 'win32', 'the app has libmpv on Windows only')

test.beforeEach(async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'anime-dl-mpv-')))
  const downloaded = { translationType: 'subRu', author: 'Sub', quality: 360 }
  profile = makeProfile({
    parent: root,
    windowsPlaceholders: true,
    config: {
      playerMode: 'builtin',
      playerMpvPreview: true,
      prefetchNextEpisode: 'off',
      downloadDir: root,
      downloadedEpisodes: Object.fromEntries(
        [1, 2].map((n) => [
          `${ANIME_ID}:${n}:${TRANSLATION}`,
          { ...downloaded, translationId: TRANSLATION }
        ])
      )
    }
  })
  const folder = path.join(root, ANIME)
  fs.mkdirSync(folder)
  episodes = [path.join(folder, `${ANIME} - 01.mkv`), path.join(folder, `${ANIME} - 02.mp4`)]
  fs.copyFileSync(path.join(FIXTURES, 'one.mkv'), episodes[0])
  fs.copyFileSync(path.join(FIXTURES, 'two.mp4'), episodes[1])
  fs.copyFileSync(path.join(FIXTURES, 'two.ass'), episodes[1].replace('.mp4', '.ass'))
  launched = await launchApp(profile, {
    env: NO_NETWORK,
    args: SOFTWARE ? ['--use-angle=d3d11-warp'] : []
  })
  await assertUserData(launched.app, profile)
  page = await launched.app.firstWindow()
  await page.waitForFunction(() => '__openTestPlayer' in window)
  // Loaded after the first settings; a player opened before it takes Built-in.
  await expect
    .poll(() => page.evaluate(async () => (await window.api.mpvGetStatus(false)).state))
    .toBe('not-loaded')
  await page.waitForTimeout(1000)
})

test.afterEach(async () => {
  assertNoDownloads(launched)
  await launched.app.close()
  profile.cleanup()
  fs.rmSync(path.dirname(profile.root), { recursive: true, force: true })
})

/** Opens the first episode (`one.mkv`) or the second (`two.mp4`). */
const open = (episode: 1 | 2): Promise<void> =>
  page.evaluate(
    ({ episode, filePath, subtitleContent, animeName, translationId, ANIME_ID }) => {
      const tr = { id: translationId, label: 'Sub', type: 'subRu', height: 360 }
      ;(window as unknown as { __openTestPlayer(p: unknown): void }).__openTestPlayer({
        filePath,
        streamUrl: '',
        subtitleContent,
        animeName,
        episodeLabel: String(episode),
        availableStreams: [],
        translationId,
        translations: [tr],
        downloadedTrIds: [translationId],
        allEpisodes: [1, 2].map((n) => ({
          id: n,
          episodeInt: String(n),
          episodeFull: `${n} серия`,
          translations: [tr],
          downloadedTrIds: [translationId]
        })),
        episodeIndex: episode - 1,
        animeId: ANIME_ID,
        malId: 0
      })
    },
    {
      episode,
      filePath: episodes[episode - 1],
      subtitleContent: episode === 2 ? fs.readFileSync(path.join(FIXTURES, 'two.ass'), 'utf8') : '',
      animeName: ANIME,
      translationId: TRANSLATION,
      ANIME_ID
    }
  )

/** Reads the numbers off the picture on screen, or null before there is one. */
const read = (): Promise<Reading | null> =>
  page.evaluate(() => {
    const source =
      document.querySelector<HTMLCanvasElement>('[data-testid="mpv-surface"]') ??
      document.querySelector('video')
    if (!source) return null
    const video = source instanceof HTMLVideoElement
    const width = video ? source.videoWidth : source.width
    const height = video ? source.videoHeight : source.height
    if (!width) return null
    // Without mpv's black bars.
    let w = width
    let h = Math.round((width * 9) / 16)
    if (h > height) {
      h = height
      w = Math.round((height * 16) / 9)
    }
    const small = new OffscreenCanvas(64, 36)
    const context = small.getContext('2d')!
    context.imageSmoothingEnabled = false
    context.drawImage(source, (width - w) / 2, (height - h) / 2, w, h, 0, 0, 64, 36)
    const { data } = context.getImageData(0, 0, 64, 36)
    const on = (x: number, y: number): boolean => data[(y * 64 + x) * 4] > 128
    const row = (y: number): number => {
      if (!on(12, y)) return -1
      let value = 0
      for (let bit = 0; bit < 16; bit++) value = value * 2 + (on(17 + 2 * bit, y) ? 1 : 0)
      return value
    }
    return { top: row(3), bottom: row(32), subtitle: row(28) }
  })

/** Waits until a whole frame at or after `from` is on screen. */
async function frameFrom(from: number, timeout = 20_000): Promise<Reading> {
  let last: Reading | null = null
  await expect
    .poll(
      async () => {
        last = await read()
        return !!last && last.top >= from && last.top < from + 5 * FPS
      },
      { timeout, message: `a frame from ${from} on` }
    )
    .toBe(true)
  return last!
}

/** Reads for a while, and checks each picture. Returns the numbers seen. */
async function watch(ms: number): Promise<number[]> {
  const seen: number[] = []
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const r = await read()
    expect(r, 'a picture').not.toBeNull()
    expect(r!.bottom, 'top and bottom are of one frame').toBe(r!.top)
    expect(r!.subtitle, `the subtitle of frame ${r!.top}`).toBe(Math.floor(r!.top / GROUP))
    seen.push(r!.top)
  }
  return seen
}

const mpvPids = (): Promise<number[]> =>
  launched.app.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .filter((m) => m.type === 'Utility' && m.name === 'mpv')
      .map((m) => m.pid)
  )

const seekTo = (seconds: number): Promise<void> =>
  page.locator('.seek-container input[type=range]').evaluate((bar, value) => {
    ;(bar as HTMLInputElement).value = String(value)
    bar.dispatchEvent(new Event('input', { bubbles: true }))
    bar.dispatchEvent(new Event('change', { bubbles: true }))
  }, seconds)

const close = async (): Promise<void> => {
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('mpv-surface')).toHaveCount(0)
}

for (const [episode, file] of [
  [1, 'an .mkv with its own subtitles'],
  [2, 'an .mp4 with subtitles beside it']
] as const) {
  test(`${file} plays, pauses and seeks with picture and subtitles together`, async () => {
    await open(episode)
    await frameFrom(1)
    await expect(page.locator('video')).not.toHaveAttribute('src', /./)
    const seen = await watch(3000)
    expect(seen.at(-1)! - seen[0]).toBeGreaterThan(FPS)
    expect(
      [...seen].sort((a, b) => a - b),
      'never backwards'
    ).toEqual(seen)

    await page.keyboard.press('Space')
    await page.waitForTimeout(500)
    const { top } = (await read())!
    await page.waitForTimeout(1000)
    expect((await read())!.top, 'paused').toBe(top)
    // Paused, so the exact frame can be asked for.
    await page.keyboard.press('ArrowRight')
    await expect.poll(async () => (await read())?.top).toBe(top + 5 * FPS)
    await watch(300)

    await seekTo(40)
    await expect.poll(async () => (await read())?.top).toBe(40 * FPS)
    await page.keyboard.press('Space')
    await frameFrom(40 * FPS + 5)
    await watch(1500)
    await close()

    // In the log, so that a runner with another device doesn't go unnoticed.
    const status = await page.evaluate(() => window.api.mpvGetStatus(true))
    console.log(`mpv: ${JSON.stringify(status)}`)
    expect(status.state).toBe('available')
    // By its name: Chromium can report Windows' software device as a card of its own.
    if (status.state === 'available')
      expect(/Basic Render/.test(status.adapter), status.adapter).toBe(SOFTWARE)
  })
}

test('Next goes from one to the other and back, each with its own subtitles', async () => {
  await open(1)
  await frameFrom(2 * FPS)
  for (const key of ['Shift+ArrowRight', 'Shift+ArrowLeft']) {
    await page.keyboard.press(key)
    // From its start, and not from where the other one was.
    await expect.poll(async () => (await read())?.top ?? 1e6).toBeLessThan(FPS)
    await page.waitForTimeout(300)
    await watch(1200)
    expect(await mpvPids()).toHaveLength(1)
  }
})

test('Anime4K changes the picture and leaves the subtitles alone', async () => {
  await open(1)
  await frameFrom(5)
  await page.keyboard.press('Space')
  await page.waitForTimeout(700)
  const pixels = (): Promise<{ picture: string; subtitles: string }> =>
    page.evaluate(async () => {
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="mpv-surface"]')!
      const context = canvas.getContext('2d')!
      const scale = Math.min(canvas.width / 640, canvas.height / 360)
      const left = (canvas.width - 640 * scale) / 2
      const upper = (canvas.height - 360 * scale) / 2
      const hash = async (y: number, height: number): Promise<string> => {
        const { data } = context.getImageData(
          Math.ceil(left),
          Math.ceil(upper + y * scale),
          Math.floor(640 * scale) - 1,
          Math.floor(height * scale)
        )
        return [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].join()
      }
      return { picture: await hash(80, 160), subtitles: await hash(264, 32) }
    })
  const off = await pixels()
  expect(await pixels(), 'a paused picture holds still').toEqual(off)
  await page.keyboard.press('Control+1')
  await expect(page.getByTitle('Anime4K shaders')).toHaveText('A4K: A')
  await expect.poll(async () => (await pixels()).picture, { timeout: 60_000 }).not.toBe(off.picture)
  expect((await pixels()).subtitles).toBe(off.subtitles)
  await page.keyboard.press('Control+Backquote')
  await expect.poll(pixels, { timeout: 30_000 }).toEqual(off)
})

test('mpv killed: the app says so, and plays on in Built-in', async () => {
  await open(2)
  await frameFrom(1)
  // The player saves no position in the first 15 seconds.
  await seekTo(40)
  await frameFrom(41 * FPS)
  const [pid] = await mpvPids()
  await page.evaluate(() => {
    const w = window as unknown as { lostAt?: number }
    window.api.onMpvLost(() => (w.lostAt = Date.now()))
  })
  const { top } = (await read())!
  const killed = Date.now()
  process.kill(pid)
  await expect(page.getByTestId('playback-error')).toBeVisible()
  const lostAt = await page.evaluate(() => (window as unknown as { lostAt: number }).lostAt)
  expect(lostAt - killed, 'the page hears of it').toBeLessThan(1000)
  await page.getByTestId('playback-builtin').click()
  await expect(page.getByTestId('playback-error')).toHaveCount(0)
  await expect(page.locator('video')).toHaveAttribute('src', /^anime-video:/)
  // The first picture is from where mpv was, and not from the start.
  let first: Reading | null = null
  await expect
    .poll(async () => ((first = await read())?.top ?? -1) >= 0, { intervals: [50] })
    .toBe(true)
  expect(Math.abs(first!.top - top), `frame ${first!.top} after ${top}`).toBeLessThanOrEqual(
    1.5 * FPS
  )
  await frameFrom(top + 2 * FPS)
  expect(await mpvPids()).toEqual([])
})

test('Chromium’s graphics process restarts: mpv plays on', async () => {
  await open(1)
  await frameFrom(FPS)
  const gpu = await launched.app.evaluate(
    ({ app }) => app.getAppMetrics().find((m) => m.type === 'GPU')!.pid
  )
  const before = (await read())!.top
  process.kill(gpu)
  await frameFrom(before + 4 * FPS, 40_000)
  await watch(1500)
  await expect(page.getByTestId('playback-error')).toHaveCount(0)
})

interface Use {
  handles: number
  /** Private memory in MB. */
  memory: number
}

/** What each process holds, once the page's garbage is collected: a frame or
 *  a port the page has dropped may hold a handle until then. */
async function usage(pids: number[]): Promise<Use[]> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('HeapProfiler.collectGarbage')
  await cdp.detach()
  await page.waitForTimeout(1000)
  const command = `foreach ($id in ${pids.join(',')}) { $p = Get-Process -Id $id; "$($p.HandleCount) $($p.PrivateMemorySize64)" }`
  return execFileSync('powershell', ['-NoProfile', '-Command', command])
    .toString()
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(' ').map(Number))
    .map(([handles, bytes]) => ({ handles, memory: Math.round(bytes / 2 ** 20) }))
}

/** The graphics process and the page's, which outlive mpv's. */
const lastingPids = (): Promise<number[]> =>
  launched.app.evaluate(({ app }) =>
    ['GPU', 'Tab'].flatMap((type) =>
      app
        .getAppMetrics()
        .filter((m) => m.type === type)
        .map((m) => m.pid)
    )
  )

/** Fails when a process got more than `allowed` handles between two readings. */
function expectNoLeak(what: string, before: Use[], after: Use[], allowed: number): void {
  const grown = after.map((use, i) => use.handles - before[i].handles)
  console.log(`${what}: handles ${JSON.stringify(grown)}, now ${JSON.stringify(after)}`)
  expect(after).toHaveLength(before.length)
  for (const n of grown) expect(n, `${what}: ${grown}`).toBeLessThanOrEqual(allowed)
}

test('opening and closing 25 times leaves no process, no open file and no handles', async () => {
  const lasting = await lastingPids()
  let settled: Use[] = []
  for (let i = 1; i <= 25; i++) {
    await open(1)
    await frameFrom(1)
    await close()
    // Before that the processes are still starting their threads.
    if (i === 10) settled = await usage(lasting)
  }
  await expect.poll(mpvPids).toEqual([])
  // At most one for each open.
  expectNoLeak('15 opens', settled, await usage(lasting), 15)
  fs.renameSync(episodes[0], `${episodes[0]}.free`)
})

test('one mpv plays 25 files in a row without growing', async () => {
  await open(1)
  await frameFrom(1)
  const pids = await mpvPids()
  expect(pids).toHaveLength(1)
  let settled: Use[] = []
  for (let i = 1; i <= 25; i++) {
    await page.keyboard.press(i % 2 ? 'Shift+ArrowRight' : 'Shift+ArrowLeft')
    // Past the start of this file, and before where the one before it was left.
    await expect.poll(async () => (await read())?.top ?? 1e6).toBeLessThan(FPS / 2)
    await frameFrom(FPS)
    if (i === 5) settled = await usage(pids)
  }
  expect(await mpvPids()).toEqual(pids)
  const now = await usage(pids)
  // Next keeps the render context, so a file may cost one handle at most.
  expectNoLeak('20 files', settled, now, 20)
  expect(now[0].memory, `${settled[0].memory} MB before`).toBeLessThan(settled[0].memory * 1.1)
})

test('reloads while playing leave nothing behind, and mpv plays again after them', async () => {
  const reload = async (playing: boolean): Promise<void> => {
    if (playing) {
      await open(1)
      await frameFrom(1)
    }
    await page.reload()
    await page.waitForFunction(() => '__openTestPlayer' in window)
    await expect.poll(mpvPids).toEqual([])
    await page.waitForTimeout(500)
  }
  const now = async (): Promise<Use[]> => usage(await lastingPids())
  for (let i = 0; i < 4; i++) await reload(true)
  // Chromium's own share: the same reloads with nothing playing.
  const first = await now()
  for (let i = 0; i < 8; i++) await reload(false)
  const plain = await now()
  for (let i = 0; i < 8; i++) await reload(true)
  const played = await now()
  const share = plain.map((use, i) => Math.max(0, use.handles - first[i].handles))
  console.log(`8 plain reloads: handles ${JSON.stringify(share)}`)
  // The page closes nothing on its way out: mpv's process has to, for each of the
  // textures it had shared, and that is at least one a reload.
  expectNoLeak('8 reloads while playing', plain, played, 8 + Math.max(...share))
  fs.renameSync(episodes[0], `${episodes[0]}.free`)
})
