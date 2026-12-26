// @vitest-environment happy-dom
//
// Library → Shared Libraries (#578). The load-bearing case is a fresh PC: an
// empty local library and no Shikimori statuses, where `statusTabs` used to be
// `[All]` and the filter row hidden, so an attached library had no way in.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { usePlayerEngineStore } from '../../src/renderer/src/stores/player-engine'
import LibraryView from '../../src/renderer/src/components/views/LibraryView.vue'
import OpenLibraryDialog from '../../src/renderer/src/components/shared-library/OpenLibraryDialog.vue'
import ImportDialog from '../../src/renderer/src/components/shared-library/ImportDialog.vue'

function anime(id: number, title: string): AnimeSearchResult {
  return {
    id,
    title,
    titles: {},
    posterUrlSmall: `anime-poster://${id}`,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV',
    year: 2023,
    season: 'fall'
  }
}

function title(
  animeId: number,
  name: string,
  container: 'mp4' | 'mkv',
  onThisPc = false
): AttachedLibraryTitle {
  const target = { episodeInt: '1', translationId: animeId * 10, container }
  return {
    animeId,
    name,
    anime: anime(animeId, name),
    hasPoster: false,
    onThisPc,
    itemCount: 1,
    mkvCount: container === 'mkv' ? 1 : 0,
    play: { any: target, withoutFfmpeg: container === 'mp4' ? target : null }
  }
}

function library(titles: AttachedLibraryTitle[]): AttachedLibraryInfo {
  return {
    libraryId: '5d7c1f3e-8a2b-4c6d-9e0f-1a2b3c4d5e6f',
    root: '/media/usb/Fixture library',
    name: 'Fixture library',
    mode: 'metadata',
    ownerNickname: 'owner',
    ownerProvider: 'shikimori',
    layoutVersion: 1,
    role: 'owner',
    access: 'read-write',
    available: true,
    lastSeenAt: 1_000,
    lastSyncAt: null,
    pathOverflow: 0,
    mkvCount: titles.reduce((n, t) => n + t.mkvCount, 0),
    titles
  }
}

let changed: (() => void) | null
let list: AttachedLibraryInfo[]

// The identity warning reads the connected trackers (#714): none here.
const NO_TRACKERS: TrackerAccountsState = {
  accounts: [],
  primary: null,
  mirror: {},
  featureSources: {},
  newTrackerCardsEnabled: false
}

function stubApi(overrides: Record<string, unknown>): void {
  ;(window as unknown as { api: unknown }).api = new Proxy(
    { trackerListAccounts: async () => NO_TRACKERS, ...overrides },
    {
      get: (target, prop, recv) =>
        prop in target ? Reflect.get(target, prop, recv) : () => () => {}
    }
  )
}

function mountLibrary(opts: {
  local?: AnimeSearchResult[]
  downloaded?: number[]
  libraries: AttachedLibraryInfo[]
  ffmpeg?: boolean
  /** The whole `ffmpeg:check` answer, over `ffmpeg`. */
  ffmpegInfo?: Record<string, unknown>
}) {
  list = opts.libraries
  stubApi({
    libraryGet: vi.fn().mockResolvedValue(opts.local ?? []),
    libraryGetStatus: vi
      .fn()
      .mockImplementation(async (ids: number[]) =>
        Object.fromEntries(
          ids.map((id) => [id, { starred: false, downloaded: !!opts.downloaded?.includes(id) }])
        )
      ),
    libraryGetPriority: vi.fn().mockResolvedValue([]),
    sharedLibraryList: vi.fn().mockImplementation(async () => list),
    ffmpegCheck: vi.fn().mockResolvedValue(opts.ffmpegInfo ?? { available: opts.ffmpeg ?? true }),
    // The import dialog (#579) stays on "Loading…".
    importPlan: vi.fn(() => new Promise(() => {})),
    importListJobs: vi.fn().mockResolvedValue([]),
    onSharedLibrariesChanged: (cb: () => void) => {
      changed = cb
      return () => {}
    }
  })
  return mount(LibraryView)
}

const tabLabels = (w: ReturnType<typeof mount>): string[] =>
  w.findAll('.pill-tab').map((t) => t.text())

