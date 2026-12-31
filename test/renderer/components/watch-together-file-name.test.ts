// @vitest-environment happy-dom
//
// The file name Watch Together announces (#860): one episode has one name,
// whether it plays from this PC's file or from an attached Shared Library.
// mpv, VLC and other Syncplay clients tell files apart by it, and so does our
// own #541 read of a pauser's roster row. The drive's title comes from the
// real attached-library service over a copy of the fixture library, in each
// shape a drive can hold it: a search record, a meta's names only, and the
// manifest's name only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import * as fs from 'fs'
import * as path from 'path'

vi.mock('libass-wasm/dist/js/subtitles-octopus.js', () => ({ default: class {} }))

import PlayerView from '../../../src/renderer/src/components/views/PlayerView.vue'
import { useOpenEpisode } from '../../../src/renderer/src/composables/use-open-episode'
import { usePlayFromDrive } from '../../../src/renderer/src/composables/use-play-from-drive'
import { setTitleLanguage } from '../../../src/renderer/src/composables/use-title-language'
import { usePlayerStore, type PlayerPayload } from '../../../src/renderer/src/stores/player'
import {
  createAttachedLibraryService,
  type AttachedLibraryService
} from '../../../src/main/services/attached-library'
import { InMemoryStorage } from '../../helpers/in-memory-storage'
import { cleanup, OWNER_ID } from '../../helpers/shared-library'
import { FIXTURE_LIBRARY_ID, copyFixtureLibrary } from '../../helpers/attached-library'
import { FILE_TITLE_CASES } from '../../helpers/file-title-cases'

enableAutoUnmount(afterEach)

// Frieren, every name: smotret's `title` is the combined one.
const { title, titles, folder } = FILE_TITLE_CASES[0]
const ANNOUNCED = `${folder} - 1`
const LOCAL_FILE = `/downloads/${folder}/${folder} - 01 [Crunchyroll].mp4`

const RECORD = {
  id: 101,
  title,
  titles,
  posterUrlSmall: '',
  posterUrl: '',
  numberOfEpisodes: 28,
  type: 'tv',
  typeTitle: 'TV',
  year: 2023,
  season: 'fall',
  myAnimeListId: 52991,
  episodes: [{ id: 100, episodeFull: '1 серия', episodeInt: '1', episodeType: 'tv', isActive: 1 }]
} as unknown as AnimeDetail

const EPISODE_DETAIL = {
  ...RECORD.episodes[0],
  translations: [
    {
      id: 9001,
      type: 'subRu',
      typeKind: 'sub',
      typeLang: 'ru',
      authorsSummary: 'Crunchyroll',
      isActive: 1,
      width: 1920,
      height: 1080,
      duration: '24:00'
    }
  ]
}

type DriveShape = 'a search record' | 'a meta without a search record' | 'the manifest name only'

/** The fixture library as an export writes it: the manifest names the title as its folder. */
function driveRoot(shape: DriveShape): string {
  const root = copyFixtureLibrary()
  const dir = path.join(root, '.anime-dl')
  const manifestFile = path.join(dir, 'manifest.json')
  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  m.titles = m.titles.map((t: { animeId: number }) =>
    t.animeId === 101 ? { ...t, name: folder } : t
  )
  fs.writeFileSync(manifestFile, JSON.stringify(m, null, 2) + '\n')
  const metaFile = path.join(dir, 'meta', '101.json')
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  meta.titles = { ru: titles.ru, romaji: titles.romaji, ja: titles.ja, en: titles.en }
  if (shape === 'a search record') {
    meta.searchResult = {
      ...meta.searchResult,
      title,
      titles: { ru: titles.ru, romaji: titles.romaji }
    }
  } else {
    delete meta.searchResult
  }
  if (shape === 'the manifest name only') fs.rmSync(metaFile)
  else fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n')
  return root
}

async function attached(root: string): Promise<AttachedLibraryService> {
  const svc = createAttachedLibraryService({
    store: new InMemoryStorage({
      shikimoriUser: { id: OWNER_ID, nickname: 'owner', avatar: '' },
      shikimoriCredentials: null,
      downloadedAnime: {},
      attachedLibraries: {}
    }),
    checkFfmpeg: async () => ({ available: true }),
    onChanged: () => {},
    log: { log: () => {}, warn: () => {}, error: () => {} },
    now: () => 1_000
  })
  const [candidate] = await svc.discover(root)
  const res = await svc.attach(candidate.libraryId!)
  if (!res.ok) throw new Error(res.error)
  return svc
}

function install(api: Record<string, unknown>): void {
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (t, name: string) => t[name] ?? (name.startsWith('on') ? () => () => {} : async () => null)
  })
}

