import { test, expect, type Page } from '@playwright/test'
import { startSmotretStub, type SmotretStub } from './helpers/stubs/smotret'
import {
  assertNoDownloads,
  assertUserData,
  launchApp,
  makeProfile,
  type LaunchedApp
} from './helpers/profile'

/**
 * The preferred title language (#859) on the built app: one title has the same
 * name on Home, in the Library and on its page, a change in Settings shows
 * without a restart, and it persists. Holding Shift shows the next name. The smotret stub answers 404 to
 * everything, so the profile is seeded. Made-up id and names only.
 */

const ID = 4859
const NAMES = { ru: 'Русское имя', romaji: 'Romaji Name', en: 'English Name', ja: '日本名' }

test('a title has the name in the chosen language on every screen', async () => {
  const stub: SmotretStub = await startSmotretStub()
  const anime = {
    id: ID,
    title: `${NAMES.ru} / ${NAMES.romaji}`,
    titles: NAMES,
    posterUrlSmall: `${stub.origin}/posters/${ID}.jpg`,
    numberOfEpisodes: 2,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2024,
    season: 'spring'
  }
  const profile = makeProfile({
    prefix: 'anime-dl-title-language-',
    config: {
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      library: { [ID]: anime },
      animeCache: {
        [ID]: {
          animeDetail: {
            ...anime,
            posterUrl: anime.posterUrlSmall,
            descriptions: [],
            genres: [],
            episodes: [
              {
                id: ID * 10 + 1,
                episodeFull: '1 серия',
                episodeInt: '1',
                episodeType: 'tv',
                isActive: 1
              }
            ]
          },
          episodes: {},
          qualityProbes: {},
          cachedAt: Date.now(),
          posterCached: false
        }
      },
      watchProgress: { [`${ID}:1`]: { position: 300, duration: 1400, updatedAt: Date.now() } }
    }
  })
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

  try {
    let page = await launch()
    const nav = (name: string): Promise<void> =>
      page.locator('.sidebar').getByRole('button', { name, exact: true }).click()

    /** `names`: the shown one, then the title page's other lines in order. */
    const expectEverywhere = async (names: string[]): Promise<void> => {
      await nav('Home')
      await expect(page.locator('.home-view .cw-title')).toHaveText(names[0])
      await nav('Library')
      const card = page.locator('.library-view .acard')
      await expect(card.locator('.acard-title')).toHaveText(names[0])
      await card.click()
      await expect(page.locator('.detail-view h1')).toHaveText(names[0])
      await expect(page.getByTestId('detail-other-name')).toHaveText(names.slice(1))
      await page.locator('.detail-view .back-btn').first().click()
      await expect(page.locator('.detail-view')).toHaveCount(0)
    }

    await expectEverywhere([NAMES.romaji, NAMES.en, NAMES.ru, NAMES.ja])

    // Hold Shift for the next name: it stays when the pointer leaves the card.
    await nav('Library')
    const title = page.locator('.library-view .acard-title')
    await page.locator('.library-view .acard .poster-wrap').hover()
    await page.keyboard.down('Shift')
    await expect(title).toHaveText(NAMES.en)
    await page.mouse.move(2, 2)
    await expect(title).toHaveText(NAMES.en)
    await page.keyboard.up('Shift')
    await expect(title).toHaveText(NAMES.romaji)

    await nav('Settings')
    await page.locator('.settings-tab', { hasText: 'General' }).click()
    await page.locator('#title-language').selectOption('russian')
    await expect(page.locator('#title-language')).toHaveValue('russian')
    await expectEverywhere([NAMES.ru, NAMES.romaji, NAMES.en, NAMES.ja])

    assertNoDownloads(launched!)
    await launched!.app.close()
    launched = undefined
    page = await launch()
    await expectEverywhere([NAMES.ru, NAMES.romaji, NAMES.en, NAMES.ja])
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
