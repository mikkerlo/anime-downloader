// @vitest-environment happy-dom
//
// The title language on every screen (#859): each renders the chosen name,
// follows a changed setting without a remount or a new read, and a payload
// cached before it had `names` still shows its one string.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick, ref, type Component } from 'vue'
import AnimeCard from '../../../src/renderer/src/components/shared/AnimeCard.vue'
import CleanupModal from '../../../src/renderer/src/components/shared/CleanupModal.vue'
import GeneralTab from '../../../src/renderer/src/components/settings/GeneralTab.vue'
import ExportTree from '../../../src/renderer/src/components/shared-library/ExportTree.vue'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import CalendarView from '../../../src/renderer/src/components/views/CalendarView.vue'
import DownloadsView from '../../../src/renderer/src/components/views/DownloadsView.vue'
import FriendsView from '../../../src/renderer/src/components/views/FriendsActivityView.vue'
import HomeView from '../../../src/renderer/src/components/views/HomeView.vue'
import RecommendationsView from '../../../src/renderer/src/components/views/RecommendationsView.vue'
import {
  loadTitleLanguage,
  setTitleLanguage,
  titleLanguage,
  useStoredNames
} from '../../../src/renderer/src/composables/use-title-language'
import { useTitlePeek } from '../../../src/renderer/src/composables/use-title-peek'
import { offlineApi } from '../../helpers/offline-api'
import { accountsState, trackersApi } from '../../helpers/trackers-api'

enableAutoUnmount(afterEach)

const RU = 'Провожающая в последний путь Фрирен'
const ROMAJI = 'Sousou no Frieren'
const EN = "Frieren: Beyond Journey's End"
const JA = '葬送のフリーレン'
const NAMES = { ru: RU, romaji: ROMAJI, en: EN }
const OLD = 'Cached before names'

const anime = (titles: AnimeSearchResult['titles'], title = OLD): AnimeSearchResult => ({
  id: 1,
  title,
  titles,
  posterUrlSmall: 'p.jpg',
  numberOfEpisodes: 28,
  type: 'tv',
  typeTitle: 'TV',
  year: 2023,
  season: 'fall'
})

function install(over: Record<string, unknown>): void {
  const target = {
    ...offlineApi().api,
    ...trackersApi({ accounts: accountsState(['shikimori']) }).api,
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    libraryHas: vi.fn(async () => false),
    libraryGetPriority: vi.fn(async () => []),
    getCachedPosterIds: vi.fn(async () => []),
    autoDlListSubscriptions: vi.fn(async () => []),
    libraryGetNames: vi.fn(async (ids: number[]) =>
      Object.fromEntries(ids.map((id) => [id, NAMES]))
    ),
    ...over
  }
  const anything = (name: string): (() => unknown) =>
    /^on[A-Z]/.test(name) ? () => () => {} : async () => undefined
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => (p in t ? Reflect.get(t, p, r) : anything(String(p)))
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  setTitleLanguage(undefined)
  // The calendar shows this week from now on: a fixed Wednesday morning.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 2, 18, 9) })
})
afterEach(() => {
  setTitleLanguage(undefined)
  vi.useRealTimers()
})

interface Screen {
  what: string
  view: Component
  at: string
  api: (names?: TitleNames) => Record<string, unknown>
  props?: (names?: TitleNames) => Record<string, unknown>
}

const withNames = (names?: TitleNames): { names?: TitleNames } => (names ? { names } : {})

const SCREENS: Screen[] = [
  {
    what: 'a card (Search, Library)',
    view: AnimeCard,
    at: '.acard-title',
    api: () => ({}),
    props: (names) => ({ anime: anime(names ?? {}), starred: false })
  },
  {
    what: 'Home',
    view: HomeView,
    at: '.cw-title',
    api: (names) => ({
      homeGetContinueWatching: async () => [
        {
          kind: 'resume',
          animeId: 1,
          animeName: OLD,
          ...withNames(names),
          posterUrl: 'p.jpg',
          episodeInt: '1',
          episodeLabel: 'Episode 1',
          position: 1,
          duration: 10,
          updatedAt: 1
        }
      ]
    })
  },
  {
    what: 'Calendar',
    view: CalendarView,
    at: '.ce-title',
    api: (names) => {
      const result = {
        trackerId: 'shikimori',
        data: [
          {
            malId: 1,
            animeId: 1,
            name: OLD,
            ...withNames(names),
            posterUrl: 'p.jpg',
            kind: 'tv',
            episodeInt: '3',
            nextEpisodeAt: new Date(2026, 2, 18, 20).toISOString(),
            userStatus: 'watching'
          }
        ],
        fetchedAt: Date.now(),
        stale: false
      }
      return {
        getSetting: async (key: string) => (key === 'calendarView' ? 'week' : null),
        trackerGetCalendar: async () => result
      }
    }
  },
  {
    what: 'For You',
    view: RecommendationsView,
    at: '.acard-title',
    api: (names) => ({
      trackerGetRecommendations: async () => ({
        trackerId: 'shikimori',
        entries: [
          {
            malId: 1,
            animeId: 1,
            title: OLD,
            ...withNames(names),
            posterUrl: 'p.jpg',
            kind: 'tv',
            communityScore: 8,
            reason: 'Because you liked «Seed»'
          }
        ]
      })
    })
  },
  {
    what: 'the cleanup prompt',
    view: CleanupModal,
    at: '.cleanup-title',
    api: () => ({
      cleanupGetSize: async () => ({ bytes: 1, files: 1 }),
      cleanupGetActiveDownloads: async () => ({ active: 0 })
    }),
    props: (names) => ({ animeId: 1, animeName: OLD, ...withNames(names) })
  }
]

