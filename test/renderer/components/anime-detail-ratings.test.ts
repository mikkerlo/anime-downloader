// @vitest-environment happy-dom
// The detail hero's ratings row (#772): each source's community score, in the
// fixed order Shikimori, AniList, MAL, World Art. Mounted the way
// `anime-detail-load.test.ts` mounts the view.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import { offlineApi } from '../../helpers/offline-api'
import { trackerAccounts } from '../../helpers/tracker-accounts'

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

const MAL_ID = 9253

function detail(overrides: Partial<AnimeDetail> = {}): AnimeDetail {
  return {
    id: 1,
    title: 'Steins;Gate',
    titles: { romaji: 'Steins;Gate' },
    posterUrlSmall: 'poster.jpg',
    posterUrl: 'poster.jpg',
    numberOfEpisodes: 24,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2011,
    season: 'spring',
    myAnimeListId: MAL_ID,
    myAnimeListScore: 9.07,
    worldArtScore: 9.1723,
    descriptions: [],
    genres: [],
    episodes: [],
    ...overrides
  } as unknown as AnimeDetail
}

const trackerDetails = (communityScore: number | null): TrackerDetails => ({
  description: null,
  genres: [],
  status: 'released',
  episodes: 24,
  episodesAired: 24,
  kind: 'tv',
  communityScore
})

let detailsListeners: ((e: TrackerDetailsUpdatedEvent) => void)[] = []
let accountsListeners: ((e: TrackerAccountsState) => void)[] = []
let shikiDetailsListeners: ((e: { malId: number; details: unknown }) => void)[] = []

function installApi(opts: {
  accounts: TrackerAccountsState
  anime?: AnimeDetail
  shikiScore?: string | null
  trackerGetDetails?: ReturnType<typeof vi.fn>
}): Record<string, ReturnType<typeof vi.fn>> {
  detailsListeners = []
  accountsListeners = []
  shikiDetailsListeners = []
  const shikiConnected = opts.accounts.accounts.some(
    (a) => a.trackerId === 'shikimori' && a.user !== null
  )
  const base: Record<string, ReturnType<typeof vi.fn>> = {
    trackerListAccounts: vi.fn().mockResolvedValue(opts.accounts),
    onTrackerAccountsChanged: vi.fn((cb: (e: TrackerAccountsState) => void) => {
      accountsListeners.push(cb)
      return () => {}
    }),
    onTrackerDetailsUpdated: vi.fn((cb: (e: TrackerDetailsUpdatedEvent) => void) => {
      detailsListeners.push(cb)
      return () => {}
    }),
    onShikimoriAnimeDetailsUpdated: vi.fn(
      (cb: (e: { malId: number; details: unknown }) => void) => {
        shikiDetailsListeners.push(cb)
        return () => {}
      }
    ),
    trackerGetDetails: opts.trackerGetDetails ?? vi.fn().mockResolvedValue(null),
    shikimoriGetUser: vi
      .fn()
      .mockResolvedValue(shikiConnected ? { id: 1, nickname: 'n', avatar: '' } : null),
    shikimoriGetAnimeDetails: vi
      .fn()
      .mockResolvedValue(
        opts.shikiScore === null
          ? null
          : { description: null, genres: [], status: 'released', score: opts.shikiScore ?? '8.79' }
      ),
    trackerGetRelated: vi.fn().mockResolvedValue([]),
    getAnimeCache: vi.fn().mockResolvedValue(null),
    getAnime: vi.fn().mockResolvedValue({ source: 'api', data: opts.anime ?? detail() }),
    getEpisodesBatchCached: vi.fn().mockResolvedValue({ data: [], source: 'cache' }),
    getEpisodesBatch: vi.fn().mockResolvedValue({ data: [] }),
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
    trackerGetRate: vi.fn().mockResolvedValue({ values: null, stale: false }),
    trackerGetSyncStatus: vi.fn().mockResolvedValue({
      state: 'idle',
      queueLength: 0,
      lastSyncAt: 0,
      lastSyncError: null,
      sessionExpired: false,
      needsSetup: false
    }),
    trackerGetOfflineQueueLength: vi.fn().mockResolvedValue(0)
  }
  const target = { ...offlineApi().api, ...base }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => (p in t ? Reflect.get(t, p, r) : () => makeThenable())
  })
  return base
}

