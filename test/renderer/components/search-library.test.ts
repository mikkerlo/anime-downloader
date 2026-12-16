// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SearchView from '../../../src/renderer/src/components/views/SearchView.vue'
import LibraryView from '../../../src/renderer/src/components/views/LibraryView.vue'
import { offlineApi, type OfflineApi } from '../../helpers/offline-api'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import {
  accountsState,
  trackerEntry,
  trackersApi,
  type TrackersApi
} from '../../helpers/trackers-api'

function anime(id: number, typeTitle: string): AnimeSearchResult {
  return {
    id,
    title: `Anime ${id}`,
    titles: {},
    posterUrlSmall: 'p.jpg',
    numberOfEpisodes: 12,
    type: typeTitle.toLowerCase(),
    typeTitle,
    year: 2020,
    season: 'spring'
  }
}

function stubApi(
  overrides: Record<string, unknown>,
  offline: OfflineApi = offlineApi(),
  trackers: TrackersApi = trackersApi()
): void {
  const target = {
    ...offline.api,
    ...trackers.api,
    searchLocal: vi.fn().mockResolvedValue({ results: [], corpusSize: 0 }),
    getCachedPosterIds: vi.fn().mockResolvedValue([]),
    ...overrides
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, prop, recv) => (prop in t ? Reflect.get(t, prop, recv) : () => () => {})
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('SearchView', () => {
  it('renders a card per result and a type filter that narrows them', async () => {
    stubApi({
      searchAdvanced: vi
        .fn()
        .mockResolvedValue({ data: [anime(1, 'TV'), anime(2, 'TV'), anime(3, 'Movie')] }),
      libraryHas: vi.fn().mockResolvedValue(false),
      libraryToggle: vi.fn().mockResolvedValue(true),
      libraryGetPriority: vi.fn().mockResolvedValue([])
    })
    const wrapper = mount(SearchView)
    await wrapper.find('input.search-input').setValue('x')
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()

    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(3)
    // Two distinct typeTitles → "All" + TV + Movie.
    const tabs = wrapper.findAll('.pill-tab')
    expect(tabs.map((t) => t.text())).toEqual(['All', 'TV', 'Movie'])

    await tabs[2].trigger('click') // Movie
    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(1)
  })

  it('reflects the priority flag on result cards and promotes through librarySetPriority', async () => {
    // The overlay must work outside LibraryView too — a title is usually
    // prioritized the moment it is found, not after a trip to the library.
    const librarySetPriority = vi.fn().mockResolvedValue(['2'])
    stubApi({
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(1, 'TV'), anime(2, 'TV')] }),
      libraryHas: vi.fn().mockResolvedValue(false),
      libraryGetPriority: vi.fn().mockResolvedValue(['1']),
      librarySetPriority
    })
    const wrapper = mount(SearchView)
    await wrapper.find('input.search-input').setValue('x')
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()

    const flags = wrapper.findAll('.poster-grid .priority-btn')
    expect(flags).toHaveLength(2)
    expect(flags[0].classes()).toContain('active')
    expect(flags[1].classes()).not.toContain('active')

    await flags[1].trigger('click')
    await flushPromises()

    expect(librarySetPriority).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }), true)
    // The returned list is authoritative: id 1 was demoted elsewhere, id 2 is on.
    const after = wrapper.findAll('.poster-grid .priority-btn')
    expect(after[0].classes()).not.toContain('active')
    expect(after[1].classes()).toContain('active')
  })

  it('shows the empty state when a search returns nothing', async () => {
    stubApi({
      searchAdvanced: vi.fn().mockResolvedValue({ data: [] }),
      libraryHas: vi.fn(),
      libraryGetPriority: vi.fn().mockResolvedValue([])
    })
    const wrapper = mount(SearchView)
    await wrapper.find('input.search-input').setValue('zzz')
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()

    expect(wrapper.find('.poster-grid').exists()).toBe(false)
    expect(wrapper.find('.empty-state p').text()).toContain('No titles match')
  })

  // #781: the star/priority overlay shared the search's try, so its failure
  // wiped results that had loaded, and a failed search read as no matches.
  it('a failing star overlay keeps both result cards', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    stubApi({
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(1, 'TV'), anime(2, 'TV')] }),
      libraryHas: vi.fn().mockRejectedValue(new Error('library read failed')),
      libraryGetPriority: vi.fn().mockResolvedValue([])
    })
    const wrapper = mount(SearchView)
    await wrapper.find('input.search-input').setValue('x')
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()

    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(2)
    expect(wrapper.find('[data-testid="search-remote-error"]').exists()).toBe(false)
  })

  it('a failed search shows the error, not "No titles match your search."; the next submit clears it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const searchAdvanced = vi
      .fn()
      .mockRejectedValueOnce(new Error('smotret down'))
      .mockResolvedValueOnce({ data: [] })
    stubApi({
      searchAdvanced,
      libraryHas: vi.fn().mockResolvedValue(false),
      libraryGetPriority: vi.fn().mockResolvedValue([])
    })
    const wrapper = mount(SearchView)
    await wrapper.find('input.search-input').setValue('x')
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()

    const err = wrapper.find('[data-testid="search-remote-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain("Couldn't search smotret-anime.")
    expect(err.text()).toContain('smotret down')
    expect(wrapper.text()).not.toContain('No titles match your search.')

    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()
    // The new answer is "no matches", not the stale error.
    expect(wrapper.find('[data-testid="search-remote-error"]').exists()).toBe(false)
    expect(wrapper.find('.empty-state p').text()).toContain('No titles match')
  })

  it("a failed search's error line drops Electron's IPC wrapper (#781 review)", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    stubApi({
      searchAdvanced: vi
        .fn()
        .mockRejectedValue(
          new Error("Error invoking remote method 'search:advanced': Error: HTTP 502")
        ),
      libraryHas: vi.fn().mockResolvedValue(false),
      libraryGetPriority: vi.fn().mockResolvedValue([])
    })
    const wrapper = mount(SearchView)
    await wrapper.find('input.search-input').setValue('x')
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()
    const err = wrapper.find('[data-testid="search-remote-error"]')
    expect(err.text()).toBe("Couldn't search smotret-anime. HTTP 502")
    expect(err.text()).not.toContain('invoking remote method')
  })

  it('a remote card click passes the card as the detail page snapshot (#781)', async () => {
    stubApi({
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(1, 'TV')] }),
      libraryHas: vi.fn().mockResolvedValue(false),
      libraryGetPriority: vi.fn().mockResolvedValue([])
    })
    const wrapper = mount(SearchView)
    const library = useLibraryStore()
    library.navigate('search')
    await wrapper.find('input.search-input').setValue('x')
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()
    await wrapper.find('.poster-grid .acard').trigger('click')
    expect(library.activeAnimeId).toBe(1)
    expect(library.openedSnapshot(1)).toEqual(anime(1, 'TV'))
  })
})

