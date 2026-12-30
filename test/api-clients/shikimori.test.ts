import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { AnyMock } from '../helpers/any-mock'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import * as shikimori from '../../src/main/shikimori'
import { InMemoryStorage } from '../helpers/in-memory-storage'

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(resolve(__dirname, '../fixtures/shikimori', name), 'utf8'))
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body)
  } as unknown as Response
}

function mockFetchOnce(body: unknown, status = 200): void {
  global.fetch = vi.fn(async () => jsonResponse(body, status))
}

function lastFetchUrl(): string {
  const calls = (global.fetch as AnyMock).mock.calls
  return calls[calls.length - 1][0] as string
}

/** Doorkeeper's answer to an invalid, expired or revoked refresh token. */
const INVALID_GRANT_BODY = {
  error: 'invalid_grant',
  error_description:
    'The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.'
}

/** A store whose access token expired long ago, so a refresh is forced. */
function expiredCredsStore(extra: Record<string, unknown> = {}): InMemoryStorage {
  return new InMemoryStorage({
    shikimoriCredentials: {
      access_token: 'fake-access-token-stale',
      refresh_token: 'fake-refresh-token-dead',
      created_at: Math.floor(Date.now() / 1000) - 100_000,
      expires_in: 86_400
    },
    ...extra
  })
}

function ensureFresh(store: InMemoryStorage): Promise<string> {
  return shikimori.ensureFreshToken(
    store as unknown as Parameters<typeof shikimori.ensureFreshToken>[0]
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
  // The single-flight promise and the expiry listener are module-level state.
  shikimori.__resetRefreshStateForTests()
})

