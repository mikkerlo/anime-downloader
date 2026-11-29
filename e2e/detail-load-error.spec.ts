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
 * A detail page whose source fails renders what it has (#781), on the built app
 * against a local smotret stub. Every tracker origin is a closed local port.
 *
 * 1. A starred title with no `animeCache` entry, and smotret answering its
 *    `/series/:id` with a 404: the fallback page shows the library card's title,
 *    Back and Retry; Retry after the stub starts serving the title paints it,
 *    and Back returns to Library.
 * 2. An announced title (the live `/series/44015` shape, no `episodes` key)
 *    opened from a remote Search result: the page renders with "No episodes yet".
 *    Poster URLs are moved onto the stub, so nothing leaves the machine.
 */

const ENV_CLOSED = {
  ANIME_DL_SHIKIMORI_ORIGIN: 'http://127.0.0.1:9',
  ANIME_DL_ANILIST_ORIGIN: 'http://127.0.0.1:9',
  ANIME_DL_MAL_API_BASE: 'http://127.0.0.1:9',
  ANIME_DL_MAL_OAUTH_BASE: 'http://127.0.0.1:9'
}

const FIXTURE = path.resolve(
  __dirname,
  '..',
  'test',
  'fixtures',
  'smotret',
  'series-no-episodes.json'
)

async function run(
  stub: SmotretStub,
  profile: Profile,
  body: (page: Page) => Promise<void>
): Promise<void> {
  let launched: LaunchedApp | undefined
  try {
    launched = await launchApp(profile, {
      env: { ANIME_DL_SMOTRET_API_BASE: stub.base, ...ENV_CLOSED }
    })
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await body(page)
  } finally {
    try {
      if (launched) assertNoDownloads(launched)
    } finally {
      await launched?.app.close()
      await stub.close()
      profile.cleanup()
    }
  }
}

const nav = (page: Page, name: string): Locator =>
  page.locator('.sidebar').getByRole('button', { name, exact: true })

test('a title smotret cannot load: the fallback page with the library title, Back and Retry', async () => {
  const ID = 4781
  const TITLE = 'Unloadable Title'
  const stub = await startSmotretStub()
  const card = {
    id: ID,
    title: TITLE,
    titles: { romaji: TITLE },
    posterUrlSmall: `${stub.origin}/posters/${ID}.jpg`,
    numberOfEpisodes: 1,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2024,
    season: 'spring'
  }
  const profile = makeProfile({
    prefix: 'anime-dl-detail-load-error-',
    config: { prefetchNextEpisode: 'off', autoDownloadEnabled: false, library: { [ID]: card } }
  })

  await run(stub, profile, async (page) => {
    await expect(page.getByTestId('offline-pill')).toBeHidden()
    await nav(page, 'Library').click()
    await page.locator('.library-view .acard', { hasText: TITLE }).click()

    const fallback = page.getByTestId('detail-load-error')
    await expect(fallback).toBeVisible()
    await expect(fallback.getByTestId('detail-fallback-title')).toHaveText(TITLE)
    await expect(fallback).toContainText("Couldn't load this title from smotret-anime.")
    await expect(fallback.locator('.back-btn')).toBeVisible()
    expect(stub.calls).toContain(`GET /smotret/api/series/${ID}`)

    // smotret starts answering: Retry paints the page.
    stub.routes.set(`/smotret/api/series/${ID}`, {
      data: {
        ...card,
        posterUrl: card.posterUrlSmall,
        descriptions: [],
        genres: [],
        episodes: []
      }
    })
    await fallback.getByTestId('detail-load-retry').click()
    await expect(page.locator('.detail-view h1')).toHaveText(TITLE)
    await expect(page.getByTestId('detail-load-error')).toHaveCount(0)

    await page.locator('.detail-view .back-btn').first().click()
    await expect(page.locator('.detail-view')).toHaveCount(0)
    await expect(page.locator('.library-view')).toBeVisible()
  })
})

test('Back on the fallback page returns to Library', async () => {
  const ID = 4782
  const TITLE = 'Another Unloadable Title'
  const stub = await startSmotretStub()
  const profile = makeProfile({
    prefix: 'anime-dl-detail-load-error-back-',
    config: {
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      library: {
        [ID]: {
          id: ID,
          title: TITLE,
          titles: { romaji: TITLE },
          posterUrlSmall: `${stub.origin}/posters/${ID}.jpg`,
          numberOfEpisodes: 1,
          type: 'tv',
          typeTitle: 'TV Series',
          year: 2024,
          season: 'spring'
        }
      }
    }
  })

  await run(stub, profile, async (page) => {
    await nav(page, 'Library').click()
    await page.locator('.library-view .acard', { hasText: TITLE }).click()
    const fallback = page.getByTestId('detail-load-error')
    await expect(fallback.getByTestId('detail-fallback-title')).toHaveText(TITLE)
    await fallback.locator('.back-btn').click()
    await expect(page.locator('.detail-view')).toHaveCount(0)
    await expect(page.locator('.library-view .acard', { hasText: TITLE })).toBeVisible()
  })
})

test('an announced title with no `episodes` key opens from Search with "No episodes yet"', async () => {
  const stub = await startSmotretStub()
  // The live-shaped series, with its poster URLs moved onto the stub.
  const series = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as { data: Record<string, unknown> }
  expect('episodes' in series.data).toBe(false)
  series.data.posterUrl = `${stub.origin}/posters/44015.jpg`
  series.data.posterUrlSmall = `${stub.origin}/posters/44015-small.jpg`
  const { id, title, titles, posterUrlSmall, numberOfEpisodes, type, typeTitle, year, season } =
    series.data
  stub.routes.set('/smotret/api/series/44015', series)
  stub.routes.set('/smotret/api/series/', {
    data: [{ id, title, titles, posterUrlSmall, numberOfEpisodes, type, typeTitle, year, season }]
  })
  const profile = makeProfile({
    prefix: 'anime-dl-detail-no-episodes-',
    config: { prefetchNextEpisode: 'off', autoDownloadEnabled: false }
  })

  await run(stub, profile, async (page) => {
    await nav(page, 'Search').click()
    await page.locator('input.search-input').fill('Beyond the System')
    await page.locator('input.search-input').press('Enter')
    await page.locator('.remote-grid .acard').first().click()

    await expect(page.locator('.detail-view h1')).toHaveText(
      'Ore dake Level Up na Ken: Beyond the System'
    )
    await expect(page.getByTestId('detail-no-episodes')).toContainText('No episodes yet')
    await expect(page.getByTestId('download-all')).toBeDisabled()
    await expect(page.getByTestId('download-all')).toHaveAttribute('title', 'No episodes yet')
    await expect(page.getByTestId('detail-load-error')).toHaveCount(0)
    expect(stub.calls).toContain('GET /smotret/api/series/44015')
    // No translations to read for a title with no episodes.
    expect(stub.calls.filter((c) => c.includes('/translations'))).toEqual([])
  })
})
