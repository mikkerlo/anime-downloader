import { test, expect, type Page } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { startAnilistStub, type AnilistStub } from './helpers/stubs/anilist'
import { startShikimoriStub, type ShikimoriStub } from './helpers/stubs/shikimori'
import { startSmotretStub, type SmotretStub } from './helpers/stubs/smotret'

/**
 * Two trackers at once, end to end (#717, epic #688): Shikimori is the
 * primary, AniList is connected from its Settings card as a mirror. Each runs
 * on its own stub server, and smotret on a third (`helpers/stubs/`), so taking
 * Shikimori down leaves the offline probe's smotret host answering: the app
 * stays online, and only Shikimori's queue grows while AniList keeps getting
 * its writes.
 *
 * The marked title has 12 episodes and is `watching` at episode 2 on both
 * trackers after the review; the spec marks episodes 3 and 4, neither the
 * first nor the last, so a correct mirror sends `progress` alone. The review's
 * seeded differences are two other titles. Every mutation count is measured
 * from the snapshot taken once both queues drained after the review.
 */

const USER = { id: 1001, nickname: 'akira', avatar: '' }
const AL_USER = { id: 5001, name: 'alice', scoreFormat: 'POINT_5' as const }
const AL_TOKEN = 'e2e-anilist-token-717'
const CLIP_SECONDS = 45

/** The marked title, and the two the review reconciles. */
const A = { animeId: 7101, malId: 9171, mediaId: 19171, name: 'Marked Show', rateId: 8001 }
const B = { animeId: 7102, malId: 9172, mediaId: 19172, name: 'Differs Show', rateId: 8002 }
const C = { animeId: 7103, malId: 9173, mediaId: 19173, name: 'AniList Only Show' }

function anime(id: number, title: string, episodes: number): Record<string, unknown> {
  return {
    id,
    title,
    titles: { romaji: title },
    posterUrlSmall: '',
    numberOfEpisodes: episodes,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2024,
    season: 'spring'
  }
}

/** A tiny H.264 clip, long enough for the watched rule with the renderer clock sped up. */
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

const queueLength = (page: Page, id: TrackerId): Promise<number> =>
  page.evaluate(
    (t) =>
      (
        window as unknown as { api: { trackerGetOfflineQueueLength(t: string): Promise<number> } }
      ).api.trackerGetOfflineQueueLength(t),
    id
  )

async function nav(page: Page, name: string): Promise<void> {
  await page.locator('.sidebar').getByRole('button', { name, exact: true }).click()
}

/**
 * Plays a downloaded episode of A in the built-in player past the watched rule
 * (80% of the clip and 180 s of playback), with the renderer's `Date.now()`
 * sped up 6× as `e2e-shared-library/round-trip.spec.ts` does, then closes it.
 */
async function playToWatched(page: Page, file: string, ep: number): Promise<void> {
  await page.evaluate(
    ({ filePath, ep, animeId, malId, name }) => {
      const w = window as unknown as {
        __realNow?: () => number
        __openTestPlayer(p: unknown): void
      }
      const real = w.__realNow ?? Date.now.bind(Date)
      w.__realNow = real
      const t0 = real()
      Date.now = () => t0 + (real() - t0) * 6
      w.__openTestPlayer({
        filePath,
        streamUrl: '',
        subtitleContent: '',
        animeName: name,
        episodeLabel: String(ep),
        availableStreams: [],
        translationId: 91,
        translations: [],
        downloadedTrIds: [91],
        // The playing episode is the list's: the watched rule and the tracker
        // mark both key on it.
        allEpisodes: [
          {
            id: animeId * 100 + ep,
            episodeInt: String(ep),
            episodeFull: `${ep} серия`,
            translations: [],
            downloadedTrIds: [91]
          }
        ],
        episodeIndex: 0,
        animeId,
        malId
      })
    },
    { filePath: file, ep, animeId: A.animeId, malId: A.malId, name: A.name }
  )
  try {
    const video = page.locator('video').first()
    await expect
      .poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState), { timeout: 30_000 })
      .toBeGreaterThanOrEqual(2)
    await video.evaluate((v) => {
      const el = v as HTMLVideoElement
      el.muted = true
      el.volume = 0
      return el.play()
    })
    await expect
      .poll(
        () =>
          page.evaluate(
            async ({ animeId, ep }) => {
              const api = (
                window as unknown as {
                  api: {
                    watchProgressGet(id: number, ep: string): Promise<{ watched?: boolean } | null>
                  }
                }
              ).api
              return (await api.watchProgressGet(animeId, String(ep)))?.watched === true
            },
            { animeId: A.animeId, ep }
          ),
        { timeout: 90_000, intervals: [1000] }
      )
      .toBe(true)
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
}

