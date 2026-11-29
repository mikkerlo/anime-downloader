// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimeCard from '../../../src/renderer/src/components/shared/AnimeCard.vue'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import type { CardListRate } from '../../../src/renderer/src/stores/trackers'

beforeEach(() => {
  setActivePinia(createPinia())
})

const anime: AnimeSearchResult = {
  id: 1,
  title: 'Steins;Gate',
  titles: { ru: 'Врата Штейна', romaji: 'Steins;Gate' },
  posterUrlSmall: 'poster.jpg',
  numberOfEpisodes: 24,
  type: 'tv',
  typeTitle: 'TV',
  year: 2011,
  season: 'spring'
}

describe('AnimeCard', () => {
  it('anchors the star button inside the poster wrapper, not the card root', () => {
    // Regression for the design prototype's overlap bug: poster overlays must
    // live inside `.poster-wrap` so they can never collide with the title/meta
    // rendered below the poster.
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    const overlay = wrapper.find('.poster-wrap .star-btn')
    expect(overlay.exists()).toBe(true)
    // And it is NOT a direct child of the card root (i.e. not a sibling of info).
    expect(wrapper.find('.acard > .star-btn').exists()).toBe(false)
    // Title + meta live outside the poster wrapper.
    expect(wrapper.find('.acard-info .acard-title').exists()).toBe(true)
  })

  it('reflects the starred state and emits toggleStar on click', async () => {
    const wrapper = mount(AnimeCard, { props: { anime, starred: true } })
    expect(wrapper.find('.star-btn').classes()).toContain('active')

    await wrapper.find('.star-btn').trigger('click')
    expect(wrapper.emitted('toggleStar')).toBeTruthy()
    expect(wrapper.emitted('toggleStar')![0]).toEqual([anime])
  })

  it('anchors the priority button inside the poster wrapper too', () => {
    // Same regression as the star (#269 adds a *second* overlay): both must
    // live inside `.poster-wrap` so neither can collide with the title/meta.
    const wrapper = mount(AnimeCard, { props: { anime, starred: false, prioritized: false } })
    expect(wrapper.find('.poster-wrap .priority-btn').exists()).toBe(true)
    expect(wrapper.find('.acard > .priority-btn').exists()).toBe(false)
  })

  it('reflects the prioritized state and emits togglePriority on click', async () => {
    const wrapper = mount(AnimeCard, { props: { anime, starred: false, prioritized: true } })
    expect(wrapper.find('.priority-btn').classes()).toContain('active')

    await wrapper.find('.priority-btn').trigger('click')
    expect(wrapper.emitted('togglePriority')).toBeTruthy()
    expect(wrapper.emitted('togglePriority')![0]).toEqual([anime])
    // The two overlays are independent — priority must not fire star.
    expect(wrapper.emitted('toggleStar')).toBeFalsy()
  })

  it('still mounts when `prioritized` and its listener are omitted', async () => {
    // `prioritized` is optional, so a caller that has not been wired renders an
    // inert flag rather than throwing.
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    const flag = wrapper.find('.priority-btn')
    expect(flag.exists()).toBe(true)
    expect(flag.classes()).not.toContain('active')
    await flag.trigger('click')
    expect(wrapper.emitted('togglePriority')).toBeTruthy()
  })
})

// #570: a card keeps its poster offline by loading it from main's disk cache.
describe('AnimeCard — poster source (#570)', () => {
  it('uses anime-poster://<id> when the id is in the cached set', () => {
    useLibraryStore().posterIds = new Set([1])
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    expect(wrapper.find('img.poster').attributes('src')).toBe('anime-poster://1')
  })

  it('uses the remote posterUrlSmall when it is not — today', () => {
    useLibraryStore().posterIds = new Set([2])
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    expect(wrapper.find('img.poster').attributes('src')).toBe('poster.jpg')
  })

  it('switches to the cached poster once the id set loads', async () => {
    const store = useLibraryStore()
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    expect(wrapper.find('img.poster').attributes('src')).toBe('poster.jpg')
    store.posterIds = new Set([1])
    await wrapper.vm.$nextTick()
    expect(wrapper.find('img.poster').attributes('src')).toBe('anime-poster://1')
  })

  it('a cached poster that fails to load falls back to the remote URL', async () => {
    useLibraryStore().posterIds = new Set([1])
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    await wrapper.find('img.poster').trigger('error')
    expect(wrapper.find('img.poster').attributes('src')).toBe('poster.jpg')
  })
})

