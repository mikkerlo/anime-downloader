// @vitest-environment happy-dom
// The Activity history page (#864): what it reads and when, its states, the
// sentinel, and the rows.
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ActivityHistoryView from '../../../src/renderer/src/components/views/ActivityHistoryView.vue'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { MAX_HISTORY_PAGES } from '../../../src/shared/trackers/history'
import { offlineApi, type OfflineApi } from '../../helpers/offline-api'
import {
  accountsState,
  trackerEntry,
  trackersApi,
  type TrackersApi
} from '../../helpers/trackers-api'

const NOW = new Date(2026, 11, 23, 15, 0)
const at = (day: number, hour: number): string => new Date(2026, 11, day, hour).toISOString()

function row(id: number, over: Partial<TrackerHistoryEntry> = {}): TrackerHistoryEntry {
  return {
    source: 'shikimori',
    id,
    createdAt: at(23, 10),
    action: { kind: 'episodes', episodes: [5] },
    malId: id,
    animeName: `Anime ${id}`,
    animeImage: 'i.jpg',
    smotretAnime: { id: id * 10, title: `Anime ${id}`, posterUrlSmall: 'p.jpg' } as never,
    titleUrl: `https://shikimori.io/animes/${id}`,
    ...over
  }
}

function result(
  data: TrackerHistoryEntry[],
  over: Partial<TrackerHistoryResult> = {}
): TrackerHistoryResult {
  return {
    trackerId: 'shikimori',
    page: 1,
    data,
    hasMore: false,
    fetchedAt: Date.now(),
    stale: false,
    status: 'ok',
    ...over
  }
}

let observed: { fire: () => void; live: boolean }[] = []
class FakeObserver {
  private readonly entry: { fire: () => void; live: boolean }
  constructor(cb: (records: { isIntersecting: boolean }[]) => void) {
    this.entry = { fire: () => cb([{ isIntersecting: true }]), live: true }
    observed.push(this.entry)
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    this.entry.live = false
  }
}
/** The sentinel is on screen. */
async function nearEnd(): Promise<void> {
  observed.find((o) => o.live)?.fire()
  await flushPromises()
}

let get: Mock
let openExternal: Mock
let offline: OfflineApi
let trackers: TrackersApi
let wrapper: VueWrapper | null = null

function stub(
  opts: {
    connected?: TrackerId[]
    primary?: TrackerId
    mode?: OfflineMode
    rates?: Partial<Record<TrackerId, TrackerRateEntry[]>>
  } = {}
): void {
  const connected = opts.connected ?? ['shikimori']
  offline = offlineApi(opts.mode)
  trackers = trackersApi({ accounts: accountsState(connected, opts.primary), rates: opts.rates })
  const target = {
    ...offline.api,
    ...trackers.api,
    trackerGetHistory: get,
    shellOpenExternal: openExternal
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, prop, recv) => (prop in t ? Reflect.get(t, prop, recv) : () => () => {})
  })
}

