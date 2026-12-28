import { rewriteSmotretUrl, smotretApiBase, smotretOrigin } from './lib/api-bases'
import { isImageBytes } from './lib/image-signature'
import { fetchWithTimeout } from './lib/net'
import { buildSeriesSearchPath } from './lib/smotret-search'

const USER_AGENT = 'smotret-anime-dl'

export interface AnimeSearchResult {
  id: number
  title: string
  titles: { ru?: string; romaji?: string; ja?: string; en?: string }
  posterUrlSmall: string
  numberOfEpisodes: number
  type: string
  typeTitle: string
  year: number
  season: string
}

export interface AnimeDetail extends AnimeSearchResult {
  posterUrl: string
  descriptions: { source: string; value: string }[]
  episodes: EpisodeSummary[]
  genres: { id: number; title: string }[]
  myAnimeListId?: number
}

export interface EpisodeSummary {
  id: number
  episodeFull: string
  episodeInt: string
  episodeType: string
  isActive: number
}

export interface EpisodeDetail {
  id: number
  episodeFull: string
  episodeInt: string
  episodeType: string
  translations: Translation[]
}

export interface Translation {
  id: number
  type: string
  typeKind: string
  typeLang: string
  authorsSummary: string
  isActive: number
  width: number
  height: number
  duration: string
}

export interface EmbedData {
  download: { height: number; url: string }[]
  stream: { height: number; urls: string[] }[]
  subtitlesUrl: string | null
}

/**
 * Thrown by `SmotretApi.request()` when the server answers HTTP 200 with a
 * top-level `error` envelope (e.g. `{"error":{"code":403,"message":"..."}}`).
 * The smotret-anime API uses HTTP status for some failures and this envelope
 * for others, so `request()` must check for it independently of
 * `!response.ok` — see issue #354. `code` carries `error.code` so callers can
 * branch on an auth failure without parsing the message.
 */
export class SmotretApiError extends Error {
  code: number

  constructor(code: number, message: string) {
    super(`API error ${code}: ${message}`)
    this.name = 'SmotretApiError'
    this.code = code
  }
}

export class SmotretApi {
  private getToken: () => string

  constructor(getToken: () => string) {
    this.getToken = getToken
  }

  /** True while a smotret-anime token is set: Search's signed-in genres (#798) count then. */
  hasToken(): boolean {
    const token = this.getToken()
    return typeof token === 'string' && token.trim() !== ''
  }

  private async request(path: string): Promise<unknown> {
    const token = this.getToken()
    const url = token
      ? `${smotretApiBase()}${path}${path.includes('?') ? '&' : '?'}access_token=${token}`
      : `${smotretApiBase()}${path}`

    const response = await fetchWithTimeout(url, {
      headers: { 'User-Agent': USER_AGENT }
    })

    if (!response.ok) {
      throw new Error(`API error: ${response.status} ${response.statusText}`)
    }

    const json = await response.json()

    // The API can answer HTTP 200 with an error envelope instead of a real
    // payload (e.g. `{"error":{"code":403,"message":"You should login
    // first."}}`). Key on the *presence* of `error`, not on `code === 403`,
    // so other server-side codes are not missed (#354). The inner `if (err)`
    // is load-bearing: `{"error":null,"data":{…}}` is a success and must not
    // become a throw — don't collapse it into `err?.code ?? 0`.
    if (json && typeof json === 'object' && 'error' in json) {
      const err = (json as { error?: { code?: number; message?: string } }).error
      if (err) {
        throw new SmotretApiError(err.code ?? 0, err.message ?? 'Unknown error')
      }
    }

    return json
  }

  /** One `/series/?…` page, a path `buildSeriesSearchPath` built (#798). */
  async searchSeries(path: string): Promise<{ data: AdvancedSearchResult[] }> {
    return this.request(path) as Promise<{ data: AdvancedSearchResult[] }>
  }

  async searchAnime(query: string): Promise<{ data: AnimeSearchResult[] }> {
    return this.searchSeries(buildSeriesSearchPath({ query }))
  }

  async getAnime(id: number): Promise<{ data: AnimeDetail }> {
    const json = (await this.request(`/series/${id}`)) as { data: AnimeDetail }
    // Announced titles come back with no `episodes` key at all (#781).
    json.data.episodes ??= []
    for (const ep of json.data.episodes) {
      ep.episodeInt = String(ep.episodeInt)
    }
    return json
  }

  async getEpisode(id: number): Promise<{ data: EpisodeDetail }> {
    const json = (await this.request(`/episodes/${id}`)) as { data: EpisodeDetail }
    json.data.episodeInt = String(json.data.episodeInt)
    return json
  }

