import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import {
  assertNoDownloads,
  assertUserData,
  launchApp,
  makeProfile,
  type LaunchedApp
} from './helpers/profile'
import { startShikimoriStub } from './helpers/stubs/shikimori'
import { startSmotretStub } from './helpers/stubs/smotret'

/**
 * The detail hero's ratings row (#772) from caches alone: a Work offline
 * profile, seeded as `offline-views.spec.ts` is, whose cached `animeDetail`
 * carries smotret-anime's MAL mirror and World Art scores, plus a Shikimori
 * user with that title's `shikimoriAnimeDetails` entry. Work offline refuses
 * every request, so nothing here depends on the network.
 */

const ANIME_ID = 4343
const MAL_ID = 9253
const TITLE = 'Ratings Seeded Title'

const anime = {
  id: ANIME_ID,
  title: TITLE,
  titles: { romaji: TITLE },
  posterUrlSmall: 'https://example.invalid/p.jpg',
  numberOfEpisodes: 24,
  type: 'tv',
  typeTitle: 'TV Series',
  year: 2011,
  season: 'spring'
}

const detail = {
  ...anime,
  posterUrl: 'https://example.invalid/p.jpg',
  descriptions: [],
  genres: [],
  myAnimeListId: MAL_ID,
  myAnimeListScore: 9.07,
  worldArtScore: 9.1723,
  episodes: [{ id: 90101, episodeFull: '1 серия', episodeInt: '1', episodeType: 'tv', isActive: 1 }]
}

test('the detail page shows Shikimori, MAL and World Art ratings from caches while offline', async () => {
  const profile = makeProfile({
    prefix: 'anime-dl-detail-ratings-',
    config: {
      workOffline: true,
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      library: { [ANIME_ID]: anime },
      animeCache: {
        [ANIME_ID]: {
          animeDetail: detail,
          episodes: {},
          qualityProbes: {},
          cachedAt: Date.now(),
          posterCached: false
        }
      },
      shikimoriUser: { id: 7, nickname: 'e2e', avatar: '' },
      shikimoriCredentials: {
        access_token: 'e2e-access',
        refresh_token: 'e2e-refresh',
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 86_400
      },
      shikimoriAnimeDetails: {
        [MAL_ID]: {
          details: {
            id: MAL_ID,
            name: TITLE,
            russian: TITLE,
            kind: 'tv',
            description: null,
            description_html: null,
            rating: 'pg_13',
            duration: 24,
            aired_on: '2011-04-06',
            released_on: '2011-09-14',
            genres: [],
            studios: [],
            score: '8.79',
            status: 'released',
            episodes: 24,
            episodes_aired: 24
          },
          fetchedAt: Date.now()
        }
      }
    }
  })
  let launched: LaunchedApp | undefined
  try {
    launched = await launchApp(profile)
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect.poll(() => page.title()).toContain('Anime DL')
    await expect(page.getByTestId('offline-pill')).toHaveText('Offline (manual)')

    await page.locator('.sidebar').getByRole('button', { name: 'Library', exact: true }).click()
    await page.locator('.acard', { hasText: TITLE }).first().click()
    await expect(page.locator('.detail-view h1')).toHaveText(TITLE)

    const ratings = page.getByTestId('detail-ratings')
    const facts = ratings.locator('.fact')
    await expect(facts).toHaveCount(3)
    await expect(facts.locator('.f-label')).toHaveText(['Shikimori', 'MAL', 'World Art'])
    await expect(facts.locator('.f-value')).toHaveText(['8.79', '9.07', '9.17'])
    await expect(ratings.locator('[data-source="mal"]')).toHaveAttribute(
      'title',
      'MyAnimeList score (of 10), via smotret-anime'
    )
    await expect(ratings.locator('[data-source="anilist"]')).toHaveCount(0)
  } finally {
    try {
      if (launched) assertNoDownloads(launched)
    } finally {
      await launched?.app.close()
      profile.cleanup()
    }
  }
})

/**
 * Online, a title off the signed-in user's Shikimori list (#784): the open
 * reads `GET /api/animes/:id` once, with no token, and the figure fills in
 * place. Smotret and Shikimori are local stubs (`helpers/stubs/`), the other
 * trackers a closed port. The title is the reported one: MAL 62922, whose
 * smotret answer carries MAL 6.24 and World Art -1.
 */
