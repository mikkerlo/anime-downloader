import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { SmotretApi } from '../../src/main/smotret-api'
import { setSmotretDomain } from '../../src/main/lib/api-bases'

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(resolve(__dirname, '../fixtures/smotret', name), 'utf8'))
}

function mockFetchOnce(body: unknown, status = 200, statusText = 'OK'): void {
  global.fetch = vi.fn(
    async () =>
      ({
        ok: status >= 200 && status < 300,
        status,
        statusText,
        json: async () => body,
        text: async () => JSON.stringify(body),
        arrayBuffer: async () => new ArrayBuffer(0),
        body: {} as ReadableStream
      }) as unknown as Response
  )
}

function lastFetchUrl(): string {
  const calls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls
  return calls[calls.length - 1][0] as string
}

function makeApi(token = 'test-token'): SmotretApi {
  return new SmotretApi(() => token)
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('SmotretApi — fixture replay', () => {
  describe('searchAnime', () => {
    it('parses the search-results envelope', async () => {
      mockFetchOnce(fixture('search.json'))
      const result = await makeApi().searchAnime('Steins')
      expect(result.data.length).toBe(2)
      expect(result.data[0]).toMatchObject({
        id: 7,
        title: 'Steins;Gate',
        numberOfEpisodes: 24
      })
      expect(result.data[0].titles.ru).toBe('Врата Штейна')
    })

    it('URL-encodes the query', async () => {
      mockFetchOnce(fixture('search.json'))
      await makeApi().searchAnime('Steins;Gate 0')
      expect(lastFetchUrl()).toContain('query=Steins%3BGate%200')
    })

    it('appends the API token as a query param', async () => {
      mockFetchOnce(fixture('search.json'))
      await makeApi('secret-tok').searchAnime('foo')
      expect(lastFetchUrl()).toContain('access_token=secret-tok')
    })

    it('omits the token query param when token is empty', async () => {
      mockFetchOnce(fixture('search.json'))
      await makeApi('').searchAnime('foo')
      expect(lastFetchUrl()).not.toContain('access_token=')
    })
  })

  describe('getAnime', () => {
    it('parses AnimeDetail with episodes + genres + descriptions + myAnimeListId', async () => {
      mockFetchOnce(fixture('anime.json'))
      const result = await makeApi().getAnime(7)
      expect(result.data.id).toBe(7)
      expect(result.data.episodes.length).toBe(2)
      expect(result.data.episodes[0].episodeInt).toBe('1')
      expect(result.data.genres[0].title).toBe('Sci-Fi')
      expect(result.data.myAnimeListId).toBe(9253)
      expect(result.data.posterUrl).toContain('large')
      // The two scores the ratings row reads (#772) come through as is; the
      // shared `AnimeDetail` declares them, main's copy of the type doesn't.
      expect(result.data).toMatchObject({ myAnimeListScore: 9.07, worldArtScore: 9.1723 })
    })

    // The upstream API started returning episodeInt as a JSON number instead
    // of a string; DownloadManager.enqueue calls `.padStart` on it and throws
    // before pushing anything to the queue, so downloads silently vanish.
    it('coerces a numeric episodeInt (upstream API shape) to a string', async () => {
      const body = JSON.parse(JSON.stringify(fixture('anime.json')))
      body.data.episodes[0].episodeInt = 1
      body.data.episodes[1].episodeInt = 2
      mockFetchOnce(body)
      const result = await makeApi().getAnime(7)
      expect(result.data.episodes[0].episodeInt).toBe('1')
      expect(result.data.episodes[1].episodeInt).toBe('2')
    })

    // Announced titles (live /series/44015) answer 200 with no `episodes`
    // key at all (#781). The fixture is served as is, so the key stays absent.
    it('a /series/:id with no `episodes` key (announced title) parses with `episodes: []`', async () => {
      const body = fixture('series-no-episodes.json') as { data: Record<string, unknown> }
      expect('episodes' in body.data).toBe(false)
      mockFetchOnce(body)
      const result = await makeApi().getAnime(44015)
      expect(result.data.episodes).toEqual([])
      expect(result.data.id).toBe(44015)
      expect(result.data.myAnimeListId).toBe(64546)
      expect(result.data.posterUrl).toBe('https://smotret-anime.com/posters/44015.27372657354.jpg')
    })
  })

  describe('getEpisode', () => {
    it('parses the translations array', async () => {
      mockFetchOnce(fixture('episode.json'))
      const result = await makeApi().getEpisode(100)
      expect(result.data.translations.length).toBe(2)
      expect(result.data.translations[0]).toMatchObject({
        id: 1001,
        type: 'subtitles',
        typeKind: 'sub',
        height: 1080,
        authorsSummary: 'AniDub'
      })
    })

    it('coerces a numeric episodeInt (upstream API shape) to a string', async () => {
      const body = JSON.parse(JSON.stringify(fixture('episode.json')))
      body.data.episodeInt = 1
      mockFetchOnce(body)
      const result = await makeApi().getEpisode(100)
      expect(result.data.episodeInt).toBe('1')
    })
  })

  describe('getEpisodesBatch', () => {
    it('groups the flat translations list into one EpisodeDetail per episode', async () => {
      mockFetchOnce(fixture('translations-batch.json'))
      const result = await makeApi().getEpisodesBatch([100, 101])
      expect(result.data.length).toBe(2)
      const ep100 = result.data.find((e) => e.id === 100)!
      expect(ep100.episodeInt).toBe('1')
      expect(ep100.episodeFull).toBe('1 серия')
      expect(ep100.episodeType).toBe('tv')
      expect(ep100.translations.map((t) => t.id).sort()).toEqual([1001, 1002])
      expect(ep100.translations[0]).toMatchObject({
        id: 1001,
        type: 'subtitles',
        typeKind: 'sub',
        height: 1080,
        authorsSummary: 'AniDub'
      })
      const ep101 = result.data.find((e) => e.id === 101)!
      expect(ep101.translations.length).toBe(1)
      expect(ep101.translations[0].id).toBe(2001)
    })

    it('returns episodes in the requested order and skips ids with no translations', async () => {
      mockFetchOnce(fixture('translations-batch.json'))
      // 999 has no translations in the fixture → absent from the result
      const result = await makeApi().getEpisodesBatch([101, 999, 100])
      expect(result.data.map((e) => e.id)).toEqual([101, 100])
    })

    it('requests episodeId[] for each id and a fields list', async () => {
      mockFetchOnce(fixture('translations-batch.json'))
      await makeApi().getEpisodesBatch([100, 101])
      const url = lastFetchUrl()
      expect(url).toContain('/translations?')
      expect(url).toContain('episodeId[]=100')
      expect(url).toContain('episodeId[]=101')
      expect(url).toContain('fields=')
    })

    it('chunks requests at 30 episode ids', async () => {
      mockFetchOnce(fixture('translations-batch.json'))
      const ids = Array.from({ length: 31 }, (_, i) => i + 1)
      await makeApi().getEpisodesBatch(ids)
      expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
    })

    it('coerces a numeric nested episode.episodeInt (upstream API shape) to a string', async () => {
      const body = JSON.parse(JSON.stringify(fixture('translations-batch.json')))
      for (const tr of body.data) tr.episode.episodeInt = Number(tr.episode.episodeInt)
      mockFetchOnce(body)
      const result = await makeApi().getEpisodesBatch([100, 101])
      expect(result.data.find((e) => e.id === 100)!.episodeInt).toBe('1')
      expect(result.data.find((e) => e.id === 101)!.episodeInt).toBe('2')
    })
  })

  describe('getEmbed', () => {
    it('unwraps the data envelope and returns EmbedData directly', async () => {
      mockFetchOnce(fixture('embed.json'))
      const embed = await makeApi().getEmbed(1001)
      expect(embed.download.length).toBe(2)
      expect(embed.download[0]).toEqual({ height: 1080, url: 'https://example/1001-1080.mp4' })
      expect(embed.stream[0].urls[0]).toContain('.m3u8')
      expect(embed.subtitlesUrl).toBe('https://example/1001-subs.ass')
    })
  })

  describe('lookupByMalIds', () => {
    it('batches in groups of 50 and concatenates results', async () => {
      const fetchSpy = vi.fn(
        async () =>
          ({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => fixture('lookup-by-mal.json')
          }) as unknown as Response
      )
      global.fetch = fetchSpy
      const malIds = Array.from({ length: 51 }, (_, i) => i + 1)
      const results = await makeApi().lookupByMalIds(malIds)
      // Two batches: 50 + 1 → fetch called twice; fixture returns 1 entry per call
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      expect(results.length).toBe(2)
      expect(results[0]).toMatchObject({ id: 7, myAnimeListId: 9253 })
    })

    it('requests myAnimeListId[] for each id and the right field list', async () => {
      mockFetchOnce(fixture('lookup-by-mal.json'))
      await makeApi().lookupByMalIds([9253, 5114])
      expect(lastFetchUrl()).toContain('myAnimeListId[]=9253')
      expect(lastFetchUrl()).toContain('myAnimeListId[]=5114')
      expect(lastFetchUrl()).toContain('fields=')
    })
  })

  describe('URL builders', () => {
    it('getSubtitlesUrl appends ?download=1 and the token', () => {
      const url = makeApi('abc').getSubtitlesUrl(1001)
      expect(url).toBe(
        'https://smotret-anime.app/translations/ass/1001?download=1&access_token=abc'
      )
    })

    it('getSubtitlesUrl omits the token when empty', () => {
      const url = makeApi('').getSubtitlesUrl(1001)
      expect(url).toBe('https://smotret-anime.app/translations/ass/1001?download=1')
    })

    it('getFallbackVideoUrl encodes the height and token', () => {
      const url = makeApi('xyz').getFallbackVideoUrl(2002, 720)
      expect(url).toBe(
        'https://smotret-anime.app/translations/mp4/2002?format=mp4&height=720&access_token=xyz'
      )
    })
  })

  describe('validateToken', () => {
    it('returns valid=true when the embed probe returns a non-403 payload', async () => {
      mockFetchOnce({ data: {} })
      const v = await makeApi('valid-tok').validateToken()
      expect(v).toEqual({ valid: true })
    })

    it('returns valid=false when the embed probe returns error.code=403', async () => {
      mockFetchOnce({ error: { code: 403, message: 'forbidden' } })
      const v = await makeApi('bad-tok').validateToken()
      expect(v).toEqual({ valid: false, error: 'Invalid token' })
    })

    it('returns valid=false with no error message when no token is configured', async () => {
      const v = await makeApi('').validateToken()
      expect(v).toEqual({ valid: false, error: 'No token configured' })
    })
  })

  describe('error handling', () => {
    it('throws on non-2xx with status + statusText in the message', async () => {
      mockFetchOnce({}, 500, 'Server Error')
      await expect(makeApi().getAnime(1)).rejects.toThrow(/API error: 500 Server Error/)
    })

    // The smotret-anime API can answer HTTP 200 with an error envelope
    // (`{"error":{"code":403,"message":"..."}}`) instead of a real payload.
    // request() only checked `!response.ok`, so this body was returned as a
    // "success" — searchAnime resolved to the error envelope typed as search
    // results, and getEmbed resolved to `undefined` outright. Every
    // request()-backed method must instead reject.
    const errorBody = { error: { code: 403, message: 'You should login first.' } }

    it('searchAnime rejects on a 200 response carrying an error envelope', async () => {
      mockFetchOnce(errorBody)
      await expect(makeApi().searchAnime('foo')).rejects.toThrow()
    })

    // #798: `chips=yearseason=fall_2023` answers this body, HTTP 200.
    it('searchSeries rejects on the bad-season 500 envelope', async () => {
      mockFetchOnce(fixture('series-filter-chips-bad-season-500.json'))
      await expect(
        makeApi().searchSeries('/series/?chips=yearseason%3Dfall_2023')
      ).rejects.toMatchObject({ name: 'SmotretApiError', code: 500 })
    })

    it('getAnime rejects on a 200 response carrying an error envelope', async () => {
      mockFetchOnce(errorBody)
      await expect(makeApi().getAnime(1)).rejects.toThrow()
    })

    it('getEpisode rejects on a 200 response carrying an error envelope', async () => {
      mockFetchOnce(errorBody)
      await expect(makeApi().getEpisode(100)).rejects.toThrow()
    })

    it('getEpisodesBatch rejects on a 200 response carrying an error envelope', async () => {
      mockFetchOnce(errorBody)
      await expect(makeApi().getEpisodesBatch([100])).rejects.toThrow()
    })

    it('getEmbed rejects on a 200 response carrying an error envelope', async () => {
      mockFetchOnce(errorBody)
      await expect(makeApi().getEmbed(1001)).rejects.toThrow()
    })

    it('lookupByMalIds rejects on a 200 response carrying an error envelope', async () => {
      mockFetchOnce(errorBody)
      await expect(makeApi().lookupByMalIds([9253])).rejects.toThrow()
    })

    it('carries error.code and error.message into the thrown error', async () => {
      mockFetchOnce(errorBody)
      await expect(makeApi().getEmbed(1001)).rejects.toMatchObject({
        code: 403,
        message: expect.stringContaining('You should login first.')
      })
    })

    // The guard keys on the presence of `error`, not on `code === 403`. Pin
    // that with a non-403 body, and pin the deliberate asymmetry alongside
    // it: `validateToken` stays on its raw fetch and only treats 403 as
    // invalid, so the same body that makes `request()` reject leaves the
    // token valid (#354).
    const rateLimitBody = { error: { code: 429, message: 'rate limited' } }

    it('rejects on a non-403 error envelope too — the guard keys on presence, not on 403', async () => {
      mockFetchOnce(rateLimitBody)
      await expect(makeApi().getEmbed(1001)).rejects.toMatchObject({ code: 429 })
    })

    it('validateToken answers valid:true on that same 429 body — the exemption is deliberate', async () => {
      mockFetchOnce(rateLimitBody)
      expect(await makeApi('tok').validateToken()).toEqual({ valid: true })
    })

    // A null `error` alongside a real payload is a success, not a failure —
    // the inner `if (err)` is what makes presence-keying safe here, and
    // without this case it can be simplified away with the suite still green.
    it('resolves a 200 body whose error key is null', async () => {
      mockFetchOnce({ error: null, data: [] })
      await expect(makeApi().searchAnime('foo')).resolves.toEqual({ error: null, data: [] })
    })
  })

  describe('fetchSubtitleContent (#567)', () => {
    // A subtitle body that stops sending now rejects with `TimeoutError` after
    // the 30 s idle deadline. That has to stay inside the method's own
    // `try`, so playback goes on without subtitles instead of losing the
    // whole stream.
    it('returns null when the subtitle body stalls', async () => {
      vi.useFakeTimers()
      try {
        global.fetch = vi.fn(
          async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(new TextEncoder().encode('[Script Info]\n'))
                }
              })
            )
        )
        let outcome: unknown = 'pending'
        makeApi()
          .fetchSubtitleContent(1)
          .then(
            (v) => (outcome = v),
            (e: unknown) => (outcome = e)
          )
        await vi.advanceTimersByTimeAsync(30_000)
        expect(outcome).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    })

    it('returns the body when it arrives', async () => {
      global.fetch = vi.fn(async () => new Response('[Script Info]\n'))
      expect(await makeApi().fetchSubtitleContent(1)).toBe('[Script Info]\n')
    })
  })

  // smotret's `.ru` hosts answer a poster URL with a 200 `text/html` "site
  // moved" page; it must never reach the poster cache.
  describe('fetchPoster (#684)', () => {
    const RU_POSTER = 'https://smotret-anime.ru/posters/1234.5678.200x600.0.jpg'
    const APP_POSTER = 'https://smotret-anime.app/posters/1234.5678.200x600.0.jpg'
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
    const INTERSTITIAL = '<!DOCTYPE html><html><head><title>Адрес сайта изменился! - Anime 365'

    function serve(body: BodyInit, contentType: string): ReturnType<typeof vi.fn> {
      const stub = vi.fn(
        async () => new Response(body, { status: 200, headers: { 'content-type': contentType } })
      )
      global.fetch = stub
      return stub
    }

    it('(a) a 200 text/html page is not a poster', async () => {
      serve(INTERSTITIAL, 'text/html; charset=UTF-8')
      expect(await makeApi().fetchPoster(APP_POSTER)).toBeNull()
    })

    it('(b) a 200 image/jpeg whose bytes are not an image is not a poster', async () => {
      serve(INTERSTITIAL, 'image/jpeg')
      expect(await makeApi().fetchPoster(APP_POSTER)).toBeNull()
    })

    it('(b2) a non-image Content-Type is refused even when the bytes look like a JPEG', async () => {
      serve(new Uint8Array(JPEG), 'text/html')
      expect(await makeApi().fetchPoster(APP_POSTER)).toBeNull()
    })

    it('(c) a stored .ru poster URL is fetched on smotret-anime.app', async () => {
      const stub = serve(new Uint8Array(JPEG), 'image/jpeg')
      await makeApi().fetchPoster(RU_POSTER)
      expect(stub).toHaveBeenCalledTimes(1)
      expect(String(stub.mock.calls[0][0])).toBe(APP_POSTER)
    })

    it('(d) a 200 image/jpeg with JPEG bytes is returned as is', async () => {
      serve(new Uint8Array(JPEG), 'image/jpeg')
      expect(await makeApi().fetchPoster(APP_POSTER)).toEqual(JPEG)
    })
  })
})