test('Shikimori primary + AniList mirror on separate stubs: one tracker’s outage never blocks the other', async () => {
  test.setTimeout(5 * 60_000)
  const t0 = Date.now() - 3_600_000
  let shiki: ShikimoriStub | undefined
  let smotret: SmotretStub | undefined
  let anilist: AnilistStub | undefined
  const profile = makeProfile({ prefix: 'anime-dl-two-trackers-' })
  const downloads = path.join(profile.root, 'downloads')
  const file = (ep: number): string =>
    path.join(downloads, A.name, `${A.name} - 0${ep} [Studio].mp4`)
  try {
    shiki = await startShikimoriStub({
      user: USER,
      anime: [
        { malId: A.malId, name: A.name, episodes: 12 },
        { malId: B.malId, name: B.name, episodes: 12 },
        { malId: C.malId, name: C.name, episodes: 12 }
      ],
      rates: [
        {
          id: A.rateId,
          target_id: A.malId,
          episodes: 2,
          status: 'watching',
          score: 7,
          rewatches: 0
        },
        {
          id: B.rateId,
          target_id: B.malId,
          episodes: 12,
          status: 'completed',
          score: 8,
          rewatches: 0
        }
      ],
      at: t0
    })
    smotret = await startSmotretStub()
    anilist = await startAnilistStub({
      user: AL_USER,
      token: AL_TOKEN,
      media: [
        { mediaId: A.mediaId, idMal: A.malId, title: A.name, episodes: 12 },
        { mediaId: B.mediaId, idMal: B.malId, title: B.name, episodes: 12 },
        { mediaId: C.mediaId, idMal: C.malId, title: C.name, episodes: 12 }
      ],
      entries: [
        // POINT_5 stores 80 for Shikimori's 7: the same score at the scale's step.
        {
          id: 30001,
          mediaId: A.mediaId,
          idMal: A.malId,
          status: 'CURRENT',
          score: 80,
          progress: 2,
          repeat: 0
        },
        // Shikimori's 8 is 80 here; 60 is a real difference.
        {
          id: 30002,
          mediaId: B.mediaId,
          idMal: B.malId,
          status: 'COMPLETED',
          score: 60,
          progress: 12,
          repeat: 0
        },
        {
          id: 30003,
          mediaId: C.mediaId,
          idMal: C.malId,
          status: 'PLANNING',
          score: 0,
          progress: 0,
          repeat: 0
        }
      ],
      at: Math.floor(t0 / 1000)
    })

    makeClip(file(3), CLIP_SECONDS)
    makeClip(file(4), CLIP_SECONDS)
    const episode = { translationType: 'subRu', author: 'Studio', quality: 720, translationId: 91 }
    const serverAt = new Date(t0).toISOString()
    const shikiRow = (r: { id: number; malId: number; name: string }, v: object) => ({
      rate: {
        id: r.id,
        target_id: r.malId,
        ...v,
        rewatches: 0,
        updated_at: serverAt,
        serverUpdatedAt: serverAt
      },
      shikiAnime: { id: r.malId, name: r.name },
      smotretAnime: null
    })
    const config = JSON.parse(fs.readFileSync(path.join(profile.userData, 'config.json'), 'utf8'))
    fs.writeFileSync(
      path.join(profile.userData, 'config.json'),
      JSON.stringify({
        ...config,
        playerMode: 'builtin',
        prefetchNextEpisode: 'off',
        installId: 'pc-e2e-717',
        downloadDir: downloads,
        shikimoriUser: USER,
        shikimoriCredentials: {
          access_token: 'e2e-access-717',
          refresh_token: 'e2e-refresh-717',
          token_type: 'Bearer',
          created_at: Math.floor(Date.now() / 1000),
          expires_in: 30 * 86400,
          scope: 'user_rates'
        },
        shikimoriUserRates: [
          shikiRow(
            { id: A.rateId, malId: A.malId, name: A.name },
            {
              episodes: 2,
              status: 'watching',
              score: 7
            }
          ),
          shikiRow(
            { id: B.rateId, malId: B.malId, name: B.name },
            {
              episodes: 12,
              status: 'completed',
              score: 8
            }
          )
        ],
        malIdMap: {
          [A.malId]: { id: A.animeId, title: A.name },
          [B.malId]: { id: B.animeId, title: B.name },
          [C.malId]: { id: C.animeId, title: C.name }
        },
        downloadedAnime: { [A.animeId]: anime(A.animeId, A.name, 12) },
        downloadedEpisodes: {
          [`${A.animeId}:3:91`]: episode,
          [`${A.animeId}:4:91`]: episode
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
      env: {
        ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
        ANIME_DL_SMOTRET_API_BASE: smotret.base,
        ANIME_DL_ANILIST_ORIGIN: anilist.origin
      }
    })
    const { app } = launched
    try {
      await assertUserData(app, profile)
      // AniList's sign-in opens its authorize page in the browser: never here.
      await app.evaluate(({ shell }) => {
        shell.openExternal = (async () => {}) as never
      })
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      // "The Offline pill never appears": recorded from here on, not sampled.
      await page.evaluate(() => {
        const w = window as unknown as { __offlinePillSeen?: boolean }
        w.__offlinePillSeen = false
        const seen = (): void => {
          if (document.querySelector('[data-testid="offline-pill"]')) w.__offlinePillSeen = true
        }
        new MutationObserver(seen).observe(document.body, { childList: true, subtree: true })
        seen()
      })
      const offlinePillSeen = (): Promise<boolean | undefined> =>
        page.evaluate(
          () => (window as unknown as { __offlinePillSeen?: boolean }).__offlinePillSeen
        )

      await test.step('1. connect AniList from its card; Shikimori stays primary', async () => {
        await nav(page, 'Settings')
        await page.locator('.settings-tab', { hasText: 'Trackers' }).click()
        const card = page.locator('.tracker-account-card[data-tracker-id="anilist"]')
        await card.locator('.anilist-open').click()
        await card.locator('.anilist-token').fill(AL_TOKEN)
        await card.locator('.anilist-submit').click()
        await expect(card.locator('.conn-card')).toContainText('Connected')
        expect(anilist!.calls.some((c) => c.operation === 'Viewer')).toBe(true)
        await expect(
          page.locator('.tracker-account-card[data-tracker-id="shikimori"] .primary-badge')
        ).toBeVisible()
      })

      let shikiBase = 0
      let alBase = 0
      await test.step('2. the review shows the seeded differences; the winners land in each stub', async () => {
        const sheet = page.getByTestId('reconcile-sheet')
        await expect(sheet).toBeVisible({ timeout: 30_000 })
        await expect(sheet.getByTestId('reconcile-reading')).toHaveCount(0, { timeout: 30_000 })
        const count = (tab: string) =>
          sheet.locator(`.tab[data-tab="${tab}"]`).getByTestId('tab-count')
        // A's 7 against AniList's 80 is the POINT_5 step: not a difference.
        await expect(count('differs')).toHaveText('1')
        await expect(count('only-primary')).toHaveText('0')
        await expect(count('only-other')).toHaveText('1')
        await expect(sheet.locator(`[data-key="mal:${A.malId}"]`)).toHaveCount(0)

        const rowB = sheet.locator(`[data-key="mal:${B.malId}"]`)
        await expect(rowB).toBeVisible()
        await rowB.locator('input[data-choice="primary"]').check()
        await sheet.locator('.tab[data-tab="only-other"]').click()
        await expect(sheet.locator(`[data-key="mal:${A.malId}"]`)).toHaveCount(0)
        await sheet
          .locator(`[data-key="mal:${C.malId}"]`)
          .locator('input[data-choice="add-to-primary"]')
          .check()
        // AniList's write stays in flight until released: the review is still sending.
        anilist!.holdMutations()
        await sheet.locator('[data-action="apply"]').click()

        // "Finish in background" (#774): the sheet closes, the sidebar shows the review.
        const background = sheet.locator('[data-action="background"]')
        await expect(background).toBeVisible({ timeout: 30_000 })
        await expect(sheet.getByTestId('reconcile-keep-open')).toBeVisible()
        await background.click()
        await expect(sheet).toHaveCount(0)
        const chip = page.locator('.user-chip .u-sync.toggle')
        await expect(chip).toContainText('Syncing…')
        await chip.click()
        const review = page.getByTestId('sync-popover').getByTestId('sync-review')
        await expect(review).toHaveCount(1)
        await expect(review.locator('.sync-review-title')).toHaveText(
          'Reviewing AniList vs Shikimori (primary)'
        )
        await expect(review.getByTestId('sync-review-target').first()).toContainText(
          'AniList: 0 of 1 sent'
        )
        await chip.click()
        await expect(page.getByTestId('sync-popover')).toHaveCount(0)

        // Elsewhere in the app while AniList is being written to.
        await nav(page, 'Library')
        await expect
          .poll(() => anilist!.mutations().some((m) => m.variables.mediaId === B.mediaId), {
            timeout: 15_000
          })
          .toBe(true)
        expect(anilist!.entry(B.malId)?.score).toBe(60)
        anilist!.releaseMutations()

        await expect.poll(() => anilist!.entry(B.malId)?.score, { timeout: 30_000 }).toBe(80)
        await expect.poll(() => shiki!.rate(C.malId)?.status, { timeout: 30_000 }).toBe('planned')
        await expect.poll(() => queueLength(page, 'shikimori'), { timeout: 30_000 }).toBe(0)
        await expect.poll(() => queueLength(page, 'anilist'), { timeout: 30_000 }).toBe(0)
        const toast = page.getByTestId('reconcile-toast')
        await expect(toast).toBeVisible({ timeout: 30_000 })
        await expect(toast.getByTestId('reconcile-toast-text')).toHaveText(
          'AniList review finished: 2 sent'
        )

        // Open review: the finished review, nothing left to decide.
        await toast.locator('[data-action="open-review"]').click()
        await expect(sheet).toBeVisible({ timeout: 30_000 })
        await expect(sheet.getByTestId('reconcile-reading')).toHaveCount(0, { timeout: 30_000 })
        await expect(toast).toHaveCount(0)
        await expect(count('differs')).toHaveText('0')
        await expect(count('only-primary')).toHaveText('0')
        await expect(count('only-other')).toHaveText('0')
        await expect(sheet.locator('input[type="radio"]')).toHaveCount(0)
        await expect(sheet.locator('[data-action="background"]')).toHaveCount(0)

        // Closed again: no review row, no "Syncing…", nothing left in the background.
        await sheet.locator('[data-action="close"]').click()
        await expect(sheet).toHaveCount(0)
        await expect(chip).not.toContainText('Syncing')
        await chip.click()
        await expect(page.getByTestId('sync-popover')).toBeVisible()
        await expect(page.getByTestId('sync-popover').getByTestId('sync-review')).toHaveCount(0)
        await chip.click()
        await expect(page.getByTestId('sync-popover')).toHaveCount(0)
        await expect(page.getByTestId('reconcile-toast')).toHaveCount(0)
        // A is untouched on both by the review.
        expect(shiki!.rate(A.malId)).toMatchObject({ episodes: 2, status: 'watching' })
        expect(anilist!.entry(A.malId)).toMatchObject({ progress: 2, status: 'CURRENT' })
        shikiBase = shiki!.calls.length
        alBase = anilist!.mutations().length
      })

      await test.step('3. marking episode 3 writes Shikimori, and AniList gets progress alone', async () => {
        await playToWatched(page, file(3), 3)
        await expect.poll(() => shiki!.rate(A.malId)?.episodes, { timeout: 30_000 }).toBe(3)
        await expect.poll(() => anilist!.entry(A.malId)?.progress, { timeout: 30_000 }).toBe(3)
        await expect.poll(() => queueLength(page, 'anilist'), { timeout: 30_000 }).toBe(0)
        expect(shiki!.calls.slice(shikiBase)).toContain(`PATCH /api/v2/user_rates/${A.rateId}`)
        const sent = anilist!.mutations().slice(alBase)
        expect(sent).toHaveLength(1)
        expect(sent[0].operation).toBe('SaveMediaListEntry')
        expect(sent[0].variables).toMatchObject({ mediaId: A.mediaId, progress: 3 })
        expect(sent[0].variables).not.toHaveProperty('scoreRaw')
        expect(sent[0].variables).not.toHaveProperty('status')
        expect(anilist!.entry(A.malId)).toMatchObject({ status: 'CURRENT', score: 80 })
      })

      let shikiAtStop = 0
      let alAtStop = 0
      await test.step('4. with Shikimori down, only its queue grows; AniList gets the write; no Offline pill', async () => {
        await expect.poll(() => queueLength(page, 'shikimori')).toBe(0)
        alAtStop = anilist!.mutations().length
        await shiki!.stop()
        shikiAtStop = shiki!.calls.length

        await playToWatched(page, file(4), 4)

        await expect.poll(() => queueLength(page, 'shikimori'), { timeout: 30_000 }).toBe(1)
        await expect.poll(() => anilist!.entry(A.malId)?.progress, { timeout: 30_000 }).toBe(4)
        await expect.poll(() => queueLength(page, 'anilist'), { timeout: 30_000 }).toBe(0)
        const sent = anilist!.mutations().slice(alAtStop)
        expect(sent).toHaveLength(1)
        expect(sent[0].variables).toMatchObject({ mediaId: A.mediaId, progress: 4 })
        expect(sent[0].variables).not.toHaveProperty('scoreRaw')
        expect(sent[0].variables).not.toHaveProperty('status')
        expect(shiki!.calls.length).toBe(shikiAtStop)
        expect(await queueLength(page, 'shikimori')).toBe(1)

        await page.locator('.user-chip .u-sync.toggle').click()
        const popover = page.getByTestId('sync-popover')
        await expect(popover.locator('.sync-row[data-tracker="shikimori"]')).toContainText(
          '1 pending'
        )
        await expect(popover.locator('.sync-row[data-tracker="anilist"]')).toContainText('Synced')
        await page.locator('.user-chip .u-sync.toggle').click()
        await expect(popover).toHaveCount(0)

        await expect(page.getByTestId('offline-pill')).toHaveCount(0)
        expect(await offlinePillSeen()).toBe(false)
        expect(shiki!.calls.length).toBe(shikiAtStop)
      })

      await test.step('5. Shikimori comes back: its queue drains, and AniList gets no second write', async () => {
        await shiki!.restart()
        await page.evaluate(() =>
          (
            window as unknown as { api: { trackerTriggerSync(t: string): Promise<void> } }
          ).api.trackerTriggerSync('shikimori')
        )
        await expect.poll(() => queueLength(page, 'shikimori'), { timeout: 30_000 }).toBe(0)
        expect(shiki!.calls.slice(shikiAtStop)).toContain(`PATCH /api/v2/user_rates/${A.rateId}`)
        expect(shiki!.rate(A.malId)).toMatchObject({ episodes: 4, status: 'watching' })
        expect(anilist!.entry(A.malId)).toMatchObject({ progress: 4, status: 'CURRENT' })
        expect(anilist!.mutations().length).toBe(alAtStop + 1)
        expect(await offlinePillSeen()).toBe(false)
      })

      assertNoDownloads(launched)
    } finally {
      await app.close().catch(() => {})
    }
  } finally {
    await Promise.all([shiki?.close(), smotret?.close(), anilist?.close()])
    profile.cleanup()
  }
})

// #866: the Shikimori list read left adult titles out, so a title on both
// lists was offered as "Only on AniList", with a Remove that deletes it there.
test('a censored title on both lists is not offered for removal from AniList', async () => {
  test.setTimeout(2 * 60_000)
  const t0 = Date.now() - 3_600_000
  const D = { animeId: 7104, malId: 9174, mediaId: 19174, name: 'Censored Show' }
  const F = { animeId: 7105, malId: 9175, mediaId: 19175, name: 'Plain Show' }
  let shiki: ShikimoriStub | undefined
  let smotret: SmotretStub | undefined
  let anilist: AnilistStub | undefined
  const profile = makeProfile({
    prefix: 'anime-dl-two-trackers-censored-',
    config: {
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      shikimoriUser: USER,
      shikimoriCredentials: {
        access_token: 'e2e-access-866',
        refresh_token: 'e2e-refresh-866',
        token_type: 'Bearer',
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 30 * 86400,
        scope: 'user_rates'
      },
      malIdMap: Object.fromEntries(
        [C, D, F].map((t) => [t.malId, { id: t.animeId, title: t.name }])
      )
    }
  })
  try {
    shiki = await startShikimoriStub({
      user: USER,
      anime: [
        { malId: D.malId, name: D.name, episodes: 12, censored: true },
        { malId: F.malId, name: F.name, episodes: 12 }
      ],
      rates: [
        { id: 8004, target_id: D.malId, episodes: 0, status: 'planned', score: 0, rewatches: 0 },
        { id: 8005, target_id: F.malId, episodes: 0, status: 'planned', score: 0, rewatches: 0 }
      ],
      at: t0
    })
    smotret = await startSmotretStub()
    anilist = await startAnilistStub({
      user: AL_USER,
      token: AL_TOKEN,
      media: [C, D, F].map((t) => ({
        mediaId: t.mediaId,
        idMal: t.malId,
        title: t.name,
        episodes: 12
      })),
      entries: [C, D, F].map((t, i) => ({
        id: 30010 + i,
        mediaId: t.mediaId,
        idMal: t.malId,
        status: 'PLANNING',
        score: 0,
        progress: 0,
        repeat: 0
      })),
      at: Math.floor(t0 / 1000)
    })
    const launched = await launchApp(profile, {
      env: {
        ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
        ANIME_DL_SMOTRET_API_BASE: smotret.base,
        ANIME_DL_ANILIST_ORIGIN: anilist.origin
      }
    })
    const { app } = launched
    try {
      await assertUserData(app, profile)
      await app.evaluate(({ shell }) => {
        shell.openExternal = (async () => {}) as never
      })
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')

      await test.step('Shikimori’s list read has landed', async () => {
        await nav(page, 'Shikimori')
        const acts = page.locator('.tracker-list-view .act-row .act-title')
        await expect(acts.filter({ hasText: F.name })).toHaveCount(1, { timeout: 30_000 })
      })

      await test.step('the review lists only the AniList-only title under “Only on AniList”', async () => {
        await nav(page, 'Settings')
        await page.locator('.settings-tab', { hasText: 'Trackers' }).click()
        const card = page.locator('.tracker-account-card[data-tracker-id="anilist"]')
        await card.locator('.anilist-open').click()
        await card.locator('.anilist-token').fill(AL_TOKEN)
        await card.locator('.anilist-submit').click()
        await expect(card.locator('.conn-card')).toContainText('Connected')
        const sheet = page.getByTestId('reconcile-sheet')
        await expect(sheet).toBeVisible({ timeout: 30_000 })
        await expect(sheet.getByTestId('reconcile-reading')).toHaveCount(0, { timeout: 30_000 })
        const count = (tab: string) =>
          sheet.locator(`.tab[data-tab="${tab}"]`).getByTestId('tab-count')
        await expect(count('only-other')).toHaveText('1')
        await expect(count('differs')).toHaveText('0')
        await sheet.locator('.tab[data-tab="only-other"]').click()
        await expect(sheet.locator(`[data-key="mal:${C.malId}"]`)).toBeVisible()
        await expect(sheet.locator(`[data-key="mal:${D.malId}"]`)).toHaveCount(0)
        await sheet.locator('[data-action="close"]').click()
        await expect(sheet).toHaveCount(0)
      })
      expect(shiki!.ratesQueries.length).toBeGreaterThan(0)
      for (const q of shiki!.ratesQueries) expect(q.has('censored')).toBe(false)
      assertNoDownloads(launched)
    } finally {
      await app.close().catch(() => {})
    }
  } finally {
    await Promise.all([shiki?.close(), smotret?.close(), anilist?.close()])
    profile.cleanup()
  }
})