test('online: a title off the Shikimori list shows Shikimori’s score after one public read', async () => {
  const ID = 41262
  const MAL = 62922
  const TITLE = 'Kashita Maryoku wa "Revo Barai" de Kyousei Choushuu'
  const PUBLIC = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, '..', 'test', 'fixtures', 'shikimori', 'anime-details-62922.json'),
      'utf8'
    )
  ) as Record<string, unknown>
  const user = { id: 7, nickname: 'e2e', avatar: '' }
  const smotret = await startSmotretStub()
  const shiki = await startShikimoriStub({
    user,
    anime: [],
    rates: [],
    at: Date.now(),
    details: { [MAL]: PUBLIC }
  })
  const card = {
    id: ID,
    title: TITLE,
    titles: { romaji: TITLE },
    posterUrlSmall: `${smotret.origin}/posters/${ID}.jpg`,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2026,
    season: 'autumn'
  }
  smotret.routes.set(`/smotret/api/series/${ID}`, {
    data: {
      ...card,
      posterUrl: card.posterUrlSmall,
      descriptions: [],
      genres: [],
      myAnimeListId: MAL,
      myAnimeListScore: 6.24,
      worldArtScore: -1,
      episodes: []
    }
  })
  const profile = makeProfile({
    prefix: 'anime-dl-detail-ratings-online-',
    config: {
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      library: { [ID]: card },
      shikimoriUser: user,
      shikimoriCredentials: {
        access_token: 'e2e-access',
        refresh_token: 'e2e-refresh',
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 86_400
      },
      shikimoriUserRates: [],
      shikimoriAnimeDetails: {}
    }
  })
  const detailsCalls = (): string[] => shiki.calls.filter((c) => c === `GET /api/animes/${MAL}`)
  const franchiseCalls = (): number =>
    shiki.calls.filter((c) => c === `GET /api/animes/${MAL}/franchise`).length
  let launched: LaunchedApp | undefined
  let config: { shikimoriAnimeDetails?: Record<string, unknown> } | null = null
  try {
    launched = await launchApp(profile, {
      env: {
        ANIME_DL_SMOTRET_API_BASE: smotret.base,
        ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
        ANIME_DL_ANILIST_ORIGIN: 'http://127.0.0.1:9',
        ANIME_DL_MAL_API_BASE: 'http://127.0.0.1:9',
        ANIME_DL_MAL_OAUTH_BASE: 'http://127.0.0.1:9'
      }
    })
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByTestId('offline-pill')).toBeHidden()
    const openTitle = async (): Promise<void> => {
      await page.locator('.sidebar').getByRole('button', { name: 'Library', exact: true }).click()
      await page.locator('.library-view .acard', { hasText: TITLE }).click()
      await expect(page.locator('.detail-view h1')).toHaveText(TITLE)
    }

    await openTitle()
    const ratings = page.getByTestId('detail-ratings')
    await expect(ratings.locator('[data-source="shikimori"] .f-value')).toHaveText('6.24')
    await expect(ratings.locator('.fact .f-label')).toHaveText(['Shikimori', 'MAL'])
    expect(detailsCalls()).toEqual([`GET /api/animes/${MAL}`])

    // Back and reopen: the session memo answers, and no request goes out.
    await expect.poll(franchiseCalls).toBe(1)
    await page.locator('.detail-view .back-btn').first().click()
    await expect(page.locator('.detail-view')).toHaveCount(0)
    await openTitle()
    await expect(ratings.locator('[data-source="shikimori"] .f-value')).toHaveText('6.24')
    await expect.poll(franchiseCalls).toBe(2)
    expect(detailsCalls()).toHaveLength(1)
  } finally {
    try {
      if (launched) assertNoDownloads(launched)
    } finally {
      await launched?.app.close()
      await shiki.close()
      await smotret.close()
      try {
        config = JSON.parse(fs.readFileSync(path.join(profile.userData, 'config.json'), 'utf8'))
      } finally {
        profile.cleanup()
      }
    }
  }
  // Never stored: the open's read is held for the session only (Shikimori-only, #688).
  expect(config?.shikimoriAnimeDetails).toEqual({})
})
