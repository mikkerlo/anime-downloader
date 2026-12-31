// @vitest-environment happy-dom
//
// Every renderer call that uses a title's name as a key for its files (#859),
// against the literal folder names. Moving one of them to the display name
// would strand the episodes that are already downloaded. Under every title
// language: the setting must not reach them.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import fs from 'node:fs'
import path from 'node:path'
import AnimeDetailView from '../../../src/renderer/src/components/views/AnimeDetailView.vue'
import LibraryView from '../../../src/renderer/src/components/views/LibraryView.vue'
import CleanupModal from '../../../src/renderer/src/components/shared/CleanupModal.vue'
import DriveEpisodes from '../../../src/renderer/src/components/shared-library/DriveEpisodes.vue'
import { useOpenEpisode } from '../../../src/renderer/src/composables/use-open-episode'
import { setTitleLanguage } from '../../../src/renderer/src/composables/use-title-language'
import { useDownloadsStore } from '../../../src/renderer/src/stores/downloads'
import { usePlayerStore } from '../../../src/renderer/src/stores/player'
import { usePlayerEngineStore } from '../../../src/renderer/src/stores/player-engine'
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

  // The player's `animeName` is the name Watch Together announces (#860), so
  // every way into the player hands it the same one. `OPENERS` below counts them.
  describe('every way into the player hands it the name', () => {
    beforeEach(() => {
      const setting = api.getSetting.getMockImplementation() as (key: string) => Promise<unknown>
      api.getSetting.mockImplementation(async (key: string) =>
        key === 'playerMode' ? 'builtin' : setting(key)
      )
      usePlayerEngineStore().mode = 'builtin'
    })

    const opened = (): string => usePlayerStore().playerState!.animeName

    it('title page: Open file', async () => {
      api.fileCheckEpisodes.mockResolvedValue({
        '1': [{ type: 'mkv', filePath: `/d/${c.folder}/x.mkv`, author: 'Studio' }]
      })
      api.downloadedEpisodesGet.mockResolvedValue({
        '1': [{ translationId: 500, translationType: 'subRu', author: 'Studio', quality: 1080 }]
      })
      const w = await detailPage()
      await w.find('.ep-row button[title="Open file"]').trigger('click')
      await flushPromises()
      expect(usePlayerStore().playerState!.filePath).toBe(`/d/${c.folder}/x.mkv`)
      expect(opened()).toBe(c.folder)
      w.unmount()
    })

    it('title page: Play (stream)', async () => {
      const w = await detailPage()
      await w.find('.ep-row button[title="Play (stream)"]').trigger('click')
      await flushPromises()
      expect(usePlayerStore().playerState!.streamUrl).toBe('u')
      expect(opened()).toBe(c.folder)
      w.unmount()
    })

    it('title page: Play (downloading)', async () => {
      useDownloadsStore().groups = [
        {
          translationId: 500,
          animeName: c.folder,
          animeId: 1,
          episodeInt: '1',
          episodeLabel: EPISODE.episodeFull,
          quality: 1080,
          translationType: 'subRu',
          author: 'Studio',
          video: { status: 'downloading', translationId: 500 },
          subtitle: null,
          mergeStatus: 'pending'
        } as unknown as EpisodeGroup
      ]
      api.playerFindLocalFile.mockResolvedValue({
        filePath: '/d/x.mp4.part',
        subtitleContent: null,
        isPartial: true,
        totalBytes: 1
      })
      const w = await detailPage()
      await w.find('.ep-row button[title="Play (downloading)"]').trigger('click')
      await flushPromises()
      expect(api.playerFindLocalFile.mock.calls[0][0]).toBe(c.folder)
      expect(usePlayerStore().playerState!.filePath).toBe('/d/x.mp4.part')
      expect(opened()).toBe(c.folder)
      w.unmount()
    })

    it('Join & watch: a stream', async () => {
      const r = await useOpenEpisode().openEpisode({ animeId: 1, episodeInt: '1' })
      expect(r).toEqual({ ok: true })
      expect(usePlayerStore().playerState!.streamUrl).toBe('u')
      expect(opened()).toBe(c.folder)
    })

    // An export writes the manifest's name as `manifestTitle`, the name on disk;
    // a drive with a search record or a meta has the record's names too.
    it.each([
      { drive: 'a search record', anime: { title: c.title, titles: c.titles } },
      { drive: 'the manifest name only', anime: { title: c.folder, titles: {} } }
    ])('Play from drive, with $drive: looks the file up and opens under it', async ({ anime }) => {
      const detail = {
        libraryId: 'lib-1',
        libraryName: 'Drive',
        animeId: 1,
        anime: { ...record(c), ...anime, posterUrlSmall: 'anime-poster://1' },
        meta: null,
        hasPoster: false,
        episodes: [
          {
            episodeInt: '1',
            episodeFull: EPISODE.episodeFull,
            items: [
              {
                translationId: 500,
                translationType: 'subRu',
                author: 'Studio',
                quality: 1080,
                container: 'mp4',
                hasSubtitle: false
              }
            ]
          }
        ]
      } as unknown as AttachedTitleDetail
      api.playerFindLocalFile.mockResolvedValue({
        filePath: '/drive/x.mp4',
        subtitleContent: null,
        libraryId: 'lib-1'
      })
      const w = mount(DriveEpisodes, { props: { title: detail } })
      await flushPromises()
      await w.find('[data-testid="play-episode-from-drive"]').trigger('click')
      await flushPromises()
      expect(api.playerFindLocalFile.mock.calls[0][0]).toBe(c.folder)
      expect(usePlayerStore().playerState!.filePath).toBe('/drive/x.mp4')
      expect(opened()).toBe(c.folder)
      w.unmount()
    })
  })
})

// The openers above, by file. A new `openPlayer(` call is a new way into the
// player: give it a row above, then count it here. App.vue's is the e2e hook,
// which plays the payload a test hands it.
const OPENERS: Record<string, number> = {
  'App.vue': 1,
  'composables/use-episode-downloads.ts': 3,
  'composables/use-open-episode.ts': 1,
  'composables/use-play-from-drive.ts': 1
}

describe('the ways into the player', () => {
  it('are the ones the rows above open', () => {
    const root = path.resolve(__dirname, '../../../src/renderer/src')
    const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    expect(files.length).toBeGreaterThan(100)
    const found: Record<string, number> = {}
    for (const rel of files.filter((f) => /\.(ts|vue)$/.test(f)).sort()) {
      const text = fs.readFileSync(path.join(root, rel), 'utf8')
      const n = [...text.matchAll(/\.openPlayer\((?!\))/g)].length
      if (n > 0) found[rel.split(path.sep).join('/')] = n
    }
    expect(found).toEqual(OPENERS)
  })
})
