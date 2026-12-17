// @vitest-environment happy-dom
// Recently viewed (#771): the page records the title it painted, once per
// fresh open (`libraryStore.openAnime`), from whatever it painted from: the
// cache, the API, or a drive snapshot. Back, a view switch and a page that
// never paints record nothing. The mount harness follows
// `anime-detail-load.test.ts`.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { offlineApi, type OfflineApi } from '../../helpers/offline-api'

type CallableThenable = {
  (): unknown
  then?: unknown
  catch?: unknown
  finally?: unknown
}

function makeThenable(): unknown {
  const fn: CallableThenable = (): unknown => fn
  fn.then = (res?: (v: unknown) => void): unknown => {
    res?.(undefined)
    return fn
  }
  fn.catch = (): unknown => fn
  fn.finally = (f?: () => void): unknown => {
    f?.()
    return fn
  }
  return fn
}

function detail(id = 1, overrides: Partial<AnimeDetail> = {}): AnimeDetail {
  return {
    id,
    title: `Test Anime ${id}`,
    titles: { romaji: `Tesuto ${id}`, ja: 'テスト' },
    posterUrlSmall: `poster-${id}.jpg`,
    posterUrl: `poster-${id}-big.jpg`,
    numberOfEpisodes: 1,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2021,
    season: 'spring',
    myAnimeListId: id * 100,
    descriptions: [{ source: 'x', value: 'long text' }],
    genres: [],
    episodes: [
      {
        id: 10,
        episodeInt: '1',
        episodeFull: 'Episode 1',
        episodeType: 'tv',
        isActive: 1,
        firstUploadedDateTime: '2025-01-01'
      }
    ],
    ...overrides
  } as unknown as AnimeDetail
}

/** What the page sends: the `AnimeSearchResult` fields of what it painted. */
function snapshot(d: AnimeDetail): AnimeSearchResult {
  return {
    id: d.id,
    title: d.title,
    titles: d.titles,
    posterUrlSmall: d.posterUrlSmall,
    numberOfEpisodes: d.numberOfEpisodes,
    type: d.type,
    typeTitle: d.typeTitle,
    year: d.year,
    season: d.season
  }
}

function episodeDetail(): EpisodeDetail {
  return {
    id: 10,
    episodeFull: 'Episode 1',
    episodeInt: '1',
    episodeType: 'tv',
    translations: [{ id: 700, type: 'subRu', authorsSummary: 'A', height: 720, isActive: 1 }]
  } as unknown as EpisodeDetail
}

interface ApiOverrides {
  getAnimeCache?: ReturnType<typeof vi.fn>
  getAnime?: ReturnType<typeof vi.fn>
  offline?: OfflineApi
  extra?: Record<string, ReturnType<typeof vi.fn>>
}

function installApi(overrides: ApiOverrides = {}): Record<string, ReturnType<typeof vi.fn>> {
  const base: Record<string, ReturnType<typeof vi.fn>> = {
    trackerListAccounts: vi.fn().mockResolvedValue({
      accounts: [],
      primary: null,
      mirror: {},
      featureSources: {},
      newTrackerCardsEnabled: false
    }),
    onTrackerDetailsUpdated: vi.fn(() => () => {}),
    trackerGetDetails: vi.fn().mockResolvedValue(null),
    shikimoriGetAnimeDetails: vi.fn().mockResolvedValue(null),
    trackerGetRelated: vi.fn().mockResolvedValue([]),
    getAnimeCache: overrides.getAnimeCache ?? vi.fn().mockResolvedValue(null),
    getAnime:
      overrides.getAnime ??
      vi.fn((id: number) => Promise.resolve({ source: 'api', data: detail(id) })),
    getEpisodesBatchCached: vi.fn().mockResolvedValue({ data: [episodeDetail()], source: 'cache' }),
    getEpisodesBatch: vi.fn().mockResolvedValue({ data: [episodeDetail()] }),
    fileCheckEpisodes: vi.fn().mockResolvedValue({}),
    downloadedEpisodesGet: vi.fn().mockResolvedValue({}),
    watchProgressGetAll: vi.fn().mockResolvedValue({}),
    probeEmbedQuality: vi.fn().mockResolvedValue(null),
    getSetting: vi.fn().mockResolvedValue(false),
    libraryHas: vi.fn().mockResolvedValue(false),
    libraryGetPriority: vi.fn().mockResolvedValue([]),
    trackerGetFriendsRates: vi.fn().mockResolvedValue([]),
    libraryIsDownloaded: vi.fn().mockResolvedValue(false),
    autoDlGetSubscription: vi.fn().mockResolvedValue(null),
    shikimoriGetUser: vi.fn().mockResolvedValue(null),
    trackerGetSyncStatus: vi.fn().mockResolvedValue({
      state: 'idle',
      queueLength: 0,
      lastSyncAt: 0,
      lastSyncError: null,
      sessionExpired: false,
      needsSetup: false
    }),
    trackerGetOfflineQueueLength: vi.fn().mockResolvedValue(0),
    getCachedPosterIds: vi.fn().mockResolvedValue([]),
    sharedLibraryList: vi.fn().mockResolvedValue([]),
    recentlyViewedRecord: vi.fn().mockResolvedValue([]),
    ...overrides.extra
  }
  const target = { ...(overrides.offline ?? offlineApi()).api, ...base }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => (p in t ? Reflect.get(t, p, r) : () => makeThenable())
  })
  return base
}

