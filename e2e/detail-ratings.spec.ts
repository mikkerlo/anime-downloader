import { test, expect } from '@playwright/test'
import {
  assertNoDownloads,
  assertUserData,
  launchApp,
  makeProfile,
  type LaunchedApp
} from './helpers/profile'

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
