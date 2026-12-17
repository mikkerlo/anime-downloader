import { test, expect, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { startSmotretStub } from './helpers/stubs/smotret'

/**
 * Browser-style Back and Forward (#805) on the built app: Search → a title →
 * Back → Forward is the same title, and Search comes back with its query, its
 * results and its scroll position. The smotret stub answers `/series/` with one
 * page of 50 titles and `/series/<id>` with each one's detail (no episodes).
 * Every tracker origin is a closed local port.
 */

const SERIES = '/smotret/api/series/'

type Row = { id: number; posterUrlSmall: string } & Record<string, unknown>

function fixtureRows(origin: string): Row[] {
  const file = path.resolve(
    __dirname,
    '..',
    'test',
    'fixtures',
    'smotret',
    'series-filter-phase-active-offset50.json'
  )
  const rows = (JSON.parse(fs.readFileSync(file, 'utf8')) as { data: Row[] }).data
  return rows.map((r) => ({ ...r, posterUrlSmall: `${origin}/posters/${r.id}.jpg` }))
}

const recentlyViewedIds = (userData: string): number[] => {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(userData, 'config.json'), 'utf-8'))
    return ((config.recentlyViewed as { animeId: number }[] | undefined) ?? []).map(
      (e) => e.animeId
    )
  } catch {
    return []
  }
}

test('Search → title → Back → Forward is the same title, and Search keeps its state', async () => {
  const smotret = await startSmotretStub()
  const rows = fixtureRows(smotret.origin)
  expect(rows).toHaveLength(50)
  smotret.routes.set(SERIES, { data: rows })
  // Every row has a detail: the card opened is whichever is on screen at 800.
  for (const r of rows) {
    smotret.routes.set(`${SERIES}${r.id}`, {
      data: { ...r, posterUrl: r.posterUrlSmall, descriptions: [], episodes: [] }
    })
  }

  const profile = makeProfile({
    prefix: 'anime-dl-history-nav-',
    config: { prefetchNextEpisode: 'off', autoDownloadEnabled: false }
  })
  const closed = 'http://127.0.0.1:9'
  const launched = await launchApp(profile, {
    env: {
      ANIME_DL_SHIKIMORI_ORIGIN: closed,
      ANIME_DL_SMOTRET_API_BASE: smotret.base,
      ANIME_DL_ANILIST_ORIGIN: closed,
      ANIME_DL_MAL_API_BASE: closed,
      ANIME_DL_MAL_OAUTH_BASE: closed
    }
  })
  try {
    await assertUserData(launched.app, profile)
    const page = await launched.app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByTestId('offline-pill')).toBeHidden()
    const back = page.getByTestId('nav-back')
    const forward = page.getByTestId('nav-forward')
    await expect(back).toBeDisabled()
    await expect(forward).toBeDisabled()

    // 1. Search a query; the results render.
    await page.locator('.sidebar').getByRole('button', { name: 'Search', exact: true }).click()
    const input = page.locator('input.search-input')
    await input.fill('Frieren')
    await input.press('Enter')
    const cards = page.locator('.remote-grid .acard')
    await expect(cards).toHaveCount(50)
    const count = await page.getByTestId('search-count').textContent()

    // 2. Scroll the results to 800.
    const body = page.locator('.search-view .body')
    await body.evaluate((el) => (el.scrollTop = 800))
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBe(800)

    // 3. Open title A: the first card fully on screen, so the click scrolls nothing.
    const index = await body.evaluate((el) => {
      const top = el.getBoundingClientRect().top
      return Array.from(el.querySelectorAll('.remote-grid .acard')).findIndex(
        (c) => c.getBoundingClientRect().top >= top
      )
    })
    expect(index).toBeGreaterThan(0)
    const aId = rows[index].id
    await cards.nth(index).click()
    const h1 = page.locator('.detail-view h1')
    await expect(h1).toBeVisible()
    const title = (await h1.textContent())!.trim()
    expect(title.length).toBeGreaterThan(0)
    await expect(page.getByTestId('detail-forward')).toBeDisabled()

    const searchIntact = async (p: Page): Promise<void> => {
      await expect(p.locator('.detail-view')).toHaveCount(0)
      await expect(p.locator('input.search-input')).toHaveValue('Frieren')
      await expect(cards).toHaveCount(50)
      await expect(p.getByTestId('search-count')).toHaveText(count!)
      await expect
        .poll(async () => Math.abs((await body.evaluate((el) => el.scrollTop)) - 800))
        .toBeLessThanOrEqual(2)
    }

    // 4. The header's Back: Search with the query, the results and the scroll.
    await page.locator('.detail-view .back-btn').click()
    await searchIntact(page)
    await expect(forward).toBeEnabled()

    // 5. The sidebar's Forward: title A again.
    await forward.click()
    await expect(h1).toHaveText(title)
    await expect(forward).toBeDisabled()

    // 6. Alt+ArrowLeft: Search again, intact.
    await page.keyboard.press('Alt+ArrowLeft')
    await searchIntact(page)

    // 7. Alt+ArrowRight: title A.
    await page.keyboard.press('Alt+ArrowRight')
    await expect(h1).toHaveText(title)

    // 8. A new navigation drops the entries ahead.
    await page.keyboard.press('Alt+ArrowLeft')
    await searchIntact(page)
    await expect(forward).toBeEnabled()
    await page.locator('.sidebar').getByRole('button', { name: 'Library', exact: true }).click()
    await expect(page.locator('.library-view')).toBeVisible()
    await expect(forward).toBeDisabled()
    await expect(back).toBeEnabled()

    // 9. Moving along history recorded nothing: A is in Recently viewed once.
    await expect.poll(() => recentlyViewedIds(profile.userData)).toEqual([aId])
  } finally {
    try {
      assertNoDownloads(launched)
    } finally {
      await launched.app.close()
      await smotret.close()
      profile.cleanup()
    }
  }
})
