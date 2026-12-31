// @vitest-environment happy-dom
//
// One peer plays the episode from an attached Shared Library, the other from
// its own download (#860). Each peer's name comes from the opener that really
// opens its player, so this is the drive's `animeName` and the local one meeting
// on the wire. Both rosters must carry one name for the episode: mpv and VLC
// compare it, and so does the #541 read that takes a shorter-cut pauser's end
// as the room's end.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOpenEpisode } from '../../src/renderer/src/composables/use-open-episode'
import { usePlayFromDrive } from '../../src/renderer/src/composables/use-play-from-drive'
import { usePlayerStore } from '../../src/renderer/src/stores/player'
import { createTwoPeerRoom, type Peer, type TwoPeerRoom } from '../helpers/syncplay-two-peer'
import { FILE_TITLE_CASES } from '../helpers/file-title-cases'

const DELAY_MS = 50
const LOCAL_CUT = 1440
const DRIVE_CUT = LOCAL_CUT + 5
// Frieren, every name: smotret's `title` is the combined one.
const { title, titles, folder } = FILE_TITLE_CASES[0]

const item = {
  translationId: 3,
  translationType: 'subRu',
  author: 'Studio',
  quality: 1080,
  container: 'mp4',
  hasSubtitle: false
}
const episode = (n: number): Record<string, unknown> => ({
  id: n,
  episodeFull: `${n} серия`,
  episodeInt: String(n),
  episodeType: 'tv',
  isActive: 1
})

/** `window.api` for an opener: `on…` answers an unsubscribe, anything else nothing. */
function install(api: Record<string, unknown>): void {
  setActivePinia(createPinia())
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (t, name: string) => t[name] ?? (name.startsWith('on') ? () => () => {} : async () => null)
  })
}

/** The `animeName` "Join & watch" opens this PC's own file with. */
async function localName(): Promise<string> {
  install({
    getAnime: async () => ({
      source: 'api',
      data: { id: 1, title, titles, myAnimeListId: 2, episodes: [7, 8].map(episode) }
    }),
    getEpisodesBatchCached: async () => ({
      source: 'cache',
      data: [7, 8].map((n) => ({
        ...episode(n),
        translations: [
          { id: 3, type: 'subRu', authorsSummary: 'Studio', height: 1080, isActive: 1 }
        ]
      }))
    }),
    downloadedEpisodesGet: async () => ({ '7': [{ translationId: 3, author: 'Studio' }] }),
    playerFindLocalFile: async () => ({ filePath: `/d/${folder}/7.mp4`, subtitleContent: null }),
    ffmpegCheck: async () => ({ available: true })
  })
  expect(
    await useOpenEpisode().openEpisode({ animeId: 1, episodeInt: '7', translationId: 3 })
  ).toEqual({ ok: true })
  return usePlayerStore().playerState!.animeName
}

/** The `animeName` Play from drive opens the drive's copy with, from a search record. */
async function driveName(): Promise<string> {
  install({
    playerFindLocalFile: async () => ({ filePath: '/drive/7.mp4', libraryId: 'lib' })
  })
  const detail = {
    libraryId: 'lib',
    libraryName: 'Drive',
    animeId: 1,
    anime: { id: 1, title, titles, posterUrlSmall: 'anime-poster://1' },
    meta: null,
    hasPoster: false,
    episodes: [7, 8].map((n) => ({
      episodeInt: String(n),
      episodeFull: `${n} серия`,
      items: [item]
    }))
  } as unknown as AttachedTitleDetail
  const r = await usePlayFromDrive().play('lib', 1, { episodeInt: '7', translationId: 3 }, detail, {
    builtin: true
  })
  expect(r).toBeNull()
  return usePlayerStore().playerState!.animeName
}

describe('SyncplayClient — a peer from a drive and a peer from its own file (#860)', () => {
  let room: TwoPeerRoom | undefined
  let names: { drive: string; local: string }

  beforeEach(async () => {
    names = { drive: await driveName(), local: await localName() }
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
  })

  afterEach(() => {
    room?.dispose()
    room = undefined
    vi.useRealTimers()
  })

  const seatPair = async (at = 600, paused = true): Promise<{ drive: Peer; local: Peer }> => {
    room = await createTwoPeerRoom({ position: at, paused })
    const drive = await room.seat({
      username: 'driveuser',
      animeName: names.drive,
      position: at,
      paused,
      readyState: 4,
      duration: DRIVE_CUT,
      delayMs: DELAY_MS
    })
    const local = await room.seat({
      username: 'localuser',
      animeName: names.local,
      position: at,
      paused,
      readyState: 4,
      duration: LOCAL_CUT,
      delayMs: DELAY_MS
    })
    await room.advance(paused ? 4 : 1)
    return { drive, local }
  }

  it('both rosters name the episode as each peer does', async () => {
    const { drive, local } = await seatPair()
    for (const p of [drive, local]) {
      expect(p.ui.buildCanonicalName()).toBe(`${folder} - 7`)
      const rows = p.ui.syncplayRoomUsers.value
      expect(rows.map((u) => u.username).sort()).toEqual(['driveuser', 'localuser'])
      expect(rows.map((u) => u.file?.name)).toEqual(rows.map(() => p.ui.buildCanonicalName()))
    }
  })

  // #541: the local peer's cut is shorter, and it pauses at its own end. The
  // drive peer is still 5 s from its end; the pauser's row says where the
  // room's end is, but only while the row names the episode the drive peer is on.
  // Read where PlayerView reads it: at the drive element's pause.
  it('a shorter-cut local pauser at its end is the drive peer’s end too', async () => {
    const { drive, local } = await seatPair(LOCAL_CUT - 3, false)
    while (local.el.currentTime < LOCAL_CUT - 0.04) await room!.advance(0.01, 10)
    expect(drive.el.paused).toBe(false)
    local.userPause()
    let atPause: boolean | null = null
    for (let i = 0; i < 200 && atPause === null; i += 1) {
      await room!.advance(0.01, 10)
      if (drive.el.paused) atPause = drive.ui.roomPausedAtEnd(DRIVE_CUT)
    }
    expect(drive.el.currentTime).toBeLessThan(DRIVE_CUT - 4)
    expect(atPause).toBe(true)
  })
})
