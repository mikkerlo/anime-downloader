import { describe, it, expect, afterEach, vi } from 'vitest'
import { malAuthorizeUrl } from '../../src/main/trackers/mal/auth'
import {
  ANILIST_ORIGIN,
  ANILIST_ORIGIN_ENV,
  anilistOrigin,
  MAL_API_BASE,
  MAL_API_BASE_ENV,
  MAL_OAUTH_BASE,
  MAL_OAUTH_BASE_ENV,
  malApiBase,
  malOauthBase,
  probeUrlsFor,
  SHIKIMORI_ORIGIN_ENV,
  SMOTRET_API_BASE,
  SMOTRET_API_BASE_ENV,
  applyApiBaseOverrides,
  getSmotretDomain,
  rewriteSmotretUrl,
  setSmotretDomain,
  shikimoriOrigin,
  smotretApiBase,
  smotretApiBaseFor,
  smotretOrigin
} from '../../src/main/lib/api-bases'
import { SHIKIMORI_ORIGIN } from '../../src/shared/shikimori'
import { normalizeSmotretDomain, SMOTRET_DOMAINS } from '../../src/shared/smotret-domains'
import { SmotretApi } from '../../src/main/smotret-api'
import * as shikimori from '../../src/main/shikimori'
import { createAniListClient, deadTokenError } from '../../src/main/trackers/anilist/client'
import { createAniListLimiter } from '../../src/main/trackers/anilist/limiter'

const STUBS = {
  [SMOTRET_API_BASE_ENV]: 'http://127.0.0.1:4001/api/',
  [SHIKIMORI_ORIGIN_ENV]: 'http://127.0.0.1:4002'
}

const realFetch = globalThis.fetch

function captureFetch(body: unknown): ReturnType<typeof vi.fn> {
  const stub = vi.fn(
    async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => body,
        text: async () => JSON.stringify(body)
      }) as unknown as Response
  )
  globalThis.fetch = stub
  return stub
}

afterEach(() => {
  applyApiBaseOverrides({}, false)
  setSmotretDomain('app')
  globalThis.fetch = realFetch
})

