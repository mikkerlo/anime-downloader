// @vitest-environment happy-dom
// Search over the titles this PC has (#571): offline the local results replace
// the remote ones, online they are the "In your library" section above them.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SearchView from '../../../src/renderer/src/components/views/SearchView.vue'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { offlineApi } from '../../helpers/offline-api'
import { trackersApi } from '../../helpers/trackers-api'

function anime(id: number, title = `Anime ${id}`): AnimeSearchResult {
  return {
    id,
    title,
    titles: {},
    posterUrlSmall: `https://example.invalid/${id}.jpg`,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV',
    year: 2020,
    season: 'spring'
  }
}

type SourceArg = Exclude<LocalSource['kind'], 'shared'> | LocalSource

function local(
  id: number,
  sources: SourceArg[],
  extra: Partial<LocalSearchResult> = {}
): LocalSearchResult {
  return {
    ...anime(id),
    localSources: sources.map((s) => (typeof s === 'string' ? { kind: s } : s)),
    genres: [],
    ...extra
  }
}

type Fn = ReturnType<typeof vi.fn>

function stubApi(
  overrides: Record<string, unknown>,
  mode: 'online' | 'offline-manual' = 'online'
): Record<string, Fn> {
  const target = {
    ...offlineApi(mode).api,
    // The trackers store the cards' list-status pill reads (#783).
    ...trackersApi().api,
    searchAdvanced: vi.fn().mockResolvedValue({ data: [] }),
    searchLocal: vi.fn().mockResolvedValue({ results: [], corpusSize: 0 }),
    getCachedPosterIds: vi.fn().mockResolvedValue([]),
    libraryHas: vi.fn().mockResolvedValue(false),
    libraryGetPriority: vi.fn().mockResolvedValue([]),
    libraryToggle: vi.fn().mockResolvedValue(true),
    ...overrides
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, prop, recv) => (prop in t ? Reflect.get(t, prop, recv) : () => () => {})
  })
  return target as unknown as Record<string, Fn>
}

async function submit(wrapper: VueWrapper, q: string): Promise<void> {
  await wrapper.find('input.search-input').setValue(q)
  await wrapper.find('form.search-wrap').trigger('submit')
  await flushPromises()
}

const cardIds = (wrapper: VueWrapper, selector: string): number[] =>
  wrapper
    .findAll(`${selector} img.poster`)
    .map((img) => Number(/(\d+)/.exec(img.attributes('src') ?? '')?.[1]))

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('SearchView — offline local search (#571)', () => {
  it('offline with matches: shows the local results with local posters and badges, and never calls searchAdvanced', async () => {
    const api = stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [local(1, ['starred', 'downloaded']), local(2, ['watching'])],
          corpusSize: 5
        }),
        getCachedPosterIds: vi.fn().mockResolvedValue([1, 2])
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    expect(wrapper.find('[data-testid="offline-notice"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="local-subtitle"]').text()).toContain(
      'Showing titles saved on this PC'
    )

    await submit(wrapper, 'anime')

    expect(api.searchLocal).toHaveBeenCalledWith('anime')
    expect(api.searchAdvanced).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="offline-notice"]').exists()).toBe(false)
    const cards = wrapper.findAll('[data-testid="local-card"]')
    expect(cards).toHaveLength(2)
    expect(cards.map((c) => c.find('img.poster').attributes('src'))).toEqual([
      'anime-poster://1',
      'anime-poster://2'
    ])
    expect(cards[0].findAll('.local-badge').map((b) => b.text())).toEqual(['Starred', 'Downloaded'])
    expect(cards[1].findAll('.local-badge').map((b) => b.text())).toEqual(['Watching'])
    // A starred source fills the star without a libraryHas round trip.
    expect(cards[0].find('.star-btn').classes()).toContain('active')
    expect(cards[1].find('.star-btn').classes()).not.toContain('active')
    // Offline there is no "In your library" header and no 6-card cap.
    expect(wrapper.text()).not.toContain('In your library')
  })

  it('offline with a 1-character query: "Type at least 2 characters", and neither search runs', async () => {
    const api = stubApi({}, 'offline-manual')
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, ' 進 ')

    expect(wrapper.find('[data-testid="local-too-short"]').text()).toBe(
      'Type at least 2 characters'
    )
    expect(api.searchLocal).not.toHaveBeenCalled()
    expect(api.searchAdvanced).not.toHaveBeenCalled()
  })

  it('offline with no matches: the local-empty wording, not the network notice', async () => {
    stubApi(
      { searchLocal: vi.fn().mockResolvedValue({ results: [], corpusSize: 3 }) },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'zzz')

    expect(wrapper.find('[data-testid="local-empty"] p').text()).toBe(
      'Nothing saved on this PC matches'
    )
    expect(wrapper.find('[data-testid="offline-notice"]').exists()).toBe(false)
  })

  it('offline chips re-query main with genre and status', async () => {
    const searchLocal = vi.fn().mockResolvedValue({
      results: [
        local(1, ['starred'], { genres: ['Drama', 'Action'], listStatus: 'watching' }),
        local(2, ['starred'], { genres: ['Action'], listStatus: 'completed' })
      ],
      corpusSize: 2
    })
    stubApi({ searchLocal }, 'offline-manual')
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')

    const genre = wrapper.find('[data-testid="genre-chips"]')
    expect(genre.findAll('.pill-tab').map((t) => t.text())).toEqual([
      'All genres',
      'Action',
      'Drama'
    ])
    const status = wrapper.find('[data-testid="status-chips"]')
    expect(status.findAll('.pill-tab').map((t) => t.text())).toEqual([
      'Any status',
      'Watching',
      'Completed'
    ])

    searchLocal.mockResolvedValueOnce({ results: [local(1, ['starred'])], corpusSize: 2 })
    await genre.findAll('.pill-tab')[2].trigger('click')
    await flushPromises()
    expect(searchLocal).toHaveBeenLastCalledWith('anime', { genre: 'Drama' })
    expect(wrapper.findAll('[data-testid="local-card"]')).toHaveLength(1)

    searchLocal.mockResolvedValueOnce({ results: [], corpusSize: 2 })
    await wrapper.find('[data-testid="status-chips"]').findAll('.pill-tab')[2].trigger('click')
    await flushPromises()
    expect(searchLocal).toHaveBeenLastCalledWith('anime', { genre: 'Drama', status: 'completed' })
    // The chips stay, built from the unfiltered hits.
    expect(wrapper.find('[data-testid="genre-chips"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="local-empty"]').exists()).toBe(true)
  })

  it('starring a local card stores the plain search record', async () => {
    const libraryToggle = vi.fn().mockResolvedValue(true)
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [local(2, ['watching'], { genres: ['Action'], listStatus: 'watching' })],
          corpusSize: 1
        }),
        libraryToggle
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')
    await wrapper.find('[data-testid="local-card"] .star-btn').trigger('click')
    await flushPromises()

    expect(libraryToggle).toHaveBeenCalledWith(anime(2))
  })
})

