import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import type { AppDeps } from './index'
import type { EpisodeDetail } from '../smotret-api'
import { OfflineError } from '../lib/net'
import { setSmotretDomain, smotretApiBaseFor } from '../lib/api-bases'
import { probeSmotretDomains } from '../lib/smotret-domain-probe'
import { normalizeSmotretDomain } from '@shared/smotret-domains'
import { buildCorpus, searchLocal, type LocalSearchSnapshot } from '../lib/local-search'
import { sanitizeAdvancedFilters, sanitizeCursor, searchAdvanced } from '../lib/smotret-search'
import { createShikimoriSearch } from '../lib/shikimori-search'
import { needsShikimori } from '@shared/search-filters'
import * as shikimori from '../shikimori'

export function register({
  store,
  smotretApi,
  animeCacheService,
  rememberAnimeMeta,
  offlineService,
  recentWatch,
  attachedLibraryService,
  primaryEntries
}: AppDeps): void {
  // Shared cache read for the cache-first channel + the network-first
  // error-fallback (#196) so the two reads can't drift: id → cached episode
  // translation, undefined entries filtered out.
  function readCachedEpisodes(animeId: number, episodeIds: number[]): EpisodeDetail[] {
    const cached = animeCacheService.getEntry(animeId)
    if (!cached) return []
    return episodeIds
      .map((id) => cached.episodes[id])
      .filter((d): d is EpisodeDetail => d !== undefined)
  }

  ipcMain.handle(CHANNELS.VALIDATE_TOKEN, () => smotretApi.validateToken())

  // The smotret address (#801). Applied before it is returned, so the next
  // request uses it; the old host may have been the one that was down, so an
  // `offline-auto` app probes again. `set-setting` refuses the key.
  ipcMain.handle(CHANNELS.SMOTRET_SET_DOMAIN, (_event, raw: unknown): SmotretDomain => {
    if (normalizeSmotretDomain(raw) !== raw) {
      throw new Error(`smotret:set-domain: unknown domain ${JSON.stringify(raw)}`)
    }
    const domain = raw as SmotretDomain
    store.set('smotretDomain', domain)
    setSmotretDomain(domain)
    if (offlineService.getState().mode === 'offline-auto') void offlineService.retryNow()
    return domain
  })

  ipcMain.handle(
    CHANNELS.SMOTRET_PROBE_DOMAINS,
    (): Promise<SmotretDomainProbe[]> =>
      probeSmotretDomains({
        baseFor: smotretApiBaseFor,
        offlineMode: () => offlineService.getState().mode
      })
  )

  // The filtered catalogue search (#798); a plain title search is `{ query }`.
  // The filters are sanitized, never thrown on, and the cursor is the `next`
  // the renderer was handed, or the first page when it doesn't fit. An age
  // rating, the Announced status or a Shikimori sort reads Shikimori's public
  // `/api/animes` instead (S2): no token, and nothing written to the store.
  const searchViaShikimori = createShikimoriSearch({
    searchAnimes: (params) => shikimori.searchAnimesPublic(params),
    lookupByMalIds: (malIds, opts) => smotretApi.lookupByMalIds(malIds, opts),
    scope: () => (smotretApi.hasToken() ? 'signed-in' : 'anonymous')
  })
  ipcMain.handle(
    CHANNELS.SEARCH_ADVANCED,
    (_event, rawFilters: unknown, rawCursor?: unknown): Promise<AdvancedSearchResponse> => {
      const filters = sanitizeAdvancedFilters(rawFilters, new Date(), {
        signedIn: smotretApi.hasToken()
      })
      const cursor = sanitizeCursor(rawCursor, filters)
      return needsShikimori(filters)
        ? searchViaShikimori(filters, cursor)
        : searchAdvanced(smotretApi, filters, cursor)
    }
  )

  // Local search (#571): one read of each key per call, so one clone of
  // `animeCache` per search. Fine on submit; an as-you-type search would need a
  // corpus cached in main and invalidated on writes to these keys. Attached
  // Shared Libraries (#583) come from the service's in-memory manifests, taken
  // fresh each call, so a library S7c (#581) marks unavailable drops out on
  // the next query; nothing here reads the drive.
  ipcMain.handle(
    CHANNELS.SEARCH_LOCAL,
    (_event, query: string, filters?: LocalSearchFilters): LocalSearchResponse => {
      const corpus = buildCorpus({
        library: store.get('library') as LocalSearchSnapshot['library'],
        downloadedAnime: store.get('downloadedAnime') as LocalSearchSnapshot['downloadedAnime'],
        animeCache: store.get('animeCache') as LocalSearchSnapshot['animeCache'],
        // `listStatus` is the primary tracker's (#698); `airingStatus` stays
        // Shikimori's details cache until the `details` source (#706).
        rates: primaryEntries(),
        shikimoriAnimeDetails: store.get(
          'shikimoriAnimeDetails'
        ) as LocalSearchSnapshot['shikimoriAnimeDetails'],
        isRecentlyWatched: (animeId) => recentWatch.has(animeId),
        attached: attachedLibraryService.availableSnapshots()
      })
      return { results: searchLocal(corpus, query, filters), corpusSize: corpus.length }
    }
  )

  ipcMain.handle(CHANNELS.GET_ANIME, async (_event, id: number) => {
    // Offline (#568) the cache is the answer, without a refused round trip.
    if (offlineService?.isOffline()) {
      const cached = animeCacheService.getEntry(id)
      if (cached?.animeDetail) return { data: cached.animeDetail, source: 'cache' }
      throw new OfflineError()
    }
    try {
      const result = await smotretApi.getAnime(id)
      animeCacheService.updateAnimeDetail(id, result.data)
      rememberAnimeMeta(result.data)
      return { ...result, source: 'api' }
    } catch (err) {
      const cached = animeCacheService.getEntry(id)
      if (cached?.animeDetail) {
        return { data: cached.animeDetail, source: 'cache' }
      }
      throw err
    }
  })

  ipcMain.handle(
    CHANNELS.PROBE_EMBED_QUALITY,
    async (_event, translationId: number, animeId?: number) => {
      try {
        const embed = await smotretApi.getEmbed(translationId)
        const streams = embed.stream || []
        if (streams.length === 0) return null
        const best = streams.reduce((a, b) => (a.height > b.height ? a : b))
        if (animeId) animeCacheService.updateQualityProbe(animeId, translationId, best.height)
        return best.height
      } catch {
        if (animeId) {
          const cached = animeCacheService.getEntry(animeId)
          return cached?.qualityProbes[translationId] ?? null
        }
        return null
      }
    }
  )

  ipcMain.handle(
    CHANNELS.PROBE_FULL_SCAN_NEEDED,
    (_event, animeId: number, episodeCount: number) => {
      const entry = animeCacheService.getEntry(animeId)
      if (!entry?.fullProbeAt) return true
      if (entry.fullProbeEpisodeCount !== episodeCount) return true
      const weekMs = 7 * 24 * 60 * 60 * 1000
      return Date.now() - entry.fullProbeAt > weekMs
    }
  )

  ipcMain.handle(CHANNELS.PROBE_FULL_SCAN_DONE, (_event, animeId: number, episodeCount: number) => {
    const entry = animeCacheService.getEntry(animeId)
    if (!entry) return
    entry.fullProbeAt = Date.now()
    entry.fullProbeEpisodeCount = episodeCount
    animeCacheService.setEntry(animeId, entry)
  })

  ipcMain.handle(CHANNELS.GET_EPISODE, async (_event, id: number, animeId?: number) => {
    try {
      const result = await smotretApi.getEpisode(id)
      if (animeId) animeCacheService.updateEpisode(animeId, id, result.data)
      return { ...result, source: 'api' }
    } catch (err) {
      if (animeId) {
        const cached = animeCacheService.getEntry(animeId)
        if (cached?.episodes[id]) {
          return { data: cached.episodes[id], source: 'cache' }
        }
      }
      throw err
    }
  })

  ipcMain.handle(
    CHANNELS.GET_EPISODES_BATCH,
    async (_event, episodeIds: number[], animeId?: number) => {
      try {
        const result = await smotretApi.getEpisodesBatch(episodeIds)
        // Single store write for the whole page — per-episode updates used to
        // block this reply behind ~60 full-file store operations.
        if (animeId) animeCacheService.updateEpisodes(animeId, result.data)
        return { ...result, source: 'api' }
      } catch (err) {
        if (animeId) {
          const data = readCachedEpisodes(animeId, episodeIds)
          if (data.length > 0) return { data, source: 'cache' }
        }
        throw err
      }
    }
  )

  // Cache-first read: returns whatever translations `animeCacheService` already
  // has, synchronously, with no network (#196). The renderer paints these rows
  // immediately, then background-refreshes via the network `GET_EPISODES_BATCH`
  // and patches. Always reports `source: 'cache'`; an empty `data` just means
  // nothing was cached (cold/non-library anime) and the network fetch fills it.
  ipcMain.handle(
    CHANNELS.GET_EPISODES_BATCH_CACHED,
    (_event, episodeIds: number[], animeId?: number) => {
      const data = animeId ? readCachedEpisodes(animeId, episodeIds) : []
      return { data, source: 'cache' as const }
    }
  )
}
