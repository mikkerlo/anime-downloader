import { test, expect, type Locator, type Page } from '@playwright/test'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { startAnilistStub, type AnilistStub } from './helpers/stubs/anilist'
import { startShikimoriStub, type ShikimoriStub } from './helpers/stubs/shikimori'
import { startSmotretStub, type SmotretStub } from './helpers/stubs/smotret'

/**
 * The Activity history page (#864) on the built app. Shikimori's stub pages
 * its history as the live API does, one row past the limit, so a page boundary
 * shown twice would be one row too many. Every title is in `malIdMap`, so no
 * row waits for smotret.
 */

const USER = { id: 1001, nickname: 'akira', avatar: '' }
const AL_USER = { id: 5001, name: 'alice', scoreFormat: 'POINT_10' as const }
const AL_TOKEN = 'e2e-anilist-token-864'
const CLOSED = 'http://127.0.0.1:9'
const TITLES = Array.from({ length: 12 }, (_, i) => ({
  malId: 9501 + i,
  animeId: 7501 + i,
  mediaId: 19501 + i,
  name: `History Show ${i + 1}`
}))
const ROWS = 130
const HOUR = 3_600_000

/** Newest first, every three hours: show 1 is added, show 2 planned, the rest watched. */
function historyRows(now: number) {
  return Array.from({ length: ROWS }, (_, i) => ({
    id: 90_000 - i,
    malId: TITLES[i % 12].malId,
    description:
      i % 12 === 0
        ? 'Добавлено в список'
        : i % 12 === 1
          ? 'Запланировано'
          : `Просмотрены ${i}-й и ${i + 1}-й эпизоды`,
    createdAt: new Date(now - i * 3 * HOUR).toISOString()
  }))
}

const detail = (t: (typeof TITLES)[number]): Record<string, unknown> => ({
  id: t.animeId,
  title: t.name,
  titles: { romaji: t.name },
  posterUrlSmall: '',
  posterUrl: '',
  numberOfEpisodes: 12,
  type: 'tv',
  typeTitle: 'TV Series',
  year: 2024,
  season: 'spring',
  descriptions: [],
  episodes: []
})

const profileFor = (prefix: string) =>
  makeProfile({
    prefix,
    config: {
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      shikimoriUser: USER,
      shikimoriCredentials: {
        access_token: 'e2e-access-864',
        refresh_token: 'e2e-refresh-864',
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 30 * 86_400
      },
      malIdMap: Object.fromEntries(
        TITLES.map((t) => [
          t.malId,
          { id: t.animeId, title: t.name, titles: { romaji: t.name }, posterUrlSmall: '' }
        ])
      )
    }
  })

const shikimoriFor = (now: number): Promise<ShikimoriStub> =>
  startShikimoriStub({
    user: USER,
    anime: TITLES.map((t) => ({ malId: t.malId, name: t.name, episodes: 12 })),
    rates: [{ id: 1, target_id: 9501, episodes: 2, status: 'watching', score: 0, rewatches: 0 }],
    at: now - HOUR,
    history: historyRows(now)
  })

const nav = (page: Page, name: string): Locator =>
  page.locator('.sidebar').getByRole('button', { name, exact: true })

