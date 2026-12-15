// @vitest-environment happy-dom
//
// #652: with an ffmpeg that needs Rosetta 2, a title page's `.mkv` Play from
// drive is off with the Rosetta reason as its tooltip, and Play from drive
// (`usePlayFromDrive`) answers with that reason instead of "isn't installed".
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import DriveEpisodes from '../../../src/renderer/src/components/shared-library/DriveEpisodes.vue'
import { usePlayFromDrive } from '../../../src/renderer/src/composables/use-play-from-drive'
import {
  FFMPEG_MISSING_REASON,
  FFMPEG_NEEDS_ROSETTA_REASON,
  useSharedLibrariesStore
} from '../../../src/renderer/src/stores/shared-libraries'

const detail: AttachedTitleDetail = {
  libraryId: 'lib-1',
  libraryName: 'Fixture library',
  animeId: 202,
  anime: {
    id: 202,
    title: 'Dungeon Meshi',
    titles: {},
    posterUrlSmall: 'anime-poster://202',
    numberOfEpisodes: 1,
    type: 'tv',
    typeTitle: 'TV',
    year: 2024,
    season: 'winter'
  },
  meta: null,
  hasPoster: true,
  episodes: [
    {
      episodeInt: '1',
      episodeFull: '1 episode',
      items: [
        {
          translationId: 9101,
          translationType: 'subRu',
          author: 'Crunchyroll',
          quality: 1080,
          container: 'mkv',
          hasSubtitle: true
        }
      ]
    }
  ]
}

describe('a drive .mkv with an ffmpeg that needs Rosetta 2 (#652)', () => {
  let needsRosetta = true
  const playerFindLocalFile = vi.fn()
  beforeEach(() => {
    setActivePinia(createPinia())
    playerFindLocalFile.mockReset()
    ;(window as unknown as { api: unknown }).api = {
      sharedLibraryList: vi.fn(async () => [
        { libraryId: 'lib-1', name: 'Fixture library', available: true, lastSeenAt: 1, titles: [] }
      ]),
      ffmpegCheck: vi.fn(async () => ({
        available: false,
        version: '',
        path: '/u/ffmpeg/ffmpeg',
        encoders: [],
        ...(needsRosetta ? { needsRosetta: true } : {})
      })),
      playerFindLocalFile,
      onSharedLibrariesChanged: () => () => {},
      onSharedLibraryFound: () => () => {},
      syncGetStatus: async () => ({ running: [], libraries: {} }),
      onSyncRunFinished: () => () => {},
      importListJobs: async () => [],
      onImportJobUpdated: () => () => {}
    }
  })

  it('the Play button is off, with the Rosetta reason as its tooltip', async () => {
    needsRosetta = true
    const w = mount(DriveEpisodes, { props: { title: detail } })
    await useSharedLibrariesStore().checkFfmpeg()
    await flushPromises()
    const play = w.find('[data-testid="play-episode-from-drive"]')
    expect(play.attributes('disabled')).toBeDefined()
    expect(play.attributes('title')).toBe(FFMPEG_NEEDS_ROSETTA_REASON)
  })

  it('Play from drive answers with the Rosetta reason and opens nothing', async () => {
    needsRosetta = true
    const { play } = usePlayFromDrive()
    await expect(
      play('lib-1', 202, { episodeInt: '1', translationId: 9101 }, detail)
    ).resolves.toEqual({ message: FFMPEG_NEEDS_ROSETTA_REASON })
    expect(playerFindLocalFile).not.toHaveBeenCalled()
  })

  it('a plain missing ffmpeg keeps "isn\'t installed"', async () => {
    needsRosetta = false
    const { play } = usePlayFromDrive()
    await expect(
      play('lib-1', 202, { episodeInt: '1', translationId: 9101 }, detail)
    ).resolves.toEqual({ message: FFMPEG_MISSING_REASON })
  })
})
