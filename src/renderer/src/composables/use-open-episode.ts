// Standalone "open the player at (animeId, episodeInt, translationId?)"
// path (#213). Unlike use-episode-downloads, which assembles PlayerPayload
// from AnimeDetailView's already-loaded state, this composable fetches
// everything itself — anime details, the episode-detail window around the
// target (same PAGE_SIZE granularity the detail view paginates by, so
// PlayerView's prev/next resolution behaves identically), downloaded-episode
// metadata, and a downloaded file or a CDN stream — then calls
// playerStore.openPlayer().
//
// Used by WatchTogetherView's "Join & watch"; also the natural seam for
// future deep links and the remote-episode-change mismatch case.

import { PAGE_SIZE, filterEpisodes } from './use-episode-list'
import { usePlayerStore, type PlayerPayload, type PlayerTranslation } from '../stores/player'
// `toPlayerTranslations` used to live here as a private function. It moved to
// `utils.ts` in #419 because the player needs the same mapper for its on-demand
// page-window fetch, and a pure mapper is the wrong reason for one composable to
// import another.
import { fileTitleOf } from '@shared/anime-title'
import { toPlayerTranslations } from '../utils'

export type OpenEpisodeTarget = {
  animeId: number
  episodeInt: string
  translationId?: number | null
}

export type OpenEpisodeResult = { ok: true } | { ok: false; error: string }