describe('SearchView — a chip clicked while a new local search is in flight (#612 review)', () => {
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void
    const promise = new Promise<T>((r) => (resolve = r))
    return { promise, resolve }
  }

  const OLD = [
    local(1, ['starred'], { genres: ['Drama', 'Action'] }),
    local(2, ['starred'], { genres: ['Action'] })
  ]
  const NEW = [local(3, ['downloaded'], { genres: ['Comedy'] })]

  const activeGenre = (wrapper: VueWrapper): string[] =>
    wrapper
      .find('[data-testid="genre-chips"]')
      .findAll('.pill-tab')
      .filter((t) => t.classes('active'))
      .map((t) => t.text())

  async function setup(): Promise<{
    wrapper: VueWrapper
    searchLocal: Fn
    fresh: ReturnType<typeof deferred<LocalSearchResponse>>
    chip: ReturnType<typeof deferred<LocalSearchResponse>>
    submitNew: () => Promise<void>
    clickDrama: () => Promise<void>
  }> {
    const fresh = deferred<LocalSearchResponse>()
    const chip = deferred<LocalSearchResponse>()
    // The old query lands at once; the new query and any chip wait.
    const searchLocal = vi.fn((q: string, filters?: LocalSearchFilters) =>
      filters
        ? chip.promise
        : q === 'old'
          ? Promise.resolve({ results: OLD, corpusSize: 3 })
          : fresh.promise
    )
    stubApi({ searchLocal }, 'offline-manual')
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'old')
    expect(cardIds(wrapper, '.local-grid')).toEqual([1, 2])
    return {
      wrapper,
      searchLocal,
      fresh,
      chip,
      submitNew: async () => {
        await wrapper.find('input.search-input').setValue('new')
        await wrapper.find('form.search-wrap').trigger('submit')
      },
      clickDrama: async () => {
        await wrapper
          .find('[data-testid="genre-chips"]')
          .findAll('.pill-tab')
          .find((t) => t.text() === 'Drama')!
          .trigger('click')
      }
    }
  }

  async function expectNewQuery(wrapper: VueWrapper): Promise<void> {
    expect(cardIds(wrapper, '.local-grid')).toEqual([3])
    const chips = wrapper.find('[data-testid="genre-chips"]').findAll('.pill-tab')
    expect(chips.map((t) => t.text())).toEqual(['All genres', 'Comedy'])
    expect(activeGenre(wrapper)).toEqual(['All genres'])
  }

  // The review's scenario: an old chip clicked after the new query went out.
  it.each(['the new search lands first', 'the chip lands first'])(
    'a chip from the old results, clicked while the new query is in flight: %s',
    async (order) => {
      const { wrapper, fresh, chip, submitNew, clickDrama } = await setup()
      await submitNew()
      await clickDrama()

      if (order === 'the new search lands first') {
        fresh.resolve({ results: NEW, corpusSize: 3 })
        await flushPromises()
        chip.resolve({ results: [OLD[0]], corpusSize: 3 })
      } else {
        chip.resolve({ results: [OLD[0]], corpusSize: 3 })
        await flushPromises()
        // No old filtered hits under the new query's text in the meantime.
        expect(cardIds(wrapper, '.local-grid')).toEqual([1, 2])
        fresh.resolve({ results: NEW, corpusSize: 3 })
      }
      await flushPromises()
      await expectNewQuery(wrapper)
    }
  )

  it('a chip clicked on the landed results yields to a query submitted after it', async () => {
    const { wrapper, searchLocal, fresh, chip, submitNew, clickDrama } = await setup()
    await clickDrama()
    expect(searchLocal).toHaveBeenLastCalledWith('old', { genre: 'Drama' })
    await submitNew()
    chip.resolve({ results: [OLD[0]], corpusSize: 3 })
    await flushPromises()
    // The filter refined a query that is no longer the one in the input.
    expect(cardIds(wrapper, '.local-grid')).toEqual([1, 2])
    expect(activeGenre(wrapper)).toEqual(['All genres'])

    fresh.resolve({ results: NEW, corpusSize: 3 })
    await flushPromises()
    await expectNewQuery(wrapper)
  })

  it("a later chip click wins over an earlier one's late response", async () => {
    const byGenre: Record<string, ReturnType<typeof deferred<LocalSearchResponse>>> = {
      Drama: deferred(),
      Action: deferred()
    }
    const searchLocal = vi.fn((_q: string, filters?: LocalSearchFilters) =>
      filters?.genre
        ? byGenre[filters.genre].promise
        : Promise.resolve({ results: OLD, corpusSize: 3 })
    )
    stubApi({ searchLocal }, 'offline-manual')
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'old')
    const click = async (genre: string): Promise<void> => {
      await wrapper
        .find('[data-testid="genre-chips"]')
        .findAll('.pill-tab')
        .find((t) => t.text() === genre)!
        .trigger('click')
    }
    await click('Drama')
    await click('Action')

    // Distinct fake hits per chip, so the card ids say whose response painted.
    byGenre.Action.resolve({ results: [OLD[1]], corpusSize: 3 })
    await flushPromises()
    byGenre.Drama.resolve({ results: [OLD[0]], corpusSize: 3 })
    await flushPromises()

    expect(cardIds(wrapper, '.local-grid')).toEqual([2])
    expect(activeGenre(wrapper)).toEqual(['Action'])
  })
})

