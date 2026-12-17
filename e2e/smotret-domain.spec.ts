import { test, expect, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import {
  assertNoDownloads,
  assertUserData,
  launchApp,
  makeProfile,
  type LaunchedApp,
  type Profile
} from './helpers/profile'
import { startSmotretStub, type SmotretStub } from './helpers/stubs/smotret'

/**
 * Settings › Connectors' Anime 365 address (#801), on the built app against
 * the smotret stub's `{domain}` base: each request lands on
 * `/smotret/<chosen id>/…`, so the stub sees which address it was meant for.
 * The seeded Library title's poster is a stored `.co` URL with no
 * `poster-cache/` copy, so the request gate redirects it to the chosen host.
 * Every tracker origin is a closed local port.
 */

const TITLE_ID = 4801
const TITLE = 'Domain Switch Title'
const STORED_POSTER = 'https://smotret-anime.co/posters/1.jpg'
const CLOSED = 'http://127.0.0.1:9'

function anime(): Record<string, unknown> {
  return {
    id: TITLE_ID,
    title: TITLE,
    titles: { romaji: TITLE },
    posterUrlSmall: STORED_POSTER,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2024,
    season: 'spring'
  }
}

function launch(profile: Profile, smotret: SmotretStub): Promise<LaunchedApp> {
  return launchApp(profile, {
    env: {
      ANIME_DL_SMOTRET_API_BASE: smotret.domainBase,
      ANIME_DL_SHIKIMORI_ORIGIN: CLOSED,
      ANIME_DL_ANILIST_ORIGIN: CLOSED,
      ANIME_DL_MAL_API_BASE: CLOSED,
      ANIME_DL_MAL_OAUTH_BASE: CLOSED
    }
  })
}

async function open(launched: LaunchedApp, profile: Profile): Promise<Page> {
  await assertUserData(launched.app, profile)
  const page = await launched.app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  return page
}

const nav = (page: Page, name: string) =>
  page.locator('.sidebar').getByRole('button', { name, exact: true })

/** The `GET /smotret/<id>/api/series/…` paths recorded from `since` on. */
function seriesCalls(smotret: SmotretStub, since: number): string[] {
  return smotret.calls.slice(since).filter((c) => /^GET \/smotret\/[^/]+\/api\/series\//.test(c))
}

async function search(page: Page, query: string): Promise<void> {
  await nav(page, 'Search').click()
  await page.locator('input.search-input').fill(query)
  await page.locator('input.search-input').press('Enter')
}

async function openConnectors(page: Page): Promise<void> {
  await nav(page, 'Settings').click()
  await page.getByRole('button', { name: 'Connectors' }).click()
}

async function close(launched: LaunchedApp | undefined): Promise<void> {
  if (!launched) return
  try {
    assertNoDownloads(launched)
  } finally {
    await launched.app.close()
  }
}

test('the chosen address moves search and stored posters live, and survives a relaunch', async () => {
  const smotret = await startSmotretStub()
  const profile = makeProfile({
    prefix: 'anime-dl-smotret-domain-',
    config: {
      prefetchNextEpisode: 'off',
      autoDownloadEnabled: false,
      library: { [TITLE_ID]: anime() }
    }
  })
  let launched: LaunchedApp | undefined
  try {
    // Launch on the default `.app`: the stored `.co` poster is redirected to
    // it, and a Search goes to it.
    launched = await launch(profile, smotret)
    let page = await open(launched, profile)
    await expect(page.getByTestId('offline-pill')).toBeHidden()
    await nav(page, 'Library').click()
    await expect(page.locator('.acard', { hasText: TITLE })).toBeVisible()
    await expect.poll(() => smotret.calls).toContain('GET /smotret/app/posters/1.jpg')
    let since = smotret.calls.length
    await search(page, 'frieren')
    await expect.poll(() => seriesCalls(smotret, since)).not.toEqual([])
    expect(seriesCalls(smotret, since).every((c) => c.startsWith('GET /smotret/app/'))).toBe(true)

    // Switch to `.org`, no relaunch: the next Search and the next poster load
    // use it.
    await openConnectors(page)
    await expect(page.getByTestId('smotret-domain-app')).toBeChecked()
    await page.getByTestId('smotret-domain-org').check()
    await expect(page.getByTestId('smotret-domain-current')).toHaveText(
      'Now using smotret-anime.org'
    )
    since = smotret.calls.length
    await search(page, 'mushishi')
    await expect.poll(() => seriesCalls(smotret, since)).not.toEqual([])
    expect(seriesCalls(smotret, since).every((c) => c.startsWith('GET /smotret/org/'))).toBe(true)
    await nav(page, 'Library').click()
    await expect.poll(() => smotret.calls.slice(since)).toContain('GET /smotret/org/posters/1.jpg')
    // The store's write is debounced.
    await expect
      .poll(
        () =>
          JSON.parse(fs.readFileSync(path.join(profile.userData, 'config.json'), 'utf8'))
            .smotretDomain
      )
      .toBe('org')

    // Test connection: only `.co` answers its series page; the others 404.
    smotret.routes.set('/smotret/co/api/series/', { data: [] })
    await openConnectors(page)
    since = smotret.calls.length
    await page.getByTestId('smotret-test-connection').click()
    await expect(page.getByTestId('smotret-probe-co')).toHaveText(/^Reachable · \d+ ms$/)
    await expect(page.getByTestId('smotret-probe-app')).toHaveText('Answered HTTP 404')
    await expect(page.getByTestId('smotret-probe-org')).toHaveText('Answered HTTP 404')
    expect(smotret.urls.slice(since).filter((u) => u.includes('limit=1&fields=id'))).toEqual(
      expect.arrayContaining([
        'GET /smotret/app/api/series/?limit=1&fields=id',
        'GET /smotret/co/api/series/?limit=1&fields=id',
        'GET /smotret/org/api/series/?limit=1&fields=id'
      ])
    )
    smotret.routes.delete('/smotret/co/api/series/')

    // Relaunch: the stored `.org` is applied at startup, so the first Search
    // goes there.
    await close(launched)
    launched = undefined
    since = smotret.calls.length
    launched = await launch(profile, smotret)
    page = await open(launched, profile)
    await search(page, 'frieren')
    await expect.poll(() => seriesCalls(smotret, since)).not.toEqual([])
    expect(seriesCalls(smotret, since)[0]).toMatch(/^GET \/smotret\/org\/api\/series\//)
    await openConnectors(page)
    await expect(page.getByTestId('smotret-domain-org')).toBeChecked()

    // A hand-edited `'ru'` is not a domain: startup applies `.app`, the tab
    // shows `.app`, and the file keeps what the user wrote.
    await close(launched)
    launched = undefined
    const configPath = path.join(profile.userData, 'config.json')
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>
    fs.writeFileSync(configPath, JSON.stringify({ ...config, smotretDomain: 'ru' }), {
      mode: 0o600
    })
    since = smotret.calls.length
    launched = await launch(profile, smotret)
    page = await open(launched, profile)
    await search(page, 'frieren')
    await expect.poll(() => seriesCalls(smotret, since)).not.toEqual([])
    expect(seriesCalls(smotret, since)[0]).toMatch(/^GET \/smotret\/app\/api\/series\//)
    await openConnectors(page)
    await expect(page.getByTestId('smotret-domain-app')).toBeChecked()
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).smotretDomain).toBe('ru')
  } finally {
    try {
      await close(launched)
    } finally {
      await smotret.close()
      profile.cleanup()
    }
  }
})