describe('SearchView — offline (#568)', () => {
  function apis(): Record<string, ReturnType<typeof vi.fn>> {
    return {
      searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(1, 'TV')] }),
      libraryHas: vi.fn().mockResolvedValue(false),
      libraryGetPriority: vi.fn().mockResolvedValue([])
    }
  }

  async function submit(wrapper: ReturnType<typeof mount>, q: string): Promise<void> {
    await wrapper.find('input.search-input').setValue(q)
    await wrapper.find('form.search-wrap').trigger('submit')
    await flushPromises()
  }

  // #571: the notice now stays only when this PC has no titles at all.
  it('offline with an empty corpus: shows the OfflineNotice, keeps the input enabled, never calls searchAdvanced', async () => {
    const api = apis()
    stubApi(api, offlineApi('offline-manual'))
    const wrapper = mount(SearchView)
    await flushPromises()

    const input = wrapper.find('input.search-input')
    expect(input.attributes('disabled')).toBeUndefined()
    await submit(wrapper, 'frieren')

    expect(wrapper.find('[data-testid="offline-notice"] p').text()).toBe(
      'Search needs an internet connection'
    )
    expect(api.searchAdvanced).not.toHaveBeenCalled()
    expect(wrapper.find('.poster-grid').exists()).toBe(false)
  })

  it('online: no notice and the search runs — today', async () => {
    const api = apis()
    stubApi(api)
    const wrapper = mount(SearchView)
    await flushPromises()
    expect(wrapper.find('[data-testid="offline-notice"]').exists()).toBe(false)

    await submit(wrapper, 'frieren')
    expect(api.searchAdvanced).toHaveBeenCalledWith({ query: 'frieren' })
    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(1)
  })

  it('a search submitted offline runs once when the app goes back online', async () => {
    const api = apis()
    const offline = offlineApi('offline-auto')
    stubApi(api, offline)
    const wrapper = mount(SearchView)
    await flushPromises()
    await submit(wrapper, 'frieren')
    expect(api.searchAdvanced).not.toHaveBeenCalled()

    offline.emit('online')
    await flushPromises()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(1)

    // A full second edge, flushed in between so the watcher sees both.
    offline.emit('offline-auto')
    await flushPromises()
    offline.emit('online')
    await flushPromises()
    expect(api.searchAdvanced).toHaveBeenCalledTimes(1)
  })
})

