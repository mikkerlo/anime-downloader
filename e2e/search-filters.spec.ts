import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoDownloads, assertUserData, launchApp, makeProfile } from './helpers/profile'
import { startSmotretStub } from './helpers/stubs/smotret'
import { startShikimoriStub } from './helpers/stubs/shikimori'

/**
 * Search's filters (#798), on the built app against the smotret stub. The stub
 * answers `/series/` with one body whatever the query string, so the spec
 * swaps the body between pages and asserts on the URLs it recorded. Every
 * tracker origin is a closed local port.
 */

const SERIES = '/smotret/api/series/'

type Row = { id: number; posterUrlSmall: string } & Record<string, unknown>

function fixtureRows(name: string, origin: string): Row[] {
  const file = path.resolve(
    __dirname,
    '..',
    'test',
    'fixtures',
    'smotret',
    `series-filter-${name}.json`
  )
  const rows = (JSON.parse(fs.readFileSync(file, 'utf8')) as { data: Row[] }).data
  // Posters stay on the stub: nothing reaches the real host.
  return rows.map((r) => ({ ...r, posterUrlSmall: `${origin}/posters/${r.id}.jpg` }))
}

const seriesUrls = (urls: string[]): URLSearchParams[] =>
  urls
    .filter((u) => u.startsWith(`GET ${SERIES}?`))
    .map((u) => new URLSearchParams(u.slice(`GET ${SERIES}?`.length)))