describe('API base overrides (#567)', () => {
  it('defaults to the production hosts', () => {
    expect(smotretApiBase()).toBe('https://smotret-anime.app/api')
    expect(SMOTRET_API_BASE).toBe('https://smotret-anime.app/api')
    expect(shikimoriOrigin()).toBe(SHIKIMORI_ORIGIN)
  })

  it('honours both variables in an unpackaged build, trailing slash dropped', () => {
    applyApiBaseOverrides(STUBS, false)
    expect(smotretApiBase()).toBe('http://127.0.0.1:4001/api')
    expect(shikimoriOrigin()).toBe('http://127.0.0.1:4002')
  })

  it('ignores them in a packaged build', () => {
    applyApiBaseOverrides(STUBS, true)
    expect(smotretApiBase()).toBe(SMOTRET_API_BASE)
    expect(shikimoriOrigin()).toBe(SHIKIMORI_ORIGIN)
  })

  it('ignores an empty or blank value', () => {
    applyApiBaseOverrides({ [SMOTRET_API_BASE_ENV]: '', [SHIKIMORI_ORIGIN_ENV]: '  ' }, false)
    expect(smotretApiBase()).toBe(SMOTRET_API_BASE)
    expect(shikimoriOrigin()).toBe(SHIKIMORI_ORIGIN)
  })

  it('points SmotretApi requests at the override', async () => {
    applyApiBaseOverrides(STUBS, false)
    const stub = captureFetch({ data: [] })
    await new SmotretApi(() => '').searchAnime('x')
    expect(String(stub.mock.calls[0][0])).toMatch(/^http:\/\/127\.0\.0\.1:4001\/api\/series/)
  })

  // #685 review: the subtitle and mp4-fallback builders went to the real host
  // under a stubbed API.
  it('builds the subtitle and mp4-fallback URLs on the override’s site', () => {
    applyApiBaseOverrides(STUBS, false)
    const api = new SmotretApi(() => 'tok')
    expect(smotretOrigin()).toBe('http://127.0.0.1:4001')
    expect(api.getSubtitlesUrl(9001)).toBe(
      'http://127.0.0.1:4001/translations/ass/9001?download=1&access_token=tok'
    )
    expect(api.getFallbackVideoUrl(9001, 720)).toBe(
      'http://127.0.0.1:4001/translations/mp4/9001?format=mp4&height=720&access_token=tok'
    )
    expect(rewriteSmotretUrl('https://smotret-anime.ru/posters/9.jpg')).toBe(
      'http://127.0.0.1:4001/posters/9.jpg'
    )
  })

  it('drops /api from an override, takes the origin of any other, and ignores it packaged', () => {
    applyApiBaseOverrides({ [SMOTRET_API_BASE_ENV]: 'http://127.0.0.1:4003/smotret' }, false)
    expect(smotretOrigin()).toBe('http://127.0.0.1:4003')
    applyApiBaseOverrides({ [SMOTRET_API_BASE_ENV]: 'http://127.0.0.1:4004/smotret/api' }, false)
    expect(smotretOrigin()).toBe('http://127.0.0.1:4004/smotret')
    applyApiBaseOverrides(STUBS, true)
    expect(smotretOrigin()).toBe('https://smotret-anime.app')
    applyApiBaseOverrides({}, false)
    expect(smotretOrigin()).toBe('https://smotret-anime.app')
  })

  it('points Shikimori requests and the auth URL at the override', async () => {
    applyApiBaseOverrides(STUBS, false)
    const stub = captureFetch({ id: 1, nickname: 'n', image: { x48: '' } })
    await shikimori.getUser('tok')
    expect(String(stub.mock.calls[0][0])).toMatch(/^http:\/\/127\.0\.0\.1:4002\/api\//)
    expect(shikimori.getAuthUrl()).toMatch(/^http:\/\/127\.0\.0\.1:4002\/oauth\/authorize\?/)
  })

  // #703: AniList's GraphQL origin.
  it('ANIME_DL_ANILIST_ORIGIN applies unpackaged and is ignored packaged', async () => {
    expect(anilistOrigin()).toBe(ANILIST_ORIGIN)
    expect(ANILIST_ORIGIN).toBe('https://graphql.anilist.co')
    applyApiBaseOverrides({ [ANILIST_ORIGIN_ENV]: 'http://127.0.0.1:4005/' }, false)
    expect(anilistOrigin()).toBe('http://127.0.0.1:4005')
    const stub = captureFetch({ data: { Page: { media: [] } } })
    const client = createAniListClient({ limiter: createAniListLimiter({ deadTokenError }) })
    await client.request('query X { x }', {}, { priority: 'interactive' })
    expect(String(stub.mock.calls[0][0])).toBe('http://127.0.0.1:4005')
    applyApiBaseOverrides({ [ANILIST_ORIGIN_ENV]: 'http://127.0.0.1:4005' }, true)
    expect(anilistOrigin()).toBe(ANILIST_ORIGIN)
  })
})

// #702: MAL has two hosts, so two overrides.
describe('the MyAnimeList overrides (#702)', () => {
  const MAL_STUBS = {
    [MAL_API_BASE_ENV]: 'http://127.0.0.1:4005/v2/',
    [MAL_OAUTH_BASE_ENV]: 'http://127.0.0.1:4006/v1/oauth2'
  }

  it('default to the two production hosts', () => {
    expect(malApiBase()).toBe('https://api.myanimelist.net/v2')
    expect(malOauthBase()).toBe('https://myanimelist.net/v1/oauth2')
    expect([MAL_API_BASE, MAL_OAUTH_BASE]).toEqual([malApiBase(), malOauthBase()])
  })

  it('a packaged build ignores both', () => {
    applyApiBaseOverrides(MAL_STUBS, true)
    expect(malApiBase()).toBe(MAL_API_BASE)
    expect(malOauthBase()).toBe(MAL_OAUTH_BASE)
  })

  it('unpackaged, both apply, and the authorize URL uses the OAuth override', () => {
    applyApiBaseOverrides(MAL_STUBS, false)
    expect(malApiBase()).toBe('http://127.0.0.1:4005/v2')
    expect(malOauthBase()).toBe('http://127.0.0.1:4006/v1/oauth2')
    const url = malAuthorizeUrl({
      clientId: 'c',
      verifier: 'v'.repeat(128),
      state: 's',
      redirectUri: 'http://localhost:41753/callback'
    })
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:4006\/v1\/oauth2\/authorize\?/)
  })
})

