// @vitest-environment happy-dom
//
// Every renderer call that uses a title's name as a key for its files (#859),
// against the literal folder names. Moving one of them to the display name
// would strand the episodes that are already downloaded. Under every title
// language: the setting must not reach them.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import LibraryView from '../../../src/renderer/src/components/views/LibraryView.vue'
import CleanupModal from '../../../src/renderer/src/components/shared/CleanupModal.vue'
import { useOpenEpisode } from '../../../src/renderer/src/composables/use-open-episode'
import { setTitleLanguage } from '../../../src/renderer/src/composables/use-title-language'
import { usePlayerStore } from '../../../src/renderer/src/stores/player'
import { offlineApi } from '../../helpers/offline-api'
import { trackerAccounts } from '../../helpers/tracker-accounts'
import { FILE_TITLE_CASES, type FileTitleCase } from '../../helpers/file-title-cases'

const EPISODE = { id: 100, episodeFull: '1 серия', episodeInt: '1', episodeType: 'tv', isActive: 1 }

const record = (c: FileTitleCase): AnimeDetail =>
  ({
    id: 1,
    title: c.title,
    titles: c.titles,
    posterUrlSmall: 'p.jpg',
    posterUrl: 'p.jpg',
    numberOfEpisodes: 1,
    type: 'tv',
    typeTitle: 'TV',
    year: 2023,
    season: 'fall',
    myAnimeListId: 52991,
    episodes: [EPISODE]
  }) as unknown as AnimeDetail

/** Every other `window.api` method: `on…` answers an unsubscribe, the rest nothing. */
const anything = (name: string): (() => unknown) =>
  /^on[A-Z]/.test(name) ? () => () => {} : async () => undefined

function installApi(c: FileTitleCase): Record<string, ReturnType<typeof vi.fn>> {
  const detail = {
    ...EPISODE,
    translations: [
      {
        id: 500,
        type: 'subRu',
        typeKind: 'sub',
        typeLang: 'ru',
        authorsSummary: 'Studio',
        isActive: 1,
        width: 1920,
        height: 1080,
        duration: '24:00'
      }
    ]
  }
  const api: Record<string, ReturnType<typeof vi.fn>> = {
    getAnimeCache: vi.fn().mockResolvedValue(null),
    getAnime: vi.fn().mockResolvedValue({ source: 'api', data: record(c) }),
    getEpisodesBatchCached: vi.fn().mockResolvedValue({ data: [detail], source: 'cache' }),
    getEpisodesBatch: vi.fn().mockResolvedValue({ data: [detail], source: 'api' }),
    fileCheckEpisodes: vi.fn().mockResolvedValue({}),
    downloadedEpisodesGet: vi.fn().mockResolvedValue({}),
    downloadedAnimeAdd: vi.fn().mockResolvedValue(undefined),
    downloadedAnimeDelete: vi.fn().mockResolvedValue(undefined),
    downloadEnqueue: vi.fn().mockResolvedValue(undefined),
    watchProgressGetAll: vi.fn().mockResolvedValue({}),
    getSetting: vi.fn(async (key: string) =>
      key === 'token' ? 'token' : key === 'translationType' ? 'subRu' : null
    ),
    libraryGet: vi.fn().mockResolvedValue([record(c)]),
    libraryGetStatus: vi.fn().mockResolvedValue({ 1: { starred: true, downloaded: true } }),
    getCachedPosterIds: vi.fn().mockResolvedValue([]),
    libraryHas: vi.fn().mockResolvedValue(false),
    libraryGetPriority: vi.fn().mockResolvedValue([]),
    libraryIsDownloaded: vi.fn().mockResolvedValue(true),
    downloadedAnimeGetIds: vi.fn().mockResolvedValue([1]),
    autoDlGetSubscription: vi.fn().mockResolvedValue(null),
    autoDlSetSubscription: vi.fn().mockResolvedValue(null),
    shikimoriGetUser: vi.fn().mockResolvedValue({ id: 1, nickname: 'n', avatar: '' }),
    shikimoriGetRate: vi.fn().mockResolvedValue(null),
    shikimoriGetFriendsRates: vi.fn().mockResolvedValue([]),
    shikimoriGetAnimeDetails: vi.fn().mockResolvedValue({ status: 'ongoing' }),
    trackerGetFriendsRates: vi.fn().mockResolvedValue([]),
    trackerGetRate: vi.fn().mockResolvedValue(null),
    trackerGetRates: vi.fn().mockResolvedValue({ entries: [], queuedAfter: {} }),
    probeEmbedQuality: vi.fn().mockResolvedValue(1080),
    trackerGetRelated: vi.fn().mockResolvedValue([]),
    trackerListAccounts: vi.fn().mockResolvedValue(trackerAccounts({ shikimori: 'active' })),
    trackerGetDetails: vi.fn().mockResolvedValue(null),
    playerFindLocalFile: vi.fn().mockResolvedValue(null),
    playerGetStreamUrl: vi
      .fn()
      .mockResolvedValue({ streamUrl: 'u', subtitleContent: null, availableStreams: [] }),
    ffmpegCheck: vi.fn().mockResolvedValue({ available: true })
  }
  const target = { ...offlineApi().api, ...api }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => (p in t ? Reflect.get(t, p, r) : anything(String(p)))
  })
  return api
}