test('the page lists, pages, filters and opens the Shikimori history, and keeps it offline', async () => {
  test.setTimeout(120_000)
  const profile = profileFor('anime-dl-history-')
  const shiki = await shikimoriFor(Date.now())
  const smotret = await startSmotretStub()
  for (const t of TITLES)
    smotret.routes.set(`/smotret/api/series/${t.animeId}`, { data: detail(t) })
  const launched = await launchApp(profile, {
    env: {
      ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
      ANIME_DL_SMOTRET_API_BASE: smotret.base,
      ANIME_DL_ANILIST_ORIGIN: CLOSED,
      ANIME_DL_MAL_API_BASE: CLOSED,
      ANIME_DL_MAL_OAUTH_BASE: CLOSED
    }
  })
  try {
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    const view = page.locator('.history-view')
    const rows = view.getByTestId('history-row')
    const body = view.locator('.body')

    await test.step('nothing is read until the page is opened', async () => {
      await expect(nav(page, 'History')).toBeVisible()
      expect(shiki.historyPages).toEqual([])
      await nav(page, 'History').click()
      await expect(rows).toHaveCount(100)
      expect(shiki.historyPages).toEqual([1])
    })

    await test.step('rows are grouped by day, with the actions in words', async () => {
      await expect(view.locator('.day h3').first()).toHaveText('Today')
      const actions = view.getByTestId('history-action')
      await expect(actions.nth(0)).toHaveText('Added to list')
      await expect(actions.nth(1)).toHaveText('Status: Planned')
      await expect(actions.nth(2)).toHaveText('Watched episodes 2 and 3')
    })

    await test.step('a row opens its title, and Back returns to the same scroll', async () => {
      await body.evaluate((el) => (el.scrollTop = 800))
      await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBe(800)
      const index = await body.evaluate((el) => {
        const top = el.getBoundingClientRect().top
        return Array.from(el.querySelectorAll('.row')).findIndex(
          (r) => r.getBoundingClientRect().top >= top
        )
      })
      await rows.nth(index).click()
      await expect(page.locator('.detail-view h1')).toHaveText(TITLES[index % 12].name)
      await page.locator('.detail-view .back-btn').first().click()
      await expect(view).toBeVisible()
      await expect
        .poll(async () => Math.abs((await body.evaluate((el) => el.scrollTop)) - 800))
        .toBeLessThanOrEqual(2)
    })

    await test.step('scrolling down reads page 2, with no row twice', async () => {
      await body.evaluate((el) => (el.scrollTop = el.scrollHeight))
      await expect(rows).toHaveCount(ROWS)
      await expect(view.getByTestId('history-end')).toContainText("That's all Shikimori keeps")
      expect(shiki.historyPages).toEqual([1, 2])
    })

    await test.step('Recently added has each title once, with its status now', async () => {
      await view.getByRole('button', { name: 'Recently added', exact: true }).click()
      await expect(view.locator('.row-title')).toHaveText([TITLES[0].name, TITLES[1].name])
      await expect(view.getByTestId('history-pill')).toHaveText(['Watching', 'Not on your list'])
    })

    await test.step('Work offline, after a reload: page 1 from the snapshot', async () => {
      await page.evaluate(() =>
        (
          window as unknown as { api: { offlineSetManual(on: boolean): Promise<unknown> } }
        ).api.offlineSetManual(true)
      )
      await page.reload()
      await expect(page.getByTestId('offline-pill')).toBeVisible()
      await nav(page, 'History').click()
      await expect(rows).toHaveCount(100)
      await expect(view.getByTestId('history-stamp')).toContainText('Last updated')
      await expect(view.getByTestId('history-load-more')).toHaveCount(0)
      await expect(view.getByTestId('history-end')).toHaveCount(0)
      expect(shiki.historyPages).toEqual([1, 2])
    })
    assertNoDownloads(launched)
  } finally {
    await launched.app.close()
    await shiki.close()
    await smotret.close()
    profile.cleanup()
  }
})

test('two trackers: the picker switches history, and AniList’s outage stays its own', async () => {
  test.setTimeout(3 * 60_000)
  const now = Date.now()
  const profile = profileFor('anime-dl-history-two-')
  let shiki: ShikimoriStub | undefined
  let smotret: SmotretStub | undefined
  let anilist: AnilistStub | undefined
  try {
    shiki = await shikimoriFor(now)
    smotret = await startSmotretStub()
    const [first, second] = TITLES
    anilist = await startAnilistStub({
      user: AL_USER,
      token: AL_TOKEN,
      media: TITLES.map((t) => ({
        mediaId: t.mediaId,
        idMal: t.malId,
        title: t.name,
        episodes: 12
      })),
      entries: [
        {
          id: 30001,
          mediaId: first.mediaId,
          idMal: first.malId,
          status: 'CURRENT',
          score: 0,
          progress: 2,
          repeat: 0
        }
      ],
      at: Math.floor((now - HOUR) / 1000),
      activities: [
        {
          id: 7002,
          mediaId: first.mediaId,
          status: 'watched episode',
          progress: '1 - 2',
          createdAt: Math.floor(now / 1000)
        },
        {
          id: 7001,
          mediaId: second.mediaId,
          status: 'plans to watch',
          progress: null,
          createdAt: Math.floor(now / 1000) - 60
        }
      ]
    })
    const launched = await launchApp(profile, {
      env: {
        ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
        ANIME_DL_SMOTRET_API_BASE: smotret.base,
        ANIME_DL_ANILIST_ORIGIN: anilist.origin,
        ANIME_DL_MAL_API_BASE: CLOSED,
        ANIME_DL_MAL_OAUTH_BASE: CLOSED
      }
    })
    try {
      await assertUserData(launched.app, profile)
      // AniList's sign-in opens its authorize page in the browser: never here.
      await launched.app.evaluate(({ shell }) => {
        shell.openExternal = (async () => {}) as never
      })
      const page = await launched.app.firstWindow()
      await page.waitForLoadState('domcontentloaded')

      await test.step('connect AniList from its card', async () => {
        await nav(page, 'Settings').click()
        await page.locator('.settings-tab', { hasText: 'Trackers' }).click()
        const card = page.locator('.tracker-account-card[data-tracker-id="anilist"]')
        await card.locator('.anilist-open').click()
        await card.locator('.anilist-token').fill(AL_TOKEN)
        await card.locator('.anilist-submit').click()
        await expect(card.locator('.conn-card')).toContainText('Connected')
        const sheet = page.getByTestId('reconcile-sheet')
        await expect(sheet).toBeVisible({ timeout: 30_000 })
        await expect(sheet.getByTestId('reconcile-reading')).toHaveCount(0, { timeout: 30_000 })
        await sheet.locator('[data-action="close"]').click()
        await expect(sheet).toHaveCount(0)
      })

      const view = page.locator('.history-view')
      const rows = view.getByTestId('history-row')
      const actions = view.getByTestId('history-action')
      const picker = view.getByRole('combobox', { name: 'Tracker' })

      await test.step('the primary first, AniList from the picker', async () => {
        await nav(page, 'History').click()
        await expect(picker).toHaveValue('shikimori')
        await expect(rows).toHaveCount(100)
        await picker.selectOption('anilist')
        await expect(actions).toHaveText(['Watched episodes 1–2', 'Status: Planned'])
        await expect(view.getByRole('button', { name: 'Scores', exact: true })).toHaveCount(0)
      })

      await test.step('AniList down: its error beside its rows, and Shikimori untouched', async () => {
        await anilist!.stop()
        await view.getByTestId('history-refresh').click()
        await expect(view.getByTestId('history-error')).toBeVisible({ timeout: 30_000 })
        await expect(rows).toHaveCount(2)
        await picker.selectOption('shikimori')
        await expect(rows).toHaveCount(100)
        await expect(view.getByTestId('history-error')).toHaveCount(0)
      })

      await test.step('AniList back: its rows without the error', async () => {
        await anilist!.restart()
        await picker.selectOption('anilist')
        await expect(view.getByTestId('history-error')).toHaveCount(0, { timeout: 30_000 })
        await expect(rows).toHaveCount(2)
      })
      assertNoDownloads(launched)
    } finally {
      await launched.app.close()
    }
  } finally {
    await anilist?.close()
    await shiki?.close()
    await smotret?.close()
    profile.cleanup()
  }
})