async function open(id: number): Promise<ReturnType<typeof mount>> {
  const wrapper = mount(AnimeDetailView, { props: { animeId: id } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('AnimeDetailView — Recently viewed (#771)', () => {
  it('a fresh open records once; back and view switch do not', async () => {
    const api = installApi()
    const library = useLibraryStore()
    library.navigate('search')

    library.openAnime(1)
    let page = await open(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    expect(api.recentlyViewedRecord).toHaveBeenLastCalledWith(snapshot(detail(1)), 100)

    // A view switch remounts the page (`:key="activeAnimeId"` under `v-if`).
    page.unmount()
    library.navigate('home')
    library.navigate('search')
    page = await open(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)

    library.openAnime(2)
    page.unmount()
    page = await open(2)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(2)
    expect(api.recentlyViewedRecord).toHaveBeenLastCalledWith(snapshot(detail(2)), 200)

    // Back to 1 is a history move: no record.
    library.goBack()
    page.unmount()
    page = await open(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(2)
    page.unmount()
  })

  // #805: moving along history doesn't create history, in either direction.
  it('Forward to a title that painted records nothing', async () => {
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(1), cachedAt: 1, stale: false })
    })
    const library = useLibraryStore()
    library.navigate('search')
    library.openAnime(1)
    let page = await open(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)

    page.unmount()
    library.goBack()
    library.goForward()
    page = await open(1)
    expect(page.find('h1').exists()).toBe(true)
    // The cache paint and the background refresh both landed.
    expect(api.getAnime).toHaveBeenCalledTimes(2)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    page.unmount()
  })

  it('an open left before it painted records once, at its first paint after Forward', async () => {
    const offline = offlineApi('offline-manual')
    const getAnime = vi
      .fn()
      .mockRejectedValueOnce(new Error('Offline: network access is turned off'))
      .mockResolvedValue({ source: 'api', data: detail(1) })
    const api = installApi({ getAnimeCache: vi.fn().mockResolvedValue(null), getAnime, offline })
    const library = useLibraryStore()
    library.navigate('search')
    library.openAnime(1)
    let page = await open(1)
    expect(page.find('[data-testid="offline-notice"]').exists()).toBe(true)

    page.unmount()
    library.goBack()
    expect(library.pendingRecordId).toBe(null)
    offline.emit('online')
    await flushPromises()
    library.goForward()
    page = await open(1)
    expect(page.find('h1').exists()).toBe(true)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledWith(snapshot(detail(1)), 100)

    page.unmount()
    library.goBack()
    library.goForward()
    page = await open(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    page.unmount()
  })

  it('a cache-paint open records the cached snapshot once, not again when the refresh lands', async () => {
    const cached = detail(1, { title: 'Cached title', posterUrlSmall: 'old.jpg' })
    let land!: (v: unknown) => void
    const getAnime = vi.fn(() => new Promise((res) => (land = res)))
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: cached, cachedAt: 1, stale: false }),
      getAnime
    })
    useLibraryStore().openAnime(1)
    const page = await open(1)

    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledWith(snapshot(cached), 100)

    land({ source: 'api', data: detail(1, { title: 'Fresh title' }) })
    await flushPromises()
    expect(page.find('h1').exists()).toBe(true)
    expect(getAnime).toHaveBeenCalledTimes(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    page.unmount()
  })

  it('a cold open records after the fetch', async () => {
    let land!: (v: unknown) => void
    const api = installApi({ getAnime: vi.fn(() => new Promise((res) => (land = res))) })
    useLibraryStore().openAnime(3)
    const page = await open(3)
    expect(api.recentlyViewedRecord).not.toHaveBeenCalled()

    land({ source: 'api', data: detail(3) })
    await flushPromises()
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledWith(snapshot(detail(3)), 300)
    page.unmount()
  })

  it('an attached-only (drive) open records the drive snapshot with its meta.malId', async () => {
    const driveAnime = snapshot(detail(4, { title: 'On the drive' }))
    driveAnime.posterUrlSmall = 'anime-poster://4'
    const title = {
      libraryId: 'lib-1',
      libraryName: 'Drive',
      animeId: 4,
      anime: driveAnime,
      meta: { animeId: 4, malId: 4040 },
      hasPoster: true,
      episodes: []
    }
    const api = installApi({
      extra: {
        sharedLibraryList: vi
          .fn()
          .mockResolvedValue([
            { libraryId: 'lib-1', name: 'Drive', available: true, titles: [{ animeId: 4 }] }
          ]),
        sharedLibraryGetTitle: vi.fn().mockResolvedValue(title)
      }
    })
    useLibraryStore().openAnime(4)
    const page = await open(4)

    expect(api.getAnime).not.toHaveBeenCalled()
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledWith(driveAnime, 4040)
    page.unmount()
  })

  it('a drive snapshot with no meta records malId null', async () => {
    const driveAnime = snapshot(detail(5))
    const api = installApi({
      extra: {
        sharedLibraryList: vi
          .fn()
          .mockResolvedValue([
            { libraryId: 'lib-1', name: 'Drive', available: true, titles: [{ animeId: 5 }] }
          ]),
        sharedLibraryGetTitle: vi.fn().mockResolvedValue({
          libraryId: 'lib-1',
          libraryName: 'Drive',
          animeId: 5,
          anime: driveAnime,
          meta: null,
          hasPoster: false,
          episodes: []
        })
      }
    })
    useLibraryStore().openAnime(5)
    const page = await open(5)
    expect(api.recentlyViewedRecord).toHaveBeenCalledWith(driveAnime, null)
    page.unmount()
  })

  it('remounting the same id with no pending id records nothing', async () => {
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(1), cachedAt: 1, stale: false })
    })
    const page = await open(1)
    expect(api.recentlyViewedRecord).not.toHaveBeenCalled()
    page.unmount()
  })

  it('offline with no cache records nothing; back online records exactly once', async () => {
    const offline = offlineApi('offline-manual')
    const getAnime = vi
      .fn()
      .mockRejectedValueOnce(new Error('Offline: network access is turned off'))
      .mockResolvedValue({ source: 'api', data: detail(1) })
    const api = installApi({ getAnimeCache: vi.fn().mockResolvedValue(null), getAnime, offline })
    useLibraryStore().openAnime(1)
    const page = await open(1)

    expect(page.find('[data-testid="offline-notice"]').exists()).toBe(true)
    expect(api.recentlyViewedRecord).not.toHaveBeenCalled()

    offline.emit('online')
    await flushPromises()
    expect(page.find('h1').exists()).toBe(true)
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    expect(api.recentlyViewedRecord).toHaveBeenCalledWith(snapshot(detail(1)), 100)

    offline.emit('offline-manual')
    await flushPromises()
    offline.emit('online')
    await flushPromises()
    expect(api.recentlyViewedRecord).toHaveBeenCalledTimes(1)
    page.unmount()
  })

  it('a failed record never throws into the page', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    installApi({ extra: { recentlyViewedRecord: vi.fn().mockRejectedValue(new Error('boom')) } })
    useLibraryStore().openAnime(1)
    const page = await open(1)
    expect(page.find('h1').exists()).toBe(true)
    page.unmount()
    err.mockRestore()
  })
})