const LANGUAGES = [
  ['russian', RU],
  ['english', EN],
  ['romaji', ROMAJI]
] as const

async function open(s: Screen, names?: TitleNames): Promise<VueWrapper> {
  install(s.api(names))
  const w = mount(s.view as never, { props: s.props?.(names) as never }) as VueWrapper
  await flushPromises()
  return w
}

describe.each(SCREENS)('$what', (s) => {
  it('shows the chosen name, and a changed setting at once', async () => {
    const w = await open(s, NAMES)
    for (const [language, name] of LANGUAGES) {
      setTitleLanguage(language)
      await nextTick()
      expect(w.find(s.at).text()).toContain(name)
    }
  })

  it('without `names` shows the string it was cached with', async () => {
    const w = await open(s)
    for (const [language] of LANGUAGES) {
      setTitleLanguage(language)
      await nextTick()
      expect(w.find(s.at).text()).toContain(OLD)
    }
  })
})

/** Shift over the first card of a mounted screen, as App listens for it. */
async function peek(w: VueWrapper): Promise<void> {
  mount(defineComponent(() => (useTitlePeek({ suppressWhen: ref(null) }), () => null)))
  const card = w.find('[data-peek]').element
  document.elementFromPoint = () => card
  // The screen isn't attached to the page, so nothing bubbles from it to window.
  window.dispatchEvent(new PointerEvent('pointermove'))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }))
  await nextTick()
}

describe.each(SCREENS.filter((s) => s.view !== CleanupModal))('Shift on $what', (s) => {
  it('shows the next name', async () => {
    const w = await open(s, NAMES)
    expect(w.find(s.at).text()).toBe(ROMAJI)
    await peek(w)
    expect(w.find(s.at).text()).toBe(EN)
  })
})

describe('Friends', () => {
  const card = (names?: TitleNames): TrackerFriendCard => ({
    source: 'shikimori',
    id: 1,
    nickname: 'alice',
    avatar: '',
    presence: true,
    lastOnlineAt: new Date().toISOString(),
    online: true,
    titles: 1,
    mean: 8,
    mutual: 1,
    watching: {
      malId: 1,
      animeId: 1,
      title: OLD,
      ...withNames(names),
      image: 'p.jpg',
      episode: 1,
      total: 2,
      status: 'watching'
    }
  })

  it.each([
    ['with names', NAMES, EN],
    ['cached before names', undefined, OLD]
  ])('%s', async (_what, names, shown) => {
    install({
      shikimoriGetUser: async () => ({ id: 1, nickname: 'me', avatar: '' }),
      trackerGetFriends: async () => ({
        cards: [card(names)],
        sources: { shikimori: { status: 'ok' } }
      }),
      trackerGetFriendsActivity: async () => ({
        data: [],
        fetchedAt: 1,
        stale: false,
        sources: {}
      })
    })
    setTitleLanguage('english')
    const w = mount(FriendsView)
    await flushPromises()
    expect(w.find('.fc-w-title').text()).toBe(shown)
    await peek(w)
    expect(w.find('.fc-w-title').text()).toBe(names ? ROMAJI : OLD)
  })
})

describe('For You: the reason’s seed', () => {
  const rec = (over: Partial<RecommendationEntry>): RecommendationEntry => ({
    malId: 1,
    animeId: 1,
    title: 'T',
    posterUrl: 'p.jpg',
    kind: 'tv',
    communityScore: 8,
    reason: `Because you liked «${RU}»`,
    reasonSeed: { title: RU, names: NAMES },
    ...over
  })

  it('follows the setting, in the airing row too; a cached feed keeps its sentence', async () => {
    install({
      trackerGetRecommendations: async () => ({
        trackerId: 'shikimori',
        entries: [
          rec({ airing: true, reason: `Airing now · Because you liked «${RU}»` }),
          rec({ malId: 2 }),
          rec({ malId: 3, reasonSeed: undefined })
        ]
      })
    })
    setTitleLanguage('english')
    const w = mount(RecommendationsView)
    await flushPromises()
    expect(w.findAll('.rec-reason').map((n) => n.text())).toEqual([
      `Airing now · Because you liked «${EN}»`,
      `Because you liked «${EN}»`,
      `Because you liked «${RU}»`
    ])
  })
})

