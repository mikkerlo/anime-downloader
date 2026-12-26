import { test, expect } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { CHANNELS } from '../src/shared/ipc/channels'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { FFMPEG } from './helpers/tick-fixture'

/**
 * "Join & watch" plays the peer's translation from disk when it is downloaded.
 * The room and the anime are answered by swapped main handlers; the file lookup
 * and the player are the app's own. The stream handler counts its calls, so a
 * join that goes to the network fails here even if the file plays after all.
 */

const SHOW = { animeId: 7302, name: 'Join Show' }
const NO_NETWORK = {
  ANIME_DL_SMOTRET_API_BASE: 'http://127.0.0.1:9/api',
  ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9'
}

test('"Join & watch" plays the downloaded file of the peer’s translation', async () => {
  const profile = makeProfile({ prefix: 'anime-dl-join-' })
  try {
    const downloads = path.join(profile.root, 'downloads')
    const file = path.join(downloads, SHOW.name, `${SHOW.name} - 01 [Studio].mp4`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const made = spawnSync(FFMPEG, [
      ...['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=5:duration=60'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'],
      ...['-movflags', '+faststart', file]
    ])
    expect(made.status, String(made.stderr)).toBe(0)

    const config = path.join(profile.userData, 'config.json')
    fs.writeFileSync(
      config,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(config, 'utf8')),
        playerMode: 'builtin',
        prefetchNextEpisode: 'off',
        downloadDir: downloads,
        downloadedEpisodes: {
          [`${SHOW.animeId}:1:91`]: {
            translationType: 'subRu',
            author: 'Studio',
            quality: 720,
            translationId: 91
          }
        }
      }),
      { mode: 0o600 }
    )

    const launched = await launchApp(profile, { env: NO_NETWORK })
    const { app } = launched
    try {
      await assertUserData(app, profile)
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await app.evaluate(
        ({ ipcMain }, { ch, show }) => {
          const episode = { id: 1, episodeFull: '1 серия', episodeInt: '1', episodeType: 'tv' }
          const translations = [
            { id: 91, type: 'subRu', authorsSummary: 'Studio', isActive: 1, height: 720 }
          ]
          const g = globalThis as { __streamCalls?: number }
          g.__streamCalls = 0
          const answers: Record<string, () => unknown> = {
            [ch.SYNCPLAY_GET_STATUS]: () => ({ state: 'ready', room: 'r', username: 'me' }),
            [ch.SYNCPLAY_GET_ROOM_USERS]: () => [
              {
                username: 'friend',
                file: { name: 'Join Show - 1', duration: 60 },
                isReady: true,
                animeDlAppMeta: {
                  animeId: show.animeId,
                  malId: 0,
                  episodeInt: '1',
                  translationId: 91
                }
              }
            ],
            [ch.GET_ANIME]: () => ({
              data: {
                id: show.animeId,
                title: show.name,
                titles: { romaji: show.name },
                type: 'tv',
                numberOfEpisodes: 1,
                episodes: [{ ...episode, isActive: 1 }]
              },
              source: 'cache'
            }),
            [ch.GET_EPISODES_BATCH_CACHED]: () => ({
              data: [{ ...episode, translations }],
              source: 'cache'
            }),
            [ch.PLAYER_GET_STREAM_URL]: () => {
              g.__streamCalls!++
              return {
                streamUrl: 'http://127.0.0.1:9/x.mp4',
                subtitleContent: null,
                availableStreams: []
              }
            }
          }
          for (const [channel, answer] of Object.entries(answers)) {
            ipcMain.removeHandler(channel)
            ipcMain.handle(channel, answer)
          }
        },
        { ch: CHANNELS, show: SHOW }
      )
      await page.getByRole('button', { name: 'Watch Together' }).click()
      await page.getByRole('button', { name: 'Join & watch' }).click()
      await expect
        .poll(() =>
          page.evaluate(() => {
            const v = document.querySelector('video')
            return v && v.readyState > 0 ? decodeURIComponent(v.currentSrc) : ''
          })
        )
        .toContain('[Studio].mp4')
      expect(
        await app.evaluate(() => (globalThis as { __streamCalls?: number }).__streamCalls)
      ).toBe(0)
      assertNoDownloads(launched)
    } finally {
      await app.close()
    }
  } finally {
    profile.cleanup()
  }
})