async function selectShared(w: ReturnType<typeof mount>): Promise<void> {
  const tab = w.findAll('.pill-tab').find((t) => t.text() === 'Shared Libraries')!
  await tab.trigger('click')
  await flushPromises()
}

beforeEach(() => {
  setActivePinia(createPinia())
  changed = null
})

describe('LibraryView — the Shared Libraries tab on a fresh PC', () => {
  it('shows [All, Shared Libraries] with an empty local library and no statuses', async () => {
    const w = mountLibrary({ libraries: [library([title(101, 'Frieren', 'mp4')])] })
    await flushPromises()
    expect(w.find('.pill-tabs').exists()).toBe(true)
    expect(tabLabels(w)).toEqual(['All', 'Shared Libraries'])
  })

  it("selecting Shared Libraries shows the drive's titles, not 'No saved anime yet'", async () => {
    const w = mountLibrary({ libraries: [library([title(101, 'Frieren', 'mp4')])] })
    await flushPromises()
    await selectShared(w)
    expect(w.findAll('[data-testid="drive-title"] .acard-title').map((n) => n.text())).toEqual([
      'Frieren'
    ])
    expect(w.text()).not.toContain('No saved anime yet')
    expect(w.find('[data-testid="role-badge"]').text()).toBe('Owner')
    expect(w.find('[data-testid="sync-now"]').text()).toBe('Sync now')
  })

  it('with nothing attached the row stays hidden (control)', async () => {
    const w = mountLibrary({ libraries: [] })
    await flushPromises()
    expect(w.find('.pill-tabs').exists()).toBe(false)
    expect(w.text()).toContain('No saved anime yet')
  })

  it('detaching the last library while the tab is selected keeps the tab until the user leaves', async () => {
    const w = mountLibrary({ libraries: [library([title(101, 'Frieren', 'mp4')])] })
    await flushPromises()
    await selectShared(w)
    list = []
    changed!()
    await flushPromises()
    expect(tabLabels(w)).toEqual(['All', 'Shared Libraries'])
    expect(w.find('[data-testid="shared-libraries-tab"]').exists()).toBe(true)
    expect(w.text()).not.toContain('No saved anime yet')
    expect(w.text()).not.toContain('No anime with this status')
    await w.findAll('.pill-tab')[0].trigger('click')
    await flushPromises()
    expect(w.find('.pill-tabs').exists()).toBe(false)
  })
})

describe('a title both local and attached', () => {
  it('shows "Also on <library>" in All and "On this PC" in Shared Libraries', async () => {
    const w = mountLibrary({
      local: [anime(101, 'Frieren'), anime(303, 'Local only')],
      downloaded: [101, 303],
      libraries: [library([title(101, 'Frieren', 'mp4', true), title(202, 'Dungeon Meshi', 'mkv')])]
    })
    await flushPromises()
    const badges = w.findAll('[data-testid="also-on"]')
    expect(badges.map((b) => b.text())).toEqual(['Also on Fixture library'])
    await selectShared(w)
    const onPc = w
      .findAll('[data-testid="drive-title"]')
      .map((card) => [
        card.find('.acard-title').text(),
        card.find('[data-testid="on-this-pc"]').exists()
      ])
    expect(onPc).toEqual([
      ['Frieren', true],
      ['Dungeon Meshi', false]
    ])
  })
})

