// @vitest-environment happy-dom
// #805: the detail header's Back follows history and its Forward is enabled
// only with an entry ahead, in all three header forms: the normal page, the
// drive-only (attached) form and the #781 fallback. The mount harness follows
// `anime-detail-recently-viewed.test.ts`.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { offlineApi } from '../../helpers/offline-api'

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

function detail(id: number): AnimeDetail {
  return {
    id,
    title: `Test Anime ${id}`,
    titles: { romaji: `Tesuto ${id}` },
    posterUrlSmall: `poster-${id}.jpg`,
    posterUrl: `poster-${id}-big.jpg`,
    numberOfEpisodes: 1,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2021,
    season: 'spring',
    myAnimeListId: id * 100,
    descriptions: [],
    genres: [],
    episodes: []
  } as unknown as AnimeDetail
}

type Form = 'page' | 'attached' | 'load-error'

function installApi(form: Form): void {
  const attached =
    form === 'attached'
      ? {
          sharedLibraryList: vi.fn().mockResolvedValue([
            {
              libraryId: 'lib-1',
              name: 'Drive',
              available: true,
              titles: [1, 2, ...Array.from({ length: 60 }, (_, i) => 100 + i)].map((animeId) => ({
                animeId
              }))
            }
          ]),
          sharedLibraryGetTitle: vi.fn((_lib: string, id: number) =>
            Promise.resolve({
              libraryId: 'lib-1',
              libraryName: 'Drive',
              animeId: id,
              anime: { id, title: `On the drive ${id}`, posterUrlSmall: '' },
              meta: null,
              hasPoster: false,
              episodes: []
            })
          )
        }
      : { sharedLibraryList: vi.fn().mockResolvedValue([]) }
  const base: Record<string, unknown> = {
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
    getAnimeCache: vi.fn().mockResolvedValue(null),
    getAnime:
      form === 'load-error'
        ? vi.fn().mockRejectedValue(new Error('boom'))
        : vi.fn((id: number) => Promise.resolve({ source: 'api', data: detail(id) })),
    getEpisodesBatchCached: vi.fn().mockResolvedValue({ data: [], source: 'cache' }),
    getEpisodesBatch: vi.fn().mockResolvedValue({ data: [] }),
    fileCheckEpisodes: vi.fn().mockResolvedValue({}),
    downloadedEpisodesGet: vi.fn().mockResolvedValue({}),
    watchProgressGetAll: vi.fn().mockResolvedValue({}),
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
    recentlyViewedRecord: vi.fn().mockResolvedValue([]),
    ...attached
  }
  const target = { ...offlineApi().api, ...base }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => (p in t ? Reflect.get(t, p, r) : () => makeThenable())
  })
}

const FORM_TESTID: Record<Form, string | null> = {
  page: null,
  attached: 'attached-detail',
  'load-error': 'detail-load-error'
}

async function open(id: number, form: Form): Promise<VueWrapper> {
  const wrapper = mount(AnimeDetailView, { props: { animeId: id } })
  await flushPromises()
  const testid = FORM_TESTID[form]
  if (testid) expect(wrapper.find(`[data-testid="${testid}"]`).exists()).toBe(true)
  else expect(wrapper.find('h1').text()).toBe(`Tesuto ${id}`)
  return wrapper
}

const forward = (w: VueWrapper) => w.find<HTMLButtonElement>('[data-testid="detail-forward"]')

beforeEach(() => {
  setActivePinia(createPinia())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe.each(['page', 'attached', 'load-error'] as const)(
  'detail header history (#805): %s',
  (form) => {
    it('Forward is disabled after a fresh open and enabled with an entry ahead', async () => {
      installApi(form)
      const library = useLibraryStore()
      library.navigate('search')
      library.openAnime(1)
      let page = await open(1, form)
      expect(forward(page).exists()).toBe(true)
      expect(forward(page).attributes('aria-label')).toBe('Forward')
      expect(forward(page).element.disabled).toBe(true)

      // B from A's Chronology, then Back to A: B is ahead.
      library.openAnime(2)
      page.unmount()
      page = await open(2, form)
      await page.find('.back-btn').trigger('click')
      expect(library.activeAnimeId).toBe(1)
      page.unmount()
      page = await open(1, form)
      expect(forward(page).element.disabled).toBe(false)
      expect(page.find('.back-btn').attributes('disabled')).toBeUndefined()

      await forward(page).trigger('click')
      expect(library.activeAnimeId).toBe(2)
      page.unmount()
    })

    it('Back with nothing behind it goes to the view root', async () => {
      installApi(form)
      const library = useLibraryStore()
      library.navigate('search')
      for (let i = 0; i < 60; i++) library.openAnime(100 + i)
      while (library.canGoBack) library.goBack()
      const id = library.activeAnimeId!
      const page = await open(id, form)
      await page.find('.back-btn').trigger('click')
      expect(library.currentView).toBe('search')
      expect(library.activeAnimeId).toBe(null)
      page.unmount()
    })
  }
)
