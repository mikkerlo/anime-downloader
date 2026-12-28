// @vitest-environment happy-dom
//
// The player's and the Storage tab's calls that use a title's name on disk
// (#859), under every title language, against the literal folder name. The rest
// of the callers are in `file-title-callers.test.ts`; main's side of the
// Storage tab is in `test/services/cold-storage.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('libass-wasm/dist/js/subtitles-octopus.js', () => ({ default: class {} }))

import StorageTab from '../../../src/renderer/src/components/settings/StorageTab.vue'
import PlayerView from '../../../src/renderer/src/components/views/PlayerView.vue'
import { setTitleLanguage } from '../../../src/renderer/src/composables/use-title-language'
import { FILE_TITLE_CASES } from '../../helpers/file-title-cases'

enableAutoUnmount(afterEach)

const { titles, folder } = FILE_TITLE_CASES[0]
const SHOWN = { russian: titles.ru, english: titles.en, romaji: titles.romaji }

function install(api: Record<string, unknown>): void {
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (t, name: string) => t[name] ?? (name.startsWith('on') ? () => () => {} : async () => null)
  })
}

describe.each(['russian', 'english', 'romaji'] as const)('the name on disk, in %s', (language) => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setTitleLanguage(language)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    setTitleLanguage(undefined)
    vi.restoreAllMocks()
  })

  it('player: Watch Together announces it and the next episode downloads into it', async () => {
    const syncplaySetFile = vi.fn(async () => undefined)
    const downloadEnqueue = vi.fn(async () => undefined)
    install({
      getSetting: async (key: string) => (key === 'prefetchNextEpisode' ? 'progress-50' : null),
      syncplayGetStatus: async () => ({ state: 'ready' }),
      syncplayGetRoomUsers: async () => [],
      syncplaySetFile,
      downloadedEpisodesGet: async () => ({}),
      downloadGetQueue: async () => [],
      downloadEnqueue
    })
    const translations = [{ id: 11, label: 'A', type: 'subRu', height: 1080 }]
    const episode = (n: number): Record<string, unknown> => ({
      id: n,
      episodeInt: String(n),
      episodeFull: `Episode ${n}`,
      translations,
      downloadedTrIds: []
    })
    const w = mount(PlayerView, {
      props: {
        filePath: '',
        streamUrl: 'https://example.invalid/v.mp4',
        subtitleContent: '',
        animeName: folder,
        names: titles,
        episodeLabel: '1',
        availableStreams: [],
        translationId: 11,
        translations,
        downloadedTrIds: [],
        allEpisodes: [episode(1), episode(2)],
        episodeIndex: 0,
        animeId: 1,
        malId: 0
      } as never
    })
    await flushPromises()
    const video = w.find('video')
    Object.defineProperty(video.element, 'duration', { value: 100, configurable: true })
    Object.defineProperty(video.element, 'currentTime', { value: 60, configurable: true })
    await video.trigger('durationchange')
    await video.trigger('timeupdate')
    await flushPromises()

    // The screen does follow the setting.
    expect(w.text()).toContain(SHOWN[language])
    expect(syncplaySetFile).toHaveBeenCalled()
    for (const [file] of syncplaySetFile.mock.calls as unknown as [{ canonicalName: string }][]) {
      expect(file.canonicalName).toBe('Sousou no Frieren - 1')
    }
    expect(downloadEnqueue.mock.calls).toMatchObject([
      [[{ translationId: 11, episodeInt: '2', animeName: 'Sousou no Frieren' }]]
    ])
  })

  it('Storage tab: Delete sends it', async () => {
    const fileDeleteEpisode = vi.fn(async () => undefined)
    install({
      fileDeleteEpisode,
      cleanupGetSnoozed: async () => ({}),
      libraryGetNames: async () => ({ 1: titles }),
      storageGetMissingRoot: async () => ({
        downloadDir: '/d',
        hotStorageDir: '',
        coldStorageDir: ''
      }),
      storageGetUsage: async () => ({
        totalBytes: 1,
        bytesHot: 1,
        bytesCold: 0,
        fileCount: 1,
        perAnime: [
          {
            animeId: 1,
            animeName: folder,
            posterUrlSmall: '',
            bytes: 1,
            bytesHot: 1,
            bytesCold: 0,
            fileCount: 1,
            episodes: [{ episodeInt: '1', totalBytes: 1, files: { mkv: 1 }, watched: false }]
          }
        ]
      })
    })
    const w = mount(StorageTab)
    await flushPromises()
    await w
      .findAll('button')
      .find((b) => b.text() === 'Scan storage')!
      .trigger('click')
    await flushPromises()
    expect(w.find('.usage-anime-name').text()).toBe(SHOWN[language])
    await w.find('.usage-anime-row').trigger('click')
    await w.find('.usage-ep-delete').trigger('click')
    expect(fileDeleteEpisode).toHaveBeenCalledWith('Sousou no Frieren', '1', 1)
  })
})