/** Every name the player hands `syncplay:set-file` for this payload. */
async function announced(payload: PlayerPayload): Promise<string[]> {
  const syncplaySetFile = vi.fn(async () => undefined)
  install({
    getSetting: async (key: string) => (key === 'prefetchNextEpisode' ? 'off' : null),
    syncplayGetStatus: async () => ({ state: 'ready' }),
    syncplayGetRoomUsers: async () => [],
    syncplaySetFile,
    downloadedEpisodesGet: async () => ({}),
    downloadGetQueue: async () => []
  })
  const w = mount(PlayerView, { props: payload as never })
  await flushPromises()
  const video = w.find('video')
  Object.defineProperty(video.element, 'duration', { value: 1440, configurable: true })
  await video.trigger('durationchange')
  await flushPromises()
  w.unmount()
  const names = (syncplaySetFile.mock.calls as unknown as [{ canonicalName: string }][]).map(
    ([f]) => f.canonicalName
  )
  expect(names.length).toBeGreaterThan(0)
  return names
}

/** This PC's own file, opened the way "Join & watch" opens it. */
async function playLocal(): Promise<{ payload: PlayerPayload; lookedUpAs: string }> {
  const playerFindLocalFile = vi.fn(async (_name: string) => ({
    filePath: LOCAL_FILE,
    subtitleContent: null
  }))
  install({
    getAnime: async () => ({ source: 'api', data: RECORD }),
    getEpisodesBatchCached: async () => ({ data: [EPISODE_DETAIL], source: 'cache' }),
    downloadedEpisodesGet: async () => ({
      '1': [{ translationId: 9001, translationType: 'subRu', author: 'Crunchyroll', quality: 1080 }]
    }),
    playerFindLocalFile,
    ffmpegCheck: async () => ({ available: true })
  })
  const r = await useOpenEpisode().openEpisode({
    animeId: 101,
    episodeInt: '1',
    translationId: 9001
  })
  expect(r).toEqual({ ok: true })
  const payload = usePlayerStore().playerState!
  expect(payload.filePath).toBe(LOCAL_FILE)
  return { payload, lookedUpAs: playerFindLocalFile.mock.calls[0][0] }
}

/** The drive's copy, from its title page, with main's lookup by ids. */
async function playFromDrive(
  shape: DriveShape
): Promise<{ payload: PlayerPayload; lookedUpAs: string }> {
  const svc = await attached(driveRoot(shape))
  const playerFindLocalFile = vi.fn(
    async (_name: string, episodeInt: string, translationId: number, _l: string, id: number) => {
      const hit = await svc.resolveItem(id, episodeInt, translationId)
      return hit ? { filePath: hit.path, subtitleContent: null, libraryId: hit.libraryId } : null
    }
  )
  install({
    sharedLibraryGetTitle: (libraryId: string, animeId: number) => svc.getTitle(libraryId, animeId),
    playerFindLocalFile
  })
  const r = await usePlayFromDrive().play(
    FIXTURE_LIBRARY_ID,
    101,
    { episodeInt: '1', translationId: 9001 },
    null,
    { builtin: true }
  )
  expect(r).toBeNull()
  const payload = usePlayerStore().playerState!
  // The drive's file was found, by ids.
  expect(payload.filePath).toMatch(/Frieren~3f2a1c - 01 \[Crunchyroll\]\.mp4$/)
  expect(payload.attachedLibraryId).toBe(FIXTURE_LIBRARY_ID)
  return { payload, lookedUpAs: playerFindLocalFile.mock.calls[0][0] }
}

const LANGUAGES = ['russian', 'english', 'romaji'] as const
const SHAPES: DriveShape[] = [
  'a search record',
  'a meta without a search record',
  'the manifest name only'
]
const ROWS = LANGUAGES.flatMap((language) => SHAPES.map((shape) => ({ language, shape })))

describe.each(ROWS)('Watch Together in $language, a drive with $shape', ({ language, shape }) => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setTitleLanguage(language)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    setTitleLanguage(undefined)
    vi.restoreAllMocks()
    cleanup()
  })

  it('the drive and the local file announce the same name, the name on disk', async () => {
    const local = await playLocal()
    const localNames = await announced(local.payload)

    setActivePinia(createPinia())
    const drive = await playFromDrive(shape)
    const driveNames = await announced(drive.payload)

    expect(localNames).toEqual(localNames.map(() => ANNOUNCED))
    expect(driveNames).toEqual(driveNames.map(() => ANNOUNCED))
    // And a local copy would be looked for in the folder it is in.
    expect(drive.lookedUpAs).toBe(local.lookedUpAs)
    expect(drive.lookedUpAs).toBe(folder)
  })
})