describe('the title page', () => {
  const page = async (titles: AnimeSearchResult['titles'], title: string): Promise<string[]> => {
    install({
      getAnimeCache: async () => null,
      getAnime: async () => ({
        source: 'api',
        data: { ...anime(titles, title), posterUrl: 'p.jpg', episodes: [], descriptions: [] }
      }),
      fileCheckEpisodes: async () => ({}),
      downloadedEpisodesGet: async () => ({}),
      downloadedAnimeGetIds: async () => [],
      watchProgressGetAll: async () => ({}),
      trackerGetRelated: async () => [],
      trackerGetFriendsRates: async () => []
    })
    const w = mount(AnimeDetailView, {
      props: { animeId: 1 },
      global: { stubs: { CleanupModal: true } }
    })
    await flushPromises()
    return [
      w.find('h1').text(),
      ...w.findAll('[data-testid="detail-other-name"]').map((n) => n.text())
    ]
  }

  it.each([
    ['four names', { ...NAMES, ja: JA }, [EN, ROMAJI, RU, JA]],
    ['two', { ru: RU, romaji: ROMAJI }, [ROMAJI, RU]],
    ['the same name twice', { en: 'Bleach', romaji: 'Bleach', ru: 'Блич' }, ['Bleach', 'Блич']],
    ['none: the combined title', {}, [`${RU} / ${ROMAJI}`]]
  ])('lists every different name: %s', async (_what, titles, shown) => {
    setTitleLanguage('english')
    expect(await page(titles, `${RU} / ${ROMAJI}`)).toEqual(shown)
  })
})

// These hold a title's id and its folder; the names come from main.
describe('screens that know the folder only', () => {
  it('Downloads', async () => {
    install({
      downloadGetQueue: async () => [
        {
          translationId: 1,
          animeName: ROMAJI,
          animeId: 1,
          episodeInt: '1',
          episodeLabel: 'Episode 1',
          quality: 720,
          translationType: 'sub',
          author: 'A',
          video: null,
          subtitle: null,
          mergeStatus: 'pending',
          hasMergeEntry: false
        }
      ],
      exportListJobs: async () => []
    })
    setTitleLanguage('russian')
    const w = mount(DownloadsView)
    await flushPromises()
    expect(w.find('.dl-title').text()).toBe(RU)
    await peek(w)
    expect(w.find('.dl-title').text()).toBe(ROMAJI)
  })

  it('the export tree', async () => {
    install({})
    setTitleLanguage('russian')
    const w = mount(ExportTree, {
      props: { titles: [{ animeId: 1, name: ROMAJI, translations: [] }], selected: new Set() }
    } as never)
    await flushPromises()
    expect(w.find('.name').text()).toBe(RU)
    await peek(w)
    expect(w.find('.name').text()).toBe(ROMAJI)
  })

  it('reads each id once, keeps the folder until then, and retries a failed read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('no'))
      .mockImplementation(async (ids: number[]) => Object.fromEntries(ids.map((i) => [i, NAMES])))
    install({ libraryGetNames: read })
    const ids = ref([1])
    const w = mount(
      defineComponent(() => {
        const { nameOf } = useStoredNames(() => ids.value)
        return () => h('p', ids.value.map((id) => nameOf(id, `Folder ${id}`)).join('|'))
      })
    )
    expect(w.text()).toBe('Folder 1')
    await flushPromises()
    expect(w.text()).toBe('Folder 1')
    ids.value = [1, 2]
    await flushPromises()
    expect(w.text()).toBe(`${ROMAJI}|${ROMAJI}`)
    ids.value = [2, 1, 2, 0]
    await flushPromises()
    expect(read.mock.calls).toEqual([[[1]], [[1, 2]]])
    // Without a record: the folder, and asked for again with the next change.
    read.mockResolvedValueOnce({ 3: {} })
    ids.value = [3]
    await flushPromises()
    expect(w.text()).toBe('Folder 3')
    ids.value = [3, 1]
    await flushPromises()
    expect(w.text()).toBe(`${ROMAJI}|${ROMAJI}`)
    warn.mockRestore()
  })
})

describe('the setting', () => {
  it('is loaded at startup; a value it doesn’t know, or a failed read, is Romaji', async () => {
    install({ getSetting: async () => 'english' })
    await loadTitleLanguage()
    expect(titleLanguage.value).toBe('english')
    install({ getSetting: async () => 'klingon' })
    await loadTitleLanguage()
    expect(titleLanguage.value).toBe('romaji')
  })

  it('Settings > General shows, applies and saves it', async () => {
    const setSetting = vi.fn(async () => undefined)
    install({
      getSetting: async (key: string) => (key === 'titleLanguage' ? 'russian' : null),
      setSetting,
      autoDlGetEnabled: async () => true,
      autoDlGetStatus: async () => ({ lastResult: null, locked: false, enabled: true })
    })
    const w = mount(GeneralTab)
    await flushPromises()
    const select = w.find<HTMLSelectElement>('#title-language')
    expect(select.element.value).toBe('russian')
    expect(setSetting).not.toHaveBeenCalledWith('titleLanguage', expect.anything())
    await select.setValue('english')
    expect(titleLanguage.value).toBe('english')
    await flushPromises()
    expect(setSetting).toHaveBeenCalledWith('titleLanguage', 'english')
  })
})