// #684: a remote poster that fails too (a host serving a "site moved" page)
// left a broken image with its alt text spilling over the card.
describe('AnimeCard — poster placeholder (#684)', () => {
  it('a remote poster that fails shows the placeholder instead of the <img>', async () => {
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    await wrapper.find('img.poster').trigger('error')
    expect(wrapper.find('[data-testid=poster-fallback]').exists()).toBe(true)
    expect(wrapper.find('img.poster').exists()).toBe(false)
  })

  it('local, then remote failing ends on the placeholder', async () => {
    useLibraryStore().posterIds = new Set([1])
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    await wrapper.find('img.poster').trigger('error')
    expect(wrapper.find('[data-testid=poster-fallback]').exists()).toBe(false)
    await wrapper.find('img.poster').trigger('error')
    expect(wrapper.find('[data-testid=poster-fallback]').exists()).toBe(true)
  })

  it('the <img> comes back once the poster is cached', async () => {
    const store = useLibraryStore()
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    await wrapper.find('img.poster').trigger('error')
    expect(wrapper.find('img.poster').exists()).toBe(false)
    store.posterIds = new Set([...store.posterIds, 1])
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid=poster-fallback]').exists()).toBe(false)
    expect(wrapper.find('img.poster').attributes('src')).toBe('anime-poster://1')
  })

  it('the <img> comes back for a new remote URL of the same title', async () => {
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    await wrapper.find('img.poster').trigger('error')
    await wrapper.setProps({ anime: { ...anime, posterUrlSmall: 'poster-new.jpg' } })
    expect(wrapper.find('img.poster').attributes('src')).toBe('poster-new.jpg')
  })
})

// #783: the primary's list status, a bottom-left poster pill. The card is
// store-free: the tracker name comes from the rate's own `trackerId`.
describe('AnimeCard — list status pill (#783)', () => {
  const rate = (
    status: ShikiUserRateStatus,
    episodes = 0,
    total: number | null = 12,
    trackerId: TrackerId = 'shikimori'
  ): CardListRate => ({ trackerId, status, episodes, total })

  const pill = (listRate: CardListRate | null, over: Record<string, unknown> = {}) =>
    mount(AnimeCard, { props: { anime, starred: false, listRate, ...over } }).find(
      '[data-testid="card-list-status"]'
    )

  it('planned reads "Planned"', () => {
    const p = pill(rate('planned'))
    expect(p.text()).toBe('Planned')
    expect(p.attributes('data-status')).toBe('planned')
  })

  it('watching 5 of 12 reads "Watching 5/12"', () => {
    expect(pill(rate('watching', 5)).text()).toBe('Watching 5/12')
  })

  it('rewatching shows progress too', () => {
    expect(pill(rate('rewatching', 11)).text()).toBe('Rewatching 11/12')
  })

  it('no tracker total falls back to the card’s episode count, then to "Watching 5"', () => {
    expect(pill(rate('watching', 5, null)).text()).toBe('Watching 5/24')
    expect(
      pill(rate('watching', 5, null), { anime: { ...anime, numberOfEpisodes: 0 } }).text()
    ).toBe('Watching 5')
    // A tracker total of 0 (Shikimori's airing shows) is unknown too.
    expect(pill(rate('watching', 5, 0)).text()).toBe('Watching 5/24')
  })

  it('watching with no episode in reads "Watching"', () => {
    expect(pill(rate('watching', 0)).text()).toBe('Watching')
  })

  it('completed, on hold and dropped read their label with no progress', () => {
    expect(pill(rate('completed', 12)).text()).toBe('Completed')
    expect(pill(rate('on_hold', 4)).text()).toBe('On hold')
    expect(pill(rate('dropped', 2)).text()).toBe('Dropped')
  })

  it('the tooltip and accessible name name the rate’s tracker', () => {
    const p = pill(rate('watching', 5, 12, 'anilist'))
    expect(p.attributes('title')).toBe('On your AniList list: Watching, 5 of 12 episodes')
    expect(p.attributes('aria-label')).toBe(p.attributes('title'))
    expect(pill(rate('planned')).attributes('title')).toBe('On your Shikimori list: Planned')
  })

  it('the dot carries the status colour', () => {
    expect(pill(rate('completed')).find('.ls-dot').attributes('style')).toContain('var(--st-green)')
  })

  it('sits inside .poster-wrap, not in .acard-info', () => {
    const wrapper = mount(AnimeCard, {
      props: { anime, starred: false, listRate: rate('planned') }
    })
    expect(wrapper.find('.poster-wrap [data-testid="card-list-status"]').exists()).toBe(true)
    expect(wrapper.find('.acard-info [data-testid="card-list-status"]').exists()).toBe(false)
  })

  it('guard: no prop or null draws no pill', () => {
    const wrapper = mount(AnimeCard, { props: { anime, starred: false } })
    expect(wrapper.find('[data-testid="card-list-status"]').exists()).toBe(false)
    expect(pill(null).exists()).toBe(false)
  })

  it('guard: an unavailable card draws no pill, so it never covers the drive strip', () => {
    expect(pill(rate('planned'), { unavailable: true }).exists()).toBe(false)
  })
})