test('filters browse with no query, page with Load more, and recover a failed page with Retry', async () => {
  const smotret = await startSmotretStub()
  const page1 = fixtureRows('phase-active-offset50', smotret.origin)
  const page2 = fixtureRows('phase-inactive-offset0', smotret.origin)
  const page3 = fixtureRows('default-order', smotret.origin)
  expect(page1).toHaveLength(50)
  expect(page2).toHaveLength(50)
  smotret.routes.set(SERIES, { data: page1 })

  const profile = makeProfile({
    prefix: 'anime-dl-search-filters-',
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

    await page.locator('.sidebar').getByRole('button', { name: 'Search', exact: true }).click()
    await page.getByTestId('filters-toggle').click()
    await page.locator('.gp-chip[data-genre-id="2"]').click()
    await page.getByTestId('type-movie').check()

    // One debounced search, with both filters and no query.
    const cards = page.locator('.remote-grid .acard')
    await expect(cards).toHaveCount(50)
    await expect.poll(() => seriesUrls(smotret.urls).length).toBe(1)
    const first = seriesUrls(smotret.urls)[0]
    expect(first.get('chips')).toBe('genre@=2')
    expect(first.getAll('type[]')).toEqual(['movie'])
    expect(first.has('query')).toBe(false)
    expect(first.get('offset')).toBe('0')
    expect(first.get('limit')).toBe('50')
    await expect(page.getByTestId('search-count')).toHaveText('· 50+ titles')
    await expect(page.getByTestId('active-chip')).toHaveText([/Adventure/, /Movie/])

    // Load more: the second recorded URL carries the cursor's offset.
    smotret.routes.set(SERIES, { data: page2 })
    await page.getByTestId('search-load-more').click()
    await expect(cards).toHaveCount(100)
    const second = seriesUrls(smotret.urls)[1]
    expect(second.get('offset')).toBe('50')
    expect(second.get('chips')).toBe('genre@=2')

    // A 404 on the next page: its error with Retry, and every loaded card stays.
    smotret.routes.delete(SERIES)
    await page.getByTestId('search-load-more').click()
    const moreError = page.getByTestId('search-more-error')
    await expect(moreError).toContainText("Couldn't load more from smotret-anime.")
    await expect(cards).toHaveCount(100)
    await expect(page.getByTestId('search-remote-error')).toHaveCount(0)

    smotret.routes.set(SERIES, { data: page3 })
    await moreError.getByTestId('search-more-retry').click()
    await expect(cards).toHaveCount(100 + page3.length)
    await expect(moreError).toHaveCount(0)
    const urls = seriesUrls(smotret.urls)
    expect(urls.map((p) => p.get('offset'))).toEqual(['0', '50', '100', '100'])
    // A short page ends the scan.
    await expect(page.getByTestId('search-load-more')).toHaveCount(0)
    await expect(page.getByTestId('search-count')).toHaveText(`· ${100 + page3.length} titles`)

    // Clear all empties the chips and, with no query, goes back to the start.
    await page.getByTestId('clear-all-filters').click()
    await expect(page.getByTestId('active-chips')).toHaveCount(0)
    await expect(page.getByText('Search for anime to get started.')).toBeVisible()
    expect(seriesUrls(smotret.urls)).toHaveLength(4)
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

// S2 (#798): an age rating or a Shikimori sort reads the Shikimori stub's
// `/api/animes`, then maps the page back through smotret's MAL-id lookup.
function shikiRows(name: string): { id: number }[] {
  const file = path.resolve(__dirname, '..', 'test', 'fixtures', 'shikimori', `${name}.json`)
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { body: { id: number }[] }).body
}

function lookupRows(name: string, origin: string): Row[] {
  const file = path.resolve(
    __dirname,
    '..',
    'test',
    'fixtures',
    'smotret',
    `series-lookup-${name}.json`
  )
  const rows = (JSON.parse(fs.readFileSync(file, 'utf8')) as { data: Row[] }).data
  return rows.map((r) => ({ ...r, posterUrlSmall: `${origin}/posters/${r.id}.jpg` }))
}

test('an age rating searches Shikimori, maps to smotret, counts the missing titles, and recovers with Retry', async () => {
  const smotret = await startSmotretStub()
  const page1 = shikiRows('animes-search-rating-popularity')
  const page2 = shikiRows('animes-search-isekai-pg13')
  // As if smotret lacked three of the first page's titles.
  const missing = new Set([page1[1].id, page1[7].id, page1[30].id])
  const lookup1 = lookupRows('rating-popularity', smotret.origin).filter(
    (r) => !missing.has(r.myAnimeListId as number)
  )
  smotret.routes.set(SERIES, { data: lookup1 })
  const shiki = await startShikimoriStub({
    user: { id: 1, nickname: 'stub', avatar: '' },
    anime: [],
    rates: [],
    at: Date.now(),
    animes: page1
  })

  const profile = makeProfile({
    prefix: 'anime-dl-search-shikimori-',
    config: { prefetchNextEpisode: 'off', autoDownloadEnabled: false }
  })
  const closed = 'http://127.0.0.1:9'
  const launched = await launchApp(profile, {
    env: {
      ANIME_DL_SHIKIMORI_ORIGIN: shiki.origin,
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

    await page.locator('.sidebar').getByRole('button', { name: 'Search', exact: true }).click()
    await page.getByTestId('filters-toggle').click()
    await page.getByTestId('age-pg_13').check()

    const cards = page.locator('.remote-grid .acard')
    await expect(cards).toHaveCount(47)
    expect(shiki.animesQueries).toHaveLength(1)
    expect(Object.fromEntries(shiki.animesQueries[0])).toEqual({
      rating: 'pg_13',
      order: 'ranked',
      censored: 'true',
      limit: '50',
      page: '1'
    })
    // One smotret lookup for the page's 50 MAL ids, and no smotret search.
    const lookups = seriesUrls(smotret.urls)
    expect(lookups).toHaveLength(1)
    expect(lookups[0].getAll('myAnimeListId[]').map(Number)).toEqual(page1.map((r) => r.id))
    expect(lookups[0].has('chips')).toBe(false)
    await expect(page.getByTestId('search-hidden-count')).toHaveText(
      "3 matching titles aren't on smotret-anime, so they're not available to download."
    )
    await expect(page.getByTestId('active-chip')).toHaveText([/PG-13\s*via Shikimori/])

    // A Shikimori sort: the order changes and the label says so.
    await page.getByTestId('sort-popularity').click()
    await expect.poll(() => shiki.animesQueries.length).toBe(2)
    expect(shiki.animesQueries[1].get('order')).toBe('popularity')
    await expect(page.getByTestId('search-sort')).toHaveText('Sorted by popularity via Shikimori')

    // Load more: page 2, and its lookup.
    shiki.animes = page2
    smotret.routes.set(SERIES, { data: lookupRows('isekai-pg13', smotret.origin) })
    await page.getByTestId('search-load-more').click()
    await expect.poll(() => shiki.animesQueries.length).toBe(3)
    expect(shiki.animesQueries[2].get('page')).toBe('2')
    // Two of page 2's titles were on page 1 already.
    await expect(cards).toHaveCount(50)
    await expect(page.getByTestId('search-load-more')).toHaveCount(0)

    // Shikimori unreachable: its error names it and the filters, with Retry.
    shiki.animes = page1
    smotret.routes.set(SERIES, { data: lookup1 })
    await shiki.stop()
    await page.getByTestId('age-r').check()
    const err = page.getByTestId('search-remote-error')
    await expect(err).toContainText(
      "Couldn't reach Shikimori for the age-rating filter and the popularity sort."
    )
    await shiki.restart()
    await err.getByTestId('search-retry').click()
    await expect(cards).toHaveCount(47)
    await expect(err).toHaveCount(0)
    const retried = shiki.animesQueries.at(-1)!
    expect(retried.get('rating')).toBe('pg_13,r')

    // Without the Shikimori filters, a genre is smotret's own search again.
    const shikiCount = shiki.animesQueries.length
    smotret.routes.set(SERIES, { data: fixtureRows('default-order', smotret.origin) })
    await page.getByTestId('clear-all-filters').click()
    await expect(page.getByText('Search for anime to get started.')).toBeVisible()
    await page.locator('.gp-chip[data-genre-id="2"]').click()
    await expect.poll(() => seriesUrls(smotret.urls).at(-1)?.get('chips')).toBe('genre@=2')
    await expect(cards).toHaveCount(5)
    await expect(page.getByTestId('search-hidden-count')).toHaveCount(0)
    await expect(page.getByTestId('search-sort')).toHaveText('Sorted by MAL score')
    expect(shiki.animesQueries).toHaveLength(shikiCount)
  } finally {
    try {
      assertNoDownloads(launched)
    } finally {
      await launched.app.close()
      await smotret.close()
      await shiki.close()
      profile.cleanup()
    }
  }
})