// #866: the list read sent `censored=true`, which left every adult title out of
// the user's own list, so a title added today read "Not on your list".
test('a censored title on the list shows its status in Recently added, and the list page lists it', async () => {
  test.setTimeout(120_000)
  const now = Date.now()
  const [shown, adult] = [TITLES[0], TITLES[2]]
  const profile = profileFor('anime-dl-history-censored-')
  const shiki = await startShikimoriStub({
    user: USER,
    anime: TITLES.map((t) => ({
      malId: t.malId,
      name: t.name,
      episodes: 12,
      censored: t === adult
    })),
    rates: [
      { id: 1, target_id: shown.malId, episodes: 2, status: 'watching', score: 0, rewatches: 0 },
      { id: 2, target_id: adult.malId, episodes: 0, status: 'planned', score: 0, rewatches: 0 }
    ],
    at: now - HOUR,
    history: [
      {
        id: 2,
        malId: adult.malId,
        description: 'Добавлено в список',
        createdAt: new Date(now - 60_000).toISOString()
      },
      {
        id: 1,
        malId: shown.malId,
        description: 'Добавлено в список',
        createdAt: new Date(now - HOUR).toISOString()
      }
    ]
  })
  const smotret = await startSmotretStub()
  const launched = await launchApp(profile, {
    env: {
      ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
      ANIME_DL_SMOTRET_API_BASE: smotret.base,
      ANIME_DL_ANILIST_ORIGIN: CLOSED,
      ANIME_DL_MAL_API_BASE: CLOSED,
      ANIME_DL_MAL_OAUTH_BASE: CLOSED
    }
  })
  try {
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')

    await test.step('History → Recently added: both titles with their status', async () => {
      await nav(page, 'History').click()
      const view = page.locator('.history-view')
      await expect(view.getByTestId('history-row')).toHaveCount(2)
      await view.getByRole('button', { name: 'Recently added', exact: true }).click()
      await expect(view.locator('.row-title')).toHaveText([adult.name, shown.name])
      await expect(view.getByTestId('history-pill')).toHaveText(['Planned', 'Watching'])
    })

    await test.step('the list page lists it', async () => {
      await nav(page, 'Shikimori').click()
      const list = page.locator('.tracker-list-view')
      await expect(list.locator('.act-row .act-title').filter({ hasText: adult.name })).toHaveCount(
        1
      )
    })

    expect(shiki.ratesQueries.length).toBeGreaterThan(0)
    for (const q of shiki.ratesQueries) expect(q.has('censored')).toBe(false)
    assertNoDownloads(launched)
  } finally {
    await launched.app.close()
    await shiki.close()
    await smotret.close()
    profile.cleanup()
  }
})
