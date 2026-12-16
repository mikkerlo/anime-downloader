// @vitest-environment happy-dom
// The list-status pill on the grids' cards (#783): the primary tracker's
// status, read from the real trackers store with no per-card IPC.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SearchView from '../../../src/renderer/src/components/views/SearchView.vue'
import LibraryView from '../../../src/renderer/src/components/views/LibraryView.vue'
import AnimeCard from '../../../src/renderer/src/components/shared/AnimeCard.vue'
import { offlineApi, type OfflineApi } from '../../helpers/offline-api'
import {
  accountsState,
  trackerEntry,
  trackersApi,
  type TrackersApi
} from '../../helpers/trackers-api'

function anime(id: number, typeTitle = 'TV'): AnimeSearchResult {
  return {
    id,
    title: `Anime ${id}`,
    titles: {},
    posterUrlSmall: `https://example.invalid/${id}.jpg`,
    numberOfEpisodes: 12,
    type: typeTitle.toLowerCase(),
    typeTitle,
    year: 2020,
    season: 'spring'
  }
}

const listed = (
  trackerId: TrackerId,
  malId: number,
  smotretId: number,
  status: ShikiUserRateStatus,
  episodes = 0
): TrackerRateEntry => {
  const e = trackerEntry(trackerId, malId, status, { smotretAnime: anime(smotretId) })
  return { ...e, values: { ...e.values, episodes } }
}

// Every `tracker*` call, by name, through a counting Proxy over `window.api`.
let trackerCalls: Record<string, number>

function stubApi(
  overrides: Record<string, unknown>,
  trackers: TrackersApi,
  offline: OfflineApi = offlineApi()
): void {
  trackerCalls = {}
  const target = {
    ...offline.api,
    ...trackers.api,
    searchAdvanced: vi.fn().mockResolvedValue({ data: [] }),
    searchLocal: vi.fn().mockResolvedValue({ results: [], corpusSize: 0 }),
    getCachedPosterIds: vi.fn().mockResolvedValue([]),
    libraryHas: vi.fn().mockResolvedValue(false),
    libraryGetPriority: vi.fn().mockResolvedValue([]),
    libraryToggle: vi.fn().mockResolvedValue(true),
    ...overrides
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, prop, recv) => {
      if (!(prop in t)) return () => () => {}
      const v = Reflect.get(t, prop, recv)
      if (typeof prop !== 'string' || !prop.startsWith('tracker') || typeof v !== 'function') {
        return v
      }
      return (...args: unknown[]) => {
        trackerCalls[prop] = (trackerCalls[prop] ?? 0) + 1
        return (v as (...a: unknown[]) => unknown)(...args)
      }
    }
  })
}

async function search(wrapper: VueWrapper, q = 'kashita'): Promise<void> {
  await wrapper.find('input.search-input').setValue(q)
  await wrapper.find('form.search-wrap').trigger('submit')
  await flushPromises()
}

const pillOf = (wrapper: VueWrapper, smotretId: number) =>
  wrapper
    .findAll('.acard')
    .find((c) => c.find('img.poster').attributes('src')?.endsWith(`/${smotretId}.jpg`))!
    .find('[data-testid="card-list-status"]')

