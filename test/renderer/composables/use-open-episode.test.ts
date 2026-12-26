import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOpenEpisode } from '../../../src/renderer/src/composables/use-open-episode'
import { usePlayerStore } from '../../../src/renderer/src/stores/player'

type ApiMocks = {
  getAnime: ReturnType<typeof vi.fn>
  getEpisodesBatch: ReturnType<typeof vi.fn>
  getEpisodesBatchCached: ReturnType<typeof vi.fn>
  downloadedEpisodesGet: ReturnType<typeof vi.fn>
  playerGetStreamUrl: ReturnType<typeof vi.fn>
  playerFindLocalFile: ReturnType<typeof vi.fn>
  ffmpegCheck: ReturnType<typeof vi.fn>
}

let api: ApiMocks

function makeAnime(episodeCount = 3): AnimeDetail {
  return {
    id: 42,
    title: 'COTE',
    titles: { romaji: 'Classroom of the Elite' },
    posterUrlSmall: '',
    posterUrl: '',
    numberOfEpisodes: episodeCount,
    type: 'tv',
    typeTitle: 'TV',
    year: 2017,
    season: 'summer',
    descriptions: [],
    genres: [],
    myAnimeListId: 35507,
    episodes: Array.from({ length: episodeCount }, (_, i) => ({
      id: 100 + i,
      episodeFull: `${i + 1} серия`,
      episodeInt: String(i + 1),
      episodeType: 'tv',
      isActive: 1
    }))
  }
}

function makeDetail(id: number, episodeInt: string, trIds: number[]): EpisodeDetail {
  return {
    id,
    episodeFull: `${episodeInt} серия`,
    episodeInt,
    episodeType: 'tv',
    translations: trIds.map((trId, i) => ({
      id: trId,
      type: i % 2 === 0 ? 'subRu' : 'voiceRu',
      typeKind: 'sub',
      typeLang: 'ru',
      authorsSummary: `author-${trId}`,
      isActive: 1,
      width: 1920,
      height: 1080 - i * 360,
      duration: '24:00'
    }))
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  api = {
    getAnime: vi.fn(async () => ({ data: makeAnime(), source: 'api' })),
    getEpisodesBatch: vi.fn(async (ids: number[]) => ({
      data: ids.map((id) => makeDetail(id, String(id - 99), [500 + id, 600 + id])),
      source: 'api'
    })),
    getEpisodesBatchCached: vi.fn(async (ids: number[]) => ({
      data: ids.map((id) => makeDetail(id, String(id - 99), [500 + id, 600 + id])),
      source: 'cache'
    })),
    downloadedEpisodesGet: vi.fn(async () => ({})),
    playerGetStreamUrl: vi.fn(async () => ({
      streamUrl: 'https://cdn.example/stream.m3u8',
      subtitleContent: 'subs',
      availableStreams: [{ height: 1080, url: 'https://cdn.example/1080' }]
    })),
    playerFindLocalFile: vi.fn(async () => null),
    ffmpegCheck: vi.fn(async () => ({ available: true }))
  }
  ;(globalThis as { window?: { api: unknown } }).window = { api }
})