describe('probeUrlsFor: the offline probe follows the primary (#717)', () => {
  const ALL = {
    ...STUBS,
    [ANILIST_ORIGIN_ENV]: 'http://127.0.0.1:4003',
    [MAL_API_BASE_ENV]: 'http://127.0.0.1:4005/v2'
  }

  it('no primary and a Shikimori primary probe exactly what 6.x probes', () => {
    expect(probeUrlsFor(null)).toEqual([SMOTRET_API_BASE, SHIKIMORI_ORIGIN])
    expect(probeUrlsFor('shikimori')).toEqual([smotretApiBase(), shikimoriOrigin()])
    applyApiBaseOverrides(ALL, false)
    expect(probeUrlsFor(null)).toEqual(['http://127.0.0.1:4001/api', 'http://127.0.0.1:4002'])
    expect(probeUrlsFor('shikimori')).toEqual([smotretApiBase(), shikimoriOrigin()])
  })

  it('an AniList primary probes smotret and the AniList origin, not Shikimori', () => {
    expect(probeUrlsFor('anilist')).toEqual([SMOTRET_API_BASE, ANILIST_ORIGIN])
    applyApiBaseOverrides(ALL, false)
    expect(probeUrlsFor('anilist')).toEqual(['http://127.0.0.1:4001/api', 'http://127.0.0.1:4003'])
  })

  it("a MyAnimeList primary probes smotret and MAL's API origin", () => {
    expect(probeUrlsFor('mal')).toEqual([SMOTRET_API_BASE, 'https://api.myanimelist.net'])
    applyApiBaseOverrides(ALL, false)
    expect(probeUrlsFor('mal')).toEqual(['http://127.0.0.1:4001/api', 'http://127.0.0.1:4005'])
  })

  it('a packaged build probes the production hosts whatever the env says', () => {
    applyApiBaseOverrides(ALL, true)
    expect(probeUrlsFor('anilist')).toEqual([SMOTRET_API_BASE, ANILIST_ORIGIN])
    expect(probeUrlsFor(null)).toEqual([SMOTRET_API_BASE, SHIKIMORI_ORIGIN])
  })
})

describe('the smotret domain (#801)', () => {
  it('the domain moves every base: the API, the site and the offline probe', () => {
    expect(getSmotretDomain()).toBe('app')
    setSmotretDomain('co')
    expect(getSmotretDomain()).toBe('co')
    expect(smotretApiBase()).toBe('https://smotret-anime.co/api')
    expect(smotretOrigin()).toBe('https://smotret-anime.co')
    expect(probeUrlsFor(null)[0]).toBe('https://smotret-anime.co/api')
    setSmotretDomain('org')
    expect(smotretApiBase()).toBe('https://smotret-anime.org/api')
    expect(probeUrlsFor('anilist')[0]).toBe('https://smotret-anime.org/api')
    // The constants stay the `.app` default.
    expect(SMOTRET_API_BASE).toBe('https://smotret-anime.app/api')
  })

  it('smotretApiBaseFor builds each domain’s base without moving the chosen one', () => {
    expect(SMOTRET_DOMAINS.map((d) => smotretApiBaseFor(d.id))).toEqual([
      'https://smotret-anime.app/api',
      'https://smotret-anime.co/api',
      'https://smotret-anime.org/api'
    ])
    expect(smotretApiBase()).toBe('https://smotret-anime.app/api')
  })

  it.each(['app', 'co', 'org'])('normalizeSmotretDomain keeps %s', (d) => {
    expect(normalizeSmotretDomain(d)).toBe(d)
  })

  it.each([['ru'], ['com'], [''], [' co'], ['CO'], ['APP'], [null], [undefined], [42], [{}]])(
    'normalizeSmotretDomain maps %j to app',
    (value) => {
      expect(normalizeSmotretDomain(value)).toBe('app')
    }
  )

  it('an override without {domain} wins over the domain', () => {
    applyApiBaseOverrides(STUBS, false)
    setSmotretDomain('org')
    expect(smotretApiBase()).toBe('http://127.0.0.1:4001/api')
    expect(smotretOrigin()).toBe('http://127.0.0.1:4001')
    expect(smotretApiBaseFor('co')).toBe('http://127.0.0.1:4001/api')
  })

  it('an override with {domain} gets the chosen id on every read, before the site root is taken', () => {
    applyApiBaseOverrides(
      { [SMOTRET_API_BASE_ENV]: 'http://127.0.0.1:4006/smotret/{domain}/api' },
      false
    )
    expect(smotretApiBase()).toBe('http://127.0.0.1:4006/smotret/app/api')
    setSmotretDomain('co')
    expect(smotretApiBase()).toBe('http://127.0.0.1:4006/smotret/co/api')
    expect(smotretOrigin()).toBe('http://127.0.0.1:4006/smotret/co')
    expect(smotretApiBaseFor('org')).toBe('http://127.0.0.1:4006/smotret/org/api')
    expect(rewriteSmotretUrl('https://smotret-anime.app/posters/1.jpg')).toBe(
      'http://127.0.0.1:4006/smotret/co/posters/1.jpg'
    )
  })

  it('a packaged build ignores the override and follows the domain', () => {
    applyApiBaseOverrides(
      { [SMOTRET_API_BASE_ENV]: 'http://127.0.0.1:4006/smotret/{domain}/api' },
      true
    )
    setSmotretDomain('org')
    expect(smotretApiBase()).toBe('https://smotret-anime.org/api')
    expect(smotretOrigin()).toBe('https://smotret-anime.org')
  })
})