describe('missing ffmpeg', () => {
  async function shared(ffmpeg: boolean, ffmpegInfo?: Record<string, unknown>) {
    const w = mountLibrary({
      libraries: [library([title(101, 'Frieren', 'mp4'), title(202, 'Dungeon Meshi', 'mkv')])],
      ffmpeg,
      ffmpegInfo
    })
    await flushPromises()
    await selectShared(w)
    const play = (name: string) =>
      w
        .findAll('[data-testid="drive-title"]')
        .find((c) => c.find('.acard-title').text() === name)!
        .find('[data-testid="play-from-drive"]')
    return { w, play }
  }

  it('renders the banner, disables the .mkv title and keeps the .mp4 title playable', async () => {
    const { w, play } = await shared(false)
    expect(w.find('[data-testid="ffmpeg-missing-banner"]').text()).toBe(
      "ffmpeg isn't installed on this PC, so 1 MKV episode can't play. MP4 episodes with .ass subtitles still play. Connect to the internet once to download it, or use Prepare for offline."
    )
    expect(play('Dungeon Meshi').attributes('disabled')).toBeDefined()
    expect(play('Dungeon Meshi').attributes('title')).toContain("ffmpeg isn't installed")
    expect(play('Frieren').attributes('disabled')).toBeUndefined()
  })

  it('means nothing to a user whose mpv plays the .mkv (#827)', async () => {
    const { w, play } = await shared(false)
    const engine = usePlayerEngineStore()
    engine.mode = 'mpv'
    engine.mpvStatus = { state: 'not-loaded' }
    await flushPromises()
    expect(w.find('[data-testid="ffmpeg-missing-banner"]').exists()).toBe(false)
    expect(play('Dungeon Meshi').attributes('disabled')).toBeUndefined()
    engine.mpvStatus = { state: 'failed', reason: 'x' }
    await flushPromises()
    expect(w.find('[data-testid="ffmpeg-missing-banner"]').exists()).toBe(true)
    expect(play('Dungeon Meshi').attributes('disabled')).toBeDefined()
  })

  it('an ffmpeg that needs Rosetta 2 (#652) says so, not "isn\'t installed", and offers no download', async () => {
    const { w, play } = await shared(false, {
      available: false,
      version: '',
      path: '/u/ffmpeg/ffmpeg',
      encoders: [],
      needsRosetta: true
    })
    const banner = w.find('[data-testid="ffmpeg-missing-banner"]')
    expect(banner.text()).toBe(
      "ffmpeg needs Rosetta 2 to run on this Mac, so 1 MKV episode can't play. MP4 episodes with .ass subtitles still play. Install it by running softwareupdate --install-rosetta in Terminal."
    )
    expect(banner.find('[data-testid="ffmpeg-missing-prepare"]').exists()).toBe(false)
    expect(play('Dungeon Meshi').attributes('disabled')).toBeDefined()
    expect(play('Dungeon Meshi').attributes('title')).toBe(
      "ffmpeg needs Rosetta 2 to run on this Mac, so MKV episodes can't play. Install it by running softwareupdate --install-rosetta in Terminal."
    )
    expect(play('Frieren').attributes('disabled')).toBeUndefined()
  })

  it('with ffmpeg available there is no banner and both play', async () => {
    const { w, play } = await shared(true)
    expect(w.find('[data-testid="ffmpeg-missing-banner"]').exists()).toBe(false)
    expect(play('Dungeon Meshi').attributes('disabled')).toBeUndefined()
    expect(play('Frieren').attributes('disabled')).toBeUndefined()
  })
})