async function open(): Promise<VueWrapper> {
  useLibraryStore().navigate('activity-history')
  wrapper = mount(ActivityHistoryView, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

const texts = (w: VueWrapper, id: string): string[] =>
  w.findAll(`[data-testid="${id}"]`).map((e) => e.text())
const has = (w: VueWrapper, id: string): boolean => w.find(`[data-testid="${id}"]`).exists()
const click = async (w: VueWrapper, label: string): Promise<void> => {
  await w
    .findAll('button')
    .find((b) => b.text() === label)!
    .trigger('click')
  await flushPromises()
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.stubGlobal('IntersectionObserver', FakeObserver)
  observed = []
  get = vi.fn(async () => result([row(1)]))
  openExternal = vi.fn(async () => true)
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('when it reads', () => {
  it('a hidden page never asks, whatever happens around it', async () => {
    stub({ mode: 'offline-auto' })
    const library = useLibraryStore()
    wrapper = mount(ActivityHistoryView)
    await flushPromises()
    offline.emit('online')
    trackers.emitAccounts(accountsState(['shikimori', 'anilist'], 'anilist'))
    await flushPromises()
    // A title open over the page hides it too.
    library.openAnimeIn('activity-history', 5)
    await flushPromises()
    expect(get).not.toHaveBeenCalled()

    library.navigateToRoot('activity-history')
    await flushPromises()
    expect(get.mock.calls).toEqual([['anilist', 1]])
  })

  it('coming back reads page 1 again only after two minutes', async () => {
    stub()
    await open()
    const library = useLibraryStore()
    const revisit = async (): Promise<void> => {
      library.navigate('home')
      await flushPromises()
      library.navigate('activity-history')
      await flushPromises()
    }
    vi.setSystemTime(NOW.getTime() + 60_000)
    await revisit()
    expect(get).toHaveBeenCalledTimes(1)
    vi.setSystemTime(NOW.getTime() + 121_000)
    await revisit()
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('back online after a snapshot: one read, which replaces the edited row', async () => {
    stub({ mode: 'offline-auto' })
    get.mockResolvedValueOnce(result([row(1)], { stale: true }))
    const w = await open()
    expect(has(w, 'history-stamp')).toBe(true)
    get.mockResolvedValue(result([row(1, { action: { kind: 'episodes', episodes: [5, 6] } })]))
    offline.emit('online')
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(2)
    expect(texts(w, 'history-action')).toEqual(['Watched episodes 5 and 6'])
    expect(has(w, 'history-stamp')).toBe(false)
  })

  it('another account on the same tracker starts from nothing', async () => {
    stub()
    const w = await open()
    get.mockResolvedValue(result([row(2)]))
    const next = accountsState(['shikimori'])
    next.accounts[0].user!.id = 99
    trackers.emitAccounts(next)
    await flushPromises()
    expect(w.findAll('.row-title').map((e) => e.text())).toEqual(['Anime 2'])
  })
})

describe('the rows', () => {
  it('are grouped by day, with the action in words', async () => {
    stub()
    get.mockResolvedValue(
      result([
        row(3, { action: { kind: 'added' } }),
        row(2, { createdAt: at(22, 9), action: { kind: 'status', status: 'watching' } }),
        row(1, { createdAt: at(21, 9) })
      ])
    )
    const w = await open()
    expect(w.findAll('.day h3').map((h) => h.text())).toEqual([
      'Today',
      'Yesterday',
      'Monday, 21 December'
    ])
    expect(texts(w, 'history-action')).toEqual([
      'Added to list',
      'Status: Watching',
      'Watched episode 5'
    ])
    expect(w.find('time').text()).toBe('10:00')
  })

  it('are sorted by creation before the grouping: one folded after midnight splits no day', async () => {
    stub()
    // Shikimori's order is by the last edit: row 1 was edited after midnight.
    get.mockResolvedValue(
      result([
        row(1, { createdAt: at(22, 23) }),
        row(3, { createdAt: at(23, 0) }),
        row(2, { createdAt: at(22, 20) })
      ])
    )
    const w = await open()
    expect(w.findAll('.day h3').map((h) => h.text())).toEqual(['Today', 'Yesterday'])
    expect(w.findAll('.row-title').map((e) => e.text())).toEqual(['Anime 3', 'Anime 1', 'Anime 2'])
  })

  it('open the title in the app, or its tracker page when the app has no such title', async () => {
    stub()
    const known = row(2)
    get.mockResolvedValue(result([known, row(1, { smotretAnime: null })]))
    const w = await open()
    const openAnime = vi.spyOn(useLibraryStore(), 'openAnime').mockImplementation(() => {})
    const [first, second] = w.findAll('[data-testid="history-row"]')
    await first.trigger('click')
    expect(openAnime.mock.calls).toEqual([[20, undefined, known.smotretAnime]])
    await second.trigger('click')
    expect(openExternal.mock.calls).toEqual([['https://shikimori.io/animes/1']])
    expect(openAnime).toHaveBeenCalledTimes(1)
  })

  it('an unknown action is text, whatever it holds', async () => {
    stub()
    const text = '<img src=x onerror=alert(1)>'
    get.mockResolvedValue(result([row(1, { action: { kind: 'other', text } })]))
    const w = await open()
    expect(texts(w, 'history-action')).toEqual([text])
    expect(w.find('.row-detail img').exists()).toBe(false)
  })
})

describe('Recently added', () => {
  const added = (id: number, over: Partial<TrackerHistoryEntry> = {}): TrackerHistoryEntry =>
    row(id, { action: { kind: 'added' }, ...over })

  it('says each title’s status now, and nothing for one without a MAL id', async () => {
    stub({ rates: { shikimori: [trackerEntry('shikimori', 3, 'completed')] } })
    get.mockResolvedValue(result([added(3), added(2), added(1, { malId: null })]))
    const w = await open()
    expect(has(w, 'history-pill')).toBe(false)
    await click(w, 'Recently added')
    expect(
      w
        .findAll('[data-testid="history-row"]')
        .map((r) => r.find('[data-testid="history-pill"]'))
        .map((p) => (p.exists() ? p.text() : null))
    ).toEqual(['Completed', 'Not on your list', null])
  })

  it('says nothing before the tracker’s rates have loaded', async () => {
    stub()
    let answer: (s: TrackerRatesSnapshot) => void = () => {}
    trackers.api.trackerGetRates.mockImplementation(() => new Promise((r) => (answer = r)))
    get.mockResolvedValue(result([added(3)]))
    const w = await open()
    await click(w, 'Recently added')
    expect(texts(w, 'history-row')).toHaveLength(1)
    expect(has(w, 'history-pill')).toBe(false)
    answer({ trackerId: 'shikimori', entries: [], queuedAfter: {} })
    await flushPromises()
    expect(texts(w, 'history-pill')).toEqual(['Not on your list'])
  })
})

describe('the tracker', () => {
  it('one source: its name; two: a picker, reset when the picked one disconnects', async () => {
    stub()
    const w = await open()
    expect(w.find('select').exists()).toBe(false)
    expect(texts(w, 'history-tracker')).toEqual(['Shikimori'])

    trackers.emitAccounts(accountsState(['shikimori', 'anilist', 'mal'], 'shikimori'))
    await flushPromises()
    expect(w.findAll('option').map((o) => o.text())).toEqual(['Shikimori (primary)', 'AniList'])
    get.mockResolvedValue(result([row(9)], { trackerId: 'anilist' }))
    await w.find('select').setValue('anilist')
    await flushPromises()
    expect(get).toHaveBeenLastCalledWith('anilist', 1)
    expect(w.findAll('.pill-tab').map((b) => b.text())).toEqual([
      'All',
      'Recently added',
      'Episodes',
      'Status'
    ])

    trackers.emitAccounts(accountsState(['shikimori'], 'shikimori'))
    await flushPromises()
    expect(texts(w, 'history-tracker')).toEqual(['Shikimori'])
    expect(w.findAll('.row-title').map((e) => e.text())).toEqual(['Anime 1'])
  })

  it('a filter the other tracker lacks goes back to All', async () => {
    stub({ connected: ['shikimori', 'anilist'] })
    const w = await open()
    await click(w, 'Scores')
    await w.find('select').setValue('anilist')
    await flushPromises()
    expect(w.find('.pill-tab.active').text()).toBe('All')
  })

  it.each([
    [['mal'] as TrackerId[], "MyAnimeList doesn't keep a list history", 'tracker-list'],
    [[] as TrackerId[], 'Connect Shikimori or AniList', 'settings']
  ])('none of %j keeps one: says so', async (connected, text, view) => {
    stub({ connected })
    const w = await open()
    expect(w.find('[data-testid="history-no-source"]').text()).toContain(text)
    await w.find('[data-testid="history-no-source"] button').trigger('click')
    expect(useLibraryStore().currentView).toBe(view)
    expect(get).not.toHaveBeenCalled()
  })
})

describe('the states', () => {
  it('offline with no snapshot', async () => {
    stub({ mode: 'offline-auto' })
    get.mockResolvedValue(result([], { stale: true, fetchedAt: null }))
    const w = await open()
    expect(w.find('[data-testid="offline-notice"]').text()).toContain(
      'History needs an internet connection'
    )
    expect(has(w, 'history-empty')).toBe(false)
  })

  it('a snapshot has neither a next page nor an end', async () => {
    stub({ mode: 'offline-auto' })
    get.mockResolvedValue(result([row(1)], { stale: true, fetchedAt: NOW.getTime() - 180_000 }))
    const w = await open()
    expect(texts(w, 'history-stamp')).toEqual(['Last updated 3 min ago'])
    expect(has(w, 'history-load-more')).toBe(false)
    expect(has(w, 'history-end')).toBe(false)
  })

  it('a failure with a snapshot keeps the rows; Retry reads again', async () => {
    stub()
    get.mockResolvedValueOnce(result([row(1)], { stale: true, status: 'error', error: 'boom' }))
    const w = await open()
    expect(texts(w, 'history-row')).toHaveLength(1)
    expect(w.find('[data-testid="history-error"]').text()).toContain('boom')
    await click(w, 'Retry')
    expect(has(w, 'history-error')).toBe(false)
  })

  it('a failure with nothing saved', async () => {
    stub()
    get.mockResolvedValue(
      result([], { stale: true, fetchedAt: null, status: 'error', error: 'boom' })
    )
    const w = await open()
    expect(w.find('[data-testid="history-load-error"]').text()).toContain(
      "Couldn't load your history. boom"
    )
    get.mockRejectedValue(new Error("Error invoking remote method 'x': Error: gone"))
    await click(w, 'Retry')
    expect(w.find('[data-testid="history-load-error"]').text()).toContain('history. gone')
  })

  it('an expired session keeps the rows and offers the sign-in', async () => {
    stub()
    get.mockResolvedValue(
      result([row(1)], { stale: true, status: 'error', error: 'x', sessionExpired: true })
    )
    const w = await open()
    expect(texts(w, 'history-row')).toHaveLength(1)
    expect(w.find('[data-testid="history-error"]').text()).toContain('Shikimori: session expired')
    await click(w, 'Sign in again')
    expect(useLibraryStore().pendingSettingsTrackerId).toBe('shikimori')
  })

  it('a failed refresh keeps every loaded row, and pages on once it is read again', async () => {
    stub()
    get.mockResolvedValueOnce(result([row(3)], { hasMore: true }))
    get.mockResolvedValueOnce(result([row(2)], { page: 2, hasMore: true }))
    const w = await open()
    await click(w, 'Load more')
    get.mockResolvedValueOnce(result([row(3)], { stale: true, status: 'error', error: 'boom' }))
    await click(w, 'Refresh')
    expect(texts(w, 'history-row')).toHaveLength(2)
    expect(has(w, 'history-error')).toBe(true)
    // Page 1 is a snapshot now, so what follows the rows is unknown again.
    expect(has(w, 'history-load-more')).toBe(false)
    get.mockResolvedValueOnce(result([row(3)], { hasMore: true }))
    await click(w, 'Retry')
    expect(texts(w, 'history-row')).toHaveLength(2)
    expect(has(w, 'history-load-more')).toBe(true)
  })

  it('no history at all', async () => {
    stub()
    get.mockResolvedValue(result([]))
    const w = await open()
    expect(texts(w, 'history-empty')).toEqual(['No list activity on Shikimori yet.'])
    expect(has(w, 'history-end')).toBe(false)
  })
})

describe('paging', () => {
  /** Endless pages of one row each: page n has row 1000 - n. */
  const endless = (): void => {
    get.mockImplementation(async (_id: TrackerId, page: number) =>
      result([row(1000 - page)], { page, hasMore: true })
    )
  }
  const pages = (): number[] => get.mock.calls.map((c) => c[1] as number)

  it('shows a row two pages share once, and says where the history ends', async () => {
    stub()
    get.mockResolvedValueOnce(result([row(3), row(2)], { hasMore: true }))
    get.mockResolvedValueOnce(result([row(2), row(1, { createdAt: at(20, 9) })], { page: 2 }))
    const w = await open()
    expect(has(w, 'history-end')).toBe(false)
    await click(w, 'Load more')
    expect(w.findAll('.row-title').map((e) => e.text())).toEqual(['Anime 3', 'Anime 2', 'Anime 1'])
    expect(texts(w, 'history-end')).toEqual([
      "That's all Shikimori keeps, back to Sunday, 20 December."
    ])
  })

  it('a failed page keeps the rows; Retry asks for the same page', async () => {
    stub()
    get.mockResolvedValueOnce(result([row(3)], { hasMore: true }))
    get.mockResolvedValueOnce(
      result([], { page: 2, fetchedAt: null, status: 'error', error: 'boom' })
    )
    const w = await open()
    await click(w, 'Load more')
    expect(texts(w, 'history-row')).toHaveLength(1)
    expect(w.find('[data-testid="history-more-error"]').text()).toContain('boom')
    get.mockResolvedValueOnce(result([row(2)], { page: 2 }))
    await click(w, 'Retry')
    expect(pages()).toEqual([1, 2, 2])
    expect(texts(w, 'history-row')).toHaveLength(2)
  })

  it('the sentinel reads three pages, then waits for a scroll', async () => {
    stub()
    endless()
    const w = await open()
    for (let i = 0; i < 6; i++) await nearEnd()
    expect(pages()).toEqual([1, 2, 3, 4])
    await click(w, 'Load more')
    await nearEnd()
    expect(pages()).toEqual([1, 2, 3, 4, 5])
    await w.find('.body').trigger('scroll')
    await nearEnd()
    expect(pages()).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('offline it asks for no more pages, and goes on once back', async () => {
    stub()
    endless()
    const w = await open()
    offline.emit('offline-auto')
    await flushPromises()
    expect(has(w, 'history-load-more')).toBe(false)
    await nearEnd()
    expect(pages()).toEqual([1])
    offline.emit('online')
    await flushPromises()
    await nearEnd()
    expect(pages()).toEqual([1, 2])
    expect(has(w, 'history-more-error')).toBe(false)
  })

  it('the sentinel reads nothing once the page is hidden', async () => {
    stub()
    endless()
    await open()
    useLibraryStore().navigate('home')
    await nearEnd()
    expect(pages()).toEqual([1])
  })

  it('a page emptied by the adult filter isn’t the end', async () => {
    stub({ connected: ['anilist'] })
    get.mockResolvedValueOnce(result([], { trackerId: 'anilist', hasMore: true }))
    get.mockResolvedValueOnce(result([row(1)], { trackerId: 'anilist', page: 2 }))
    const w = await open()
    expect(w.text()).not.toContain('No list activity')
    await nearEnd()
    expect(texts(w, 'history-row')).toHaveLength(1)
    expect(w.find('[data-testid="history-end"]').text()).toMatch(/^That's the last page/)
  })

  it(`stops at page ${MAX_HISTORY_PAGES} with a link to the tracker’s own page`, async () => {
    stub()
    endless()
    const w = await open()
    for (let i = 1; i < MAX_HISTORY_PAGES; i++) await click(w, 'Load more')
    expect(pages()).toHaveLength(MAX_HISTORY_PAGES)
    expect(has(w, 'history-load-more')).toBe(false)
    await w.find('[data-testid="history-older"]').trigger('click')
    expect(openExternal).toHaveBeenCalledWith('https://shikimori.io/shikimori/history')
  })

  it('a refresh that shares no row starts paging over', async () => {
    stub()
    get.mockResolvedValueOnce(result([row(3)], { hasMore: true }))
    get.mockResolvedValueOnce(result([row(2)], { page: 2, hasMore: true }))
    const w = await open()
    await click(w, 'Load more')
    get.mockResolvedValue(result([row(90)], { hasMore: true }))
    await click(w, 'Refresh')
    expect(w.findAll('.row-title').map((e) => e.text())).toEqual(['Anime 90'])
    await click(w, 'Load more')
    expect(pages()).toEqual([1, 2, 1, 2])
  })

  it('a refresh that lost a row reads the last page again: the next one moved up', async () => {
    stub()
    get.mockResolvedValueOnce(result([row(6), row(5)], { hasMore: true }))
    get.mockResolvedValueOnce(result([row(4), row(3)], { page: 2, hasMore: true }))
    const w = await open()
    await click(w, 'Load more')
    // Row 6 was removed: page 1 is now 5, 4 and page 2 is 3, 2.
    get.mockResolvedValueOnce(result([row(5), row(4)], { hasMore: true }))
    await click(w, 'Refresh')
    get.mockResolvedValueOnce(result([row(3), row(2)], { page: 2, hasMore: true }))
    await click(w, 'Load more')
    expect(pages()).toEqual([1, 2, 1, 2])
    expect(w.findAll('.row-title').map((e) => e.text())).toEqual([
      'Anime 5',
      'Anime 4',
      'Anime 3',
      'Anime 2'
    ])
  })

  it('a page asked for before a refresh started over is dropped', async () => {
    stub()
    get.mockResolvedValueOnce(result([row(3)], { hasMore: true }))
    let late: (r: TrackerHistoryResult) => void = () => {}
    get.mockImplementationOnce(() => new Promise((r) => (late = r)))
    const w = await open()
    await click(w, 'Load more')
    get.mockResolvedValueOnce(result([row(90)], { hasMore: true }))
    await click(w, 'Refresh')
    late(result([row(2)], { page: 2 }))
    await flushPromises()
    expect(w.findAll('.row-title').map((e) => e.text())).toEqual(['Anime 90'])
    expect(has(w, 'history-load-more')).toBe(true)
  })
})
