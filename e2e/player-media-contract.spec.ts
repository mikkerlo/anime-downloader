import { test, expect, type Page } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { buildSync } from 'esbuild'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { FFMPEG } from './helpers/tick-fixture'
import { PLAYER_MEDIA_CONTRACT } from '../test/helpers/player-media-contract'

/**
 * `PlayerMedia`'s timing contract (#823) on Chromium's own `<video>`, in the
 * app's page and over `anime-video://`. This is the reference: the Watch
 * Together model (`HarnessVideo`) and any other engine run the same cases, and
 * where they disagree with this file, they are the ones that are wrong.
 *
 * The cases run inside the page, bundled, because they read the element
 * synchronously after each call.
 */

const NO_NETWORK = {
  ANIME_DL_SMOTRET_API_BASE: 'http://127.0.0.1:9/api',
  ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9'
}
const CONTRACT = path.resolve(__dirname, '..', 'test', 'helpers', 'player-media-contract.ts')

function makeClip(file: string): void {
  const r = spawnSync(
    FFMPEG,
    [
      ...['-hide_banner', '-loglevel', 'error', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10:duration=30'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-pix_fmt', 'yuv420p'],
      ...['-movflags', '+faststart', file]
    ],
    { encoding: 'utf-8' }
  )
  if (r.status !== 0) throw new Error(`ffmpeg failed to build ${file}: ${r.stderr}`)
}

/** Runs one case on a fresh `<video autoplay>`; the failure text, or null. */
function runCase(
  page: Page,
  name: string,
  files: { a: string; b: string }
): Promise<string | null> {
  return page.evaluate(
    async ({ name, files }) => {
      const contract = (window as any).__playerMediaContract
      const make = (): unknown => {
        const media = document.createElement('video')
        media.autoplay = true
        media.muted = true
        media.crossOrigin = 'anonymous'
        media.style.cssText = 'position:fixed;left:0;top:0;width:64px;height:48px'
        document.body.append(media)
        return {
          media,
          load: (file: 'a' | 'b') =>
            (media.src = 'anime-video://' + encodeURIComponent(files[file])),
          advance: (ms: number) => new Promise((r) => setTimeout(r, ms)),
          dispose: () => {
            media.pause()
            media.removeAttribute('src')
            media.load()
            media.remove()
          }
        }
      }
      try {
        await contract.runPlayerMediaCase(name, make)
        return null
      } catch (e) {
        return (e as Error).message
      }
    },
    { name, files }
  )
}

test('the real <video> keeps the PlayerMedia timing contract (#823)', async () => {
  test.setTimeout(4 * 60_000)
  const profile = makeProfile({ prefix: 'anime-dl-media-contract-' })
  try {
    const files = { a: path.join(profile.root, 'a.mp4'), b: path.join(profile.root, 'b.mp4') }
    makeClip(files.a)
    makeClip(files.b)
    const bundle = buildSync({
      entryPoints: [CONTRACT],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: '__contract',
      footer: { js: 'globalThis.__playerMediaContract = __contract' }
    }).outputFiles[0].text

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
      await page.evaluate(bundle)
      for (const { name } of PLAYER_MEDIA_CONTRACT) {
        // Soft, so one run reports every rule that broke.
        await test.step(name, async () => {
          expect.soft(await runCase(page, name, files), name).toBeNull()
        })
      }
      assertNoDownloads(launched)
    } finally {
      await app.close()
    }
  } finally {
    profile.cleanup()
  }
})
