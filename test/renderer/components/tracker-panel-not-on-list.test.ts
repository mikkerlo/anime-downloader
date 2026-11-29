// @vitest-environment happy-dom
// A title the primary tracker has no row for (#770): the rate panel says so,
// selects no status, and adds the title only on an explicit status choice.
// A failed read is not a "no row" answer, so it keeps the plain disabled Save.
// The full detail view with the real useTrackerRate, once per primary.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import { offlineApi } from '../../helpers/offline-api'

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

const MAL_ID = 5114
const PRIMARIES: TrackerId[] = ['shikimori', 'anilist', 'mal']

function detail(): AnimeDetail {
  return {
    id: 1,
    title: 'Test Anime',
    titles: { romaji: 'Tesuto' },
    posterUrlSmall: 'poster.jpg',
    posterUrl: 'poster.jpg',
    myAnimeListId: MAL_ID,
    numberOfEpisodes: 12,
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
    ]
  } as unknown as AnimeDetail
}

function account(trackerId: TrackerId, signedIn: boolean): TrackerAccount {
  return {
    trackerId,
    user: signedIn ? { id: 7, nickname: `${trackerId}-user`, avatar: null } : null,
    hasCredentials: signedIn,
    sessionExpired: false,
    needsSetup: false,
    credentialState: signedIn ? 'ok' : 'none'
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

type GetRate = (trackerId: TrackerId, malId: number) => Promise<TrackerRateResult | null>

/** `primary` is the one signed-in tracker; `getRate` answers its read. */
function installApi(primary: TrackerId, getRate: GetRate) {
  const api = {
    getAnimeCache: vi.fn().mockResolvedValue(null),
    getAnime: vi.fn().mockResolvedValue({ source: 'api', data: detail() }),
    getEpisodesBatchCached: vi.fn().mockResolvedValue({ data: [], source: 'cache' }),
    getEpisodesBatch: vi.fn().mockResolvedValue({ data: [] }),
    fileCheckEpisodes: vi.fn().mockResolvedValue({}),
    downloadedEpisodesGet: vi.fn().mockResolvedValue({}),
    watchProgressGetAll: vi.fn().mockResolvedValue({}),
    probeEmbedQuality: vi.fn().mockResolvedValue(null),
    getSetting: vi.fn().mockResolvedValue(false),
    libraryHas: vi.fn().mockResolvedValue(false),
    libraryGetPriority: vi.fn().mockResolvedValue([]),
    libraryIsDownloaded: vi.fn().mockResolvedValue(false),
    autoDlGetSubscription: vi.fn().mockResolvedValue(null),
    shikimoriGetUser: vi
      .fn()
      .mockResolvedValue(primary === 'shikimori' ? { id: 7, nickname: 'shikimori-user' } : null),
    shikimoriGetAnimeDetails: vi.fn().mockResolvedValue(null),
    shikimoriGetSyncStatus: vi.fn().mockResolvedValue({ state: 'idle', queueLength: 0 }),
    shikimoriGetOfflineQueueLength: vi.fn().mockResolvedValue(0),
    shikimoriGetRate: vi.fn().mockResolvedValue(null),
    shikimoriUpdateRate: vi.fn().mockResolvedValue(null),
    trackerGetRelated: vi.fn().mockResolvedValue([]),
    trackerListAccounts: vi.fn().mockResolvedValue({
      accounts: PRIMARIES.map((t) => account(t, t === primary)),
      primary,
      mirror: {},
      featureSources: {},
      newTrackerCardsEnabled: false
    } satisfies TrackerAccountsState),
    trackerGetRates: vi.fn(async (trackerId: TrackerId) => ({
      trackerId,
      entries: [],
      queuedAfter: {}
    })),
    trackerGetSyncStatus: vi.fn().mockResolvedValue(syncStatus()),
    trackerGetOfflineQueueLength: vi.fn().mockResolvedValue(0),
    trackerGetRate: vi.fn(getRate),
    trackerUpdateRate: vi.fn(async (_malId: number, change: TrackerRateValues) => change),
    trackerCopyFromPrimary: vi.fn().mockResolvedValue(null),
    trackerGetFriendsRates: vi.fn().mockResolvedValue([])
  }
  const target = { ...offlineApi().api, ...api }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => (p in t ? Reflect.get(t, p, r) : () => makeThenable())
  })
  return api
}

const noRow: GetRate = async () => ({ values: null, stale: false })

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(AnimeDetailView, { props: { animeId: 1 } })
  await flushPromises()
  return wrapper
}

const notOnList = (w: VueWrapper) => w.find('[data-testid="tracker-not-on-list"]')
const hint = (w: VueWrapper) => w.find('[data-testid="tracker-add-hint"]')
const saveBtn = (w: VueWrapper) => w.find('.sk-save-btn')
const segment = (w: VueWrapper, label: string) =>
  w.findAll('.status-seg button').find((b) => b.text() === label)!
const scoreBtn = (w: VueWrapper, n: number) =>
  w.findAll('.score-pick button').find((b) => b.text() === String(n))!