async function detailPage(): Promise<VueWrapper> {
  const w = mount(AnimeDetailView, {
    props: { animeId: 1 },
    global: { stubs: { CleanupModal: true } }
  })
  await flushPromises()
  return w
}

const LANGUAGES = ['russian', 'english', 'romaji'] as const
const ROWS = LANGUAGES.flatMap((language) => FILE_TITLE_CASES.map((c) => ({ ...c, language })))

describe.each(ROWS)('the key for a title’s files, in $language: $what', (c) => {
  let api: ReturnType<typeof installApi>

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubGlobal('alert', vi.fn())
    api = installApi(c)
    setTitleLanguage(c.language)
  })
  afterEach(() => setTitleLanguage(undefined))

  it('title page: looks files up, enqueues, subscribes and cleans up under it', async () => {
    const w = await detailPage()
    expect(api.fileCheckEpisodes).toHaveBeenCalled()
    for (const call of api.fileCheckEpisodes.mock.calls) expect(call[0]).toBe(c.folder)

    await w.find('[data-testid="download-all"]').trigger('click')
    await flushPromises()
    expect(api.downloadEnqueue).toHaveBeenCalledTimes(1)
    expect(api.downloadEnqueue.mock.calls[0][0]).toMatchObject([
      { translationId: 500, animeName: c.folder }
    ])

    await w.find('[data-testid="detail-auto-dl"]').trigger('click')
    await flushPromises()
    expect(api.autoDlSetSubscription.mock.calls[0][2]).toMatchObject({ animeName: c.folder })

    const cleanup = w.findAll('button').find((b) => /clean/i.test(b.text()))
    await cleanup!.trigger('click')
    expect(w.findComponent(CleanupModal).props('animeName')).toBe(c.folder)
    w.unmount()
  })

  it('Library: deletes it', async () => {
    const w = mount(LibraryView)
    await flushPromises()
    await w.find('.delete-folder-btn').trigger('click')
    await flushPromises()
    expect(api.downloadedAnimeDelete).toHaveBeenCalledWith(1, c.folder)
    w.unmount()
  })

  it('opening an episode: looks the file up and hands it to the player', async () => {
    api.downloadedEpisodesGet.mockResolvedValue({
      '1': [{ translationId: 500, translationType: 'subRu', author: 'Studio', quality: 1080 }]
    })
    const r = await useOpenEpisode().openEpisode({ animeId: 1, episodeInt: '1' })
    expect(r).toEqual({ ok: true })
    expect(api.playerFindLocalFile.mock.calls[0][0]).toBe(c.folder)
    expect(usePlayerStore().playerState!.animeName).toBe(c.folder)
  })
})