// The status tabs read the primary tracker (#698): the same cases for a
// Shikimori-only and an AniList-only user.
describe.each(['shikimori', 'anilist'] as const)('LibraryView — %s primary', (trackerId) => {
  function rate(smotretId: number, status: ShikiUserRateStatus): TrackerRateEntry {
    return trackerEntry(trackerId, smotretId + 5000, status, {
      smotretAnime: anime(smotretId, 'TV')
    })
  }

  function onlyThisTracker(rates: TrackerRateEntry[]): TrackersApi {
    return trackersApi({ accounts: accountsState([trackerId]), rates: { [trackerId]: rates } })
  }

  it('renders the saved library and filters by tracker status', async () => {
    stubApi(
      {
        libraryGet: vi.fn().mockResolvedValue([anime(1, 'TV'), anime(2, 'TV'), anime(3, 'TV')]),
        libraryGetStatus: vi.fn().mockResolvedValue({ 1: { starred: true, downloaded: true } }),
        libraryGetPriority: vi.fn().mockResolvedValue([])
      },
      offlineApi(),
      onlyThisTracker([rate(1, 'watching'), rate(2, 'completed')])
    )

    const wrapper = mount(LibraryView)
    await flushPromises()

    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(3)
    // Status tabs appear because rates resolved against library ids.
    const tabs = wrapper.findAll('.pill-tab')
    expect(tabs.map((t) => t.text())).toEqual(['All', 'Watching', 'Planned', 'Completed'])

    await tabs[1].trigger('click') // Watching → only id 1
    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(1)

    await tabs[3].trigger('click') // Completed → only id 2
    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(1)
  })

  it('hides the status tabs when no library entry has a tracker status', async () => {
    // Rates exist but for a show NOT in the library — tabs must stay hidden
    // (regression: gating on rate count alone showed empty non-"All" tabs).
    const trackers = onlyThisTracker([rate(1234, 'watching')])
    stubApi(
      {
        libraryGet: vi.fn().mockResolvedValue([anime(9, 'TV')]),
        libraryGetStatus: vi.fn().mockResolvedValue({}),
        // Empty priority list, so this case still isolates the tracker gate.
        libraryGetPriority: vi.fn().mockResolvedValue([])
      },
      offlineApi(),
      trackers
    )

    const wrapper = mount(LibraryView)
    await flushPromises()

    // The rates did load: the tabs are hidden by the join, not by an empty list.
    expect(trackers.api.trackerGetRates).toHaveBeenCalledWith(trackerId)
    expect(wrapper.find('.pill-tabs').exists()).toBe(false)
    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(1)
  })
})