describe('OpenLibraryDialog', () => {
  function candidate(
    name: string,
    libraryId: string,
    identity: SharedLibraryCandidate['identity']
  ): SharedLibraryCandidate {
    return {
      root: `/media/usb/${name}`,
      libraryId,
      name,
      ownerNickname: identity === 'videos' ? null : 'owner',
      ownerProvider: identity === 'videos' ? null : 'shikimori',
      mode: identity === 'videos' ? 'videos' : 'metadata',
      titleCount: 2,
      identity,
      generation: 1
    }
  }

  function mountDialog(
    candidates: SharedLibraryCandidate[],
    result: SharedLibraryAttachResult = { ok: true, library: library([]) }
  ) {
    const attach = vi.fn().mockResolvedValue(result)
    stubApi({
      sharedLibraryPickAndDiscover: vi.fn().mockResolvedValue({ dir: '/media/usb', candidates }),
      sharedLibraryAttach: attach,
      sharedLibraryList: vi.fn().mockResolvedValue([]),
      ffmpegCheck: vi.fn().mockResolvedValue({ available: true })
    })
    return { w: mount(OpenLibraryDialog), attach }
  }

  it('a drive with two libraries asks the user to pick', async () => {
    const { w, attach } = mountDialog([
      candidate('A', 'aaaaaaaa-0000-4000-8000-000000000001', 'owner'),
      candidate('B', 'bbbbbbbb-0000-4000-8000-000000000002', 'videos')
    ])
    await flushPromises()
    const rows = w.findAll('[data-testid="library-candidate"]')
    expect(rows.map((r) => r.find('.candidate-name').text())).toEqual(['A', 'B'])
    expect(attach).not.toHaveBeenCalled()
    await rows[1].trigger('click')
    await flushPromises()
    expect(attach).toHaveBeenCalledWith('bbbbbbbb-0000-4000-8000-000000000002', undefined)
  })

  it('an open whose ffmpeg needs Rosetta 2 (#652) shows that warning, not "isn\'t installed"', async () => {
    const { w } = mountDialog([candidate('A', 'aaaaaaaa-0000-4000-8000-000000000001', 'videos')], {
      ok: true,
      library: library([title(202, 'Dungeon Meshi', 'mkv')]),
      ffmpegMissing: { mkvCount: 1, needsRosetta: true }
    })
    await flushPromises()
    expect(w.find('[data-testid="ffmpeg-missing-banner"]').text()).toBe(
      "ffmpeg needs Rosetta 2 to run on this Mac, so 1 MKV episode can't play. MP4 episodes with .ass subtitles still play. Install it by running softwareupdate --install-rosetta in Terminal."
    )
    // mpv plays an .mkv without it (#827).
    const engine = usePlayerEngineStore()
    engine.mode = 'mpv'
    engine.mpvStatus = { state: 'not-loaded' }
    await flushPromises()
    expect(w.find('[data-testid="ffmpeg-missing-banner"]').exists()).toBe(false)
  })

  it('no account: the claim needs an explicit confirmation', async () => {
    const { w, attach } = mountDialog([
      candidate('A', 'aaaaaaaa-0000-4000-8000-000000000001', 'choose')
    ])
    await flushPromises()
    expect(w.text()).not.toContain('never online')
    await w.find('[data-testid="use-as-owner"]').trigger('click')
    expect(w.text()).toContain('Only do this if you are owner.')
    expect(attach).not.toHaveBeenCalled()
    await w.find('[data-testid="confirm-claim"]').trigger('click')
    await flushPromises()
    expect(attach).toHaveBeenCalledWith('aaaaaaaa-0000-4000-8000-000000000001', 'claim')
  })

  it("someone else's library: the warning, then videos only", async () => {
    const { w, attach } = mountDialog([
      candidate('A', 'aaaaaaaa-0000-4000-8000-000000000001', 'foreign')
    ])
    await flushPromises()
    expect(w.text()).toContain(
      'To keep your own progress on this drive, create your own Shared Library next to it.'
    )
    await w.find('[data-testid="use-videos"]').trigger('click')
    await flushPromises()
    expect(attach).toHaveBeenCalledWith('aaaaaaaa-0000-4000-8000-000000000001', 'videos')
  })
})

