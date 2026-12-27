// @vitest-environment happy-dom
//
// Play from drive (#578) in system mode (#788): the system player's failure
// comes back as main's mapped message with `systemOpenFailed`, so the page
// shows the notice; `{ builtin: true }` plays in the built-in player once,
// whatever `playerMode` says. The other reasons come back as `{ message }`.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { usePlayFromDrive } from '../../../src/renderer/src/composables/use-play-from-drive'
import { usePlayerStore } from '../../../src/renderer/src/stores/player'
import { usePlayerEngineStore } from '../../../src/renderer/src/stores/player-engine'
import {
  FFMPEG_MISSING_REASON,
  useSharedLibrariesStore
} from '../../../src/renderer/src/stores/shared-libraries'
import DriveEpisodes from '../../../src/renderer/src/components/shared-library/DriveEpisodes.vue'

const MAC_NO_APP =
  'No app on this Mac opens .mkv files; switch to the built-in player in Settings → Player'

function detail(container: 'mp4' | 'mkv' = 'mkv'): AttachedTitleDetail {
  return {
    libraryId: 'lib-1',
    libraryName: 'Fixture library',
    animeId: 101,
    anime: {
      id: 101,
      title: 'Frieren',
      titles: {},
      posterUrlSmall: 'anime-poster://101',
      numberOfEpisodes: 1,
      type: 'tv',
      typeTitle: 'TV',
      year: 2023,
      season: 'fall'
    },
    meta: null,
    hasPoster: true,
    episodes: [
      {
        episodeInt: '1',
        episodeFull: '1 episode',
        items: [
          {
            translationId: 9001,
            translationType: 'subRu',
            author: 'Crunchyroll',
            quality: 1080,
            container,
            hasSubtitle: true
          }
        ]
      }
    ]
  } as AttachedTitleDetail
}

const FOUND = { filePath: '/media/usb/Fixture library/Frieren/01.mkv', libraryId: 'lib-1' }

let api: Record<string, ReturnType<typeof vi.fn> | (() => unknown)>

beforeEach(() => {
  setActivePinia(createPinia())
  api = {
    sharedLibraryList: vi.fn(async () => [
      { libraryId: 'lib-1', name: 'Fixture library', available: true, lastSeenAt: 1, titles: [] }
    ]),
    sharedLibraryGetTitle: vi.fn(async () => detail()),
    ffmpegCheck: vi.fn(async () => ({ available: true })),
    onSharedLibrariesChanged: () => () => {},
    onSharedLibraryFound: () => () => {},
    syncGetStatus: async () => ({ running: [], libraries: {} }),
    onSyncRunFinished: () => () => {},
    importListJobs: async () => [],
    onImportJobUpdated: () => () => {},
    playerFindLocalFile: vi.fn(async () => FOUND),
    getSetting: vi.fn(async (key: string) => (key === 'playerMode' ? 'system' : undefined)),
    setSetting: vi.fn(async () => {}),
    fileOpen: vi.fn(async () => 'Failed to open path'),
    fileOpenInSystemPlayer: vi.fn(async () => ({
      ok: false,
      kind: 'no-app',
      message: MAC_NO_APP
    }))
  }
  ;(window as unknown as { api: unknown }).api = api
})

const TARGET = { episodeInt: '1', translationId: 9001 }

describe('usePlayFromDrive in system mode', () => {
  it('no-app: the mapped message with systemOpenFailed, not the raw string', async () => {
    const { play } = usePlayFromDrive()
    expect(await play('lib-1', 101, TARGET, detail())).toEqual({
      message: MAC_NO_APP,
      systemOpenFailed: true
    })
    expect(api.fileOpenInSystemPlayer).toHaveBeenCalledWith(FOUND.filePath)
    expect(api.fileOpen).not.toHaveBeenCalled()
  })

  it('failed is offered the built-in player too', async () => {
    ;(api.fileOpenInSystemPlayer as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      kind: 'failed',
      message: "Couldn't open the file: x"
    })
    const { play } = usePlayFromDrive()
    expect(await play('lib-1', 101, TARGET, detail())).toEqual({
      message: "Couldn't open the file: x",
      systemOpenFailed: true
    })
  })

  it('not-found is plain text: neither button helps', async () => {
    ;(api.fileOpenInSystemPlayer as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      kind: 'not-found',
      message: 'File not found'
    })
    const { play } = usePlayFromDrive()
    expect(await play('lib-1', 101, TARGET, detail())).toEqual({ message: 'File not found' })
  })

  it('a system open that took the file is null, and the built-in player stays closed', async () => {
    ;(api.fileOpenInSystemPlayer as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    const { play } = usePlayFromDrive()
    expect(await play('lib-1', 101, TARGET, detail())).toBeNull()
    expect(usePlayerStore().playerState).toBeNull()
  })

  it('{ builtin: true } opens the built-in player whatever playerMode says, and never asks it', async () => {
    const store = usePlayerStore()
    const open = vi.spyOn(store, 'openPlayer')
    const { play } = usePlayFromDrive()
    expect(await play('lib-1', 101, TARGET, detail(), { builtin: true })).toBeNull()
    expect(open).toHaveBeenCalledTimes(1)
    expect(store.playerState).toMatchObject({
      filePath: FOUND.filePath,
      attachedLibraryId: 'lib-1'
    })
    expect(api.getSetting).not.toHaveBeenCalledWith('playerMode')
    expect(api.fileOpenInSystemPlayer).not.toHaveBeenCalled()
    expect(api.setSetting).not.toHaveBeenCalled()
  })
})

