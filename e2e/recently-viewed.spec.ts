import { test, expect, type Locator, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { startSmotretStub, type SmotretStub } from './helpers/stubs/smotret'
import {
  assertNoDownloads,
  assertUserData,
  launchApp,
  makeProfile,
  type LaunchedApp,
  type Profile
} from './helpers/profile'

/**
 * Recently viewed (#771) on the built app. The smotret stub answers 404 to
 * everything, so the profile is seeded as `offline-library.spec.ts` seeds it:
 * two starred titles, each with an `animeCache` entry and a `poster-cache/`
 * file. Each title's remote poster URL is on the stub, so a card that fetched
 * its poster from the network would show in the stub's request log. Every
 * tracker origin is a closed local port. Made-up ids and names only.
 */

const A_ID = 4771
const B_ID = 4772
const A_TITLE = 'Viewed Title Alpha'
const B_TITLE = 'Viewed Title Beta'
const DAY_MS = 24 * 60 * 60 * 1000

// A valid 1×1 PNG.
const POSTER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
)

function anime(origin: string, id: number, title: string): Record<string, unknown> {
  return {
    id,
    title,
    titles: { romaji: title },
    posterUrlSmall: `${origin}/posters/${id}.jpg`,
    numberOfEpisodes: 2,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2024,
    season: 'spring'
  }
}

function cacheEntry(origin: string, id: number, title: string): Record<string, unknown> {
  return {
    animeDetail: {
      ...anime(origin, id, title),
      posterUrl: `${origin}/posters/${id}-big.jpg`,
      descriptions: [],
      genres: [],
      episodes: [
        { id: id * 10 + 1, episodeFull: '1 серия', episodeInt: '1', episodeType: 'tv', isActive: 1 }
      ]
    },
    episodes: {},
    qualityProbes: {},
    cachedAt: Date.now() - DAY_MS,
    posterCached: true
  }
}

function persisted(profile: Profile): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(path.join(profile.userData, 'config.json'), 'utf-8'))
  } catch {
    return {}
  }
}

const persistedIds = (profile: Profile): number[] =>
  ((persisted(profile).recentlyViewed as { animeId: number }[] | undefined) ?? []).map(
    (e) => e.animeId
  )

test('Recently viewed lists opened titles newest first on Home, persists, and works offline', async () => {
  const stub: SmotretStub = await startSmotretStub()
  const profile = makeProfile({
    prefix: 'anime-dl-recently-viewed-',
    config: {
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      library: {
        [A_ID]: anime(stub.origin, A_ID, A_TITLE),
        [B_ID]: anime(stub.origin, B_ID, B_TITLE)
      },
      animeCache: {
        [A_ID]: cacheEntry(stub.origin, A_ID, A_TITLE),
        [B_ID]: cacheEntry(stub.origin, B_ID, B_TITLE)
      }
    }
  })
  const posterDir = path.join(profile.userData, 'poster-cache')
  fs.mkdirSync(posterDir)
  for (const id of [A_ID, B_ID]) fs.writeFileSync(path.join(posterDir, `${id}.jpg`), POSTER)

  const env = {
    ANIME_DL_SMOTRET_API_BASE: stub.base,
    ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9',
    ANIME_DL_ANILIST_ORIGIN: 'http://127.0.0.1:9',
    ANIME_DL_MAL_API_BASE: 'http://127.0.0.1:9',
    ANIME_DL_MAL_OAUTH_BASE: 'http://127.0.0.1:9'
  }

  let launched: LaunchedApp | undefined
  const launch = async (): Promise<Page> => {
    launched = await launchApp(profile, { env })
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    return page
  }
  const relaunch = async (): Promise<Page> => {
    if (launched) assertNoDownloads(launched)
    await launched?.app.close()
    launched = undefined
    return launch()
  }
  const nav = (page: Page, name: string): Locator =>
    page.locator('.sidebar').getByRole('button', { name, exact: true })
  const rail = (page: Page): Locator => page.getByTestId('recently-viewed')
  const railTitles = (page: Page): Locator => rail(page).locator('.acard-title')
  const back = async (page: Page): Promise<void> => {
    await page.locator('.detail-view .back-btn').first().click()
    await expect(page.locator('.detail-view')).toHaveCount(0)
  }

  try {
    let page = await launch()
    await expect(page.getByTestId('offline-pill')).toBeHidden()
    await expect(rail(page)).toHaveCount(0)

    // 1. Open A, back, open B, back: Home reads B, A.
    await nav(page, 'Library').click()
    for (const title of [A_TITLE, B_TITLE]) {
      await page.locator('.library-view .acard', { hasText: title }).click()
      await expect(page.locator('.detail-view h1')).toHaveText(title)
      await back(page)
    }
    await nav(page, 'Home').click()
    await expect(railTitles(page)).toHaveText([B_TITLE, A_TITLE])

    // 2. Reopen A from the rail: A, B, with no duplicate.
    await rail(page).locator('.acard', { hasText: A_TITLE }).click()
    await expect(page.locator('.detail-view h1')).toHaveText(A_TITLE)
    await back(page)
    await expect(railTitles(page)).toHaveText([A_TITLE, B_TITLE])
    await expect.poll(() => persistedIds(profile)).toEqual([A_ID, B_ID])

    // 3. It persisted.
    page = await relaunch()
    await expect(railTitles(page)).toHaveText([A_TITLE, B_TITLE])

    // 4. Work offline: the rail stays, with the cached posters.
    await nav(page, 'Settings').click()
    await page.getByRole('button', { name: 'General' }).click()
    await page.getByTestId('work-offline-switch').click()
    await expect(page.getByTestId('offline-pill')).toHaveText('Offline (manual)')
    await nav(page, 'Home').click()
    await expect(railTitles(page)).toHaveText([A_TITLE, B_TITLE])
    for (const img of await rail(page).locator('img.poster').all()) {
      await expect(img).toHaveAttribute('src', /^anime-poster:\/\/\d+$/)
      await expect
        .poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0)
    }
    expect(stub.calls.filter((c) => c.includes('/posters/'))).toEqual([])

    // 5. Clear → confirm hides the rail, and it stays hidden after a relaunch.
    await rail(page).getByTestId('rv-clear').click()
    await expect(rail(page)).toContainText('Clear 2 titles?')
    await rail(page).getByTestId('rv-clear-confirm').click()
    await expect(rail(page)).toHaveCount(0)
    await expect.poll(() => persistedIds(profile)).toEqual([])
    page = await relaunch()
    await expect(page.locator('.home-view')).toBeVisible()
    await expect(page.getByTestId('offline-pill')).toHaveText('Offline (manual)')
    await expect(rail(page)).toHaveCount(0)
    expect(stub.calls.filter((c) => c.includes('/posters/'))).toEqual([])
  } finally {
    try {
      if (launched) assertNoDownloads(launched)
    } finally {
      await launched?.app.close()
      await stub.close()
      profile.cleanup()
    }
  }
})