describe('an unplugged drive and a read-only library (#582)', () => {
  async function sharedTab(lib: AttachedLibraryInfo) {
    const w = mountLibrary({ libraries: [lib] })
    await flushPromises()
    await selectShared(w)
    return w
  }

  it('cards are dimmed with "Drive not connected", and Play is disabled', async () => {
    const lib = { ...library([title(101, 'Frieren', 'mp4')]), available: false }
    const w = await sharedTab(lib)
    const card = w.find('[data-testid="drive-title"]')
    expect(card.find('.acard').classes()).toContain('unavailable')
    expect(card.find('[data-testid="drive-not-connected"]').text()).toBe('Drive not connected')
    expect(card.find('.acard').attributes('title')).toMatch(
      /^Fixture library: drive not connected\. Last seen /
    )
    const play = card.find('[data-testid="play-from-drive"]')
    expect(play.attributes('disabled')).toBeDefined()
    expect(play.attributes('title')).toContain('drive not connected')
    // Metadata still shows, from the snapshot.
    expect(card.find('.acard-title').text()).toBe('Frieren')
    expect(card.find('img.poster').attributes('src')).toBe('anime-poster://101')
  })

  it('Copy to this PC and Import all (#579) are off while unplugged', async () => {
    const off = await sharedTab({ ...library([title(101, 'Frieren', 'mp4')]), available: false })
    expect(off.find('[data-testid="copy-to-pc"]').attributes('disabled')).toBeDefined()
    expect(off.find('[data-testid="import-all"]').attributes('disabled')).toBeDefined()
  })

  it('Copy to this PC and Import all (#579) each open the import dialog when plugged', async () => {
    const w = await sharedTab(library([title(101, 'Frieren', 'mp4'), title(202, 'Meshi', 'mkv')]))
    const copy = w.findAll('[data-testid="copy-to-pc"]')
    expect(copy[1].attributes('disabled')).toBeUndefined()
    await copy[1].trigger('click')
    let dialog = w.findComponent(ImportDialog)
    expect(dialog.props()).toEqual({
      libraryId: '5d7c1f3e-8a2b-4c6d-9e0f-1a2b3c4d5e6f',
      animeIds: [202]
    })
    dialog.vm.$emit('close')
    await flushPromises()
    expect(w.findComponent(ImportDialog).exists()).toBe(false)
    await w.find('[data-testid="import-all"]').trigger('click')
    dialog = w.findComponent(ImportDialog)
    expect(dialog.props('animeIds')).toBeNull()
  })

  it('back on re-plug: not dimmed, Play enabled', async () => {
    const w = await sharedTab({ ...library([title(101, 'Frieren', 'mp4')]), available: false })
    list = [library([title(101, 'Frieren', 'mp4')])]
    changed!()
    await flushPromises()
    const card = w.find('[data-testid="drive-title"]')
    expect(card.find('.acard').classes()).not.toContain('unavailable')
    expect(card.find('[data-testid="drive-not-connected"]').exists()).toBe(false)
    expect(card.find('[data-testid="play-from-drive"]').attributes('disabled')).toBeUndefined()
  })

  it.each([
    ['mount', 'The drive is mounted read-only on this computer.'],
    [
      'write-failed',
      "A write to the drive failed, so it's treated as read-only until it's connected again."
    ],
    ['version', "The library's format is newer than this app."]
  ] as const)('the read-only badge gives the reason (%s)', async (reason, text) => {
    const w = await sharedTab({
      ...library([title(101, 'Frieren', 'mp4')]),
      access: 'read-only',
      accessReason: reason
    })
    const badge = w.find('[data-testid="read-only-badge"]')
    expect(badge.text()).toBe('Read-only on this computer')
    expect(badge.attributes('title')).toBe(text)
    // A read-only library still plays.
    expect(w.find('[data-testid="play-from-drive"]').attributes('disabled')).toBeUndefined()
  })

  it("a claim PC's card shows the base's rate, plugged in or not; no base, no rate", async () => {
    const rated = {
      ...title(101, 'Frieren', 'mp4'),
      rate: { score: 9, status: 'watching', episodes: 7 }
    }
    const w = await sharedTab({
      ...library([rated, title(202, 'Dungeon Meshi', 'mkv')]),
      role: 'claim',
      available: false
    })
    const rates = w
      .findAll('[data-testid="drive-title"]')
      .map(
        (c) =>
          c.find('[data-testid="drive-title-rate"]').exists() &&
          c.find('[data-testid="drive-title-rate"]').text()
      )
    expect(rates).toEqual(['★ 9 · watching · 7 ep', false])
  })
})

describe('PlayerView passes animeId to playerFindLocalFile', () => {
  // PlayerView has no mount harness (see episode-walk-release.test.ts), so the
  // source is read: next / previous / a translation switch from a drive
  // episode resolve on the drive only when the id goes along.
  it('every call passes props.animeId as the trailing argument', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/components/views/PlayerView.vue'),
      'utf8'
    )
    const calls = [...src.matchAll(/window\.api\.playerFindLocalFile\(([^)]*)\)/g)].map((m) =>
      m[1]
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean)
    )
    // Next / previous, a translation switch, the disconnect overlay's Retry (#582),
    // and the subtitle prefetch for the next episode.
    expect(calls).toHaveLength(4)
    for (const args of calls) {
      expect(args).toHaveLength(5)
      expect(args[4]).toBe('props.animeId')
    }
  })
})