describe('useOpenEpisode', () => {
  it('assembles a streaming PlayerPayload for the target episode + translation', async () => {
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '2', translationId: 601 })
    expect(result).toEqual({ ok: true })

    const payload = usePlayerStore().playerState
    expect(payload).not.toBeNull()
    expect(payload!.animeId).toBe(42)
    expect(payload!.malId).toBe(35507)
    expect(payload!.animeName).toBe('Classroom of the Elite')
    expect(payload!.episodeLabel).toBe('2')
    expect(payload!.episodeIndex).toBe(1)
    expect(payload!.translationId).toBe(601)
    expect(payload!.streamUrl).toBe('https://cdn.example/stream.m3u8')
    expect(payload!.filePath).toBe('')
    expect(payload!.allEpisodes).toHaveLength(3)
    expect(payload!.allEpisodes[1].translations.map((t) => t.id)).toEqual([601, 701])
    expect(api.playerGetStreamUrl).toHaveBeenCalledWith(601, expect.any(Number))
  })

  it('falls back to the best available translation when the requested one is missing', async () => {
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '1', translationId: 99999 })
    expect(result).toEqual({ ok: true })
    const payload = usePlayerStore().playerState
    // Highest-quality translation of episode 1 (id 600, 1080p) wins.
    expect(payload!.translationId).toBe(600)
  })

  it('tries the next translation when a stream resolution returns null', async () => {
    api.playerGetStreamUrl
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ streamUrl: 'u2', subtitleContent: null, availableStreams: [] })
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '1', translationId: 600 })
    expect(result).toEqual({ ok: true })
    expect(api.playerGetStreamUrl).toHaveBeenCalledTimes(2)
    expect(usePlayerStore().playerState!.translationId).toBe(700)
  })

  it('reports an error when the episode does not exist', async () => {
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '9' })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('9') })
    expect(usePlayerStore().playerState).toBeNull()
  })

  it('reports an error when no stream is playable at all', async () => {
    api.playerGetStreamUrl.mockResolvedValue(null)
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '1' })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('stream') })
    expect(usePlayerStore().playerState).toBeNull()
  })

  it('only fetches details for the page window containing the target', async () => {
    api.getAnime.mockResolvedValue({ data: makeAnime(70), source: 'api' })
    const { openEpisode } = useOpenEpisode()
    await openEpisode({ animeId: 42, episodeInt: '35' })
    const ids = api.getEpisodesBatchCached.mock.calls[0][0] as number[]
    // Episode 35 (index 34) lives in the second 30-episode page: indexes 30–59.
    expect(ids).toHaveLength(30)
    expect(ids[0]).toBe(130)
    expect(ids[29]).toBe(159)
  })

  it('falls back to the network when the cache has nothing (cold-cache join)', async () => {
    // The Watch Together join case: this anime was never opened locally, so
    // the cached channel returns an empty batch. Without the network fallback
    // this failed with "No translations available".
    api.getEpisodesBatchCached.mockResolvedValue({ data: [], source: 'cache' })
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '2', translationId: 601 })
    expect(result).toEqual({ ok: true })
    expect(api.getEpisodesBatch).toHaveBeenCalledWith([100, 101, 102], 42)
    expect(usePlayerStore().playerState!.translationId).toBe(601)
  })

  it('skips the network fetch when the cache covers the whole window', async () => {
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '1' })
    expect(result).toEqual({ ok: true })
    expect(api.getEpisodesBatch).not.toHaveBeenCalled()
  })

  it('refetches a cached target that lacks the requested translation (stale cache)', async () => {
    // The joiner cached this anime before the host's translation existed. The
    // target must be refetched so the join opens the host's translation
    // (701, only on the network) instead of silently degrading to another one.
    api.getEpisodesBatchCached.mockResolvedValue({
      data: [100, 101, 102].map((id) => makeDetail(id, String(id - 99), [500 + id])),
      source: 'cache'
    })
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '2', translationId: 701 })
    expect(result).toEqual({ ok: true })
    expect(api.getEpisodesBatch).toHaveBeenCalledWith([101], 42)
    expect(usePlayerStore().playerState!.translationId).toBe(701)
  })

  it('treats a cached target whose host translation is inactive as stale', async () => {
    // The staleness check must agree with toPlayerTranslations' isActive
    // filter: a cached copy of the host's translation with isActive: 0 would
    // otherwise be judged fresh, then dropped by the filter — degrading to a
    // different translation, the exact failure the refetch exists to close.
    const staleTarget = makeDetail(101, '2', [601, 701])
    staleTarget.translations[1].isActive = 0
    api.getEpisodesBatchCached.mockResolvedValue({
      data: [makeDetail(100, '1', [600, 700]), staleTarget, makeDetail(102, '3', [602, 702])],
      source: 'cache'
    })
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '2', translationId: 701 })
    expect(result).toEqual({ ok: true })
    expect(api.getEpisodesBatch).toHaveBeenCalledWith([101], 42)
    expect(usePlayerStore().playerState!.translationId).toBe(701)
  })

  it('degrades to the cached translation when the stale-target refetch fails', async () => {
    api.getEpisodesBatchCached.mockResolvedValue({
      data: [100, 101, 102].map((id) => makeDetail(id, String(id - 99), [500 + id])),
      source: 'cache'
    })
    api.getEpisodesBatch.mockRejectedValue(new Error('offline'))
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '2', translationId: 701 })
    expect(result).toEqual({ ok: true })
    // Host's translation is unreachable; the cached one (601) still plays.
    expect(usePlayerStore().playerState!.translationId).toBe(601)
  })

  it('survives a network failure when the target episode is cached', async () => {
    // Only episode 1 is cached; the network refresh for the neighbors fails.
    api.getEpisodesBatchCached.mockResolvedValue({
      data: [makeDetail(100, '1', [600, 700])],
      source: 'cache'
    })
    api.getEpisodesBatch.mockRejectedValue(new Error('offline'))
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '1', translationId: 600 })
    expect(result).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.translationId).toBe(600)
  })

  it('reports an error when the cache is cold and the network fails', async () => {
    api.getEpisodesBatchCached.mockResolvedValue({ data: [], source: 'cache' })
    api.getEpisodesBatch.mockRejectedValue(new Error('offline'))
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '2' })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('offline') })
    expect(usePlayerStore().playerState).toBeNull()
  })

  it('carries an episode id on every entry, including the ones outside the window', async () => {
    // #419. A Watch Together join only fetches the target's PAGE_SIZE window,
    // so on a 70-episode anime joined at episode 35 the other 40 entries arrive
    // with `translations: []` — and before this they arrived with no id either,
    // which made them permanently unfillable: `getEpisodesBatch` keys by id and
    // `episodeInt` is not one. Stepping prev/next off the window then dead-ended
    // with no message.
    //
    // Fails against the pre-#419 composable, where the mapped entry has no `id`.
    api.getAnime.mockResolvedValue({ data: makeAnime(70), source: 'api' })
    const { openEpisode } = useOpenEpisode()
    const result = await openEpisode({ animeId: 42, episodeInt: '35' })
    expect(result).toEqual({ ok: true })
    const all = usePlayerStore().playerState!.allEpisodes
    expect(all).toHaveLength(70)
    // Every entry, not just the window's — ids come from the episode list, which
    // is anime-wide, so there is no reason for any of them to be missing.
    expect(all.map((e) => e.id)).toEqual(Array.from({ length: 70 }, (_, i) => 100 + i))
    // The window is filled; the first entry outside it below is not.
    expect(all[34].translations.length).toBeGreaterThan(0)
    expect(all[29].translations).toEqual([])
    // And that unfilled entry still names the id the player fetches it by.
    expect(all[29].id).toBe(129)
  })

  it('marks downloaded translations from episode metadata', async () => {
    api.downloadedEpisodesGet.mockResolvedValue({
      '1': [{ translationId: 600, author: 'author-600' }]
    })
    const { openEpisode } = useOpenEpisode()
    await openEpisode({ animeId: 42, episodeInt: '1' })
    const payload = usePlayerStore().playerState
    expect(payload!.allEpisodes[0].downloadedTrIds).toEqual([600])
    expect(payload!.downloadedTrIds).toEqual([600])
  })

  // Files on disk by translation id; episode 1 has 600 (1080p) and 700 (720p).
  function onDisk(files: Record<number, Partial<PlayerLocalFileResult>>): void {
    api.downloadedEpisodesGet.mockResolvedValue({
      '1': Object.keys(files).map((id) => ({ translationId: Number(id), author: 'A' }))
    })
    api.playerFindLocalFile.mockImplementation(async (_name, _ep, trId: number) =>
      files[trId] ? { filePath: `/dl/${trId}.mp4`, subtitleContent: null, ...files[trId] } : null
    )
  }
  const join = (translationId?: number): Promise<unknown> =>
    useOpenEpisode().openEpisode({ animeId: 42, episodeInt: '1', translationId })

  it('plays the downloaded file of the host translation instead of a stream', async () => {
    onDisk({ 600: { subtitleContent: 'local subs' } })
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState).toMatchObject({
      filePath: '/dl/600.mp4',
      streamUrl: '',
      subtitleContent: 'local subs',
      availableStreams: [],
      translationId: 600,
      episodeLabel: '1',
      episodeIndex: 0,
      malId: 35507
    })
    // The anime id finds a copy on an attached drive too.
    expect(api.playerFindLocalFile).toHaveBeenCalledWith(
      'Classroom of the Elite',
      '1',
      600,
      '1 серия',
      42
    )
    expect(api.playerGetStreamUrl).not.toHaveBeenCalled()
  })

  it('streams the host translation when only another one is downloaded', async () => {
    onDisk({ 600: {} })
    expect(await join(700)).toEqual({ ok: true })
    expect(usePlayerStore().playerState).toMatchObject({ filePath: '', translationId: 700 })
  })

  it('plays another downloaded translation before other streams when the host one has none', async () => {
    onDisk({ 700: {} })
    api.playerGetStreamUrl.mockResolvedValueOnce(null)
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState).toMatchObject({
      filePath: '/dl/700.mp4',
      translationId: 700
    })
    expect(api.playerGetStreamUrl).toHaveBeenCalledTimes(1)
  })

  it('tries the other downloaded translations best quality first', async () => {
    const detail = makeDetail(100, '1', [600, 700, 800])
    // Listed worst first, so the list's own order isn't the answer.
    detail.translations.reverse()
    api.getEpisodesBatchCached.mockResolvedValue({ data: [detail], source: 'cache' })
    onDisk({ 700: {}, 800: {} })
    api.playerGetStreamUrl.mockResolvedValueOnce(null)
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.filePath).toBe('/dl/700.mp4')
  })

  it("names the drive of a Shared Library's file, and only then", async () => {
    onDisk({ 600: { libraryId: 'lib-1' }, 700: {} })
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.attachedLibraryId).toBe('lib-1')
    expect(await join(700)).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.attachedLibraryId).toBeUndefined()
  })

  it('prefers a downloaded file when no translation is asked for', async () => {
    onDisk({ 700: {} })
    expect(await join()).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.filePath).toBe('/dl/700.mp4')
  })

  it.each([
    ['a file still downloading', { isPartial: true }, true],
    ['an .mkv without ffmpeg', { filePath: '/dl/600.mkv' }, false]
  ])('streams instead of %s', async (_what, file, ffmpeg) => {
    onDisk({ 600: file })
    api.ffmpegCheck.mockResolvedValue({ available: ffmpeg })
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState).toMatchObject({ filePath: '', translationId: 600 })
  })

  it('plays an .mkv when ffmpeg is there', async () => {
    onDisk({ 600: { filePath: '/dl/600.mkv' } })
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.filePath).toBe('/dl/600.mkv')
  })

  it('streams when the file is gone from disk or the lookup fails', async () => {
    onDisk({ 600: {} })
    api.playerFindLocalFile.mockResolvedValueOnce(null)
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.filePath).toBe('')
    api.playerFindLocalFile.mockRejectedValueOnce(new Error('EIO'))
    expect(await join(600)).toEqual({ ok: true })
    expect(usePlayerStore().playerState!.filePath).toBe('')
  })
})
