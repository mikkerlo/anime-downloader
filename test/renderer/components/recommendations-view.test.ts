// @vitest-environment happy-dom
// RecommendationsView (#711): the feed from the resolved `forYou` source,
// through `trackerGetRecommendations` (mount without `force`, Refresh with it).
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import RecommendationsView from '../../../src/renderer/src/components/views/RecommendationsView.vue'
import { accountsState, trackersApi } from '../../helpers/trackers-api'

function rec(malId: number, over: Partial<RecommendationEntry> = {}): RecommendationEntry {
  return {
    malId,
    animeId: malId,
    title: `Title ${malId}`,
    posterUrl: `https://img/${malId}.jpg`,
    kind: 'tv',
    communityScore: 7.5,
    reason: 'Because you liked «Seed»',
    ...over
  }
}

let getRecommendations: Mock
let shikimoriGetRecommendations: Mock

function stub(source: TrackerId | null, entries: RecommendationEntry[] | null): void {
  getRecommendations = vi.fn(async () => ({ trackerId: source, entries }))
  shikimoriGetRecommendations = vi.fn(async () => entries)
  const target = {
    ...trackersApi({ accounts: accountsState(source ? [source] : []) }).api,
    trackerGetRecommendations: getRecommendations,
    shikimoriGetRecommendations,
    shikimoriGetUser: vi.fn(async () => null)
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, prop, recv) => (prop in t ? Reflect.get(t, prop, recv) : () => () => {})
  })
}

async function mountView() {
  const w = mount(RecommendationsView)
  await flushPromises()
  return w
}

const titles = (w: Awaited<ReturnType<typeof mountView>>) =>
  w.findAll('.acard-title').map((n) => n.text())

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('RecommendationsView — the forYou source (#711)', () => {
  it('AniList source: the feed renders, the airing row first', async () => {
    stub('anilist', [rec(2, { airing: true, reason: 'Airing now · x' }), rec(1)])
    const w = await mountView()
    expect(titles(w)).toEqual(['Title 2', 'Title 1'])
    expect(w.findAll('.section-title').map((n) => n.text())).toEqual([
      'Airing now for you',
      'More for you'
    ])
    expect(shikimoriGetRecommendations).not.toHaveBeenCalled()
  })

  it('MyAnimeList source: the feed renders', async () => {
    stub('mal', [rec(5114), rec(21)])
    const w = await mountView()
    expect(titles(w)).toEqual(['Title 5114', 'Title 21'])
    expect(w.find('.sub').text()).toBe('· 2 picks')
  })

  it('no source: the not-connected state names every tracker that can be the source', async () => {
    // As the Friends page's copy (#712): the trackers its row can render.
    stub(null, null)
    const w = await mountView()
    expect(w.find('.empty-state p').text()).toBe(
      'Connect Shikimori, AniList or MyAnimeList in Settings to get personalized recommendations.'
    )
    expect(titles(w)).toEqual([])
  })

  it('the Shikimori empty-state copy is unchanged, and an AniList one names AniList', async () => {
    stub('shikimori', [])
    let w = await mountView()
    expect(w.find('.empty-state p').text()).toBe(
      "Rate a few shows on the Shikimori tab and we'll suggest what to watch next."
    )
    w.unmount()
    setActivePinia(createPinia())
    stub('anilist', [])
    w = await mountView()
    expect(w.find('.empty-state p').text()).toBe(
      "Rate a few shows on the AniList tab and we'll suggest what to watch next."
    )
  })

  it('a failed AniList or MAL build with nothing shown reads as an error, not an empty list; Shikimori keeps today’s copy', async () => {
    stub('anilist', null)
    let w = await mountView()
    expect(w.find('.empty-state p').text()).toBe(
      "Couldn't load recommendations from AniList. Try Refresh."
    )
    w.unmount()
    setActivePinia(createPinia())
    stub('shikimori', null)
    w = await mountView()
    expect(w.find('.empty-state p').text()).toBe(
      "Rate a few shows on the Shikimori tab and we'll suggest what to watch next."
    )
  })

  it('a failed Refresh keeps the feed on screen', async () => {
    stub('mal', [rec(5114)])
    const w = await mountView()
    getRecommendations.mockResolvedValueOnce({ trackerId: 'mal', entries: null })
    await w.find('button.icon-btn').trigger('click')
    await flushPromises()
    expect(titles(w)).toEqual(['Title 5114'])
  })

  it('mount reads without force; Refresh passes force: true', async () => {
    stub('anilist', [rec(1)])
    const w = await mountView()
    expect(getRecommendations.mock.calls).toEqual([[{}]])
    await w.find('button.icon-btn').trigger('click')
    await flushPromises()
    expect(getRecommendations.mock.calls).toEqual([[{}], [{ force: true }]])
  })
})