const byTracker =
  (scores: Partial<Record<TrackerId, number | null>>) =>
  (_malId: number, id: TrackerId): Promise<TrackerDetails | null> =>
    Promise.resolve(id in scores ? trackerDetails(scores[id] ?? null) : null)

const row = (w: ReturnType<typeof mount>) => w.find('[data-testid="detail-ratings"]')
const facts = (w: ReturnType<typeof mount>): string[] =>
  w
    .findAll('[data-testid="detail-ratings"] .fact')
    .map((f) => `${f.find('.f-label').text()} ${f.find('.f-value').text()}`)
const fact = (w: ReturnType<typeof mount>, source: string) =>
  w.find(`[data-testid="detail-ratings"] [data-source="${source}"]`)

async function open(opts: Parameters<typeof installApi>[0]) {
  const api = installApi(opts)
  const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
  await flushPromises()
  return { api, wrapper }
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('AnimeDetailView — the ratings row (#772)', () => {
  it('Shikimori only: Shikimori, the MAL mirror and World Art, with no tracker:get-details call', async () => {
    const { api, wrapper } = await open({ accounts: trackerAccounts({ shikimori: 'active' }) })
    expect(facts(wrapper).join(' · ')).toBe('Shikimori 8.79 · MAL 9.07 · World Art 9.17')
    expect(fact(wrapper, 'shikimori').attributes('title')).toBe('Shikimori score (of 10)')
    expect(fact(wrapper, 'worldart').attributes('title')).toBe(
      'World Art score (of 10), via smotret-anime'
    )
    expect(api.trackerGetDetails).toHaveBeenCalledTimes(0)
    wrapper.unmount()
  })

  it('an AniList mirror beside a Shikimori primary shows AniList as a percentage, between Shikimori and MAL', async () => {
    const { api, wrapper } = await open({
      accounts: trackerAccounts({ shikimori: 'active', anilist: 'active' }),
      trackerGetDetails: vi.fn(byTracker({ anilist: 8.2 }))
    })
    expect(api.trackerGetDetails).toHaveBeenCalledWith(MAL_ID, 'anilist')
    expect(facts(wrapper)).toEqual(['Shikimori 8.79', 'AniList 82%', 'MAL 9.07', 'World Art 9.17'])
    expect(fact(wrapper, 'anilist').attributes('title')).toBe('AniList average score (82 of 100)')
    wrapper.unmount()
  })

  it('MAL’s own cache beats the smotret mirror, and its tooltip drops "via smotret-anime"', async () => {
    const withMal = await open({
      accounts: trackerAccounts({ shikimori: 'active', mal: 'active' }),
      trackerGetDetails: vi.fn(byTracker({ mal: 9.1 }))
    })
    expect(fact(withMal.wrapper, 'mal').find('.f-value').text()).toBe('9.10')
    expect(fact(withMal.wrapper, 'mal').attributes('title')).toBe('MyAnimeList score (of 10)')
    withMal.wrapper.unmount()

    setActivePinia(createPinia())
    const without = await open({ accounts: trackerAccounts({ shikimori: 'active' }) })
    expect(fact(without.wrapper, 'mal').find('.f-value').text()).toBe('9.07')
    expect(fact(without.wrapper, 'mal').attributes('title')).toBe(
      'MyAnimeList score (of 10), via smotret-anime'
    )
    without.wrapper.unmount()
  })

  it('omissions: smotret’s -1, Shikimori’s "0.0" and AniList’s null are each left out', async () => {
    const { wrapper } = await open({
      accounts: trackerAccounts({ shikimori: 'active', anilist: 'active' }),
      anime: detail({ worldArtScore: -1 } as Partial<AnimeDetail>),
      shikiScore: '0.0',
      trackerGetDetails: vi.fn(byTracker({ anilist: null }))
    })
    expect(facts(wrapper)).toEqual(['MAL 9.07'])
    wrapper.unmount()
  })

  it('with no source scored there is no row', async () => {
    const { wrapper } = await open({
      accounts: trackerAccounts({ shikimori: 'active', anilist: 'active' }),
      anime: detail({ myAnimeListScore: -1, worldArtScore: -1 } as Partial<AnimeDetail>),
      shikiScore: '0.0',
      trackerGetDetails: vi.fn(byTracker({ anilist: null }))
    })
    expect(wrapper.findAll('[data-testid="detail-ratings"]')).toHaveLength(0)
    wrapper.unmount()
  })

  it('live update: a tracker:details-updated for AniList changes its figure in place', async () => {
    const { wrapper } = await open({
      accounts: trackerAccounts({ shikimori: 'active', anilist: 'active' }),
      trackerGetDetails: vi.fn(byTracker({ anilist: 8.2 }))
    })
    expect(fact(wrapper, 'anilist').find('.f-value').text()).toBe('82%')
    detailsListeners.forEach((l) =>
      l({ trackerId: 'anilist', malId: MAL_ID, details: trackerDetails(7.9) })
    )
    await flushPromises()
    expect(fact(wrapper, 'anilist').find('.f-value').text()).toBe('79%')
    wrapper.unmount()
  })

  it('disconnect while open: an AniList logout removes its figure; the others stay', async () => {
    const { wrapper } = await open({
      accounts: trackerAccounts({ shikimori: 'active', anilist: 'active' }),
      trackerGetDetails: vi.fn(byTracker({ anilist: 8.2 }))
    })
    expect(facts(wrapper)).toContain('AniList 82%')
    accountsListeners.forEach((l) => l(trackerAccounts({ shikimori: 'active' })))
    await flushPromises()
    expect(row(wrapper).exists()).toBe(true)
    expect(facts(wrapper)).toEqual(['Shikimori 8.79', 'MAL 9.07', 'World Art 9.17'])
    wrapper.unmount()
  })

  it('disconnect while open: a read still in flight when AniList logs out never puts it back', async () => {
    let resolve!: (d: TrackerDetails) => void
    const pending = new Promise<TrackerDetails>((res) => (resolve = res))
    const { wrapper } = await open({
      accounts: trackerAccounts({ shikimori: 'active', anilist: 'active' }),
      trackerGetDetails: vi.fn((_m: number, id: TrackerId) =>
        id === 'anilist' ? pending : Promise.resolve(null)
      )
    })
    expect(facts(wrapper)).toEqual(['Shikimori 8.79', 'MAL 9.07', 'World Art 9.17'])
    accountsListeners.forEach((l) => l(trackerAccounts({ shikimori: 'active' })))
    await flushPromises()
    resolve(trackerDetails(8.2))
    await flushPromises()
    expect(facts(wrapper)).toEqual(['Shikimori 8.79', 'MAL 9.07', 'World Art 9.17'])
    wrapper.unmount()
  })
})

// #784: Shikimori's figure for a user without a Shikimori account, and a figure
// that arrives after the open's read answered null.
describe('AnimeDetailView — the ratings row without a Shikimori account (#784)', () => {
  it.each([
    ['AniList connected', trackerAccounts({ anilist: 'active' }), 'AniList 82%'],
    ['no account at all', trackerAccounts({}), null]
  ])('%s: Shikimori’s details are read, and its figure comes first', async (_, accounts, al) => {
    const { api, wrapper } = await open({
      accounts,
      shikiScore: '6.24',
      trackerGetDetails: vi.fn(byTracker({ anilist: 8.2 }))
    })
    expect(api.shikimoriGetAnimeDetails.mock.calls).toEqual([[MAL_ID]])
    expect(facts(wrapper)).toEqual(
      ['Shikimori 6.24', al, 'MAL 9.07', 'World Art 9.17'].filter((f) => f !== null)
    )
    wrapper.unmount()
  })

  it('late arrival: a shikimori:anime-details-updated after a null read adds the figure in place', async () => {
    const { wrapper } = await open({ accounts: trackerAccounts({}), shikiScore: null })
    expect(facts(wrapper)).toEqual(['MAL 9.07', 'World Art 9.17'])
    shikiDetailsListeners.forEach((l) =>
      l({
        malId: MAL_ID,
        details: { description: null, genres: [], status: 'ongoing', score: '6.24' }
      })
    )
    await flushPromises()
    expect(facts(wrapper)).toEqual(['Shikimori 6.24', 'MAL 9.07', 'World Art 9.17'])
    wrapper.unmount()
  })
})