describe('rewriteSmotretUrl (#684, every known host since #801)', () => {
  it.each([
    [
      'https://smotret-anime.ru/posters/1234.5678.200x600.0.jpg',
      'https://smotret-anime.app/posters/1234.5678.200x600.0.jpg'
    ],
    [
      'https://www.smotret-anime.ru/posters/1234.jpg?v=2',
      'https://smotret-anime.app/posters/1234.jpg?v=2'
    ],
    [
      'http://smotretanime.ru/translations/ass/42?download=1&access_token=t',
      'https://smotret-anime.app/translations/ass/42?download=1&access_token=t'
    ],
    ['https://www.smotretanime.ru/posters/9.jpg', 'https://smotret-anime.app/posters/9.jpg'],
    [
      'https://anime-365.ru/posters/9.jpg?a=1&b=2',
      'https://smotret-anime.app/posters/9.jpg?a=1&b=2'
    ],
    ['https://www.anime-365.ru/posters/9.jpg', 'https://smotret-anime.app/posters/9.jpg'],
    ['https://SMOTRET-ANIME.RU/posters/9.jpg', 'https://smotret-anime.app/posters/9.jpg'],
    // #801: the hosts the user did not pick move too, with the path, query and hash.
    ['https://smotret-anime.co/posters/9.jpg', 'https://smotret-anime.app/posters/9.jpg'],
    ['https://smotret-anime.org/catalog/9', 'https://smotret-anime.app/catalog/9'],
    [
      'https://smotret-anime.com/posters/9.jpg?v=3#top',
      'https://smotret-anime.app/posters/9.jpg?v=3#top'
    ],
    [
      'https://www.smotret-anime.co/translations/ass/42?download=1&access_token=t',
      'https://smotret-anime.app/translations/ass/42?download=1&access_token=t'
    ],
    ['https://www.smotret-anime.app/posters/9.jpg', 'https://smotret-anime.app/posters/9.jpg']
  ])('%s → .app', (from, to) => {
    expect(rewriteSmotretUrl(from)).toBe(to)
  })

  it.each([
    [
      'https://smotret-anime.app/posters/9.jpg?x=1#h',
      'https://smotret-anime.org/posters/9.jpg?x=1#h'
    ],
    ['https://smotret-anime.co/posters/9.jpg', 'https://smotret-anime.org/posters/9.jpg'],
    ['https://smotret-anime.ru/posters/9.jpg', 'https://smotret-anime.org/posters/9.jpg']
  ])('under org, %s → %s', (from, to) => {
    setSmotretDomain('org')
    expect(rewriteSmotretUrl(from)).toBe(to)
  })

  it.each(['app', 'co', 'org'] as const)(
    'a URL already on the chosen host (%s) is null: no self-redirect',
    (d) => {
      setSmotretDomain(d)
      expect(rewriteSmotretUrl(`https://smotret-anime.${d}/posters/9.jpg?v=1#x`)).toBeNull()
    }
  )

  it.each([
    'https://shikimori.io/system/animes/original/9.jpg',
    'https://example.invalid/9.jpg',
    'https://notsmotret-anime.ru/posters/9.jpg',
    'https://smotret-anime.ru.example.invalid/posters/9.jpg',
    'https://smotret-anime.net/posters/9.jpg',
    'anime-poster://1',
    'ftp://smotret-anime.ru/posters/9.jpg',
    'ftp://smotret-anime.co/posters/9.jpg',
    'not a url',
    ''
  ])('%s → null', (url) => {
    expect(rewriteSmotretUrl(url)).toBeNull()
  })
})