describe('SearchView — the Starred badge follows the star (#612 review)', () => {
  const badges = (wrapper: VueWrapper): string[] =>
    wrapper.findAll('[data-testid="local-card"] .local-badge').map((b) => b.text())

  it('un-starring a local card removes its Starred badge', async () => {
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [local(1, ['starred', 'downloaded'])],
          corpusSize: 1
        }),
        libraryToggle: vi.fn().mockResolvedValue(false)
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')
    expect(badges(wrapper)).toEqual(['Starred', 'Downloaded'])

    await wrapper.find('[data-testid="local-card"] .star-btn').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="local-card"] .star-btn').classes()).not.toContain('active')
    expect(badges(wrapper)).toEqual(['Downloaded'])
  })

  it('starring a downloaded-only local card adds the Starred badge', async () => {
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [local(2, ['downloaded'])],
          corpusSize: 1
        }),
        libraryToggle: vi.fn().mockResolvedValue(true)
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')
    expect(badges(wrapper)).toEqual(['Downloaded'])

    await wrapper.find('[data-testid="local-card"] .star-btn').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="local-card"] .star-btn').classes()).toContain('active')
    expect(badges(wrapper)).toEqual(['Starred', 'Downloaded'])
  })
})

describe('SearchView — "In your library" online (#571)', () => {
  it('renders the local section above the remote results, de-duplicated by id', async () => {
    const order: string[] = []
    const api = stubApi({
      searchLocal: vi.fn(async () => {
        order.push('local')
        return { results: [local(2, ['starred']), local(5, ['downloaded'])], corpusSize: 9 }
      }),
      searchAdvanced: vi.fn(async () => {
        order.push('remote')
        return { data: [anime(1), anime(2), anime(3), anime(5)] }
      })
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')

    expect(order).toEqual(['local', 'remote'])
    expect(api.searchLocal).toHaveBeenCalledWith('anime')
    const section = wrapper.find('[data-testid="local-section"]')
    expect(section.find('h3').text()).toBe('In your library')
    expect(cardIds(wrapper, '.local-grid')).toEqual([2, 5])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 3])
    // Above: the section precedes the remote grid in document order.
    const html = wrapper.html()
    expect(html.indexOf('data-testid="local-section"')).toBeLessThan(html.indexOf('remote-grid'))
  })

  it('caps the section at 6 with "Show all", and de-duplicates only what it shows', async () => {
    const locals = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => local(id, ['starred']))
    stubApi({
      searchLocal: vi.fn().mockResolvedValue({ results: locals, corpusSize: 8 }),
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(7), anime(8), anime(9)] })
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')

    expect(cardIds(wrapper, '.local-grid')).toEqual([1, 2, 3, 4, 5, 6])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([7, 8, 9])

    await wrapper.find('[data-testid="local-show-all"]').trigger('click')
    expect(cardIds(wrapper, '.local-grid')).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([9])
    expect(wrapper.find('[data-testid="local-show-all"]').text()).toBe('Show less')
  })

  it('a 1-character query online runs the remote search as today and hides the section', async () => {
    const api = stubApi({
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(1)] })
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'x')

    expect(api.searchLocal).not.toHaveBeenCalled()
    expect(api.searchAdvanced).toHaveBeenCalledWith({ query: 'x' })
    expect(wrapper.find('[data-testid="local-section"]').exists()).toBe(false)
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1])
  })

  it('no local hits: no section, and the remote results render as before', async () => {
    stubApi({ searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(1), anime(2)] }) })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')

    expect(wrapper.find('[data-testid="local-section"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Search results')
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2])
  })

  it('a failed local search leaves the remote search working', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    stubApi({
      searchLocal: vi.fn().mockRejectedValue(new Error('boom')),
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(1)] })
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')

    expect(wrapper.find('[data-testid="local-section"]').exists()).toBe(false)
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1])
    err.mockRestore()
  })
})

