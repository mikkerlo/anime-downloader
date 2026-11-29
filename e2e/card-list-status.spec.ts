import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { startShikimoriStub } from './helpers/stubs/shikimori'
import { startSmotretStub } from './helpers/stubs/smotret'

/**
 * The list-status pill on Search's cards (#783), on the built app against local
 * stubs. Shikimori has one `planned` rate, on MAL id 9181. The smotret stub
 * answers every `/series/` request with the same two titles, the first carrying
 * `myAnimeListId: 9181`: that body serves both the list read's MAL → smotret
 * lookup and the search. Every other tracker origin is a closed local port.
 */

const USER = { id: 1783, nickname: 'kashita-fan', avatar: '' }
const PLANNED = { animeId: 8101, malId: 9181, name: 'Kashita Maryoku wa Revo Barai de' }
const OTHER = { animeId: 8102, name: 'Kashita Other Title' }

test('a Search card on the Shikimori list reads "Planned"; one not on it has no pill', async () => {
  const t0 = Date.now()
  const shiki = await startShikimoriStub({
    user: USER,
    anime: [{ malId: PLANNED.malId, name: PLANNED.name, episodes: 12 }],
    rates: [
      { id: 7831, target_id: PLANNED.malId, episodes: 0, status: 'planned', score: 0, rewatches: 0 }
    ],
    at: t0
  })
  const smotret = await startSmotretStub()
  const card = (id: number, title: string) => ({
    id,
    title,
    titles: { romaji: title },
    posterUrlSmall: `${smotret.origin}/posters/${id}.jpg`,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2026,
    season: 'spring'
  })
  smotret.routes.set('/smotret/api/series/', {
    data: [
      { ...card(PLANNED.animeId, PLANNED.name), myAnimeListId: PLANNED.malId },
      card(OTHER.animeId, OTHER.name)
    ]
  })

  const profile = makeProfile({ prefix: 'anime-dl-card-list-status-' })
  const serverAt = new Date(t0).toISOString()
  const configPath = path.join(profile.userData, 'config.json')
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ...config,
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      shikimoriUser: USER,
      shikimoriCredentials: {
        access_token: 'e2e-access-783',
        refresh_token: 'e2e-refresh-783',
        token_type: 'Bearer',
        created_at: Math.floor(t0 / 1000),
        expires_in: 30 * 86400,
        scope: 'user_rates'
      },
      shikimoriUserRates: [
        {
          rate: {
            id: 7831,
            target_id: PLANNED.malId,
            episodes: 0,
            status: 'planned',
            score: 0,
            rewatches: 0,
            updated_at: serverAt,
            serverUpdatedAt: serverAt
          },
          shikiAnime: { id: PLANNED.malId, name: PLANNED.name },
          smotretAnime: null
        }
      ]
    }),
    { mode: 0o600 }
  )

  const launched = await launchApp(profile, {
    env: {
      ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
      ANIME_DL_SMOTRET_API_BASE: smotret.base,
      ANIME_DL_ANILIST_ORIGIN: 'http://127.0.0.1:9',
      ANIME_DL_MAL_API_BASE: 'http://127.0.0.1:9',
      ANIME_DL_MAL_OAUTH_BASE: 'http://127.0.0.1:9'
    }
  })
  try {
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByTestId('offline-pill')).toBeHidden()

    await page.locator('.sidebar').getByRole('button', { name: 'Search', exact: true }).click()
    await page.locator('input.search-input').fill('Kashita')
    await page.locator('input.search-input').press('Enter')

    const cards = page.locator('.remote-grid .acard')
    await expect(cards).toHaveCount(2)
    const pill = cards.nth(0).getByTestId('card-list-status')
    await expect(pill).toHaveText('Planned')
    await expect(pill).toHaveAttribute('data-status', 'planned')
    await expect(pill).toHaveAttribute('title', 'On your Shikimori list: Planned')
    await expect(cards.nth(1).getByTestId('card-list-status')).toHaveCount(0)
    // The label renders as a line of text: `.poster-wrap` zeroes line-height,
    // which collapses an unset label to 0px and leaves an empty sliver.
    const label = await pill.locator('.ls-text').boundingBox()
    expect(label?.height ?? 0).toBeGreaterThanOrEqual(10)
    const box = await pill.boundingBox()
    const poster = await cards.nth(0).locator('.poster-wrap').boundingBox()
    expect(box && poster).toBeTruthy()
    // Bottom-left of the poster, inside it.
    expect(box!.x - poster!.x).toBeCloseTo(8, 0)
    expect(poster!.y + poster!.height - (box!.y + box!.height)).toBeCloseTo(8, 0)
    // The rate was only read: nothing reached Shikimori's write endpoints.
    expect(shiki.calls.filter((c) => !c.startsWith('GET '))).toEqual([])
  } finally {
    try {
      assertNoDownloads(launched)
    } finally {
      await launched.app.close()
      await shiki.close()
      await smotret.close()
      profile.cleanup()
    }
  }
})