  /**
   * Bulk-fetch translations for many episodes in a single request via the
   * `/translations?episodeId[]=…` endpoint, collapsing the per-episode
   * `/episodes/{id}` waterfall into one round-trip per chunk (issue #155).
   * Returns one `EpisodeDetail` per episode that has at least one translation,
   * in the order the ids were requested.
   */
  async getEpisodesBatch(episodeIds: number[]): Promise<{ data: EpisodeDetail[] }> {
    const CHUNK = 30
    const fields =
      'id,episodeId,type,typeKind,typeLang,authorsSummary,isActive,width,height,duration,episode'
    const byEpisode = new Map<number, EpisodeDetail>()

    for (let i = 0; i < episodeIds.length; i += CHUNK) {
      const chunk = episodeIds.slice(i, i + CHUNK)
      const params = chunk.map((id) => `episodeId[]=${id}`).join('&')
      const json = (await this.request(`/translations?${params}&limit=5000&fields=${fields}`)) as {
        data: (Translation & { episodeId: number; episode?: EpisodeSummary })[]
      }

      for (const tr of json.data) {
        let detail = byEpisode.get(tr.episodeId)
        if (!detail) {
          const ep = tr.episode
          detail = {
            id: tr.episodeId,
            episodeFull: ep?.episodeFull ?? '',
            episodeInt: ep?.episodeInt !== undefined ? String(ep.episodeInt) : '',
            episodeType: ep?.episodeType ?? '',
            translations: []
          }
          byEpisode.set(tr.episodeId, detail)
        }
        detail.translations.push({
          id: tr.id,
          type: tr.type,
          typeKind: tr.typeKind,
          typeLang: tr.typeLang,
          authorsSummary: tr.authorsSummary,
          isActive: tr.isActive,
          width: tr.width,
          height: tr.height,
          duration: tr.duration
        })
      }
    }

    const data = episodeIds
      .map((id) => byEpisode.get(id))
      .filter((d): d is EpisodeDetail => d !== undefined)
    return { data }
  }

  async getEmbed(translationId: number): Promise<EmbedData> {
    const json = (await this.request(`/translations/embed/${translationId}`)) as { data: EmbedData }
    return json.data
  }

  getSubtitlesUrl(translationId: number): string {
    const token = this.getToken()
    return (
      `${smotretOrigin()}/translations/ass/${translationId}?download=1` +
      (token ? `&access_token=${token}` : '')
    )
  }

  getFallbackVideoUrl(translationId: number, height: number): string {
    const token = this.getToken()
    return (
      `${smotretOrigin()}/translations/mp4/${translationId}?format=mp4&height=${height}` +
      (token ? `&access_token=${token}` : '')
    )
  }

  async fetchSubtitleContent(translationId: number): Promise<string | null> {
    const url = this.getSubtitlesUrl(translationId)
    try {
      const response = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } })
      if (response.ok) return await response.text()
      return null
    } catch {
      return null
    }
  }

  /** The image bytes, or `null` for anything that is not an image (#684). */
  async fetchPoster(posterUrl: string): Promise<Buffer | null> {
    if (!posterUrl) return null
    try {
      const response = await fetchWithTimeout(rewriteSmotretUrl(posterUrl) ?? posterUrl, {
        headers: { 'User-Agent': USER_AGENT }
      })
      if (!response.ok || !response.body) return null
      if (!response.headers.get('content-type')?.toLowerCase().startsWith('image/')) {
        await response.body.cancel().catch(() => {})
        return null
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      return isImageBytes(bytes) ? bytes : null
    } catch {
      return null
    }
  }

  async validateToken(): Promise<{ valid: boolean; error?: string }> {
    const token = this.getToken()
    if (!token) return { valid: false, error: 'No token configured' }
    try {
      const response = await fetchWithTimeout(
        `${smotretApiBase()}/translations/embed/4336179?access_token=${token}`,
        { headers: { 'User-Agent': USER_AGENT } }
      )
      const json = (await response.json()) as {
        error?: { code: number; message: string }
        data?: unknown
      }
      if (json.error?.code === 403) return { valid: false, error: 'Invalid token' }
      return { valid: true }
    } catch (err) {
      return { valid: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * smotret rows by MAL id, 50 ids a request. Search's Shikimori path (#798)
   * passes its own `fields`, and a `limit` above smotret's default 50, since
   * two smotret entries can share a MAL id.
   */
  async lookupByMalIds(
    malIds: number[],
    opts: { fields?: string; limit?: number } = {}
  ): Promise<(AnimeSearchResult & { myAnimeListId?: number })[]> {
    const BATCH_SIZE = 50
    const results: (AnimeSearchResult & { myAnimeListId?: number })[] = []
    const fields =
      opts.fields ??
      'id,title,titles,posterUrlSmall,numberOfEpisodes,type,typeTitle,year,season,myAnimeListId'
    const limit = opts.limit ? `&limit=${opts.limit}` : ''
    for (let i = 0; i < malIds.length; i += BATCH_SIZE) {
      const batch = malIds.slice(i, i + BATCH_SIZE)
      const params = batch.map((id) => `myAnimeListId[]=${id}`).join('&')
      const response = (await this.request(`/series/?${params}${limit}&fields=${fields}`)) as {
        data: (AnimeSearchResult & { myAnimeListId?: number })[]
      }
      results.push(...response.data)
    }
    return results
  }
}