describe('shikimori client — fixture replay', () => {
  describe('getUser', () => {
    it('parses /api/users/whoami into ShikiUser', async () => {
      mockFetchOnce(fixture('whoami.json'))
      const user = await shikimori.getUser('access-token')
      expect(user).toEqual({
        id: 1,
        nickname: 'testuser',
        avatar: 'https://shikimori.one/system/users/x48/1.png'
      })
    })

    it('sends Bearer auth + User-Agent', async () => {
      mockFetchOnce(fixture('whoami.json'))
      await shikimori.getUser('access-token')
      const init = (global.fetch as AnyMock).mock.calls[0][1] as RequestInit
      expect(init.headers).toMatchObject({
        Authorization: 'Bearer access-token',
        'User-Agent': 'anime-dl'
      })
    })

    it('targets the shikimori.io origin (regression: shikimori.one now 301-redirects and undici strips auth cross-origin)', async () => {
      mockFetchOnce(fixture('whoami.json'))
      await shikimori.getUser('access-token')
      expect(lastFetchUrl()).toMatch(/^https:\/\/shikimori\.io\//)
    })
  })

  describe('getUserStats', () => {
    it('parses the anime status breakdown from the user object stats block', async () => {
      mockFetchOnce(fixture('user-stats.json'))
      const stats = await shikimori.getUserStats('tok', 1)
      expect(stats.statuses).toEqual([
        { name: 'planned', size: 12 },
        { name: 'watching', size: 7 },
        { name: 'completed', size: 41 },
        { name: 'dropped', size: 2 }
      ])
    })

    it('normalizes the score distribution to a 10-slot array indexed 1..10', async () => {
      mockFetchOnce(fixture('user-stats.json'))
      const stats = await shikimori.getUserStats('tok', 1)
      expect(stats.scores).toHaveLength(10)
      expect(stats.scores[9]).toBe(8) // score 10
      expect(stats.scores[7]).toBe(19) // score 8
      expect(stats.scores[5]).toBe(1) // score 6
      expect(stats.scores[0]).toBe(0) // score 1 — absent → 0
    })

    it('hits /api/users/:id', async () => {
      mockFetchOnce(fixture('user-stats.json'))
      await shikimori.getUserStats('tok', 42)
      expect(lastFetchUrl()).toContain('/api/users/42')
    })

    it('tolerates a missing stats block (fresh account)', async () => {
      mockFetchOnce({ id: 1, nickname: 'x', avatar: '' })
      const stats = await shikimori.getUserStats('tok', 1)
      expect(stats.statuses).toEqual([])
      expect(stats.scores).toEqual(new Array(10).fill(0))
    })
  })

  describe('getUserRate', () => {
    it('returns the single hit when the array is non-empty', async () => {
      mockFetchOnce(fixture('user-rates-found.json'))
      const rate = await shikimori.getUserRate('tok', 1, 5114)
      expect(rate).toMatchObject({
        id: 12345,
        episodes: 5,
        status: 'watching',
        target_id: 5114,
        // The server's clock that a read-patch writes into the cache (#752).
        updated_at: '2026-05-01T12:00:00.000+03:00'
      })
    })

    it('returns null when the API returns an empty array', async () => {
      mockFetchOnce(fixture('user-rates-empty.json'))
      const rate = await shikimori.getUserRate('tok', 1, 5114)
      expect(rate).toBeNull()
    })

    it('encodes user_id + target_id + target_type=Anime in the URL', async () => {
      mockFetchOnce(fixture('user-rates-empty.json'))
      await shikimori.getUserRate('tok', 42, 9253)
      expect(lastFetchUrl()).toContain('user_id=42')
      expect(lastFetchUrl()).toContain('target_id=9253')
      expect(lastFetchUrl()).toContain('target_type=Anime')
    })
  })

  describe('createUserRate', () => {
    it('POSTs the user_rate envelope and parses the response', async () => {
      mockFetchOnce(fixture('user-rate-created.json'))
      const rate = await shikimori.createUserRate('tok', 1, 5114, 0, 'watching', 0, 0)
      expect(rate).toMatchObject({ id: 99001, status: 'watching', target_id: 5114 })
      const init = (global.fetch as AnyMock).mock.calls[0][1] as RequestInit
      expect(init.method).toBe('POST')
      const body = JSON.parse(init.body as string)
      expect(body).toEqual({
        user_rate: {
          user_id: 1,
          target_id: 5114,
          target_type: 'Anime',
          episodes: 0,
          status: 'watching',
          score: 0,
          rewatches: 0
        }
      })
    })
  })

  describe('updateUserRate', () => {
    it('PATCHes the rate-id endpoint with the user_rate delta', async () => {
      mockFetchOnce(fixture('user-rate-updated.json'))
      const rate = await shikimori.updateUserRate('tok', 12345, 64, 'completed', 9, 1)
      expect(rate).toMatchObject({
        id: 12345,
        episodes: 64,
        status: 'completed',
        updated_at: '2026-05-03T18:30:00.000+03:00'
      })
      const init = (global.fetch as AnyMock).mock.calls[0][1] as RequestInit
      expect(init.method).toBe('PATCH')
      expect(lastFetchUrl()).toContain('/api/v2/user_rates/12345')
      const body = JSON.parse(init.body as string)
      expect(body).toEqual({
        user_rate: { episodes: 64, status: 'completed', score: 9, rewatches: 1 }
      })
    })
  })

  describe('getUserAnimeRates', () => {
    it('parses the array of ShikiAnimeRateEntry preserving the nested anime object', async () => {
      mockFetchOnce(fixture('user-anime-rates.json'))
      const rates = await shikimori.getUserAnimeRates('tok', 1)
      expect(rates.length).toBe(2)
      expect(rates[0]).toMatchObject({
        id: 100001,
        status: 'watching',
        episodes: 5,
        anime: {
          id: 5114,
          name: 'Fullmetal Alchemist: Brotherhood',
          episodes: 64
        }
      })
      expect(rates[0].anime.image.x96).toMatch(/x96/)
    })

    it('passes a status filter via the URL when provided', async () => {
      mockFetchOnce(fixture('user-anime-rates.json'))
      await shikimori.getUserAnimeRates('tok', 1, 'watching')
      expect(lastFetchUrl()).toContain('status=watching')
    })

    it('omits the status filter when not provided', async () => {
      mockFetchOnce(fixture('user-anime-rates.json'))
      await shikimori.getUserAnimeRates('tok', 1)
      expect(lastFetchUrl()).not.toContain('status=')
    })

    // #866: `censored=true` dropped every adult title from the user's own list.
    it('reads the whole list: no censored param', async () => {
      mockFetchOnce(fixture('user-anime-rates.json'))
      await shikimori.getUserAnimeRates('tok', 1)
      const url = new URL(lastFetchUrl())
      expect(url.pathname).toBe('/api/users/1/anime_rates')
      expect(url.searchParams.has('censored')).toBe(false)
      expect(url.searchParams.get('limit')).toBe('5000')
    })

    it('sends censored=true only when asked', async () => {
      mockFetchOnce(fixture('user-anime-rates.json'))
      await shikimori.getUserAnimeRates('tok', 1, 'watching', { censored: true })
      const url = new URL(lastFetchUrl())
      expect(url.searchParams.get('censored')).toBe('true')
      expect(url.searchParams.get('status')).toBe('watching')
    })
  })

  describe('friends’ lists (#866)', () => {
    /** `friends.json` for the friends path, a one-title list for every `anime_rates`. */
    function mockFriendsRoutes(): void {
      const rates = fixture('user-anime-rates.json')
      global.fetch = vi.fn(async (input: string | URL | Request) => {
        const p = new URL(String(input)).pathname
        return jsonResponse(p.endsWith('/friends') ? fixture('friends.json') : rates)
      })
    }

    const ratesUrls = (): URL[] =>
      (global.fetch as AnyMock).mock.calls
        .map(([u]) => new URL(String(u)))
        .filter((u) => u.pathname.endsWith('/anime_rates'))

    it('a friend’s rate for the opened title is read unfiltered', async () => {
      mockFriendsRoutes()
      const out = await shikimori.getFriendsRatesForAnime('tok', 1, 5114)
      expect(out.map((f) => f.nickname)).toEqual(['alice', 'bob'])
      const urls = ratesUrls()
      expect(urls.map((u) => u.pathname)).toEqual([
        '/api/users/11/anime_rates',
        '/api/users/12/anime_rates'
      ])
      for (const u of urls) expect(u.searchParams.has('censored')).toBe(false)
    })

    it('Friends cards keep censored=true', async () => {
      mockFriendsRoutes()
      const cards = await shikimori.getFriendsWithStats('tok', 1, new Set())
      expect(cards).toHaveLength(2)
      const urls = ratesUrls()
      expect(urls).toHaveLength(2)
      for (const u of urls) expect(u.searchParams.get('censored')).toBe('true')
    })
  })

  describe('getAnimeDetails', () => {
    it('parses genres + studios + score + image-free top-level fields', async () => {
      mockFetchOnce(fixture('anime-details.json'))
      const d = await shikimori.getAnimeDetails('tok', 5114)
      expect(d.id).toBe(5114)
      expect(d.genres.length).toBe(2)
      expect(d.genres[0]).toEqual({ id: 1, name: 'Action', russian: 'Экшен', kind: 'genre' })
      expect(d.studios[0].name).toBe('Bones')
      expect(d.score).toBe('9.10')
      expect(d.description_html).toContain('<p>')
    })

    // #784: the detail page's read for a title off the list, signed in or not.
    it('getAnimeDetailsPublic reads /api/animes/:id with no Authorization header', async () => {
      mockFetchOnce(fixture('anime-details-62922.json'))
      const d = await shikimori.getAnimeDetailsPublic(62922)
      expect(d).toMatchObject({ id: 62922, score: '6.24', status: 'ongoing' })
      const calls = (global.fetch as AnyMock).mock.calls
      expect(calls).toHaveLength(1)
      expect(new URL(calls[0][0] as string).pathname).toBe('/api/animes/62922')
      const headers = (calls[0][1] as RequestInit).headers as Record<string, string>
      expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('authorization')
      expect(headers['User-Agent']).toBeTruthy()
    })
  })

  describe('getFriends', () => {
    it('parses the friends array', async () => {
      mockFetchOnce(fixture('friends.json'))
      const friends = await shikimori.getFriends('tok', 1)
      expect(friends.length).toBe(2)
      expect(friends[0]).toEqual({
        id: 11,
        nickname: 'alice',
        avatar: 'https://shikimori.one/system/users/x48/11.png',
        lastOnlineAt: null
      })
    })

    it('captures last_online_at presence when present', async () => {
      mockFetchOnce(fixture('friends-presence.json'))
      const friends = await shikimori.getFriends('tok', 1)
      expect(friends[0].lastOnlineAt).toBe('2026-05-31T11:59:00Z')
      expect(friends[1].lastOnlineAt).toBeNull()
    })
  })

  describe('buildFriendCard', () => {
    function friendRate(
      malId: number,
      status: string,
      episodes: number,
      score: number,
      updated: string
    ) {
      return {
        id: malId,
        status,
        episodes,
        score,
        rewatches: 0,
        updated_at: updated,
        target_id: malId,
        target_type: 'Anime',
        anime: {
          id: malId,
          name: `Show ${malId}`,
          russian: `Шоу ${malId}`,
          image: { original: '/o.jpg', preview: '/p.jpg', x96: '', x48: '' },
          episodes: 12,
          episodes_aired: 12,
          kind: 'tv',
          score: '8.0',
          status: 'released'
        }
      } as unknown as Parameters<typeof shikimori.buildFriendCard>[1][number]
    }

    const friend = {
      id: 11,
      nickname: 'alice',
      avatar: 'a.png',
      lastOnlineAt: '2026-05-31T11:59:30Z'
    }
    const NOW = new Date('2026-05-31T12:00:00Z').getTime()

    it('derives titles, mean, mutual, online and the current watch', () => {
      const rates = [
        friendRate(1, 'completed', 12, 9, '2026-05-01T00:00:00Z'),
        friendRate(2, 'watching', 4, 0, '2026-05-30T00:00:00Z'),
        friendRate(3, 'planned', 0, 7, '2026-04-01T00:00:00Z')
      ]
      const card = shikimori.buildFriendCard(friend, rates, new Set([2, 99]), NOW)
      expect(card.titles).toBe(3)
      expect(card.mean).toBe(8) // (9 + 7) / 2
      expect(card.mutual).toBe(1) // only malId 2 is shared
      expect(card.online).toBe(true) // last online 30s ago
      // Most-recently-updated watching entry wins.
      expect(card.watching?.malId).toBe(2)
      expect(card.watching?.status).toBe('watching')
      expect(card.watching?.episode).toBe(4)
    })

    it('falls back to the last completed when nothing is in-progress, and marks offline', () => {
      const stale = { ...friend, lastOnlineAt: '2026-05-31T11:00:00Z' } // 1h ago
      const rates = [friendRate(5, 'completed', 24, 10, '2026-05-29T00:00:00Z')]
      const card = shikimori.buildFriendCard(stale, rates, new Set(), NOW)
      expect(card.online).toBe(false)
      expect(card.watching?.status).toBe('completed')
      expect(card.watching?.malId).toBe(5)
    })

    it('handles a friend with no rates (degraded card)', () => {
      const card = shikimori.buildFriendCard(friend, [], new Set(), NOW)
      expect(card.titles).toBe(0)
      expect(card.mean).toBe(0)
      expect(card.mutual).toBe(0)
      expect(card.watching).toBeNull()
    })
  })

  describe('getSimilar', () => {
    it('parses the /similar array into ShikiSimilarAnime entries', async () => {
      mockFetchOnce(fixture('similar.json'))
      const similar = await shikimori.getSimilar('tok', 5114)
      expect(similar.length).toBe(2)
      expect(similar[0]).toMatchObject({
        id: 9253,
        russian: 'Врата Штейна',
        kind: 'tv',
        score: '9.03'
      })
      expect(similar[0].image.preview).toMatch(/preview/)
    })

    it('hits /api/animes/:id/similar with Bearer auth', async () => {
      mockFetchOnce(fixture('similar.json'))
      await shikimori.getSimilar('tok', 5114)
      expect(lastFetchUrl()).toContain('/api/animes/5114/similar')
      const init = (global.fetch as AnyMock).mock.calls[0][1] as RequestInit
      expect(init.headers).toMatchObject({ Authorization: 'Bearer tok' })
    })
  })

  describe('getOngoingRanked', () => {
    it('parses the /api/animes list into ShikiOngoingAnime entries', async () => {
      mockFetchOnce(fixture('ongoing.json'))
      const ongoing = await shikimori.getOngoingRanked('tok', 30)
      expect(ongoing.length).toBe(2)
      expect(ongoing[0]).toMatchObject({
        id: 52991,
        russian: 'Фрирен, провожающая в последний путь',
        kind: 'tv',
        score: '9.09',
        status: 'ongoing'
      })
      expect(ongoing[0].image.preview).toMatch(/preview/)
    })

    it('encodes status=ongoing + order=ranked + limit with Bearer auth', async () => {
      mockFetchOnce(fixture('ongoing.json'))
      await shikimori.getOngoingRanked('tok', 30)
      expect(lastFetchUrl()).toContain('/api/animes?')
      expect(lastFetchUrl()).toContain('status=ongoing')
      expect(lastFetchUrl()).toContain('order=ranked')
      expect(lastFetchUrl()).toContain('limit=30')
      const init = (global.fetch as AnyMock).mock.calls[0][1] as RequestInit
      expect(init.headers).toMatchObject({ Authorization: 'Bearer tok' })
    })
  })

  describe('getFranchise', () => {
    it('parses nodes + links + current_id', async () => {
      mockFetchOnce(fixture('franchise.json'))
      const fr = await shikimori.getFranchise(5114)
      expect(fr.current_id).toBe(5114)
      expect(fr.nodes.length).toBe(2)
      expect(fr.links[0].relation).toBe('sequel')
    })
  })

  describe('getCalendar', () => {
    it('parses next_episode + nested anime image map', async () => {
      mockFetchOnce(fixture('calendar.json'))
      const cal = await shikimori.getCalendar()
      expect(cal.length).toBe(1)
      expect(cal[0].next_episode).toBe(7)
      expect(cal[0].anime.episodes_aired).toBe(6)
    })
  })

  describe('ensureFreshToken', () => {
    it('returns the cached access token when it is still fresh', async () => {
      const future = Math.floor(Date.now() / 1000) - 1000 // created_at in the past
      const store = new InMemoryStorage({
        shikimoriCredentials: {
          access_token: 'cached',
          refresh_token: 'r',
          created_at: future,
          expires_in: 86400
        }
      })
      const token = await shikimori.ensureFreshToken(
        store as unknown as Parameters<typeof shikimori.ensureFreshToken>[0]
      )
      expect(token).toBe('cached')
    })

    it('hits /oauth/token and stores the refreshed credentials when expired', async () => {
      mockFetchOnce(fixture('token-refresh.json'))
      const past = Math.floor(Date.now() / 1000) - 100_000 // long ago
      const store = new InMemoryStorage({
        shikimoriCredentials: {
          access_token: 'old',
          refresh_token: 'r',
          created_at: past,
          expires_in: 1
        }
      })
      const token = await shikimori.ensureFreshToken(
        store as unknown as Parameters<typeof shikimori.ensureFreshToken>[0]
      )
      expect(token).toBe('fake-access-token-replaced')
      const stored = store.get('shikimoriCredentials') as { access_token: string }
      expect(stored.access_token).toBe('fake-access-token-replaced')
    })

    it('throws a typed ShikiAuthError when there are no credentials', async () => {
      const store = new InMemoryStorage({ shikimoriCredentials: null })
      const err = await ensureFresh(store).catch((e: unknown) => e)
      // Was a bare `Error('Not logged in to Shikimori')` surfaced raw to the
      // user via `String(err)` (#244 §4).
      expect(err).toBeInstanceOf(shikimori.ShikiAuthError)
    })

    it('says "not connected", not "session expired", when the user never connected', async () => {
      // Both causes reach the same branch, and the message goes to the UI
      // verbatim through `String(err)`. Keyed on the persisted flag so it does
      // not depend on `SHIKIMORI_LOGOUT` happening to clear the rate cache.
      const store = new InMemoryStorage({ shikimoriCredentials: null })
      const err = await ensureFresh(store).catch((e: unknown) => e)
      expect((err as Error).message).toBe(shikimori.NOT_CONNECTED_MESSAGE)
    })

    it('both messages send the user to Settings → Trackers, where the account card lives (#700)', () => {
      expect(shikimori.SESSION_EXPIRED_MESSAGE).toContain('Settings → Trackers')
      expect(shikimori.NOT_CONNECTED_MESSAGE).toContain('Settings → Trackers')
      expect(shikimori.SESSION_EXPIRED_MESSAGE).not.toContain('Connectors')
      expect(shikimori.NOT_CONNECTED_MESSAGE).not.toContain('Connectors')
    })

    it('still says "session expired" once expiry has cleared the credentials', async () => {
      // The repeat-edit path after an expiry: credentials gone, flag set. This
      // is the case the offline queue relies on, so the class must not change.
      const store = new InMemoryStorage({
        shikimoriCredentials: null,
        shikimoriSessionExpired: true
      })
      const err = await ensureFresh(store).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(shikimori.ShikiAuthError)
      expect((err as Error).message).toBe(shikimori.SESSION_EXPIRED_MESSAGE)
    })

    it('does not expire the session, and issues no refresh, while the token is fresh', async () => {
      const fetchSpy = vi.fn()
      global.fetch = fetchSpy as unknown as typeof fetch
      const store = new InMemoryStorage({
        shikimoriCredentials: {
          access_token: 'fake-access-token-live',
          refresh_token: 'fake-refresh-token-live',
          created_at: Math.floor(Date.now() / 1000),
          expires_in: 86_400
        }
      })
      await ensureFresh(store)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(store.get('shikimoriSessionExpired')).toBeFalsy()
    })
  })

  // The reported bug: a dead refresh token 400s forever, the app never notices,
  // and the message says only "Shikimori API error: 400" (#244).
  describe('ensureFreshToken — session expiry', () => {
    it('a 400 invalid_grant refresh throws ShikiAuthError, clears the credentials and persists the flag', async () => {
      mockFetchOnce(INVALID_GRANT_BODY, 400)
      const store = expiredCredsStore()

      const err = await ensureFresh(store).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(shikimori.ShikiAuthError)
      expect(store.get('shikimoriCredentials')).toBeNull()
      expect(store.get('shikimoriSessionExpired')).toBe(true)
    })

    it('keeps the queue, the rate cache and the user — expiry is not a logout', async () => {
      mockFetchOnce(INVALID_GRANT_BODY, 400)
      const store = expiredCredsStore({
        shikimoriUpdateQueue: [{ malId: 1, queuedAt: 1 }],
        shikimoriUserRates: [{ rate: { target_id: 1 } }],
        shikimoriUser: { id: 7, nickname: 'me' }
      })

      await ensureFresh(store).catch(() => undefined)

      expect(store.get('shikimoriUpdateQueue')).toHaveLength(1)
      expect(store.get('shikimoriUserRates')).toHaveLength(1)
      expect(store.get('shikimoriUser')).toMatchObject({ nickname: 'me' })
    })

    it('notifies the session-expired listener once, on the transition only', async () => {
      const onExpired = vi.fn()
      shikimori.setOnSessionExpired(onExpired)

      mockFetchOnce(INVALID_GRANT_BODY, 400)
      const store = expiredCredsStore()
      await ensureFresh(store).catch(() => undefined)
      expect(onExpired).toHaveBeenCalledTimes(1)

      // Second discovery on an already-expired store must not re-broadcast.
      mockFetchOnce(INVALID_GRANT_BODY, 400)
      const again = expiredCredsStore({ shikimoriSessionExpired: true })
      await ensureFresh(again).catch(() => undefined)
      expect(onExpired).toHaveBeenCalledTimes(1)
    })

    it('a non-invalid_grant 400 from /oauth/token propagates untouched and does NOT expire the session', async () => {
      // A Shikimori-side outage must not sign the user out. This is the guard on
      // the whole design (#244, last Risks bullet).
      mockFetchOnce({ error: 'server_error', error_description: 'Backend is down' }, 400)
      const store = expiredCredsStore()

      const err = await ensureFresh(store).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(shikimori.ShikiApiError)
      expect(err).not.toBeInstanceOf(shikimori.ShikiAuthError)
      expect(store.get('shikimoriCredentials')).not.toBeNull()
      expect(store.get('shikimoriSessionExpired')).toBeFalsy()
    })

    it('surfaces invalid_grant in the message instead of a bare status', async () => {
      mockFetchOnce(INVALID_GRANT_BODY, 400)
      const err = (await ensureFresh(expiredCredsStore()).catch(
        (e: unknown) => e
      )) as shikimori.ShikiApiError

      expect(err.body).toContain('invalid_grant')
      expect(err.body).toContain(INVALID_GRANT_BODY.error_description)
    })

    it('a 400 invalid_grant from exchangeCode is a bad auth code, not an expired session', async () => {
      // Same URL, same status, same body — discriminated by call site only.
      mockFetchOnce(INVALID_GRANT_BODY, 400)
      const err = await shikimori.exchangeCode('mistyped').catch((e: unknown) => e)

      expect(err).toBeInstanceOf(shikimori.ShikiApiError)
      expect(err).not.toBeInstanceOf(shikimori.ShikiAuthError)
    })

    it('collapses concurrent refreshes into a single /oauth/token round trip', async () => {
      mockFetchOnce(fixture('token-refresh.json'))
      const store = expiredCredsStore()

      const [a, b] = await Promise.all([ensureFresh(store), ensureFresh(store)])

      expect(a).toBe(b)
      expect((global.fetch as AnyMock).mock.calls).toHaveLength(1)
    })

    it('holds the single-flight guard until the rotated credentials are persisted', async () => {
      // Regression: the guard used to be released in `.finally()` on the HTTP
      // call, one microtask before the store write. A caller entering in that
      // window re-POSTed the refresh token the winner had already rotated away
      // — and after #244 that `400 invalid_grant` is a destructive sign-out.
      //
      // `collapses concurrent refreshes` starts both callers in the same tick,
      // which is the one arrival time that was already safe, so this walks the
      // second caller's arrival across the whole window instead of guessing it.
      for (let depth = 0; depth <= 8; depth++) {
        shikimori.__resetRefreshStateForTests()
        const store = expiredCredsStore()

        // Doorkeeper's actual behaviour: /oauth/token rotates the refresh token
        // and rejects any token it has already rotated away.
        let live = 'fake-refresh-token-dead'
        let rotations = 0
        const fetchSpy = vi.fn(async (_url: string, init: RequestInit) => {
          const sent = (JSON.parse(String(init.body)) as { refresh_token: string }).refresh_token
          if (sent !== live) return jsonResponse(INVALID_GRANT_BODY, 400)
          rotations += 1
          live = `fake-refresh-token-rotated-${rotations}`
          return jsonResponse({
            access_token: `fake-access-token-rotated-${rotations}`,
            refresh_token: live,
            created_at: Math.floor(Date.now() / 1000),
            expires_in: 86_400
          })
        })
        global.fetch = fetchSpy as unknown as typeof fetch

        const first = ensureFresh(store)
        for (let tick = 0; tick < depth; tick++) await Promise.resolve()
        const second = ensureFresh(store)
        const settled = await Promise.allSettled([first, second])

        const label = `second caller entering ${depth} microtask(s) in`
        expect(
          settled.map((r) => r.status),
          label
        ).toEqual(['fulfilled', 'fulfilled'])
        expect(fetchSpy.mock.calls, label).toHaveLength(1)
        expect(store.get('shikimoriSessionExpired'), label).toBeFalsy()
        expect(store.get('shikimoriCredentials'), label).not.toBeNull()
      }
    })

    it('does not write refreshed credentials back into a store a logout just cleared', async () => {
      mockFetchOnce(fixture('token-refresh.json'))
      const store = expiredCredsStore()
      const pending = ensureFresh(store)
      store.set('shikimoriCredentials', null) // user hit Disconnect mid-refresh

      await pending

      expect(store.get('shikimoriCredentials')).toBeNull()
    })

    // A logout plus another account's login while A's refresh is in flight
    // (#588): the stored credentials are B's by the time it settles.
    const CREDS_B = {
      access_token: 'fake-access-token-b',
      refresh_token: 'fake-refresh-token-b',
      created_at: Math.floor(Date.now() / 1000),
      expires_in: 86_400
    }

    it("does not overwrite another account's credentials with A's refreshed ones", async () => {
      mockFetchOnce(fixture('token-refresh.json'))
      const store = expiredCredsStore()
      const pending = ensureFresh(store)
      store.set('shikimoriCredentials', CREDS_B)

      await pending

      expect(store.get('shikimoriCredentials')).toEqual(CREDS_B)
    })

    it("does not sign another account out when A's refresh is rejected", async () => {
      mockFetchOnce(INVALID_GRANT_BODY, 400)
      const store = expiredCredsStore()
      const pending = ensureFresh(store)
      store.set('shikimoriCredentials', CREDS_B)

      const err = await pending.catch((e: unknown) => e)

      expect(err).toBeInstanceOf(shikimori.ShikiAuthError)
      expect(store.get('shikimoriCredentials')).toEqual(CREDS_B)
      expect(store.get('shikimoriSessionExpired')).toBeFalsy()
    })
  })

  describe('error handling', () => {
    it('throws ShikiApiError on non-2xx, attaching the status code', async () => {
      mockFetchOnce({ error: 'not found' }, 404)
      await expect(shikimori.getUser('tok')).rejects.toMatchObject({
        name: 'ShikiApiError',
        status: 404
      })
    })

    it('attaches a summarized body so 400s are distinguishable from each other', async () => {
      mockFetchOnce({ error: 'invalid_field', error_description: 'score must be 0..10' }, 422)
      const err = (await shikimori
        .getUser('tok')
        .catch((e: unknown) => e)) as shikimori.ShikiApiError
      expect(err.message).toBe('Shikimori API error: 422 (invalid_field: score must be 0..10)')
    })
  })

  describe('429 back-off cap (#567)', () => {
    function rateLimitEverything(retryAfter: string): AnyMock {
      const stub = vi.fn(
        async () =>
          ({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: new Headers({ 'retry-after': retryAfter }),
            json: async () => ({}),
            text: async () => ''
          }) as unknown as Response
      )
      global.fetch = stub
      return stub
    }

    function settle(p: Promise<unknown>): () => unknown {
      let outcome: unknown = 'pending'
      p.then(
        () => (outcome = 'resolved'),
        (e: unknown) => (outcome = e)
      )
      return () => outcome
    }

    it('gives up after 3 retries with ShikiApiError(429) instead of retrying forever', async () => {
      vi.useFakeTimers()
      try {
        const stub = rateLimitEverything('1')
        const outcome = settle(shikimori.getUser('tok'))
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        expect(stub).toHaveBeenCalledTimes(4)
        expect(outcome()).toBeInstanceOf(shikimori.ShikiApiError)
        expect(outcome()).toMatchObject({ status: 429 })
      } finally {
        vi.useRealTimers()
      }
    })

    it('clamps Retry-After to 60 s', async () => {
      vi.useFakeTimers()
      try {
        const stub = rateLimitEverything('3600')
        const outcome = settle(shikimori.getUser('tok'))
        await vi.advanceTimersByTimeAsync(60_000 - 1)
        expect(stub).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(stub).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(2 * 60_000)
        expect(stub).toHaveBeenCalledTimes(4)
        expect(outcome()).toMatchObject({ name: 'ShikiApiError', status: 429 })
      } finally {
        vi.useRealTimers()
      }
    })

    it('falls back to 1 s for an HTTP-date or invalid Retry-After', async () => {
      for (const header of ['Wed, 21 Oct 2015 07:28:00 GMT', '-5', 'soon']) {
        vi.useFakeTimers()
        try {
          const stub = rateLimitEverything(header)
          const outcome = settle(shikimori.getUser('tok'))
          await vi.advanceTimersByTimeAsync(999)
          expect(stub, header).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(1)
          expect(stub, header).toHaveBeenCalledTimes(2)
          await vi.advanceTimersByTimeAsync(2_000)
          expect(stub, header).toHaveBeenCalledTimes(4)
          expect(outcome()).toMatchObject({ name: 'ShikiApiError', status: 429 })
        } finally {
          vi.useRealTimers()
        }
      }
    })

    it('releases the 429 body before retrying', async () => {
      vi.useFakeTimers()
      try {
        const cancelled: number[] = []
        global.fetch = vi.fn(async () => {
          const n = (global.fetch as AnyMock).mock.calls.length
          return new Response(
            new ReadableStream<Uint8Array>({
              cancel: () => {
                cancelled.push(n)
              }
            }),
            { status: 429, headers: { 'retry-after': '1' } }
          )
        }) as unknown as typeof fetch
        settle(shikimori.getUser('tok'))
        await vi.advanceTimersByTimeAsync(5_000)
        expect(global.fetch).toHaveBeenCalledTimes(4)
        expect(cancelled).toEqual([1, 2, 3])
      } finally {
        vi.useRealTimers()
      }
    })

    it('still returns the answer when a retry succeeds', async () => {
      vi.useFakeTimers()
      try {
        const limited = rateLimitEverything('1')
        const ok = jsonResponse(fixture('whoami.json'))
        global.fetch = vi.fn(async () =>
          limited.mock.calls.length < 2 ? limited() : ok
        ) as unknown as typeof fetch
        const outcome = settle(shikimori.getUser('tok'))
        await vi.advanceTimersByTimeAsync(5_000)
        expect(outcome()).toBe('resolved')
        expect(global.fetch).toHaveBeenCalledTimes(3)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('error-body scrubbing', () => {
    it('redacts secret-bearing values in JSON and form-encoded bodies', () => {
      expect(shikimori.scrubErrorBody('{"access_token":"abc123","error":"x"}')).toBe(
        '{"access_token":"[redacted]","error":"x"}'
      )
      expect(shikimori.scrubErrorBody('{"refresh_token":"r1","client_secret":"s1"}')).toBe(
        '{"refresh_token":"[redacted]","client_secret":"[redacted]"}'
      )
      expect(shikimori.scrubErrorBody('grant_type=refresh_token&refresh_token=r1&code=c1')).toBe(
        'grant_type=refresh_token&refresh_token=[redacted]&code=[redacted]'
      )
    })

    it('leaves non-secret keys alone', () => {
      const body = '{"error":"invalid_grant","error_description":"expired"}'
      expect(shikimori.scrubErrorBody(body)).toBe(body)
    })

    it('summarizes an OAuth error as "code: description"', () => {
      expect(
        shikimori.summarizeErrorBody('{"error":"invalid_grant","error_description":"revoked"}')
      ).toBe('invalid_grant: revoked')
    })

    it('keeps the description when truncating, rather than cutting the JSON blind', () => {
      // A head-truncation of the raw JSON would keep only the envelope; the
      // half that tells the user what happened must survive (#244 §4).
      const long = 'x'.repeat(500)
      const summary = shikimori.summarizeErrorBody(
        JSON.stringify({ error: 'invalid_grant', error_description: long, extra: long })
      )
      expect(summary.startsWith('invalid_grant: xxx')).toBe(true)
      expect(summary).toHaveLength(200)
      expect(summary.endsWith('…')).toBe(true)
    })

    it('falls back to a capped raw body when the response is not JSON', () => {
      expect(shikimori.summarizeErrorBody('  <html>Bad   Gateway</html>\n')).toBe(
        '<html>Bad Gateway</html>'
      )
      expect(shikimori.summarizeErrorBody('')).toBe('')
    })
  })
})

describe('getUserHistory (#864)', () => {
  type HistoryRow = { id: number; target: unknown }
  const page = (length: number): HistoryRow[] => {
    const [first] = fixture('user-history.json') as HistoryRow[]
    return Array.from({ length }, (_, i) => ({ ...first, id: 1000 - i }))
  }

  it('asks for one page of the user’s anime history, signed in', async () => {
    mockFetchOnce(fixture('user-history.json'))
    const { rows, hasMore } = await shikimori.getUserHistory('fake-token', 7, 2)
    const url = new URL(lastFetchUrl())
    expect(url.pathname).toBe('/api/users/7/history')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '100',
      page: '2',
      target_type: 'Anime'
    })
    const headers = (global.fetch as AnyMock).mock.calls[0][1].headers
    expect(headers.Authorization).toBe('Bearer fake-token')
    expect(hasMore).toBe(false)
    expect(rows).toHaveLength(18)
    expect(rows[0]).toMatchObject({ id: 6000100, description: 'Добавлено в список' })
    expect(rows[0].animeName).toBe(rows[0].names.ru)
    expect(rows[0].animeImage).toMatch(/^https:\/\/shikimori\.io\/system\/animes\/preview\//)
  })

  it('the 101st row means another page, and belongs to it', async () => {
    mockFetchOnce(page(101))
    const more = await shikimori.getUserHistory('t', 7, 1)
    expect(more.hasMore).toBe(true)
    expect(more.rows).toHaveLength(100)
    expect(more.rows[99].id).toBe(901)
    mockFetchOnce(page(100))
    expect(await shikimori.getUserHistory('t', 7, 1)).toMatchObject({ hasMore: false })
  })

  it('a row without a target is dropped after the count', async () => {
    const rows = page(101)
    rows[3].target = null
    mockFetchOnce(rows)
    const res = await shikimori.getUserHistory('t', 7, 1)
    expect(res.hasMore).toBe(true)
    expect(res.rows).toHaveLength(99)
  })
})
