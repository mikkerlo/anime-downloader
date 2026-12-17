// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import HomeView from '../../../src/renderer/src/components/views/HomeView.vue'
import { useTrackersStore } from '../../../src/renderer/src/stores/trackers'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { useDownloadsStore } from '../../../src/renderer/src/stores/downloads'
import { offlineApi, type OfflineApi } from '../../helpers/offline-api'
import { trackerAccounts } from '../../helpers/tracker-accounts'

/** A callable that also carries `then`/`catch`/`finally`. The three are optional
 *  so the bare arrow can be assigned before they are filled in below. */
type CallableThenable = {
  (): unknown
  then?: unknown
  catch?: unknown
  finally?: unknown
}

// Callable + thenable stub for any window.api.* method not explicitly mocked.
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

function detail(overrides: Partial<AnimeDetail> = {}): AnimeDetail {
  return {
    id: 1,
    title: 'Test Anime',
    titles: { romaji: 'Tesuto', ja: 'テスト' },
    posterUrlSmall: 'poster.jpg',
    posterUrl: 'poster.jpg',
    numberOfEpisodes: 1,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2021,
    season: 'spring',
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

function episodeDetail(translationId: number): EpisodeDetail {
  return {
    id: 10,
    episodeFull: 'Episode 1',
    episodeInt: '1',
    episodeType: 'tv',
    translations: [
      { id: translationId, type: 'subRu', authorsSummary: 'A', height: 720, isActive: 1 }
    ]
  } as unknown as EpisodeDetail
}

function noAccounts(): TrackerAccountsState {
  return {
    accounts: [],
    primary: null,
    mirror: {},
    featureSources: {},
    newTrackerCardsEnabled: false
  }
}

function shikimoriOnly(): TrackerAccountsState {
  return {
    accounts: [
      {
        trackerId: 'shikimori',
        user: { id: 1, nickname: 'me', avatar: null },
        hasCredentials: true,
        sessionExpired: false,
        needsSetup: false,
        credentialState: 'ok'
      }
    ],
    primary: 'shikimori',
    mirror: {},
    featureSources: {},
    newTrackerCardsEnabled: false
  }
}

function syncStatus(): TrackerSyncStatus {
  return {
    state: 'idle',
    queueLength: 0,
    lastSyncAt: 0,
    lastSyncError: null,
    sessionExpired: false,
    needsSetup: false
  }
}

interface ApiOverrides {
  getAnimeCache?: ReturnType<typeof vi.fn>
  getAnime?: ReturnType<typeof vi.fn>
  offline?: OfflineApi
  /** `tracker:list-accounts` (#706); no account by default. */
  accounts?: TrackerAccountsState
  trackerListAccounts?: ReturnType<typeof vi.fn>
  extra?: Record<string, ReturnType<typeof vi.fn>>
}

/** The `onTrackerDetailsUpdated` listeners the trackers store registered. */
let detailsListeners: ((e: TrackerDetailsUpdatedEvent) => void)[] = []

function installApi(overrides: ApiOverrides = {}): Record<string, ReturnType<typeof vi.fn>> {
  detailsListeners = []
  const base: Record<string, ReturnType<typeof vi.fn>> = {
    trackerListAccounts:
      overrides.trackerListAccounts ??
      vi.fn().mockResolvedValue(overrides.accounts ?? noAccounts()),
    onTrackerDetailsUpdated: vi.fn((cb: (e: TrackerDetailsUpdatedEvent) => void) => {
      detailsListeners.push(cb)
      return () => {}
    }),
    trackerGetDetails: vi.fn().mockResolvedValue(null),
    shikimoriGetAnimeDetails: vi.fn().mockResolvedValue(null),
    trackerGetRelated: vi.fn().mockResolvedValue([]),
    getAnimeCache: overrides.getAnimeCache ?? vi.fn().mockResolvedValue(null),
    getAnime: overrides.getAnime ?? vi.fn().mockResolvedValue({ source: 'api', data: detail() }),
    getEpisodesBatchCached: vi
      .fn()
      .mockResolvedValue({ data: [episodeDetail(700)], source: 'cache' }),
    getEpisodesBatch: vi.fn().mockResolvedValue({ data: [episodeDetail(700)] }),
    fileCheckEpisodes: vi.fn().mockResolvedValue({}),
    downloadedEpisodesGet: vi.fn().mockResolvedValue({}),
    watchProgressGetAll: vi.fn().mockResolvedValue({}),
    probeEmbedQuality: vi.fn().mockResolvedValue(null),
    getSetting: vi.fn().mockResolvedValue(false),
    libraryHas: vi.fn().mockResolvedValue(false),
    // Must be a real stub: the Proxy fallback returns a thenable that resolves
    // to `undefined`, and `undefined.includes(...)` throws.
    libraryGetPriority: vi.fn().mockResolvedValue([]),
    // The Friends block's merged read (#712): an array, as main answers.
    trackerGetFriendsRates: vi.fn().mockResolvedValue([]),
    libraryIsDownloaded: vi.fn().mockResolvedValue(false),
    autoDlGetSubscription: vi.fn().mockResolvedValue(null),
    shikimoriGetUser: vi.fn().mockResolvedValue(null),
    trackerGetSyncStatus: vi.fn().mockResolvedValue(syncStatus()),
    trackerGetOfflineQueueLength: vi.fn().mockResolvedValue(0),
    ...overrides.extra
  }
  const target = { ...(overrides.offline ?? offlineApi()).api, ...base }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => (p in t ? Reflect.get(t, p, r) : () => makeThenable())
  })
  return base
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('AnimeDetailView — load path (#196)', () => {
  it('runs a single file scan per open on a cache-rendered open', async () => {
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() })
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    // checkFileStatus = fileCheckEpisodes + downloadedEpisodesGet — exactly once,
    // not the old twice (cache path AND api path).
    expect(api.fileCheckEpisodes).toHaveBeenCalledTimes(1)
    expect(api.downloadedEpisodesGet).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('paints episode rows from the cache-first channel', async () => {
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() })
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(api.getEpisodesBatchCached).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('backgrounds getAnime: mount-tail runs and the offline chip stays while the refresh is pending', async () => {
    // getAnime never resolves — proves the cache render does not block on it.
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() }),
      getAnime: vi.fn(() => new Promise(() => {}))
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    // Mount-tail (watch progress) ran even though getAnime is still pending.
    expect(api.watchProgressGetAll).toHaveBeenCalled()
    // Rendered from cache → OFFLINE chip is showing and stays.
    expect(wrapper.find('.chip.offline').exists()).toBe(true)
    wrapper.unmount()
  })

  it('a FAILING background getAnime keeps dataSource on cache (offline chip persists)', async () => {
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() }),
      getAnime: vi.fn().mockRejectedValue(new Error('offline'))
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(api.getAnime).toHaveBeenCalled()
    expect(wrapper.find('.chip.offline').exists()).toBe(true)
    wrapper.unmount()
  })

  it('a successful background getAnime refresh clears the offline chip', async () => {
    installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() }),
      getAnime: vi.fn().mockResolvedValue({ source: 'api', data: detail() })
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('.chip.offline').exists()).toBe(false)
    wrapper.unmount()
  })

  it('cold open (no cache) runs a single file scan after fetching the detail', async () => {
    const api = installApi() // getAnimeCache → null
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(api.getAnime).toHaveBeenCalledTimes(1)
    expect(api.fileCheckEpisodes).toHaveBeenCalledTimes(1)
    expect(api.downloadedEpisodesGet).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })
})