describe('SearchView — titles on an attached Shared Library (#583)', () => {
  const LIB_A = '5d7c1f3e-8a2b-4c6d-9e0f-1a2b3c4d5e6f'
  const LIB_B = '9c2d4e6f-1a3b-4c5d-8e7f-0a1b2c3d4e5f'
  const onDrive = (libraryId: string, libraryName: string): LocalSource => ({
    kind: 'shared',
    libraryId,
    libraryName
  })
  const driveTitle = (id: number, sources: SourceArg[]): LocalSearchResult =>
    local(id, sources, { posterUrlSmall: `anime-poster://shared/${LIB_A}/${id}` })

  const badges = (card: ReturnType<VueWrapper['find']>): string[] =>
    card.findAll('.local-badge').map((b) => b.text())

  it('offline: a drive title shows "On <library>" and its drive poster; two drives, two badges', async () => {
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [
            driveTitle(101, [onDrive(LIB_A, 'Stick')]),
            driveTitle(102, ['starred', onDrive(LIB_A, 'Stick'), onDrive(LIB_B, 'Backup')])
          ],
          corpusSize: 2
        })
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'frieren')

    const cards = wrapper.findAll('[data-testid="local-card"]')
    expect(badges(cards[0])).toEqual(['On Stick'])
    expect(cards[0].find('[data-testid="drive-badge"]').attributes('title')).toBe('On Stick')
    expect(cards[0].find('[data-testid="drive-badge"] svg').exists()).toBe(true)
    expect(cards[0].find('.local-badge').classes()).toContain('src-shared')
    expect(cards[0].find('img.poster').attributes('src')).toBe(`anime-poster://shared/${LIB_A}/101`)
    expect(badges(cards[1])).toEqual(['Starred', 'On Stick', 'On Backup'])
    expect(cards[1].findAll('[data-testid="drive-badge"]')).toHaveLength(2)
  })

  it('a library name is drive input and renders as text', async () => {
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [driveTitle(101, [onDrive(LIB_A, '<img src=x onerror=alert(1)>')])],
          corpusSize: 1
        })
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'frieren')
    const badge = wrapper.find('[data-testid="drive-badge"]')
    expect(badge.text()).toBe('On <img src=x onerror=alert(1)>')
    expect(badge.find('img').exists()).toBe(false)
  })

  it('clicking a drive title opens it the way the Shared Libraries tab does', async () => {
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [driveTitle(101, [onDrive(LIB_A, 'Stick')])],
          corpusSize: 1
        })
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    const store = useLibraryStore()
    const openAnime = vi.spyOn(store, 'openAnime')
    await submit(wrapper, 'frieren')
    await wrapper.find('[data-testid="local-card"] .acard').trigger('click')
    // The card rides along as the detail page's fallback hero (#781), with the
    // drive poster moved to the id's own scheme URL, as the star stores it.
    expect(openAnime).toHaveBeenCalledWith(
      101,
      undefined,
      expect.objectContaining({ id: 101, posterUrlSmall: 'anime-poster://101' })
    )
    expect(store.openedSnapshot(101)).toMatchObject({ id: 101 })
  })

  it("starring a drive title stores the poster as anime-poster://<id>, as the tab's star does", async () => {
    const libraryToggle = vi.fn().mockResolvedValue(true)
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({
          results: [driveTitle(101, [onDrive(LIB_A, 'Stick')])],
          corpusSize: 1
        }),
        libraryToggle
      },
      'offline-manual'
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'frieren')
    await wrapper.find('[data-testid="local-card"] .star-btn').trigger('click')
    await flushPromises()
    expect(libraryToggle).toHaveBeenCalledWith({
      ...anime(101),
      posterUrlSmall: 'anime-poster://101'
    })
  })

  it('online: drive titles are in the "In your library" section', async () => {
    stubApi({
      searchLocal: vi.fn().mockResolvedValue({
        results: [driveTitle(101, [onDrive(LIB_A, 'Stick')])],
        corpusSize: 1
      }),
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(101), anime(7)] })
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'frieren')
    const section = wrapper.find('[data-testid="local-section"]')
    expect(section.find('h3').text()).toBe('In your library')
    expect(badges(section.find('[data-testid="local-card"]'))).toEqual(['On Stick'])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([7])
  })
})