function shikimoriOnly(rates: TrackerRateEntry[]): TrackersApi {
  return trackersApi({ accounts: accountsState(['shikimori']), rates: { shikimori: rates } })
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('Search — the card list-status pill (#783)', () => {
  it('a planned title reads "Planned"; a title not on the list has no pill', async () => {
    stubApi(
      { searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(101), anime(102)] }) },
      shikimoriOnly([listed('shikimori', 9001, 101, 'planned')])
    )
    const wrapper = mount(SearchView)
    await search(wrapper)

    expect(wrapper.findAll('.remote-grid .acard')).toHaveLength(2)
    const p = pillOf(wrapper, 101)
    expect(p.text()).toBe('Planned')
    expect(p.attributes('data-status')).toBe('planned')
    expect(pillOf(wrapper, 102).exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Not on your list')
  })

  it('follows a rate update, then a refresh that drops the title', async () => {
    const trackers = shikimoriOnly([listed('shikimori', 9001, 101, 'planned')])
    stubApi(
      { searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(101), anime(102)] }) },
      trackers
    )
    const wrapper = mount(SearchView)
    await search(wrapper)
    expect(pillOf(wrapper, 101).text()).toBe('Planned')

    trackers.emitRateUpdated({
      trackerId: 'shikimori',
      entry: listed('shikimori', 9001, 101, 'watching', 5)
    })
    await flushPromises()
    expect(pillOf(wrapper, 101).text()).toBe('Watching 5/12')

    trackers.emitRatesRefreshed({ trackerId: 'shikimori', entries: [] })
    await flushPromises()
    expect(pillOf(wrapper, 101).exists()).toBe(false)
  })

  it('a queued pending status shows before any rate update', async () => {
    const trackers = shikimoriOnly([listed('shikimori', 9001, 101, 'planned')])
    stubApi({ searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(101)] }) }, trackers)
    const wrapper = mount(SearchView)
    await search(wrapper)

    trackers.emitQueueChanged({
      trackerId: 'shikimori',
      length: 1,
      queuedAfter: { 9001: { status: 'completed', episodes: 12, score: 0, rewatches: 0 } }
    })
    await flushPromises()
    expect(pillOf(wrapper, 101).text()).toBe('Completed')
  })

  it('20 listed results: 20 pills, no trackerGetRate, no trackerGetRates past the store’s own', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => 101 + i)
    const results = ids.map((id, i) => anime(id, i % 2 ? 'Movie' : 'TV'))
    stubApi(
      { searchAdvanced: vi.fn().mockResolvedValue({ data: results }) },
      shikimoriOnly(ids.map((id) => listed('shikimori', 9000 + id, id, 'planned')))
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    const ratesAtInit = trackerCalls.trackerGetRates ?? 0
    expect(ratesAtInit).toBe(1)

    await search(wrapper)
    expect(wrapper.findAll('.remote-grid [data-testid="card-list-status"]')).toHaveLength(20)
    const tabs = wrapper.findAll('.pill-tab')
    await tabs.find((t) => t.text() === 'Movie')!.trigger('click')
    expect(wrapper.findAll('.remote-grid [data-testid="card-list-status"]')).toHaveLength(10)
    await tabs.find((t) => t.text() === 'All')!.trigger('click')
    await flushPromises()

    expect(wrapper.findAll('.remote-grid [data-testid="card-list-status"]')).toHaveLength(20)
    expect(trackerCalls.trackerGetRate ?? 0).toBe(0)
    expect(trackerCalls.trackerGetRates).toBe(ratesAtInit)
  })

  it('a parent re-render passes each card the same listRate object', async () => {
    stubApi(
      { searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(101), anime(102, 'Movie')] }) },
      shikimoriOnly([listed('shikimori', 9001, 101, 'watching', 3)])
    )
    const wrapper = mount(SearchView)
    await search(wrapper)
    const card = () =>
      wrapper.findAllComponents(AnimeCard).find((c) => c.props('anime').id === 101)!
    const before = card().props('listRate')
    expect(before).toMatchObject({ status: 'watching', episodes: 3 })

    const tabs = wrapper.findAll('.pill-tab')
    await tabs.find((t) => t.text() === 'TV')!.trigger('click')
    expect(card().props('listRate')).toBe(before)
    await tabs.find((t) => t.text() === 'All')!.trigger('click')
    expect(card().props('listRate')).toBe(before)
  })

  it('a primary switch reads the new primary’s list', async () => {
    const trackers = trackersApi({
      accounts: accountsState(['shikimori', 'anilist'], 'shikimori'),
      rates: {
        shikimori: [
          listed('shikimori', 9001, 101, 'planned'),
          listed('shikimori', 9003, 103, 'completed')
        ],
        anilist: [listed('anilist', 9001, 101, 'watching', 3)]
      }
    })
    stubApi(
      { searchAdvanced: vi.fn().mockResolvedValue({ data: [anime(101), anime(103)] }) },
      trackers
    )
    const wrapper = mount(SearchView)
    await search(wrapper)
    expect(pillOf(wrapper, 101).text()).toBe('Planned')
    expect(pillOf(wrapper, 103).text()).toBe('Completed')

    trackers.emitAccounts(accountsState(['shikimori', 'anilist'], 'anilist'))
    await flushPromises()
    expect(pillOf(wrapper, 101).text()).toBe('Watching 3/12')
    expect(pillOf(wrapper, 101).attributes('title')).toBe(
      'On your AniList list: Watching, 3 of 12 episodes'
    )
    expect(pillOf(wrapper, 103).exists()).toBe(false)
  })

  it('the local section reads the live store, not the search-time listStatus', async () => {
    const local: LocalSearchResult = {
      ...anime(101),
      localSources: [{ kind: 'starred' }],
      genres: [],
      listStatus: 'planned'
    }
    stubApi(
      { searchLocal: vi.fn().mockResolvedValue({ results: [local], corpusSize: 1 }) },
      shikimoriOnly([listed('shikimori', 9001, 101, 'watching')]),
      offlineApi('offline-manual')
    )
    const wrapper = mount(SearchView)
    await flushPromises()
    await search(wrapper)

    const cards = wrapper.findAll('[data-testid="local-card"]')
    expect(cards).toHaveLength(1)
    expect(cards[0].find('[data-testid="card-list-status"]').text()).toBe('Watching')
  })
})

describe('Library — the card list-status pill (#783)', () => {
  it('a starred title on the All tab reads "Planned"; one not on the list has none', async () => {
    stubApi(
      {
        libraryGet: vi.fn().mockResolvedValue([anime(101), anime(102)]),
        libraryGetStatus: vi.fn().mockResolvedValue({
          101: { starred: true, downloaded: false },
          102: { starred: true, downloaded: false }
        })
      },
      shikimoriOnly([listed('shikimori', 9001, 101, 'planned')])
    )
    const wrapper = mount(LibraryView)
    await flushPromises()

    expect(wrapper.findAll('.poster-grid .acard')).toHaveLength(2)
    expect(pillOf(wrapper, 101).text()).toBe('Planned')
    expect(pillOf(wrapper, 102).exists()).toBe(false)
  })
})