describe('AnimeDetailView — offline (#568)', () => {
  const THREE_DAYS_AGO = new Date(2026, 9, 24, 12, 0, 0).getTime()
  const savedLabel = `Saved ${new Date(THREE_DAYS_AGO).toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })}, offline`

  function staleCache(): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({ data: detail(), cachedAt: THREE_DAYS_AGO, stale: true })
  }

  it('offline: paints from cache without awaiting getAnime, with a "Saved <date>, offline" badge', async () => {
    const api = installApi({
      getAnimeCache: staleCache(),
      getAnime: vi.fn(() => new Promise(() => {})),
      offline: offlineApi('offline-manual')
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(api.watchProgressGetAll).toHaveBeenCalled()
    expect(wrapper.find('[data-testid="saved-offline-badge"]').text()).toBe(savedLabel)
    expect(wrapper.find('.chip.offline').exists()).toBe(false)
    wrapper.unmount()
  })

  it('offline: Download all and the episode download button are disabled with the reason', async () => {
    installApi({ getAnimeCache: staleCache(), offline: offlineApi('offline-auto') })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    const all = wrapper.find('[data-testid="download-all"]')
    expect(all.attributes('disabled')).toBeDefined()
    expect(all.attributes('title')).toBe('Downloads need an internet connection')
    const ep = wrapper.find('[data-testid="ep-download"]')
    expect(ep.exists()).toBe(true)
    expect(ep.attributes('disabled')).toBeDefined()
    expect(ep.attributes('title')).toBe('Downloads need an internet connection')
    wrapper.unmount()
  })

  it('online: no badge, and the download buttons are enabled — today', async () => {
    installApi({ getAnimeCache: vi.fn().mockResolvedValue(null) })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('[data-testid="saved-offline-badge"]').exists()).toBe(false)
    const all = wrapper.find('[data-testid="download-all"]')
    expect(all.attributes('disabled')).toBeUndefined()
    expect(all.attributes('title')).toBeUndefined()
    const ep = wrapper.find('[data-testid="ep-download"]')
    expect(ep.attributes('disabled')).toBeUndefined()
    expect(ep.attributes('title')).toBe('Download this episode')
    wrapper.unmount()
  })

  // #570: online, main now returns a cachable title's expired entry. The page
  // paints it at once with a neutral "Saved <date>" (no offline wording, no
  // OFFLINE chip) while the background refresh runs, and the stamp goes away
  // when the refresh lands.
  it('online: a stale cache paint shows "Saved <date>" until the refresh lands', async () => {
    let resolveAnime!: (v: unknown) => void
    installApi({
      getAnimeCache: staleCache(),
      getAnime: vi.fn(() => new Promise((r) => (resolveAnime = r)))
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(wrapper.find('[data-testid="saved-offline-badge"]').text()).toBe(
      savedLabel.replace(/, offline$/, '')
    )
    expect(wrapper.find('.chip.offline').exists()).toBe(false)

    resolveAnime({ source: 'api', data: detail() })
    await flushPromises()
    expect(wrapper.find('[data-testid="saved-offline-badge"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('online: a fresh cache paint shows no stamp — today', async () => {
    installApi({
      getAnimeCache: vi
        .fn()
        .mockResolvedValue({ data: detail(), cachedAt: Date.now(), stale: false }),
      getAnime: vi.fn(() => new Promise(() => {}))
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.find('[data-testid="saved-offline-badge"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('going offline disables the download buttons without a reload', async () => {
    const offline = offlineApi()
    installApi({ offline })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.find('[data-testid="ep-download"]').attributes('disabled')).toBeUndefined()

    offline.emit('offline-manual')
    await flushPromises()
    expect(wrapper.find('[data-testid="ep-download"]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="download-all"]').attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('a cache paint made offline refreshes once on the online edge: chip gone, new episode listed', async () => {
    const offline = offlineApi('offline-manual')
    const ep = (n: number): EpisodeSummary => ({
      id: 9 + n,
      episodeInt: String(n),
      episodeFull: `Episode ${n}`,
      episodeType: 'tv',
      isActive: 1
    })
    // Offline, main answers get-anime from the cache (one episode); back
    // online, the API has a second one.
    const getAnime = vi
      .fn()
      .mockResolvedValueOnce({ source: 'cache', data: detail() })
      .mockResolvedValue({
        source: 'api',
        data: detail({ numberOfEpisodes: 2, episodes: [ep(1), ep(2)] })
      })
    const api = installApi({ getAnimeCache: staleCache(), getAnime, offline })
    const byIds = (ids: number[]): { data: EpisodeDetail[] } => ({
      data: ids.map((id) => ({ ...episodeDetail(700), id, episodeInt: String(id - 9) }))
    })
    api.getEpisodesBatchCached.mockImplementation(async (ids: number[]) => ({
      ...byIds(ids.filter((id) => id === 10)),
      source: 'cache'
    }))
    api.getEpisodesBatch.mockImplementation(async (ids: number[]) => byIds(ids))
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.find('[data-testid="saved-offline-badge"]').exists()).toBe(true)
    expect(getAnime).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('.ep-row')).toHaveLength(1)

    offline.emit('online')
    await flushPromises()

    expect(getAnime).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="saved-offline-badge"]').exists()).toBe(false)
    expect(wrapper.find('.chip.offline').exists()).toBe(false)
    expect(wrapper.findAll('.ep-row')).toHaveLength(2)
    expect(api.getEpisodesBatch).toHaveBeenCalledWith([11], 1)

    offline.emit('offline-manual')
    await flushPromises()
    offline.emit('online')
    await flushPromises()
    // Now painted from the API: another edge doesn't refetch.
    expect(getAnime).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('offline with no cache entry: the OfflineNotice; back online loads once', async () => {
    const offline = offlineApi('offline-manual')
    const getAnime = vi
      .fn()
      .mockRejectedValueOnce(new Error('Offline: network access is turned off'))
      .mockResolvedValue({ source: 'api', data: detail() })
    installApi({ getAnimeCache: vi.fn().mockResolvedValue(null), getAnime, offline })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('[data-testid="offline-notice"] p').text()).toBe(
      'This title needs an internet connection'
    )
    expect(wrapper.find('h1').exists()).toBe(false)

    offline.emit('online')
    await flushPromises()
    expect(getAnime).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="offline-notice"]').exists()).toBe(false)
    expect(wrapper.find('h1').text()).toBe('Tesuto')

    offline.emit('offline-manual')
    await flushPromises()
    offline.emit('online')
    await flushPromises()
    expect(getAnime).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
})

// The hero's description and genres fall back to the `details` source (#706).
// smotret still comes first; these titles have none of their own.
describe('AnimeDetailView — the details source (#706)', () => {
  const MAL_ID = 5114
  const bare = (): AnimeDetail => detail({ myAnimeListId: MAL_ID } as Partial<AnimeDetail>)
  const ANILIST: TrackerDetails = {
    description: 'An English synopsis from AniList.',
    genres: ['Action', 'Fantasy'],
    status: 'ongoing',
    episodes: 12,
    episodesAired: 6,
    kind: 'tv',
    communityScore: null
  }

  function mountWith(opts: {
    accounts: TrackerAccountsState
    trackerGetDetails?: ReturnType<typeof vi.fn>
    extra?: Record<string, ReturnType<typeof vi.fn>>
  }) {
    const api = installApi({
      getAnime: vi.fn().mockResolvedValue({ source: 'api', data: bare() }),
      accounts: opts.accounts,
      extra: {
        ...(opts.trackerGetDetails ? { trackerGetDetails: opts.trackerGetDetails } : {}),
        ...opts.extra
      }
    })
    return { api, wrapper: mount(AnimeDetailView, { props: { animeId: 1 } }) }
  }

  const synopsis = (w: ReturnType<typeof mount>) =>
    w.find('.detail-synopsis').exists() ? w.find('.detail-synopsis').text() : ''
  const genres = (w: ReturnType<typeof mount>) => w.findAll('.chip.outline').map((c) => c.text())

  it('an AniList details source with no smotret description shows AniList’s text (cache seeded)', async () => {
    const { api, wrapper } = mountWith({
      accounts: trackerAccounts({ anilist: 'active' }),
      trackerGetDetails: vi.fn().mockResolvedValue(ANILIST)
    })
    await flushPromises()
    expect(api.trackerGetDetails).toHaveBeenCalledWith(MAL_ID, 'anilist')
    expect(synopsis(wrapper)).toBe(ANILIST.description)
    expect(genres(wrapper)).toEqual(['Action', 'Fantasy'])
    wrapper.unmount()
  })

  it('miss → prefetch → event → hero, on the same mounted page; other titles and trackers change nothing', async () => {
    const { wrapper } = mountWith({ accounts: trackerAccounts({ anilist: 'active' }) })
    await flushPromises()
    expect(synopsis(wrapper)).toBe('')
    expect(genres(wrapper)).toEqual([])

    const fire = (e: TrackerDetailsUpdatedEvent) => detailsListeners.forEach((l) => l(e))
    fire({ trackerId: 'anilist', malId: MAL_ID + 1, details: ANILIST })
    fire({ trackerId: 'mal', malId: MAL_ID, details: ANILIST })
    await flushPromises()
    expect(synopsis(wrapper)).toBe('')

    fire({ trackerId: 'anilist', malId: MAL_ID, details: ANILIST })
    await flushPromises()
    expect(synopsis(wrapper)).toBe(ANILIST.description)
    expect(genres(wrapper)).toEqual(['Action', 'Fantasy'])
    wrapper.unmount()
  })

  // Since #772 a connected AniList's details are read for the ratings row,
  // but its text never replaces the Shikimori source's.
  it('with Shikimori it is still shikimori:get-anime-details; AniList is read only for its rating', async () => {
    const { api, wrapper } = mountWith({
      accounts: trackerAccounts({ shikimori: 'active', anilist: 'active' }),
      trackerGetDetails: vi.fn().mockResolvedValue(ANILIST),
      extra: {
        shikimoriGetUser: vi.fn().mockResolvedValue({ id: 1, nickname: 'n', avatar: '' }),
        shikimoriGetRate: vi.fn().mockResolvedValue(null),
        shikimoriGetFriendsRates: vi.fn().mockResolvedValue([]),
        shikimoriGetAnimeDetails: vi.fn().mockResolvedValue({
          description: '[b]Русское[/b] описание',
          genres: [{ id: 1, name: 'Action', russian: 'Экшен' }],
          status: 'ongoing'
        })
      }
    })
    await flushPromises()
    expect(api.shikimoriGetAnimeDetails).toHaveBeenCalledWith(MAL_ID)
    expect(api.trackerGetDetails.mock.calls).toEqual([[MAL_ID, 'anilist']])
    expect(synopsis(wrapper)).toBe('Русское описание')
    expect(genres(wrapper)).toEqual(['Экшен'])
    wrapper.unmount()
  })

  it('smotret’s own description and genres still come first', async () => {
    const api = installApi({
      getAnime: vi.fn().mockResolvedValue({
        source: 'api',
        data: detail({
          myAnimeListId: MAL_ID,
          descriptions: [{ source: 's', value: 'smotret text' }],
          genres: [{ id: 3, title: 'Комедия' }]
        } as Partial<AnimeDetail>)
      }),
      accounts: trackerAccounts({ anilist: 'active' }),
      extra: { trackerGetDetails: vi.fn().mockResolvedValue(ANILIST) }
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(api.trackerGetDetails).toHaveBeenCalled()
    expect(synopsis(wrapper)).toBe('smotret text')
    expect(genres(wrapper)).toEqual(['Комедия'])
    wrapper.unmount()
  })
})

// The rate panel's gate and Continue timing (#704). The panel mounts while the
// accounts aren't known yet, stays out with none, and from the second detail
// page on (`accountsLoaded` already true) it shows "Loading…" and holds
// Continue until the primary's rate lands, as the per-mount Shikimori user
// read did.
describe('AnimeDetailView — tracker panel gate (#704)', () => {
  const MAL_ID = 5114
  const ep = (n: number): EpisodeSummary => ({
    id: 9 + n,
    episodeInt: String(n),
    episodeFull: `Episode ${n}`,
    episodeType: 'tv',
    isActive: 1
  })
  const malDetail = (): AnimeDetail =>
    detail({ myAnimeListId: MAL_ID, numberOfEpisodes: 3, episodes: [ep(1), ep(2), ep(3)] })

  function shikimoriExtras(): Record<string, ReturnType<typeof vi.fn>> {
    return {
      shikimoriGetFriendsRates: vi.fn().mockResolvedValue([]),
      shikimoriGetAnimeDetails: vi.fn().mockResolvedValue(null),
      trackerGetRelated: vi.fn().mockResolvedValue([]),
      trackerGetRates: vi.fn(async (trackerId: TrackerId) => ({
        trackerId,
        entries: [],
        queuedAfter: {}
      }))
    }
  }

  const continueButton = (w: ReturnType<typeof mount>) => w.find('.detail-actions .btn-primary')

  it('with no account the panel stays absent after the check', async () => {
    installApi({
      getAnime: vi.fn().mockResolvedValue({ source: 'api', data: malDetail() }),
      extra: shikimoriExtras()
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(wrapper.find('.sk-logo').exists()).toBe(false)
    expect(wrapper.find('.shiki-loading').exists()).toBe(false)
    expect(continueButton(wrapper).attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('before the accounts check resolves the panel is present and shows "Loading…"', async () => {
    installApi({
      getAnime: vi.fn().mockResolvedValue({ source: 'api', data: malDetail() }),
      trackerListAccounts: vi.fn(() => new Promise(() => {})),
      extra: shikimoriExtras()
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(wrapper.find('.side-panel .shiki-loading').text()).toBe('Loading…')
    expect(continueButton(wrapper).attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('second open: Continue waits and the panel shows "Loading…" until the primary rate lands', async () => {
    let resolveRate!: (v: TrackerRateResult) => void
    const trackerGetRate = vi.fn(
      () => new Promise<TrackerRateResult>((resolve) => (resolveRate = resolve))
    )
    // Held, so the page sits in the window before the rate load starts: the
    // episode list is painted, `accountsLoaded` is already true, and only the
    // per-mount `loading` keeps Continue off the local-progress target.
    let resolveUser!: (v: ShikiUser) => void
    const shikimoriGetUser = vi.fn(() => new Promise<ShikiUser>((r) => (resolveUser = r)))
    installApi({
      getAnime: vi.fn().mockResolvedValue({ source: 'api', data: malDetail() }),
      trackerListAccounts: vi.fn().mockResolvedValue(shikimoriOnly()),
      extra: { ...shikimoriExtras(), shikimoriGetUser, trackerGetRate }
    })
    // An earlier detail page already loaded the accounts.
    const trackers = useTrackersStore()
    await flushPromises()
    expect(trackers.accountsLoaded).toBe(true)
    expect(trackers.primary).toBe('shikimori')

    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(wrapper.findAll('.ep-row')).toHaveLength(3)
    expect(trackerGetRate).not.toHaveBeenCalled()
    expect(continueButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.find('.side-panel .shiki-loading').text()).toBe('Loading…')
    expect(wrapper.find('#shiki-ep').exists()).toBe(false)

    resolveUser({ id: 1, nickname: 'me', avatar: '' } as ShikiUser)
    await flushPromises()

    expect(trackerGetRate).toHaveBeenCalledWith('shikimori', MAL_ID)
    expect(continueButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.find('.sk-logo').exists()).toBe(true)
    expect(wrapper.find('.side-panel .shiki-loading').text()).toBe('Loading…')
    expect(wrapper.find('#shiki-ep').exists()).toBe(false)

    resolveRate({
      values: { status: 'watching', episodes: 2, score: 0, rewatches: 0 },
      stale: false
    })
    await flushPromises()

    expect((wrapper.find('#shiki-ep').element as HTMLInputElement).value).toBe('2')
    expect(continueButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(continueButton(wrapper).text()).toBe('Continue · Ep 3')
    wrapper.unmount()
  })
})

describe('AnimeDetailView — the chronology source (#710)', () => {
  const MAL_ID = 5114
  const ENTRY: ShikiRelatedEntry = {
    relation: 'sequel',
    shikiAnime: {
      id: 6000,
      name: 'Season 2',
      image_url: 'https://cdn.myanimelist.net/s2.jpg',
      url: 'https://myanimelist.net/anime/6000',
      year: 2021,
      kind: 'tv',
      date: 1609459200
    },
    smotretAnime: null,
    isCurrent: false,
    watchStatus: null
  }

  function mountWith(accounts: TrackerAccountsState, related: ReturnType<typeof vi.fn>) {
    const api = installApi({
      getAnime: vi.fn().mockResolvedValue({
        source: 'api',
        data: detail({ myAnimeListId: MAL_ID } as Partial<AnimeDetail>)
      }),
      accounts,
      extra: { trackerGetRelated: related }
    })
    return { api, wrapper: mount(AnimeDetailView, { props: { animeId: 1 } }) }
  }

  const panel = (w: ReturnType<typeof mount>) =>
    w.findAll('.side-panel').find((p) => p.find('.chrono-icon').exists())

  it('a MAL source renders the collapsed panel before any fetch; expanding it loads the entries', async () => {
    const related = vi.fn().mockResolvedValue([ENTRY])
    const { wrapper } = mountWith(trackerAccounts({ mal: 'active' }), related)
    await flushPromises()

    const before = panel(wrapper)
    expect(before?.exists()).toBe(true)
    expect(related).not.toHaveBeenCalled()
    expect(before!.find('.panel-summary').exists()).toBe(false)
    expect(before!.find('.chrono-list').exists()).toBe(false)

    await before!.find('.panel-toggle').trigger('click')
    await flushPromises()

    expect(related).toHaveBeenCalledTimes(1)
    expect(related).toHaveBeenCalledWith(MAL_ID)
    expect(
      panel(wrapper)!
        .findAll('.chrono-row')
        .map((r) => r.find('.chrono-title').text())
    ).toEqual(['Season 2'])
    wrapper.unmount()
  })

  it('a MAL walk that fails on expand hides the panel, as a failed read does', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const related = vi.fn().mockRejectedValue(new Error('MAL down'))
    const { wrapper } = mountWith(trackerAccounts({ mal: 'active' }), related)
    await flushPromises()
    await panel(wrapper)!.find('.panel-toggle').trigger('click')
    await flushPromises()
    expect(related).toHaveBeenCalledTimes(1)
    expect(panel(wrapper)).toBeUndefined()
    wrapper.unmount()
  })

  it('a Shikimori or AniList source (or none) fetches on open, as today', async () => {
    for (const accounts of [
      trackerAccounts({ shikimori: 'active' }),
      trackerAccounts({ anilist: 'active' }),
      trackerAccounts({})
    ]) {
      setActivePinia(createPinia())
      const related = vi.fn().mockResolvedValue([ENTRY])
      const { wrapper } = mountWith(accounts, related)
      await flushPromises()
      expect(related).toHaveBeenCalledWith(MAL_ID)
      expect(panel(wrapper)!.find('.panel-summary').text()).toBe('1 entry')
      wrapper.unmount()
    }
  })
})

// #781: the page renders what loaded; a failed source fails on its own, inline.
describe('AnimeDetailView — a failed source renders the rest (#781)', () => {
  it('translations fail with nothing cached: no stuck spinner, an inline error with Retry, and the file scan still runs', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const api = installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() }),
      // The background refresh never lands, so only the cache path's fetch runs.
      getAnime: vi.fn(() => new Promise(() => {}))
    })
    api.getEpisodesBatchCached.mockResolvedValue({ data: [], source: 'cache' })
    api.getEpisodesBatch.mockRejectedValueOnce(new Error('smotret down'))
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('.body').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Loading episodes...')
    const err = wrapper.find('[data-testid="episodes-load-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain("Couldn't load translations.")
    // The rows stay, so files already on disk still play.
    expect(wrapper.findAll('.ep-row')).toHaveLength(1)
    // The file scan is not skipped by the failed fetch (#196: exactly one).
    expect(api.fileCheckEpisodes).toHaveBeenCalledTimes(1)
    expect(api.getEpisodesBatch).toHaveBeenCalledTimes(1)

    await err.find('button').trigger('click')
    await flushPromises()
    expect(api.getEpisodesBatch).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="episodes-load-error"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Loading episodes...')
    wrapper.unmount()
  })

  it('a failed EpisodeList Retry shows the error again and raises no unhandled rejection', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const api = installApi({
        getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() }),
        getAnime: vi.fn(() => new Promise(() => {}))
      })
      api.getEpisodesBatchCached.mockResolvedValue({ data: [], source: 'cache' })
      api.getEpisodesBatch.mockRejectedValue(new Error('smotret down'))
      const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
      await flushPromises()

      await wrapper.find('[data-testid="episodes-load-error"] button').trigger('click')
      await flushPromises()
      await new Promise((r) => setTimeout(r, 0))
      expect(api.getEpisodesBatch).toHaveBeenCalledTimes(2)
      expect(wrapper.find('[data-testid="episodes-load-error"]').exists()).toBe(true)
      expect(unhandled).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalled()
      wrapper.unmount()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})

describe('AnimeDetailView — the fallback page when get-anime fails (#781)', () => {
  const card = (): AnimeSearchResult =>
    ({
      id: 1,
      title: 'Card Title',
      titles: { romaji: 'Kaado' },
      posterUrlSmall: 'card-poster.jpg',
      numberOfEpisodes: 1,
      type: 'movie',
      typeTitle: 'Movie',
      year: 0,
      season: ''
    }) as unknown as AnimeSearchResult

  const queuedGroup = (): EpisodeGroup =>
    ({
      translationId: 700,
      animeName: 'Tesuto',
      animeId: 1,
      episodeInt: '1',
      episodeLabel: 'Episode 1',
      quality: 720,
      translationType: 'subRu',
      author: 'A',
      video: null,
      subtitle: null,
      mergeStatus: 'pending',
      hasMergeEntry: false
    }) as EpisodeGroup

  it('cold open, get-anime rejects, no cache, online: the snapshot hero, Back, the error and Retry; Retry paints the page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let resolveRetry: (v: unknown) => void = () => {}
    const getAnime = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'get-anime': TypeError: json.data.episodes is not iterable"
        )
      )
      .mockImplementationOnce(() => new Promise((r) => (resolveRetry = r)))
    const recentlyViewedRecord = vi.fn().mockResolvedValue([])
    installApi({ getAnime, extra: { recentlyViewedRecord } })
    const library = useLibraryStore()
    library.navigate('search')
    library.openAnime(1, undefined, card())
    // A paused download for the title is already queued when the page opens.
    useDownloadsStore().groups = [queuedGroup()]

    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    const page = wrapper.find('[data-testid="detail-load-error"]')
    expect(page.exists()).toBe(true)
    expect(page.find('[data-testid="detail-fallback-title"]').text()).toBe('Kaado')
    expect(page.find('.detail-poster img').attributes('src')).toBe('card-poster.jpg')
    expect(page.find('.back-btn').exists()).toBe(true)
    expect(page.text()).toContain("Couldn't load this title from smotret-anime.")
    expect(page.text()).toContain('TypeError: json.data.episodes is not iterable')
    expect(page.text()).not.toContain('Error invoking remote method')
    const retry = page.find('[data-testid="detail-load-retry"]')
    expect(retry.text()).toBe('Retry')
    expect(wrapper.find('.body:not(.load-fallback)').exists()).toBe(false)
    // Nothing painted, so nothing is recorded as viewed.
    expect(recentlyViewedRecord).not.toHaveBeenCalled()

    await retry.trigger('click')
    await flushPromises()
    // In flight: still the fallback, with Back, and "Retrying…" disabled.
    expect(getAnime).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).not.toContain('Loading…')
    expect(wrapper.find('[data-testid="detail-load-error"] .back-btn').exists()).toBe(true)
    const inFlight = wrapper.find('[data-testid="detail-load-retry"]')
    expect(inFlight.text()).toBe('Retrying…')
    expect(inFlight.attributes('disabled')).toBeDefined()
    // A second click while in flight loads nothing more.
    await inFlight.trigger('click')
    expect(getAnime).toHaveBeenCalledTimes(2)

    resolveRetry({ source: 'api', data: detail() })
    await flushPromises()
    expect(wrapper.find('[data-testid="detail-load-error"]').exists()).toBe(false)
    expect(wrapper.find('.body').exists()).toBe(true)
    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(wrapper.findAll('.ep-row')).toHaveLength(1)
    // The queued group shows without waiting for the queue to change.
    expect(wrapper.find('.btn-outline.danger').text()).toBe('Cancel all')
    expect(recentlyViewedRecord).toHaveBeenCalledTimes(1)
    // First paint clears the snapshot.
    expect(library.openedSnapshot(1)).toBeUndefined()
    wrapper.unmount()
  })

  it('a cache paint is a first paint too: it clears the opened snapshot', async () => {
    installApi({
      getAnimeCache: vi.fn().mockResolvedValue({ data: detail(), cachedAt: Date.now() }),
      getAnime: vi.fn(() => new Promise(() => {}))
    })
    const library = useLibraryStore()
    library.navigate('library')
    library.openAnime(1, undefined, card())
    library.openAnime(2, undefined, { ...card(), id: 2 })
    library.goBack()
    expect(library.openedSnapshot(1)).toEqual(card())
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(library.openedSnapshot(1)).toBeUndefined()
    wrapper.unmount()
  })

  it('a Retry that fails again keeps the fallback page with the new error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const getAnime = vi
      .fn()
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValueOnce(
        new Error("Error invoking remote method 'get-anime': Error: API error: 404 Not Found")
      )
    installApi({ getAnime })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.find('[data-testid="detail-load-error"]').text()).toContain('first')
    // No snapshot and no Recently viewed entry: the id.
    expect(wrapper.find('[data-testid="detail-fallback-title"]').text()).toBe('Title #1')
    expect(wrapper.find('[data-testid="detail-load-error"] .detail-poster').exists()).toBe(false)

    await wrapper.find('[data-testid="detail-load-retry"]').trigger('click')
    await flushPromises()
    expect(getAnime).toHaveBeenCalledTimes(2)
    const page = wrapper.find('[data-testid="detail-load-error"]')
    // Electron's wrapper and a bare "Error: " are dropped; the message stays.
    expect(page.find('.load-error-text').text()).toBe('API error: 404 Not Found')
    expect(page.find('[data-testid="detail-load-retry"]').text()).toBe('Retry')
    expect(page.find('[data-testid="detail-load-retry"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('with no snapshot, the hero comes from Recently viewed, which Home loads at startup without being visited', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const entry: RecentlyViewedEntry = {
      animeId: 1,
      malId: null,
      anime: { ...card(), titles: { romaji: 'Rireki' } } as AnimeSearchResult,
      viewedAt: 1
    }
    installApi({
      getAnime: vi.fn().mockRejectedValue(new Error('smotret down')),
      extra: {
        recentlyViewedList: vi.fn().mockResolvedValue([entry]),
        homeGetContinueWatching: vi.fn().mockResolvedValue([]),
        libraryGet: vi.fn().mockResolvedValue([])
      }
    })
    // App.vue mounts Home at startup and keeps it (`v-show`), so its
    // Recently viewed load has run before any title opens. A lazy mount of Home
    // would leave the list empty here.
    const appSource = readFileSync(resolve(__dirname, '../../../src/renderer/src/App.vue'), 'utf8')
    expect(appSource).toMatch(/<HomeView v-show="/)
    const library = useLibraryStore()
    library.navigate('calendar')
    const home = mount(HomeView)
    await flushPromises()
    expect(library.currentView).toBe('calendar')
    // A Calendar open passes no card.
    library.openAnime(1)

    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(library.openedSnapshot(1)).toBeUndefined()
    expect(wrapper.find('[data-testid="detail-fallback-title"]').text()).toBe('Rireki')
    expect(
      wrapper.find('[data-testid="detail-load-error"] .detail-poster img').attributes('src')
    ).toBe('card-poster.jpg')
    wrapper.unmount()
    home.unmount()
  })

  it('a failed settings read still paints the page, not "Loading…" forever', async () => {
    // The two reads the mount awaits before anything else.
    const getSetting = vi.fn(async (key: string) => {
      if (key === 'playerMode' || key === 'translationType') throw new Error('store read failed')
      return false
    })
    installApi({ extra: { getSetting } })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('Loading…')
    expect(wrapper.find('.body').exists()).toBe(true)
    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(getSetting).toHaveBeenCalledWith('playerMode')
    expect(getSetting).toHaveBeenCalledWith('translationType')
    // The defaults: Subtitles (RU) selected.
    expect((wrapper.find('.ep-toolbar select').element as HTMLSelectElement).value).toBe('subRu')
    wrapper.unmount()
  })

  it('offline, no cache: the offline notice keeps its wording and gains the hero and Back', async () => {
    const offline = offlineApi('offline-manual')
    installApi({
      getAnimeCache: vi.fn().mockResolvedValue(null),
      getAnime: vi.fn().mockRejectedValue(new Error('Offline: network access is turned off')),
      offline
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const library = useLibraryStore()
    library.navigate('library')
    library.openAnime(1, undefined, card())
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    const page = wrapper.find('[data-testid="detail-offline"]')
    expect(page.exists()).toBe(true)
    expect(page.find('[data-testid="offline-notice"] p').text()).toBe(
      'This title needs an internet connection'
    )
    expect(page.find('[data-testid="detail-fallback-title"]').text()).toBe('Kaado')
    expect(page.find('[data-testid="detail-load-retry"]').exists()).toBe(false)
    await page.find('.back-btn').trigger('click')
    expect(library.activeAnimeId).toBe(null)
    // Back (#805) leaves the title, which clears its snapshot.
    expect(library.openedSnapshot(1)).toBeUndefined()
    wrapper.unmount()
  })
})

describe('AnimeDetailView — a title with no episodes yet (#781)', () => {
  it('renders the hero and a "No episodes yet" note; Download all is disabled with that tooltip', async () => {
    const api = installApi({
      getAnime: vi.fn().mockResolvedValue({ source: 'api', data: detail({ episodes: [] }) })
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('h1').text()).toBe('Tesuto')
    const note = wrapper.find('[data-testid="detail-no-episodes"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('No episodes yet')
    expect(note.text()).toContain(
      'smotret-anime lists this title but no episodes for it yet. Announced titles get their episodes here once they air.'
    )
    expect(wrapper.text()).not.toContain('Loading episodes...')
    const all = wrapper.find('[data-testid="download-all"]')
    expect(all.exists()).toBe(true)
    expect(all.attributes('disabled')).toBeDefined()
    expect(all.attributes('title')).toBe('No episodes yet')
    // Nothing to pick a translation for, and nothing to detect skips on.
    expect(wrapper.find('.ep-toolbar select').exists()).toBe(false)
    expect(wrapper.find('.skip-panel').exists()).toBe(false)
    expect(api.getEpisodesBatch).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('offline, the offline reason still wins the Download all tooltip', async () => {
    installApi({
      getAnimeCache: vi
        .fn()
        .mockResolvedValue({ data: detail({ episodes: [] }), cachedAt: Date.now() }),
      getAnime: vi.fn().mockRejectedValue(new Error('Offline: network access is turned off')),
      offline: offlineApi('offline-manual')
    })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.find('[data-testid="detail-no-episodes"]').exists()).toBe(true)
    const title = wrapper.find('[data-testid="download-all"]').attributes('title')
    expect(title).toBeTruthy()
    expect(title).not.toBe('No episodes yet')
    wrapper.unmount()
  })

  it('a title with episodes shows no note and keeps the selectors', async () => {
    installApi()
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    expect(wrapper.find('[data-testid="detail-no-episodes"]').exists()).toBe(false)
    expect(wrapper.findAll('.ep-toolbar select')).toHaveLength(2)
    expect(wrapper.find('[data-testid="download-all"]').attributes('title')).toBeUndefined()
    wrapper.unmount()
  })
})

// #781 review: the cold path settled its two loads with `Promise.all`, so a
// translations failure skipped the downloaded-translation default, and the
// list's Retry never re-ran it.
describe('AnimeDetailView — the downloaded-translation default after a failed cold load (#781)', () => {
  const voiceEpisode = (): EpisodeDetail =>
    ({
      id: 10,
      episodeFull: 'Episode 1',
      episodeInt: '1',
      episodeType: 'tv',
      translations: [
        { id: 801, type: 'subRu', authorsSummary: 'S', height: 720, isActive: 1 },
        { id: 802, type: 'voiceRu', authorsSummary: 'A', height: 720, isActive: 1 },
        { id: 803, type: 'voiceRu', authorsSummary: 'B', height: 720, isActive: 1 }
      ]
    }) as unknown as EpisodeDetail

  it('a cold open whose translations reject, then the list Retry, lands on the downloaded voiceRu translation and author', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const api = installApi({
      extra: {
        downloadedEpisodesGet: vi.fn().mockResolvedValue({
          '1': [{ translationType: 'voiceRu', author: 'B', quality: 720, translationId: 803 }]
        })
      }
    })
    api.getEpisodesBatchCached.mockResolvedValue({ data: [], source: 'cache' })
    api.getEpisodesBatch
      .mockReset()
      .mockRejectedValueOnce(new Error('smotret down'))
      .mockResolvedValue({ data: [voiceEpisode()] })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()

    expect(wrapper.find('h1').text()).toBe('Tesuto')
    expect(wrapper.find('[data-testid="episodes-load-error"]').exists()).toBe(true)
    // The file scan settled: its type is the default already.
    const [typeSel, authorSel] = wrapper.findAll('.ep-toolbar select')
    expect((typeSel.element as HTMLSelectElement).value).toBe('voiceRu')

    await wrapper.find('[data-testid="episodes-load-error"] button').trigger('click')
    await flushPromises()
    expect(api.getEpisodesBatch).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="episodes-load-error"]').exists()).toBe(false)
    expect((typeSel.element as HTMLSelectElement).value).toBe('voiceRu')
    // The downloaded author, not the first one listed.
    expect((authorSel.element as HTMLSelectElement).value).toBe('B')
    wrapper.unmount()
  })

  // #781 review: a type picked while the error shows survives the Retry.
  it('a translation type picked before the Retry is kept, not reset to the downloaded one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const api = installApi({
      extra: {
        downloadedEpisodesGet: vi.fn().mockResolvedValue({
          '1': [{ translationType: 'voiceRu', author: 'B', quality: 720, translationId: 803 }]
        })
      }
    })
    api.getEpisodesBatchCached.mockResolvedValue({ data: [], source: 'cache' })
    api.getEpisodesBatch
      .mockReset()
      .mockRejectedValueOnce(new Error('smotret down'))
      .mockResolvedValue({ data: [voiceEpisode()] })
    const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
    await flushPromises()
    const typeSel = wrapper.findAll('.ep-toolbar select')[0]
    expect((typeSel.element as HTMLSelectElement).value).toBe('voiceRu')

    await typeSel.setValue('subRu')
    await wrapper.find('[data-testid="episodes-load-error"] button').trigger('click')
    await flushPromises()
    expect(api.getEpisodesBatch).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="episodes-load-error"]').exists()).toBe(false)
    expect((typeSel.element as HTMLSelectElement).value).toBe('subRu')
    wrapper.unmount()
  })
})