describe('SearchView — a title on this PC and on a drive asks for the bare poster (#629)', () => {
  const LIB = '5d7c1f3e-8a2b-4c6d-9e0f-1a2b3c4d5e6f'
  const stick: LocalSource = { kind: 'shared', libraryId: LIB, libraryName: 'Stick' }
  const REMOTE = 'https://example.invalid/7.jpg'

  async function posterOf(
    results: LocalSearchResult[],
    mode: 'online' | 'offline-manual' = 'offline-manual'
  ): Promise<{ wrapper: VueWrapper; src: () => string | undefined }> {
    stubApi(
      {
        searchLocal: vi.fn().mockResolvedValue({ results, corpusSize: results.length }),
        getCachedPosterIds: vi.fn().mockResolvedValue([])
      },
      mode
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')
    return {
      wrapper,
      src: () => wrapper.find('[data-testid="local-card"] img.poster').attributes('src')
    }
  }

  it('offline, starred here and on a drive, uncached: the bare anime-poster://<id>', async () => {
    const { src } = await posterOf([local(7, ['starred', stick])])
    expect(src()).toBe('anime-poster://7')
  })

  it('online too: the drive poster replaces the remote one in "In your library"', async () => {
    const { wrapper, src } = await posterOf([local(7, ['starred', stick])], 'online')
    expect(wrapper.find('[data-testid="local-section"] h3').text()).toBe('In your library')
    expect(src()).toBe('anime-poster://7')
  })

  it('a starred-only title with an uncached id keeps the remote URL', async () => {
    const { src } = await posterOf([local(7, ['starred'])])
    expect(src()).toBe(REMOTE)
  })

  it('a drive-only title keeps its anime-poster://shared/... URL', async () => {
    const { src } = await posterOf([
      local(7, [stick], { posterUrlSmall: `anime-poster://shared/${LIB}/7` })
    ])
    expect(src()).toBe(`anime-poster://shared/${LIB}/7`)
  })

  it('a record already storing the bare anime-poster://<id> renders exactly that', async () => {
    const { src } = await posterOf([
      local(7, ['starred', stick], { posterUrlSmall: 'anime-poster://7' })
    ])
    expect(src()).toBe('anime-poster://7')
  })

  // A second error, on the remote URL, ends on the placeholder (#684), never
  // back on the bare form.
  it('an error on the bare form falls back to the remote URL once, and stays there', async () => {
    const { wrapper, src } = await posterOf([local(7, ['starred', stick])])
    const img = (): ReturnType<VueWrapper['find']> =>
      wrapper.find('[data-testid="local-card"] img.poster')
    expect(src()).toBe('anime-poster://7')
    await img().trigger('error')
    expect(src()).toBe(REMOTE)
    await img().trigger('error')
    expect(img().exists()).toBe(false)
    expect(
      wrapper.find('[data-testid="local-card"] [data-testid="poster-fallback"]').exists()
    ).toBe(true)
  })
})

// #798: filters and paging on the remote search.
describe('SearchView — filters and paging (#798)', () => {
  const CARD_KEYS = [
    'id',
    'numberOfEpisodes',
    'posterUrlSmall',
    'season',
    'title',
    'titles',
    'type',
    'typeTitle',
    'year'
  ]

  function row(id: number, extra: Partial<AdvancedSearchResult> = {}): AdvancedSearchResult {
    return {
      ...anime(id),
      myAnimeListScore: 8.6,
      myAnimeListId: 9000 + id,
      isAiring: 0,
      genres: [{ id: 2, title: 'Приключения' }],
      ...extra
    }
  }

  function reply(ids: number[], next: AdvancedSearchCursor | null = null): AdvancedSearchResponse {
    return { data: ids.map((id) => row(id)), next, source: 'smotret' }
  }

  function stubWith(
    overrides: Record<string, unknown>,
    offline = offlineApi()
  ): Record<string, Fn> {
    const target = {
      ...offline.api,
      ...trackersApi().api,
      searchAdvanced: vi.fn().mockResolvedValue(reply([])),
      searchLocal: vi.fn().mockResolvedValue({ results: [], corpusSize: 0 }),
      getCachedPosterIds: vi.fn().mockResolvedValue([]),
      libraryHas: vi.fn().mockResolvedValue(false),
      libraryGetPriority: vi.fn().mockResolvedValue([]),
      libraryToggle: vi.fn().mockResolvedValue(true),
      librarySetPriority: vi.fn().mockResolvedValue(['1']),
      ...overrides
    }
    ;(window as unknown as { api: unknown }).api = new Proxy(target, {
      get: (t, prop, recv) => (prop in t ? Reflect.get(t, prop, recv) : () => () => {})
    })
    return target as unknown as Record<string, Fn>
  }

  async function openFilters(wrapper: VueWrapper): Promise<void> {
    if (!wrapper.find('[data-testid="search-filter-panel"]').exists()) {
      await wrapper.find('[data-testid="filters-toggle"]').trigger('click')
    }
  }

  async function debounce(): Promise<void> {
    vi.advanceTimersByTime(400)
    await flushPromises()
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('genres with an empty query call searchAdvanced: browsing, with no submit', async () => {
    const api = stubWith({ searchAdvanced: vi.fn().mockResolvedValue(reply([1, 2])) })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('.gp-chip[data-genre-id="2"]').trigger('click')
    expect(api.searchAdvanced).not.toHaveBeenCalled()
    await debounce()

    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)
    expect(api.searchAdvanced).toHaveBeenCalledWith({ genres: [2] })
    expect(api.searchLocal).not.toHaveBeenCalled()
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2])
    expect(wrapper.find('[data-testid="filters-count"]').text()).toBe('1')
    expect(wrapper.find('[data-testid="active-chip"]').text()).toContain('Adventure')
  })

  it('an empty submit with no filter still runs nothing', async () => {
    const api = stubWith({})
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, '   ')
    expect(api.searchAdvanced).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Search for anime to get started.')
  })

  it('rapid filter changes inside the debounce run once, with all of them', async () => {
    const api = stubWith({})
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="type-movie"]').setValue(true)
    vi.advanceTimersByTime(300)
    await wrapper.find('[data-testid="status-ongoing"]').trigger('click')
    vi.advanceTimersByTime(300)
    await flushPromises()
    expect(api.searchAdvanced).not.toHaveBeenCalled()
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)
    expect(api.searchAdvanced).toHaveBeenCalledWith({ types: ['movie'], status: 'ongoing' })
  })

  it('a filter change uses the last submitted query, not the box’s unsubmitted text', async () => {
    const api = stubWith({})
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'frieren')
    expect(api.searchAdvanced).toHaveBeenLastCalledWith({ query: 'frieren' })

    await wrapper.find('input.search-input').setValue('half-typ')
    await openFilters(wrapper)
    await wrapper.find('[data-testid="type-tv"]').setValue(true)
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(2)
    expect(api.searchAdvanced).toHaveBeenLastCalledWith({ query: 'frieren', types: ['tv'] })
  })

  it('the "In your library" section is hidden while a filter is active, and the remote drops nothing', async () => {
    const api = stubWith({
      searchLocal: vi.fn().mockResolvedValue({ results: [local(2, ['starred'])], corpusSize: 4 }),
      searchAdvanced: vi.fn().mockResolvedValue(reply([1, 2, 3]))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'anime')
    expect(cardIds(wrapper, '.local-grid')).toEqual([2])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 3])

    await openFilters(wrapper)
    await wrapper.find('[data-testid="type-movie"]').setValue(true)
    await debounce()
    expect(wrapper.find('[data-testid="local-section"]').exists()).toBe(false)
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2, 3])
    expect(api.searchLocal).toHaveBeenCalledTimes(1)

    // Clearing the last filter brings the section back for the same query.
    await wrapper.find('[data-testid="active-chip-remove"]').trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenLastCalledWith({ query: 'anime' })
    expect(api.searchLocal).toHaveBeenCalledTimes(2)
    expect(cardIds(wrapper, '.local-grid')).toEqual([2])
  })

  it('Clear all with no query goes back to the start, with no extra search', async () => {
    const api = stubWith({ searchAdvanced: vi.fn().mockResolvedValue(reply([1])) })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="type-movie"]').setValue(true)
    await wrapper.find('[data-testid="status-ongoing"]').trigger('click')
    await debounce()
    expect(wrapper.findAll('[data-testid="active-chip"]')).toHaveLength(2)

    await wrapper.find('[data-testid="clear-all-filters"]').trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="active-chips"]').exists()).toBe(false)
    expect(wrapper.find('.remote-grid').exists()).toBe(false)
    expect(wrapper.text()).toContain('Search for anime to get started.')
  })

  it('a failed first page shows the error with a Retry that searches again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const api = stubWith({
      searchAdvanced: vi
        .fn()
        .mockRejectedValueOnce(new Error('smotret down'))
        .mockResolvedValueOnce(reply([4, 5]))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'x')
    const err = wrapper.find('[data-testid="search-remote-error"]')
    expect(err.find('p').text()).toBe("Couldn't search smotret-anime. smotret down")

    await err.find('[data-testid="search-retry"]').trigger('click')
    await flushPromises()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(2)
    expect(api.searchAdvanced.mock.calls[1]).toEqual(api.searchAdvanced.mock.calls[0])
    expect(wrapper.find('[data-testid="search-remote-error"]').exists()).toBe(false)
    expect(cardIds(wrapper, '.remote-grid')).toEqual([4, 5])
  })

  it('starring, prioritizing and opening a remote card pass exactly the AnimeSearchResult keys', async () => {
    const api = stubWith({ searchAdvanced: vi.fn().mockResolvedValue(reply([1])) })
    const wrapper = mount(SearchView)
    const library = useLibraryStore()
    library.navigate('search')
    await flushPromises()
    await submit(wrapper, 'x')

    await wrapper.find('.remote-grid .star-btn').trigger('click')
    await flushPromises()
    expect(api.libraryToggle).toHaveBeenCalledTimes(1)
    const starred = api.libraryToggle.mock.calls[0][0] as Record<string, unknown>
    expect(Object.keys(starred).sort()).toEqual(CARD_KEYS)
    expect(starred).toEqual(anime(1))

    await wrapper.find('.remote-grid .priority-btn').trigger('click')
    await flushPromises()
    const prioritized = api.librarySetPriority.mock.calls[0][0] as Record<string, unknown>
    expect(Object.keys(prioritized).sort()).toEqual(CARD_KEYS)

    await wrapper.find('.remote-grid .acard').trigger('click')
    expect(Object.keys(library.openedSnapshot(1)!).sort()).toEqual(CARD_KEYS)
  })

  it('the card meta line shows the known MAL score, and nothing for -1', async () => {
    stubWith({
      searchAdvanced: vi.fn().mockResolvedValue({
        data: [row(1, { myAnimeListScore: 8.6 }), row(2, { myAnimeListScore: -1 })],
        next: null,
        source: 'smotret'
      })
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'x')
    const cards = wrapper.findAll('.remote-grid .acard')
    expect(cards[0].find('[data-testid="card-score"]').text()).toBe('· ★ 8.60')
    expect(cards[1].find('[data-testid="card-score"]').exists()).toBe(false)
  })

  it('Load more appends the next page from the cursor, and stars only the appended rows', async () => {
    const first = Array.from({ length: 50 }, (_, i) => 100 + i)
    const api = stubWith({
      searchAdvanced: vi
        .fn()
        .mockResolvedValueOnce(reply(first, { phase: 'all', offset: 50 }))
        .mockResolvedValueOnce(reply([200, 201, 202]))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('.gp-chip[data-genre-id="2"]').trigger('click')
    await debounce()
    expect(wrapper.find('[data-testid="search-count"]').text()).toBe('· 50+ titles')
    expect(api.libraryHas).toHaveBeenCalledTimes(50)
    expect(api.libraryGetPriority).toHaveBeenCalledTimes(1)

    await wrapper.find('[data-testid="search-load-more"]').trigger('click')
    await flushPromises()
    expect(api.searchAdvanced).toHaveBeenLastCalledWith(
      { genres: [2] },
      { phase: 'all', offset: 50 }
    )
    expect(wrapper.findAll('.remote-grid .acard')).toHaveLength(53)
    expect(api.libraryHas).toHaveBeenCalledTimes(53)
    expect(api.libraryHas.mock.calls.slice(50).map(([id]) => id)).toEqual([200, 201, 202])
    expect(wrapper.find('[data-testid="search-count"]').text()).toBe('· 53 titles')
    expect(wrapper.find('[data-testid="search-load-more"]').exists()).toBe(false)
  })

  it('a failed Load more keeps every loaded card and shows its error with Retry under the grid', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const api = stubWith({
      searchAdvanced: vi
        .fn()
        .mockResolvedValueOnce(reply([1, 2], { phase: 'all', offset: 50 }))
        .mockRejectedValueOnce(new Error('HTTP 404'))
        .mockResolvedValueOnce(reply([3]))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'x')
    await wrapper.find('[data-testid="search-load-more"]').trigger('click')
    await flushPromises()

    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2])
    const more = wrapper.find('[data-testid="search-more-error"]')
    expect(more.text()).toContain("Couldn't load more from smotret-anime. HTTP 404")
    expect(wrapper.find('[data-testid="search-remote-error"]').exists()).toBe(false)

    await more.find('[data-testid="search-more-retry"]').trigger('click')
    await flushPromises()
    expect(api.searchAdvanced.mock.calls[2]).toEqual([{ query: 'x' }, { phase: 'all', offset: 50 }])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2, 3])
    expect(wrapper.find('[data-testid="search-more-error"]').exists()).toBe(false)
  })

  // PR #799 review: "Any of" picked before any genre used to snap back to All of.
  it('"Any of" picked before the first genre sticks, and survives removing the last genre', async () => {
    const api = stubWith({ searchAdvanced: vi.fn().mockResolvedValue(reply([1])) })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="genre-match-any"]').trigger('click')
    await debounce()
    // No genre and no query: nothing to search yet.
    expect(api.searchAdvanced).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="genre-match-any"]').classes()).toContain('active')

    await wrapper.find('.gp-chip[data-genre-id="2"]').trigger('click')
    await wrapper.find('.gp-chip[data-genre-id="10"]').trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)
    expect(api.searchAdvanced).toHaveBeenLastCalledWith({ genreMatch: 'any', genres: [2, 10] })

    // Two clicks each: include → exclude → off.
    for (const id of [2, 10]) {
      await wrapper.find(`.gp-chip[data-genre-id="${id}"]`).trigger('click')
      await wrapper.find(`.gp-chip[data-genre-id="${id}"]`).trigger('click')
    }
    await debounce()
    expect(wrapper.find('[data-testid="genre-match-any"]').classes()).toContain('active')
    await wrapper.find('.gp-chip[data-genre-id="4"]').trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenLastCalledWith({ genreMatch: 'any', genres: [4] })
  })

  // PR #799 review: a pending debounced run must not fire after the view is gone.
  it('a filter change within 400 ms of an unmount runs nothing', async () => {
    const api = stubWith({ searchAdvanced: vi.fn().mockResolvedValue(reply([1])) })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="type-movie"]').setValue(true)
    vi.advanceTimersByTime(200)
    wrapper.unmount()
    await debounce()
    vi.advanceTimersByTime(1000)
    await flushPromises()
    expect(api.searchAdvanced).not.toHaveBeenCalled()
  })

  it('offline: the panel is disabled with its note; a filter change runs once on the online edge', async () => {
    const offline = offlineApi('online')
    const api = stubWith({ searchAdvanced: vi.fn().mockResolvedValue(reply([1])) }, offline)
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="type-movie"]').setValue(true)
    await wrapper.find('[data-testid="status-ongoing"]').trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)

    offline.emit('offline-manual')
    await flushPromises()
    expect(wrapper.find('[data-testid="filters-offline-note"]').text()).toBe(
      'Filters need an internet connection. Searching titles saved on this PC.'
    )
    expect((wrapper.find('[data-testid="type-tv"]').element as HTMLInputElement).disabled).toBe(
      true
    )
    // The chips stay usable: removing one offline waits for the connection.
    await wrapper.findAll('[data-testid="active-chip-remove"]')[0].trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)

    offline.emit('online')
    await flushPromises()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(2)
    expect(api.searchAdvanced).toHaveBeenLastCalledWith({ status: 'ongoing' })
    offline.emit('offline-auto')
    await flushPromises()
    offline.emit('online')
    await flushPromises()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(2)
  })

  it('a smotret token lists the signed-in-only genres; signing out drops them on the next open', async () => {
    let token = 'fake-token'
    const api = stubWith({
      getSetting: vi.fn(async (key: string) => (key === 'token' ? token : undefined)),
      searchAdvanced: vi.fn().mockResolvedValue(reply([1]))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await flushPromises()
    await wrapper.find('.gp-chip[data-genre-id="65"]').trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenLastCalledWith({ genres: [65] })

    token = ''
    await wrapper.find('[data-testid="filters-toggle"]').trigger('click') // close
    await wrapper.find('[data-testid="filters-toggle"]').trigger('click') // reopen
    await flushPromises()
    expect(wrapper.find('.gp-chip[data-genre-id="65"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="active-chips"]').exists()).toBe(false)
  })

  it('no smotret token: the signed-in-only genres are not listed', async () => {
    stubWith({ getSetting: vi.fn(async () => '') })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await flushPromises()
    expect(wrapper.find('.gp-chip[data-genre-id="2"]').exists()).toBe(true)
    expect(wrapper.find('.gp-chip[data-genre-id="65"]').exists()).toBe(false)
  })

  // S2 (#798): the Shikimori-backed filters.
  const shikiReply = (
    ids: number[],
    hiddenCount: number,
    next: AdvancedSearchCursor | null = null
  ): AdvancedSearchResponse => ({ ...reply(ids, next), source: 'shikimori', hiddenCount })
  const shikiError = (message: string): Error =>
    new Error(`Error invoking remote method 'search:advanced': ShikimoriSearchError: ${message}`)

  it('an age rating searches, and the hidden count line counts what Shikimori had and smotret lacks', async () => {
    const api = stubWith({
      searchAdvanced: vi
        .fn()
        .mockResolvedValueOnce(shikiReply([1, 2], 3, { phase: 'shikimori', offset: 50 }))
        .mockResolvedValueOnce(shikiReply([3], 1))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="age-pg_13"]').setValue(true)
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledWith({ ageRatings: ['pg_13'] })
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2])
    expect(wrapper.find('[data-testid="search-hidden-count"]').text()).toBe(
      "3 matching titles aren't on smotret-anime, so they're not available to download."
    )
    expect(wrapper.find('[data-testid="active-chip-via"]').text()).toBe('via Shikimori')

    await wrapper.find('[data-testid="search-load-more"]').trigger('click')
    await flushPromises()
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2, 3])
    expect(wrapper.find('[data-testid="search-hidden-count"]').text()).toContain(
      '4 matching titles'
    )
  })

  it('one hidden title reads singular; none shows no line', async () => {
    const api = stubWith({
      searchAdvanced: vi
        .fn()
        .mockResolvedValueOnce(shikiReply([1], 1))
        .mockResolvedValueOnce(shikiReply([1], 0))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="status-announced"]').trigger('click')
    await debounce()
    expect(wrapper.find('[data-testid="search-hidden-count"]').text()).toBe(
      "1 matching title isn't on smotret-anime, so it's not available to download."
    )
    await wrapper.find('[data-testid="sort-name"]').trigger('click')
    await debounce()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="search-hidden-count"]').exists()).toBe(false)
  })

  it('a Shikimori failure names Shikimori and the filter, and Retry re-runs the same filters', async () => {
    const api = stubWith({
      searchAdvanced: vi
        .fn()
        .mockRejectedValueOnce(shikiError('fetch failed'))
        .mockResolvedValueOnce(shikiReply([5], 0))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="age-r"]').setValue(true)
    await debounce()
    const err = wrapper.find('[data-testid="search-remote-error"]')
    expect(err.text()).toContain("Couldn't reach Shikimori for the age-rating filter. fetch failed")
    expect(err.text()).not.toContain('smotret-anime')

    await err.find('[data-testid="search-retry"]').trigger('click')
    await flushPromises()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(2)
    expect(api.searchAdvanced.mock.calls[1]).toEqual([{ ageRatings: ['r'] }])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([5])
    expect(wrapper.find('[data-testid="search-remote-error"]').exists()).toBe(false)
  })

  it('a failed Shikimori Load more keeps the cards and names Shikimori; Retry sends the cursor again', async () => {
    const cursor = { phase: 'shikimori', offset: 50 } as const
    const api = stubWith({
      searchAdvanced: vi
        .fn()
        .mockResolvedValueOnce(shikiReply([1, 2], 0, cursor))
        .mockRejectedValueOnce(shikiError('Shikimori API error: 503'))
        .mockResolvedValueOnce(shikiReply([3], 0))
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="sort-popularity"]').trigger('click')
    await debounce()
    await wrapper.find('[data-testid="search-load-more"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="search-more-error"]').text()).toContain(
      "Couldn't load more from Shikimori for the popularity sort. Shikimori API error: 503"
    )
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2])

    await wrapper.find('[data-testid="search-more-retry"]').trigger('click')
    await flushPromises()
    expect(api.searchAdvanced.mock.calls[2]).toEqual([{ sort: 'popularity' }, cursor])
    expect(cardIds(wrapper, '.remote-grid')).toEqual([1, 2, 3])
  })

  it('a smotret failure on the Shikimori path is the smotret error', async () => {
    stubWith({
      searchAdvanced: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "Error invoking remote method 'search:advanced': SmotretApiError: API error 500"
          )
        )
    })
    const wrapper = mount(SearchView)
    await flushPromises()
    await openFilters(wrapper)
    await wrapper.find('[data-testid="age-g"]').setValue(true)
    await debounce()
    expect(wrapper.find('[data-testid="search-remote-error"]').text()).toContain(
      "Couldn't search smotret-anime."
    )
  })
})