export function useOpenEpisode(): {
  openEpisode: (target: OpenEpisodeTarget) => Promise<OpenEpisodeResult>
} {
  const playerStore = usePlayerStore()

  async function openEpisode(target: OpenEpisodeTarget): Promise<OpenEpisodeResult> {
    let anime: AnimeDetail
    try {
      anime = (await window.api.getAnime(target.animeId)).data
    } catch (err) {
      return { ok: false, error: `Failed to load anime ${target.animeId}: ${String(err)}` }
    }

    const eps = filterEpisodes(anime)
    const episodeIndex = eps.findIndex((ep) => ep.episodeInt === target.episodeInt)
    if (episodeIndex < 0) {
      return { ok: false, error: `Episode ${target.episodeInt} not found` }
    }

    const pageStart = Math.floor(episodeIndex / PAGE_SIZE) * PAGE_SIZE
    const windowIds = eps.slice(pageStart, pageStart + PAGE_SIZE).map((ep) => ep.id)
    let details = new Map<number, EpisodeDetail>()
    let episodeMeta: Record<string, EpisodeMeta[]> = {}
    try {
      const [batch, meta] = await Promise.all([
        window.api.getEpisodesBatchCached(windowIds, target.animeId),
        window.api.downloadedEpisodesGet(target.animeId)
      ])
      details = new Map(batch.data.map((d) => [d.id, d]))
      episodeMeta = meta
    } catch (err) {
      return { ok: false, error: `Failed to load episode details: ${String(err)}` }
    }

    // The cached channel only returns what a prior detail-view visit stored.
    // On a cold cache (joining a room for an anime never opened locally) it
    // returns nothing, so fetch the gaps from the network — otherwise the join
    // fails with "no translations" for perfectly available episodes. A cached
    // target that predates the host's translation is refetched too, so the
    // join doesn't silently degrade to a different translation than the host.
    const targetId = eps[episodeIndex].id
    const targetStale =
      target.translationId != null &&
      !toPlayerTranslations(details.get(targetId)).some((t) => t.id === target.translationId)
    const missingIds = windowIds.filter(
      (id) => !details.has(id) || (id === targetId && targetStale)
    )
    if (missingIds.length > 0) {
      try {
        const fetched = await window.api.getEpisodesBatch(missingIds, target.animeId)
        for (const d of fetched.data) details.set(d.id, d)
      } catch (err) {
        // Fatal only if the target episode itself is still unknown; missing
        // neighbors just lose their prev/next translation lists.
        if (!details.has(targetId)) {
          return { ok: false, error: `Failed to load episode details: ${String(err)}` }
        }
        console.warn('[open-episode] network fill for the episode window failed:', err)
      }
    }

    // Same two-source mismatch as `buildAllEpisodes` (#419), and for the same
    // reason: the list is every filtered episode, but `details` only covers the
    // target's PAGE_SIZE window while `downloadedTrIds` is anime-wide. A joiner
    // therefore gets off-page entries with `translations: []` and populated
    // downloaded ids, and the player fills those on demand from `id`.
    const allEpisodes = eps.map((ep) => ({
      id: ep.id,
      episodeInt: ep.episodeInt,
      episodeFull: ep.episodeFull,
      translations: toPlayerTranslations(details.get(ep.id)),
      downloadedTrIds: (episodeMeta[ep.episodeInt] || []).map((m) => m.translationId)
    }))

    const targetEp = allEpisodes[episodeIndex]
    if (targetEp.translations.length === 0) {
      return { ok: false, error: `No translations available for episode ${target.episodeInt}` }
    }

    const animeName = fileTitleOf(anime)
    const open = (
      translationId: number,
      source: Pick<
        PlayerPayload,
        'filePath' | 'streamUrl' | 'subtitleContent' | 'availableStreams' | 'attachedLibraryId'
      >
    ): OpenEpisodeResult => {
      playerStore.openPlayer({
        ...source,
        animeName,
        names: anime.titles,
        episodeLabel: target.episodeInt,
        translationId,
        translations: targetEp.translations,
        downloadedTrIds: [...targetEp.downloadedTrIds],
        allEpisodes,
        episodeIndex,
        animeId: target.animeId,
        malId: anime.myAnimeListId ?? 0
      })
      return { ok: true }
    }

    // A finished file only: the room can be past the end of a growing `.part`.
    // Without ffmpeg an `.mkv` can't play here, and the stream can.
    async function openLocal(translationId: number): Promise<OpenEpisodeResult | null> {
      try {
        const local = await window.api.playerFindLocalFile(
          animeName,
          target.episodeInt,
          translationId,
          targetEp.episodeFull,
          target.animeId
        )
        if (!local || local.isPartial) return null
        const isMkv = local.filePath.toLowerCase().endsWith('.mkv')
        if (isMkv && !(await window.api.ffmpegCheck()).available) return null
        return open(translationId, {
          filePath: local.filePath,
          streamUrl: '',
          subtitleContent: local.subtitleContent || '',
          availableStreams: [],
          // The player's unplugged-drive screen needs to know the drive.
          ...(local.libraryId ? { attachedLibraryId: local.libraryId } : {})
        })
      } catch (err) {
        console.warn('[open-episode] local file lookup failed:', err)
        return null
      }
    }

    async function openStream(tr: PlayerTranslation): Promise<OpenEpisodeResult | null> {
      try {
        const result = await window.api.playerGetStreamUrl(tr.id, tr.height)
        if (!result) return null
        return open(tr.id, {
          filePath: '',
          streamUrl: result.streamUrl,
          subtitleContent: result.subtitleContent || '',
          availableStreams: result.availableStreams
        })
      } catch {
        return null
      }
    }

    // The requested translation wins, from disk before the network: another
    // one that happens to be downloaded can have other subtitles or timing
    // than the host's. Only when it can't be played at all come the other
    // downloaded ones and then the other streams, best quality first.
    const requested = targetEp.translations.find((t) => t.id === target.translationId)
    const others = targetEp.translations
      .filter((t) => t.id !== target.translationId)
      .sort((a, b) => b.height - a.height)
    const downloaded = others.filter((t) => targetEp.downloadedTrIds.includes(t.id))

    let opened: OpenEpisodeResult | null = null
    if (requested) opened = (await openLocal(requested.id)) ?? (await openStream(requested))
    for (const tr of downloaded) opened ??= await openLocal(tr.id)
    for (const tr of others) opened ??= await openStream(tr)
    if (opened) return opened
    return { ok: false, error: `No playable stream for episode ${target.episodeInt}` }
  }

  return { openEpisode }
}