describe('an .mkv without ffmpeg (#827)', () => {
  const chosen = async (mode: PlayerMode, status: MpvStatus): Promise<void> => {
    api.ffmpegCheck = vi.fn(async () => ({ available: false }))
    api.getSetting = vi.fn(async (key: string) => (key === 'playerMode' ? mode : undefined))
    api.mpvGetStatus = vi.fn(async () => status)
    await usePlayerEngineStore().load()
  }

  it('plays when mpv will play it', async () => {
    await chosen('mpv', { state: 'not-loaded' })
    expect(await usePlayFromDrive().play('lib-1', 101, TARGET, detail())).toBeNull()
    expect(usePlayerStore().playerState).toMatchObject({ filePath: FOUND.filePath })
    expect(api.fileOpenInSystemPlayer).not.toHaveBeenCalled()
  })

  it.each<[string, PlayerMode, MpvStatus]>([
    ['System', 'system', { state: 'not-loaded' }],
    ['Built-in', 'builtin', { state: 'not-loaded' }],
    ['an mpv that can’t run', 'mpv', { state: 'failed', reason: 'x' }]
  ])('is still refused with %s', async (_name, mode, status) => {
    await chosen(mode, status)
    expect(await usePlayFromDrive().play('lib-1', 101, TARGET, detail())).toEqual({
      message: FFMPEG_MISSING_REASON
    })
    expect(usePlayerStore().playerState).toBeNull()
    expect(api.fileOpenInSystemPlayer).not.toHaveBeenCalled()
  })
})

describe("usePlayFromDrive's other reasons come back as { message }", () => {
  it('the title is gone', async () => {
    ;(api.sharedLibraryGetTitle as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    expect(await usePlayFromDrive().play('lib-1', 101, TARGET)).toEqual({
      message: 'This title is no longer on the drive.'
    })
  })

  it('the episode is gone', async () => {
    expect(
      await usePlayFromDrive().play(
        'lib-1',
        101,
        { episodeInt: '2', translationId: 9001 },
        detail()
      )
    ).toEqual({ message: 'This episode is no longer on the drive.' })
  })

  it('an .mkv without ffmpeg', async () => {
    ;(api.ffmpegCheck as ReturnType<typeof vi.fn>).mockResolvedValue({ available: false })
    expect(await usePlayFromDrive().play('lib-1', 101, TARGET, detail('mkv'))).toEqual({
      message: FFMPEG_MISSING_REASON
    })
  })

  it("the file can't be resolved", async () => {
    ;(api.playerFindLocalFile as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    expect(await usePlayFromDrive().play('lib-1', 101, TARGET, detail())).toEqual({
      message: "This episode's file can't be opened from the drive."
    })
  })
})

describe('DriveEpisodes: the notice and its "Play in built-in player"', () => {
  it('shows the notice, and its button plays this episode in the built-in player once', async () => {
    const w = mount(DriveEpisodes, { props: { title: detail() } })
    await flushPromises()
    expect(useSharedLibrariesStore().isAvailable('lib-1')).toBe(true)
    await w.find('[data-testid="play-episode-from-drive"]').trigger('click')
    await flushPromises()
    const notice = w.find('[data-testid="system-open-failed"]')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain(MAC_NO_APP)

    const open = vi.spyOn(usePlayerStore(), 'openPlayer')
    await w.find('[data-testid="system-open-play-builtin"]').trigger('click')
    await flushPromises()
    expect(open).toHaveBeenCalledTimes(1)
    expect(api.fileOpenInSystemPlayer).toHaveBeenCalledTimes(1)
    expect(api.setSetting).not.toHaveBeenCalled()
    expect(w.find('[data-testid="system-open-failed"]').exists()).toBe(false)
  })

  it('a not-found result is plain text with no buttons', async () => {
    ;(api.fileOpenInSystemPlayer as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      kind: 'not-found',
      message: 'File not found'
    })
    const w = mount(DriveEpisodes, { props: { title: detail() } })
    await flushPromises()
    await w.find('[data-testid="play-episode-from-drive"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="system-open-failed"]').exists()).toBe(false)
    expect(w.find('.sl-error').text()).toBe('File not found')
  })
})

it('DriveEpisodes: an .mkv without ffmpeg can be played while mpv can run (#827)', async () => {
  api.ffmpegCheck = vi.fn(async () => ({ available: false }))
  const engine = usePlayerEngineStore()
  engine.mode = 'mpv'
  engine.mpvStatus = { state: 'not-loaded' }
  const w = mount(DriveEpisodes, { props: { title: detail() } })
  await useSharedLibrariesStore().checkFfmpeg()
  await flushPromises()
  const play = w.get('[data-testid="play-episode-from-drive"]')
  expect(play.attributes('disabled')).toBeUndefined()
  expect(play.attributes('title')).toBeUndefined()

  engine.setMpvStatus({ state: 'failed', reason: 'blocked' })
  await flushPromises()
  expect(play.attributes('disabled')).toBeDefined()
  expect(play.attributes('title')).toBe(FFMPEG_MISSING_REASON)
})