beforeEach(() => {
  setActivePinia(createPinia())
})

describe.each(PRIMARIES)('TrackerPanel: a title not on the %s list (#770)', (primary) => {
  it('shows "Not on your list", no selected status, and a disabled "Add to list"', async () => {
    const api = installApi(primary, noRow)
    const w = await mountView()
    expect(api.trackerGetRate).toHaveBeenCalledWith(primary, MAL_ID)

    expect(notOnList(w).exists()).toBe(true)
    expect(notOnList(w).text()).toBe('Not on your list')
    expect(w.findAll('.status-seg button')).toHaveLength(6)
    expect(w.find('.status-seg button.on').exists()).toBe(false)
    expect(saveBtn(w).text()).toBe('Add to list')
    expect(saveBtn(w).attributes('disabled')).toBeDefined()
    expect(hint(w).text()).toBe('Pick a status to add this title')
    w.unmount()
  })

  it('opening the page writes nothing', async () => {
    const api = installApi(primary, noRow)
    const w = await mountView()
    await flushPromises()
    expect(api.trackerUpdateRate).not.toHaveBeenCalled()
    expect(api.trackerCopyFromPrimary).not.toHaveBeenCalled()
    expect(api.shikimoriUpdateRate).not.toHaveBeenCalled()
    w.unmount()
  })

  it('Save with no status picked writes nothing', async () => {
    const api = installApi(primary, noRow)
    const w = await mountView()
    await scoreBtn(w, 7).trigger('click')
    expect(scoreBtn(w, 7).classes()).toContain('on')
    await saveBtn(w).trigger('click')
    await flushPromises()
    expect(api.trackerUpdateRate).not.toHaveBeenCalled()
    expect(notOnList(w).exists()).toBe(true)
    w.unmount()
  })

  it('the first explicit status choice creates the entry, and the panel turns normal', async () => {
    const api = installApi(primary, noRow)
    const w = await mountView()
    await segment(w, 'Watching').trigger('click')
    expect(w.find('.status-seg button.on').text()).toBe('Watching')
    expect(saveBtn(w).text()).toBe('Add to list')
    expect(saveBtn(w).attributes('disabled')).toBeUndefined()
    expect(hint(w).exists()).toBe(false)
    expect(api.trackerUpdateRate).not.toHaveBeenCalled()

    await saveBtn(w).trigger('click')
    await flushPromises()
    expect(api.trackerUpdateRate).toHaveBeenCalledTimes(1)
    expect(api.trackerUpdateRate).toHaveBeenCalledWith(MAL_ID, {
      status: 'watching',
      episodes: 0,
      score: 0,
      rewatches: 0
    })
    expect(notOnList(w).exists()).toBe(false)
    expect(saveBtn(w).text()).toBe('Save')
    expect(w.find('.status-seg button.on').text()).toBe('Watching')
    w.unmount()
  })

  it('an episode count pre-selects Watching and writes nothing until "Add to list"', async () => {
    const api = installApi(primary, noRow)
    const w = await mountView()
    await w.find('#shiki-ep').setValue('3')
    expect(w.find('.status-seg button.on').text()).toBe('Watching')
    expect(saveBtn(w).text()).toBe('Add to list')
    expect(notOnList(w).exists()).toBe(true)
    await flushPromises()
    expect(api.trackerUpdateRate).not.toHaveBeenCalled()
    w.unmount()
  })

  // #770 review: a failed read must not invite an add over a row it couldn't read.
  it('a rejected read shows no "Not on your list" and keeps Save, disabled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const api = installApi(primary, () => Promise.reject(new Error('offline, no cache')))
    const w = await mountView()
    expect(api.trackerGetRate).toHaveBeenCalledWith(primary, MAL_ID)
    expect(notOnList(w).exists()).toBe(false)
    expect(hint(w).exists()).toBe(false)
    expect(w.find('.status-seg button.on').exists()).toBe(false)
    expect(saveBtn(w).text()).toBe('Save')
    expect(saveBtn(w).attributes('disabled')).toBeDefined()
    await saveBtn(w).trigger('click')
    await flushPromises()
    expect(api.trackerUpdateRate).not.toHaveBeenCalled()
    w.unmount()
  })

  it('a null read shows no "Not on your list" and keeps Save, disabled', async () => {
    installApi(primary, async () => null)
    const w = await mountView()
    expect(notOnList(w).exists()).toBe(false)
    expect(saveBtn(w).text()).toBe('Save')
    expect(saveBtn(w).attributes('disabled')).toBeDefined()
    w.unmount()
  })

  it('an on-list title is unchanged: its status selected, no line, "Save"', async () => {
    installApi(primary, async () => ({
      values: { status: 'planned', episodes: 0, score: 0, rewatches: 0 },
      stale: false
    }))
    const w = await mountView()
    expect(notOnList(w).exists()).toBe(false)
    expect(w.find('.status-seg button.on').text()).toBe('Planned')
    expect(saveBtn(w).text()).toBe('Save')
    expect(saveBtn(w).attributes('disabled')).toBeUndefined()
    w.unmount()
  })
})