// #801: every request type follows the chosen domain, read per request.
describe('SmotretApi — the chosen domain (#801)', () => {
  beforeEach(() => setSmotretDomain('org'))
  afterEach(() => setSmotretDomain('app'))

  it('searchAnime, getAnime and getEmbed hit smotret-anime.org', async () => {
    mockFetchOnce(fixture('search.json'))
    await makeApi().searchAnime('x')
    expect(lastFetchUrl()).toMatch(/^https:\/\/smotret-anime\.org\/api\/series\//)
    mockFetchOnce(fixture('series-no-episodes.json'))
    await makeApi().getAnime(1)
    expect(lastFetchUrl()).toMatch(/^https:\/\/smotret-anime\.org\/api\/series\/1/)
    mockFetchOnce({ data: { embedUrl: '', download: [], stream: [] } })
    await makeApi().getEmbed(9)
    expect(lastFetchUrl()).toMatch(/^https:\/\/smotret-anime\.org\/api\/translations\/embed\/9/)
  })

  it('validateToken hits smotret-anime.org and keeps the token', async () => {
    mockFetchOnce({ data: {} })
    await makeApi('tok-1').validateToken()
    expect(lastFetchUrl()).toBe(
      'https://smotret-anime.org/api/translations/embed/4336179?access_token=tok-1'
    )
  })

  it('the subtitle and mp4-fallback builders use smotret-anime.org', () => {
    expect(makeApi('abc').getSubtitlesUrl(1001)).toBe(
      'https://smotret-anime.org/translations/ass/1001?download=1&access_token=abc'
    )
    expect(makeApi('xyz').getFallbackVideoUrl(2002, 720)).toBe(
      'https://smotret-anime.org/translations/mp4/2002?format=mp4&height=720&access_token=xyz'
    )
  })

  it('fetchSubtitleContent fetches from smotret-anime.org', async () => {
    global.fetch = vi.fn(async () => new Response('[Script Info]\n'))
    await makeApi('').fetchSubtitleContent(7)
    expect(lastFetchUrl()).toBe('https://smotret-anime.org/translations/ass/7?download=1')
  })

  it('fetchPoster of a stored .app URL fetches smotret-anime.org', async () => {
    global.fetch = vi.fn(async () => new Response('x', { status: 404 }))
    await makeApi().fetchPoster('https://smotret-anime.app/posters/1234.5678.200x600.0.jpg')
    expect(lastFetchUrl()).toBe('https://smotret-anime.org/posters/1234.5678.200x600.0.jpg')
  })
})
