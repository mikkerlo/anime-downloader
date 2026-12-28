import { describe, it, expect, beforeEach, vi } from 'vitest'
import { ref, computed, type ComputedRef } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { legacySanitizeFilename, sanitizeFilename } from '../../../src/shared/filename'
import { useDownloadsStore } from '../../../src/renderer/src/stores/downloads'
import { usePlayerStore } from '../../../src/renderer/src/stores/player'
import {
  useEpisodeDownloads,
  type ResumeProgress
} from '../../../src/renderer/src/composables/use-episode-downloads'
import type { EpisodeRow } from '../../../src/renderer/src/composables/use-episode-list'

/** The primary tracker's resume input; the defaults are "no account, checked". */
function progress(over: Partial<ResumeProgress> = {}): ComputedRef<ResumeProgress> {
  return computed(() => ({
    checked: true,
    hasAccount: false,
    loading: false,
    status: null,
    episodes: 0,
    ...over
  }))
}

// `EpisodeFileEntry` is the ambient global from `src/shared/types/storage.d.ts`
// (#429) — this file used to carry its own byte-identical copy.
type FileEntry = EpisodeFileEntry

type Api = {
  watchProgressGetAll: (animeId: number) => Promise<Record<string, WatchProgressEntry>>
  fileCheckEpisodes: (
    animeName: string,
    episodeInts: string[]
  ) => Promise<Record<string, FileEntry[]>>
  downloadedEpisodesGet: (animeId: number) => Promise<Record<string, EpisodeMeta[]>>
  downloadedAnimeAdd: (anime: AnimeDetail) => Promise<void>
  downloadEnqueue: (requests: DownloadRequest[]) => Promise<void>
  downloadCancelByEpisode: (animeName: string, episodeLabel?: string) => Promise<void>
  fileOpen: (path: string) => Promise<string | null>
  fileOpenInSystemPlayer: (path: string) => Promise<SystemOpenResult>
  fileShowInFolder: (path: string) => Promise<void>
  fileDeleteEpisode: (...args: unknown[]) => Promise<void>
  playerGetLocalSubtitles: (path: string) => Promise<string | null>
  playerGetStreamUrl: (
    translationId: number,
    height: number
  ) => Promise<{ streamUrl: string; subtitleContent?: string; availableStreams: unknown[] }>
  onFileEpisodesChanged: (cb: (animeName: string, data: unknown) => void) => Unsubscribe
  onDownloadProgress: (cb: (data: unknown) => void) => Unsubscribe
  onScanMergeProgress: (cb: (data: unknown) => void) => Unsubscribe
  onFixMetadataProgress: (cb: (data: unknown) => void) => Unsubscribe
  downloadGetQueue: () => Promise<EpisodeGroup[]>
  getSetting: (key: string) => Promise<unknown>
}

function noopSub(): Unsubscribe {
  return () => {}
}

// Pinia stores subscribe to broadcasts at construction; stub them so
// useDownloadsStore() doesn't throw under Vitest.
const STORE_BROADCAST_STUBS: Partial<Api> = {
  onDownloadProgress: noopSub,
  onScanMergeProgress: noopSub,
  onFixMetadataProgress: noopSub,
  downloadGetQueue: () => Promise.resolve([])
}

function setApi(api: Partial<Api>): void {
  const w = (globalThis as { window?: { api?: Partial<Api> } }).window
  const prev = w?.api ?? {}
  ;(globalThis as { window?: { api: Partial<Api> } }).window = { api: { ...prev, ...api } }
}

function installDefaultApi(): void {
  ;(globalThis as { window?: { api: Partial<Api> } }).window = { api: { ...STORE_BROADCAST_STUBS } }
}

function mkEpisode(id: number, episodeInt: string): EpisodeSummary {
  return {
    id,
    episodeInt,
    episodeFull: `Episode ${episodeInt}`,
    episodeType: 'tv',
    isActive: 1,
    firstUploadedDateTime: '2025-01-01'
  } as unknown as EpisodeSummary
}

function mkRow(opts: {
  episodeId?: number
  episodeInt?: string
  selectedTrId?: number
  selectedTrType?: string
  selectedTrAuthor?: string
  selectedTrHeight?: number
  isLocked?: boolean
}): EpisodeRow {
  const ep = mkEpisode(opts.episodeId ?? 1, opts.episodeInt ?? '1')
  const selectedTr =
    opts.selectedTrId != null
      ? ({
          id: opts.selectedTrId,
          type: opts.selectedTrType ?? 'subRu',
          authorsSummary: opts.selectedTrAuthor ?? 'A',
          height: opts.selectedTrHeight ?? 720,
          isActive: 1
        } as unknown as Translation)
      : null
  return {
    episode: ep,
    allTranslations: selectedTr ? [selectedTr] : [],
    selectedTr,
    isLocked: opts.isLocked ?? false,
    lockSource: opts.isLocked ? 'queued' : null,
    downloadedTrIds: new Set()
  }
}

function makeDeps(overrides: Partial<Parameters<typeof useEpisodeDownloads>[0]> = {}) {
  setActivePinia(createPinia())
  return {
    anime: ref<AnimeDetail | null>(null),
    getAnimeId: () => 1,
    getFileTitle: () => 'TestAnime',
    episodeMeta: ref<Record<string, EpisodeMeta[]>>({}),
    fileStatus: ref<Record<string, FileEntry[]>>({}),
    downloadGroups: ref<Map<string, EpisodeGroup>>(new Map()),
    watchProgress: ref<Record<string, WatchProgressEntry>>({}),
    filteredEpisodes: computed(() => [] as EpisodeSummary[]),
    episodes: ref(new Map<number, EpisodeDetail>()),
    episodeRows: computed<EpisodeRow[]>(() => []),
    getRealHeight: (tr: Translation) => tr.height,
    currentPage: ref(0),
    isPaginated: computed(() => false),
    goToPage: vi.fn().mockResolvedValue(undefined),
    loadingEpisodes: ref(false),
    resumeProgress: progress(),
    downloadsStore: useDownloadsStore(),
    playerStore: usePlayerStore(),
    playerMode: ref<'system' | 'builtin'>('system'),
    pageSize: 30,
    ...overrides
  } as Parameters<typeof useEpisodeDownloads>[0]
}

function eps3(): ComputedRef<EpisodeSummary[]> {
  return computed(() => [mkEpisode(1, '1'), mkEpisode(2, '2'), mkEpisode(3, '3')])
}

beforeEach(() => {
  installDefaultApi()
})

describe('useEpisodeDownloads — watch progress', () => {
  it('loadWatchProgress fetches via IPC and writes to deps.watchProgress', async () => {
    const data: Record<string, WatchProgressEntry> = {
      '1': { position: 60, duration: 1440, updatedAt: 1 } as unknown as WatchProgressEntry
    }
    setApi({ watchProgressGetAll: vi.fn().mockResolvedValue(data) })
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    await dl.loadWatchProgress()
    expect(deps.watchProgress.value).toEqual(data)
  })

  it('episodeProgressPercent returns 0 below 2%', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    deps.watchProgress.value = {
      '1': { position: 10, duration: 1440 } as unknown as WatchProgressEntry,
      '2': { position: 60, duration: 1440 } as unknown as WatchProgressEntry
    }
    expect(dl.episodeProgressPercent('1')).toBe(0)
    expect(dl.episodeProgressPercent('2')).toBe(4)
  })

  it('isEpisodeWatched honors a completed tracker status', () => {
    const deps = makeDeps({ resumeProgress: progress({ hasAccount: true, status: 'completed' }) })
    const dl = useEpisodeDownloads(deps)
    expect(dl.isEpisodeWatched('1')).toBe(true)
  })

  it('isEpisodeWatched falls back to local watchProgress.watched', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    deps.watchProgress.value = {
      '1': { watched: true } as unknown as WatchProgressEntry
    }
    expect(dl.isEpisodeWatched('1')).toBe(true)
    expect(dl.isEpisodeWatched('2')).toBe(false)
  })
})

describe('useEpisodeDownloads — continueTarget priority', () => {
  it('returns null when no episodes', () => {
    const dl = useEpisodeDownloads(makeDeps())
    expect(dl.continueTarget.value).toBeNull()
  })

  it('completed status → first episode (start rewatch)', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        filteredEpisodes: eps3(),
        resumeProgress: progress({ hasAccount: true, status: 'completed' })
      })
    )
    expect(dl.continueTarget.value?.episodeInt).toBe('1')
  })

  it('priority 1: the primary tracker reports N completed → ep N+1', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        filteredEpisodes: eps3(),
        resumeProgress: progress({ hasAccount: true, episodes: 2 })
      })
    )
    expect(dl.continueTarget.value?.episodeInt).toBe('3')
  })

  // #704: the progress comes from the primary, whichever tracker it is. An
  // AniList-only user's 2 episodes jump to episode 3.
  it('priority 1: an AniList-only resume progress of 2 → ep 3', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1, myAnimeListId: 99 } as unknown as AnimeDetail),
        filteredEpisodes: eps3(),
        resumeProgress: progress({ hasAccount: true, status: 'watching', episodes: 2 })
      })
    )
    expect(dl.continueTarget.value?.episodeInt).toBe('3')
    expect(dl.continueReady.value).toBe(true)
  })

  it('priority 1 needs an account: episodes with no account fall through to local progress', () => {
    const dl = useEpisodeDownloads(
      makeDeps({ filteredEpisodes: eps3(), resumeProgress: progress({ episodes: 2 }) })
    )
    expect(dl.continueTarget.value?.episodeInt).toBe('1')
  })

  it('priority 2: unfinished saved position wins (most recent)', () => {
    const deps = makeDeps({ filteredEpisodes: eps3() })
    const dl = useEpisodeDownloads(deps)
    deps.watchProgress.value = {
      '1': { position: 100, duration: 1440, updatedAt: 10 } as unknown as WatchProgressEntry,
      '2': { position: 200, duration: 1440, updatedAt: 20 } as unknown as WatchProgressEntry
    }
    expect(dl.continueTarget.value?.episodeInt).toBe('2')
  })

  it('priority 3: first episode after last locally-watched', () => {
    const deps = makeDeps({ filteredEpisodes: eps3() })
    const dl = useEpisodeDownloads(deps)
    deps.watchProgress.value = {
      '1': { watched: true } as unknown as WatchProgressEntry
    }
    expect(dl.continueTarget.value?.episodeInt).toBe('2')
  })

  it('priority 4: everything watched → last episode', () => {
    const deps = makeDeps({ filteredEpisodes: eps3() })
    const dl = useEpisodeDownloads(deps)
    deps.watchProgress.value = {
      '1': { watched: true } as unknown as WatchProgressEntry,
      '2': { watched: true } as unknown as WatchProgressEntry,
      '3': { watched: true } as unknown as WatchProgressEntry
    }
    expect(dl.continueTarget.value?.episodeInt).toBe('3')
  })
})

describe('useEpisodeDownloads — continueReady', () => {
  it('false while episodes loading', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1 } as unknown as AnimeDetail),
        filteredEpisodes: computed(() => [mkEpisode(1, '1')]),
        loadingEpisodes: ref(true)
      })
    )
    expect(dl.continueReady.value).toBe(false)
  })

  it('false when MAL anime but the accounts are not yet checked', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1, myAnimeListId: 99 } as unknown as AnimeDetail),
        filteredEpisodes: computed(() => [mkEpisode(1, '1')]),
        resumeProgress: progress({ checked: false })
      })
    )
    expect(dl.continueReady.value).toBe(false)
  })

  it('false while the primary rate is loading', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1, myAnimeListId: 99 } as unknown as AnimeDetail),
        filteredEpisodes: computed(() => [mkEpisode(1, '1')]),
        resumeProgress: progress({ hasAccount: true, loading: true })
      })
    )
    expect(dl.continueReady.value).toBe(false)
  })

  it('loading with no account does not block', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1, myAnimeListId: 99 } as unknown as AnimeDetail),
        filteredEpisodes: computed(() => [mkEpisode(1, '1')]),
        resumeProgress: progress({ loading: true })
      })
    )
    expect(dl.continueReady.value).toBe(true)
  })

  it('true once everything is settled', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1 } as unknown as AnimeDetail),
        filteredEpisodes: computed(() => [mkEpisode(1, '1')])
      })
    )
    expect(dl.continueReady.value).toBe(true)
  })
})

describe('useEpisodeDownloads — continueLabel', () => {
  it('shows Resume when position > 0 and not watched', () => {
    const deps = makeDeps({
      filteredEpisodes: computed(() => [mkEpisode(1, '5')])
    })
    const dl = useEpisodeDownloads(deps)
    deps.watchProgress.value = {
      '5': { position: 60, duration: 1440, updatedAt: 1 } as unknown as WatchProgressEntry
    }
    expect(dl.continueLabel.value).toBe('Resume · Ep 5')
  })

  it('shows Continue when no saved position', () => {
    const dl = useEpisodeDownloads(
      makeDeps({
        filteredEpisodes: computed(() => [mkEpisode(1, '5')])
      })
    )
    expect(dl.continueLabel.value).toBe('Continue · Ep 5')
  })
})

describe('useEpisodeDownloads — file helpers', () => {
  it('hasAnyFile reflects fileStatus', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    deps.fileStatus.value = {
      '1': [{ type: 'mkv', filePath: '/x.mkv', author: 'tag' }]
    }
    expect(dl.hasAnyFile('1')).toBe(true)
    expect(dl.hasAnyFile('2')).toBe(false)
  })

  it('getFileForTranslation matches by sanitized author tag', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    deps.fileStatus.value = {
      '1': [
        { type: 'mkv', filePath: '/Anidub.mkv', author: 'Anidub' },
        { type: 'mp4', filePath: '/AniLibria.mp4', author: 'AniLibria' }
      ]
    }
    deps.episodeMeta.value = {
      '1': [
        { translationId: 10, author: 'Anidub' } as unknown as EpisodeMeta,
        { translationId: 20, author: 'AniLibria' } as unknown as EpisodeMeta
      ]
    }
    expect(dl.getFileForTranslation('1', 10)?.filePath).toBe('/Anidub.mkv')
    expect(dl.getFileForTranslation('1', 20)?.filePath).toBe('/AniLibria.mp4')
    expect(dl.getFileForTranslation('1', 999)).toBeNull()
  })

  it('getFileForTranslation falls back to a legacy untagged file when sole entry', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    deps.fileStatus.value = { '1': [{ type: 'mkv', filePath: '/legacy.mkv' }] }
    deps.episodeMeta.value = {
      '1': [{ translationId: 7, author: 'X' } as unknown as EpisodeMeta]
    }
    expect(dl.getFileForTranslation('1', 7)?.filePath).toBe('/legacy.mkv')
  })

  it('selectedTrHasFile only true when selectedTr is set and matched', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    deps.fileStatus.value = {
      '1': [{ type: 'mkv', filePath: '/file.mkv', author: 'A' }]
    }
    deps.episodeMeta.value = {
      '1': [{ translationId: 100, author: 'A' } as unknown as EpisodeMeta]
    }
    const row = mkRow({ episodeId: 1, episodeInt: '1', selectedTrId: 100 })
    expect(dl.selectedTrHasFile(row)).toBe(true)
    const noTr = mkRow({ episodeInt: '1' })
    expect(dl.selectedTrHasFile(noTr)).toBe(false)
  })
})

describe('useEpisodeDownloads — buildTranslationList / buildAllEpisodes', () => {
  it('buildTranslationList projects allTranslations through getRealHeight', () => {
    const probed = new Map<number, number>([[2, 1080]])
    const dl = useEpisodeDownloads(
      makeDeps({
        getRealHeight: (tr: Translation) => probed.get(tr.id) ?? tr.height
      })
    )
    const row = mkRow({ selectedTrId: 1, selectedTrAuthor: 'A', selectedTrHeight: 720 })
    row.allTranslations = [
      { id: 1, type: 'subRu', authorsSummary: 'A', height: 720, isActive: 1 } as Translation,
      { id: 2, type: 'voiceRu', authorsSummary: 'B', height: 720, isActive: 1 } as Translation
    ]
    const list = dl.buildTranslationList(row)
    expect(list).toEqual([
      { id: 1, label: 'A', type: 'subRu', height: 720 },
      { id: 2, label: 'B', type: 'voiceRu', height: 1080 }
    ])
  })

  it('buildAllEpisodes covers active translations + downloadedTrIds', () => {
    const ep = mkEpisode(1, '1')
    const detail = {
      ...ep,
      translations: [
        { id: 10, type: 'subRu', authorsSummary: 'A', height: 720, isActive: 1 } as Translation,
        { id: 11, type: 'voiceRu', authorsSummary: 'B', height: 480, isActive: 0 } as Translation
      ],
      duration: 1440,
      mediaInfo: null,
      translationCount: 2
    } as unknown as EpisodeDetail
    const episodes = ref(new Map<number, EpisodeDetail>([[1, detail]]))
    const deps = makeDeps({
      filteredEpisodes: computed(() => [ep]),
      episodes
    })
    const dl = useEpisodeDownloads(deps)
    deps.episodeMeta.value = {
      '1': [{ translationId: 10, author: 'A' } as unknown as EpisodeMeta]
    }
    const out = dl.buildAllEpisodes()
    expect(out).toHaveLength(1)
    expect(out[0].translations).toEqual([{ id: 10, label: 'A', type: 'subRu', height: 720 }])
    expect(out[0].downloadedTrIds).toEqual([10])
    // #419: the upstream episode id rides along so the player can fetch an entry
    // it was handed no translations for. `episodeInt` is not a usable key —
    // `getEpisodesBatch` takes ids — and the two differ here on purpose in the
    // pin below.
    expect(out[0].id).toBe(1)
  })

  it('leaves off-page entries translation-less while still marking them downloaded', () => {
    // The two-source mismatch #419 works around, pinned rather than fixed here:
    // `translations` comes from `deps.episodes`, which the detail view only ever
    // fills for the PAGE_SIZE page it is showing, while `downloadedTrIds` comes
    // from the anime-wide `episodeMeta`. So an anime longer than one page hands
    // the player entries that claim a downloaded translation and list none.
    //
    // This is a pin, not a regression test: it is green before #419 and stays
    // green after, because the fill is the PLAYER's job — `goToEpisode` fetches
    // the target's page on demand. If a later change makes this composable
    // fetch every page instead, this goes red and the on-demand path in
    // `PlayerView` becomes dead code that should go with it.
    const onPage = mkEpisode(1, '1')
    const offPage = mkEpisode(31, '31')
    const detail = {
      ...onPage,
      translations: [
        { id: 10, type: 'subRu', authorsSummary: 'A', height: 720, isActive: 1 } as Translation
      ],
      duration: 1440,
      mediaInfo: null,
      translationCount: 1
    } as unknown as EpisodeDetail
    // Only the first page's detail is in the map — exactly what the detail view
    // holds while showing page 1 of a 31-episode anime.
    const episodes = ref(new Map<number, EpisodeDetail>([[1, detail]]))
    const deps = makeDeps({
      filteredEpisodes: computed(() => [onPage, offPage]),
      episodes
    })
    const dl = useEpisodeDownloads(deps)
    deps.episodeMeta.value = {
      '1': [{ translationId: 10, author: 'A' } as unknown as EpisodeMeta],
      '31': [{ translationId: 77, author: 'A' } as unknown as EpisodeMeta]
    }
    const out = dl.buildAllEpisodes()
    expect(out).toHaveLength(2)
    expect(out[1].episodeInt).toBe('31')
    expect(out[1].translations).toEqual([])
    // The half that makes the dead end silent rather than obvious: the entry
    // looks playable to the resolution chain's arm (a) — a downloaded id is
    // present — and then nothing in `translations` matches it.
    expect(out[1].downloadedTrIds).toEqual([77])
    // And the id the player fetches by, which is NOT the episode number.
    expect(out[1].id).toBe(31)
  })
})

describe('useEpisodeDownloads — downloadGroupChanged', () => {
  it('returns false for two undefineds', () => {
    const dl = useEpisodeDownloads(makeDeps())
    expect(dl.downloadGroupChanged(undefined, undefined)).toBe(false)
  })

  it('returns true when one side missing', () => {
    const dl = useEpisodeDownloads(makeDeps())
    expect(
      dl.downloadGroupChanged(undefined, { mergeStatus: 'idle' } as unknown as EpisodeGroup)
    ).toBe(true)
  })

  it('detects mergeStatus / video.bytesReceived deltas', () => {
    const dl = useEpisodeDownloads(makeDeps())
    const a = {
      mergeStatus: 'idle',
      video: { status: 'downloading', bytesReceived: 100, totalBytes: 200, speed: 50 }
    } as unknown as EpisodeGroup
    const b = {
      mergeStatus: 'idle',
      video: { status: 'downloading', bytesReceived: 150, totalBytes: 200, speed: 50 }
    } as unknown as EpisodeGroup
    expect(dl.downloadGroupChanged(a, b)).toBe(true)
    expect(dl.downloadGroupChanged(a, a)).toBe(false)
  })
})

describe('useEpisodeDownloads — updateDownloadGroups', () => {
  it('filters by animeName + writes change-detected snapshot', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    dl.updateDownloadGroups([
      {
        animeName: 'TestAnime',
        episodeLabel: 'Episode 1',
        mergeStatus: 'idle',
        video: { status: 'downloading', bytesReceived: 50, totalBytes: 100 }
      } as unknown as EpisodeGroup,
      {
        animeName: 'OtherAnime',
        episodeLabel: 'Episode 1'
      } as unknown as EpisodeGroup
    ])
    expect(deps.downloadGroups.value.size).toBe(1)
    expect(deps.downloadGroups.value.has('Episode 1')).toBe(true)
  })

  it('skips write when nothing changed', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    const group = {
      animeName: 'TestAnime',
      episodeLabel: 'Episode 1',
      mergeStatus: 'idle',
      video: { status: 'downloading', bytesReceived: 50, totalBytes: 100 }
    } as unknown as EpisodeGroup
    dl.updateDownloadGroups([group])
    const ref1 = deps.downloadGroups.value
    dl.updateDownloadGroups([group])
    expect(deps.downloadGroups.value).toBe(ref1)
  })

  it('detects removals as a change', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    dl.updateDownloadGroups([
      {
        animeName: 'TestAnime',
        episodeLabel: 'Episode 1',
        mergeStatus: 'idle'
      } as unknown as EpisodeGroup
    ])
    dl.updateDownloadGroups([])
    expect(deps.downloadGroups.value.size).toBe(0)
  })
})

describe('useEpisodeDownloads — actions', () => {
  it('downloadAll skips locked / has-file rows; enqueues the rest', async () => {
    const downloadEnqueue = vi.fn().mockResolvedValue(undefined)
    const downloadedAnimeAdd = vi.fn().mockResolvedValue(undefined)
    setApi({
      getSetting: vi.fn().mockResolvedValue('valid-token'),
      downloadEnqueue,
      downloadedAnimeAdd
    })
    const lockedRow = mkRow({
      episodeId: 1,
      episodeInt: '1',
      selectedTrId: 100,
      isLocked: true
    })
    const hasFileRow = mkRow({ episodeId: 2, episodeInt: '2', selectedTrId: 101 })
    const newRow = mkRow({
      episodeId: 3,
      episodeInt: '3',
      selectedTrId: 102,
      selectedTrType: 'voiceRu',
      selectedTrAuthor: 'X',
      selectedTrHeight: 1080
    })
    const deps = makeDeps({
      anime: ref({ id: 99 } as unknown as AnimeDetail),
      episodeRows: computed(() => [lockedRow, hasFileRow, newRow])
    })
    const dl = useEpisodeDownloads(deps)
    // Mark episode 2 as having a file
    deps.fileStatus.value = {
      '2': [{ type: 'mkv', filePath: '/x.mkv', author: 'A' }]
    }
    deps.episodeMeta.value = {
      '2': [{ translationId: 101, author: 'A' } as unknown as EpisodeMeta]
    }
    await dl.downloadAll()
    expect(downloadedAnimeAdd).toHaveBeenCalled()
    expect(downloadEnqueue).toHaveBeenCalledTimes(1)
    const requests = downloadEnqueue.mock.calls[0][0] as DownloadRequest[]
    expect(requests).toHaveLength(1)
    expect(requests[0].translationId).toBe(102)
    expect(requests[0].height).toBe(1080)
  })

  it('downloadAll early-returns on missing token', async () => {
    const downloadEnqueue = vi.fn()
    setApi({
      getSetting: vi.fn().mockResolvedValue(''),
      downloadEnqueue
    })
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1 } as unknown as AnimeDetail),
        episodeRows: computed(() => [mkRow({ episodeId: 1, episodeInt: '1', selectedTrId: 50 })])
      })
    )
    await dl.downloadAll()
    expect(downloadEnqueue).not.toHaveBeenCalled()
    expect(dl.errorMessage.value).toMatch(/token/i)
  })

  it('playStream writes errorMessage instead of going silent when the stream URL is null', async () => {
    setApi({ playerGetStreamUrl: vi.fn().mockResolvedValue(null) })
    const row = mkRow({ episodeId: 1, episodeInt: '1', selectedTrId: 100 })
    const deps = makeDeps({
      anime: ref({ id: 1 } as unknown as AnimeDetail)
    })
    const dl = useEpisodeDownloads(deps)
    const openPlayerSpy = vi.spyOn(deps.playerStore, 'openPlayer')
    await dl.playStream(row)
    expect(openPlayerSpy).not.toHaveBeenCalled()
    expect(dl.errorMessage.value).toMatch(/Settings/i)
  })

  describe('openFile in system mode (#788)', () => {
    const MAC_NO_APP =
      'No app on this Mac opens .mkv files; switch to the built-in player in Settings → Player'

    function rigOpen(result: SystemOpenResult) {
      const fileOpenInSystemPlayer = vi.fn().mockResolvedValue(result)
      const fileCheckEpisodes = vi.fn().mockResolvedValue({})
      setApi({
        // main's raw string, which the old path showed as-is
        fileOpen: vi.fn().mockResolvedValue('Failed to open path'),
        fileOpenInSystemPlayer,
        fileCheckEpisodes,
        downloadedEpisodesGet: vi.fn().mockResolvedValue({}),
        playerGetLocalSubtitles: vi.fn().mockResolvedValue(null)
      })
      const row = mkRow({ episodeId: 1, episodeInt: '1', selectedTrId: 100 })
      const deps = makeDeps({
        anime: ref({ id: 1 } as unknown as AnimeDetail),
        filteredEpisodes: computed(() => [row.episode]),
        episodeRows: computed(() => [row])
      })
      deps.fileStatus.value = { '1': [{ type: 'mkv', filePath: '/a/ep1.mkv', author: 'A' }] }
      deps.episodeMeta.value = { '1': [{ translationId: 100, author: 'A' } as EpisodeMeta] }
      const dl = useEpisodeDownloads(deps)
      const openPlayer = vi.spyOn(deps.playerStore, 'openPlayer')
      return { dl, deps, row, openPlayer, fileOpenInSystemPlayer, fileCheckEpisodes }
    }

    it('no-app: errorMessage is the mapped text and systemOpenFailed is set', async () => {
      const r = rigOpen({ ok: false, kind: 'no-app', message: MAC_NO_APP })
      await r.dl.openFile(r.row)
      expect(r.fileOpenInSystemPlayer).toHaveBeenCalledWith('/a/ep1.mkv')
      expect(r.dl.errorMessage.value).toBe(MAC_NO_APP)
      expect(r.dl.systemOpenFailed.value).toBe(true)
      expect(r.openPlayer).not.toHaveBeenCalled()
    })

    it("the notice's Play in built-in player opens the player store in system mode", async () => {
      const r = rigOpen({ ok: false, kind: 'no-app', message: MAC_NO_APP })
      await r.dl.openFile(r.row)
      await r.dl.openFailedInBuiltin()
      expect(r.openPlayer).toHaveBeenCalledTimes(1)
      expect(r.openPlayer.mock.calls[0][0]).toMatchObject({ filePath: '/a/ep1.mkv' })
      expect(r.deps.playerMode.value).toBe('system')
      expect(r.fileOpenInSystemPlayer).toHaveBeenCalledTimes(1)
      // The notice stays until the next Play.
      expect(r.dl.systemOpenFailed.value).toBe(false)
      expect(r.dl.errorMessage.value).toBe('')
    })

    it("opens in the app with the mode 'mpv' (#827)", async () => {
      const r = rigOpen({ ok: true })
      r.deps.playerMode.value = 'mpv'
      await r.dl.openFile(r.row)
      expect(r.openPlayer).toHaveBeenCalledTimes(1)
      expect(r.fileOpenInSystemPlayer).not.toHaveBeenCalled()
    })

    it('openFile(row, { builtin: true }) opens the player store in system mode', async () => {
      const r = rigOpen({ ok: true })
      await r.dl.openFile(r.row, { builtin: true })
      expect(r.openPlayer).toHaveBeenCalledTimes(1)
      expect(r.fileOpenInSystemPlayer).not.toHaveBeenCalled()
    })

    it('not-found: plain text, no notice, and the file status is refreshed', async () => {
      const r = rigOpen({ ok: false, kind: 'not-found', message: 'File not found' })
      await r.dl.openFile(r.row)
      expect(r.dl.errorMessage.value).toBe('File not found')
      expect(r.dl.systemOpenFailed.value).toBe(false)
      expect(r.fileCheckEpisodes).toHaveBeenCalled()
    })

    it('another message replacing it drops the notice', async () => {
      const r = rigOpen({ ok: false, kind: 'failed', message: "Couldn't open the file: x" })
      await r.dl.openFile(r.row)
      expect(r.dl.systemOpenFailed.value).toBe(true)
      r.dl.errorMessage.value = 'API token is required for downloads. Set it in Settings.'
      expect(r.dl.systemOpenFailed.value).toBe(false)
    })

    it('a system open that took the file shows nothing', async () => {
      const r = rigOpen({ ok: true })
      await r.dl.openFile(r.row)
      expect(r.dl.errorMessage.value).toBe('')
      expect(r.dl.systemOpenFailed.value).toBe(false)
    })
  })

  it('cancelEpisodeDownload + cancelAllDownloads route to IPC', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    setApi({ downloadCancelByEpisode: cancel })
    const dl = useEpisodeDownloads(makeDeps())
    await dl.cancelEpisodeDownload('Episode 7')
    expect(cancel).toHaveBeenCalledWith('TestAnime', 'Episode 7')
    await dl.cancelAllDownloads()
    expect(cancel).toHaveBeenCalledWith('TestAnime')
  })
})

describe('useEpisodeDownloads — offline (#568)', () => {
  function offlineDl(isOffline: boolean): {
    dl: ReturnType<typeof useEpisodeDownloads>
    enqueue: ReturnType<typeof vi.fn>
    cancel: ReturnType<typeof vi.fn>
    row: EpisodeRow
  } {
    const enqueue = vi.fn().mockResolvedValue(undefined)
    const cancel = vi.fn().mockResolvedValue(undefined)
    setApi({
      getSetting: vi.fn().mockResolvedValue('valid-token'),
      downloadEnqueue: enqueue,
      downloadedAnimeAdd: vi.fn().mockResolvedValue(undefined),
      downloadCancelByEpisode: cancel
    })
    const row = mkRow({ episodeId: 1, episodeInt: '1', selectedTrId: 50 })
    const dl = useEpisodeDownloads(
      makeDeps({
        anime: ref({ id: 1 } as unknown as AnimeDetail),
        episodeRows: computed(() => [row]),
        isOffline: ref(isOffline)
      })
    )
    return { dl, enqueue, cancel, row }
  }

  it('offline: both download actions are refused and the reason is exposed', async () => {
    const { dl, enqueue, row } = offlineDl(true)
    expect(dl.downloadBlockedReason.value).toBe('Downloads need an internet connection')
    await dl.downloadEpisode(row)
    await dl.downloadAll()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('offline: cancel still reaches main', async () => {
    const { dl, cancel } = offlineDl(true)
    await dl.cancelEpisodeDownload('Episode 1')
    await dl.cancelAllDownloads()
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('online: both enqueue and there is no reason — today', async () => {
    const { dl, enqueue, row } = offlineDl(false)
    expect(dl.downloadBlockedReason.value).toBeNull()
    await dl.downloadEpisode(row)
    await dl.downloadAll()
    expect(enqueue).toHaveBeenCalledTimes(2)
  })

  it('without an isOffline dep it reads as online', () => {
    expect(useEpisodeDownloads(makeDeps()).downloadBlockedReason.value).toBeNull()
  })
})

describe('useEpisodeDownloads — pure utilities', () => {
  it('dlProgress returns 0 on null/zero totalBytes, otherwise percent', () => {
    const dl = useEpisodeDownloads(makeDeps())
    expect(dl.dlProgress(null)).toBe(0)
    expect(
      dl.dlProgress({ totalBytes: 0, bytesReceived: 10 } as unknown as DownloadProgressItem)
    ).toBe(0)
    expect(
      dl.dlProgress({ totalBytes: 200, bytesReceived: 50 } as unknown as DownloadProgressItem)
    ).toBe(25)
  })

  it('getGroup lookups the per-episodeFull entry', () => {
    const deps = makeDeps()
    const dl = useEpisodeDownloads(deps)
    const g = { episodeLabel: 'Episode 1' } as unknown as EpisodeGroup
    deps.downloadGroups.value = new Map([['Episode 1', g]])
    expect(dl.getGroup('Episode 1')).toStrictEqual(g)
    expect(dl.getGroup('Episode 2')).toBeUndefined()
  })
})

describe('useEpisodeDownloads — rescan broadcast', () => {
  it('keeps an episode stored under its pre-7.11.1 name, next to one under the current name', () => {
    const MID = 'M'.repeat(210)
    let cb: ((animeName: string, data: unknown) => void) | null = null
    setApi({
      onFileEpisodesChanged: (fn) => {
        cb = fn
        return noopSub()
      }
    })
    const fileStatus = ref<Record<string, FileEntry[]>>({})
    const deps = makeDeps({
      anime: ref({ id: 1 } as unknown as AnimeDetail),
      getFileTitle: () => MID,
      filteredEpisodes: computed(() => [mkEpisode(1, '1'), mkEpisode(6, '6')]),
      fileStatus
    })
    useEpisodeDownloads(deps).subscribeFileEpisodesChanged()
    const entry = [{ type: 'mkv', filePath: '/x' }] as unknown as FileEntry[]
    cb!(MID, {
      [legacySanitizeFilename(`${MID} - 01`)]: entry,
      [sanitizeFilename(`${MID} - 06`)]: entry
    })
    expect(Object.keys(fileStatus.value).sort()).toEqual(['1', '6'])
  })
})

// #859: the record has none of the key's letters here, so a call that takes a
// name from the record instead of `getFileTitle` goes red by itself.
describe('useEpisodeDownloads — every call for a file uses the name on disk', () => {
  const KEY = 'Name on disk'
  const FILE = { type: 'mkv', filePath: '/x.mkv', author: 'A', translationId: 10 }

  function setup() {
    const row = mkRow({ selectedTrId: 10 })
    const api = {
      getSetting: vi.fn(async () => 'token'),
      fileCheckEpisodes: vi.fn(async () => ({})),
      downloadedEpisodesGet: vi.fn(async () => ({})),
      downloadedAnimeAdd: vi.fn(async () => undefined),
      downloadEnqueue: vi.fn(async (_: DownloadRequest[]) => undefined),
      downloadCancelByEpisode: vi.fn(async () => undefined),
      fileDeleteEpisode: vi.fn(async () => undefined),
      playerGetLocalSubtitles: vi.fn(async () => null),
      playerGetStreamUrl: vi.fn(async () => ({ streamUrl: 'u', availableStreams: [] })),
      playerFindLocalFile: vi.fn(async () => ({ filePath: '/x.part', isPartial: true })),
      onFileEpisodesChanged: vi.fn((_: (name: string, data: unknown) => void) => noopSub())
    }
    setApi(api as unknown as Partial<Api>)
    const deps = makeDeps({
      anime: ref({
        id: 1,
        title: 'Title',
        titles: { ru: 'Russian', romaji: 'Romaji', en: 'English' }
      } as unknown as AnimeDetail),
      getFileTitle: () => KEY,
      filteredEpisodes: computed(() => [row.episode]),
      episodeRows: computed(() => [row]),
      playerMode: ref<'system' | 'builtin'>('builtin')
    })
    const withFile = (): void => {
      deps.fileStatus.value = { '1': [FILE] as unknown as FileEntry[] }
      deps.episodeMeta.value = {
        '1': [{ translationId: 10, author: 'A' }] as unknown as EpisodeMeta[]
      }
    }
    return { row, api, deps, withFile, dl: useEpisodeDownloads(deps) }
  }

  it('looking files up, and a rescan', async () => {
    const { dl, api, deps } = setup()
    await dl.checkFileStatus()
    expect(api.fileCheckEpisodes).toHaveBeenCalledWith(KEY, ['1'])

    dl.subscribeFileEpisodesChanged()
    api.onFileEpisodesChanged.mock.calls[0][0](KEY, { [`${KEY} - 01`]: [FILE] })
    expect(Object.keys(deps.fileStatus.value)).toEqual(['1'])
  })

  it('downloading one episode or all', async () => {
    const { dl, api, row } = setup()
    await dl.downloadEpisode(row)
    await dl.downloadAll()
    expect(api.downloadEnqueue.mock.calls.map(([r]) => r[0].animeName)).toEqual([KEY, KEY])
  })

  it('finding its downloads in the queue', () => {
    const { dl } = setup()
    dl.updateDownloadGroups([
      { animeName: KEY, episodeLabel: 'Episode 1' } as unknown as EpisodeGroup
    ])
    expect(dl.getGroup('Episode 1')).toBeDefined()
  })

  it('cancelling one episode or all', async () => {
    const { dl, api } = setup()
    await dl.cancelEpisodeDownload('Episode 1')
    await dl.cancelAllDownloads()
    expect(api.downloadCancelByEpisode.mock.calls).toEqual([[KEY, 'Episode 1'], [KEY]])
  })

  it('deleting an episode', async () => {
    const { dl, api, row, withFile } = setup()
    withFile()
    await dl.deleteFile(row)
    expect(api.fileDeleteEpisode).toHaveBeenCalledWith(KEY, '1', 1, 10)
  })

  it('playing a file, a stream and an unfinished download', async () => {
    const { dl, api, deps, row, withFile } = setup()
    const open = vi.spyOn(deps.playerStore, 'openPlayer')
    withFile()
    await dl.openFile(row)
    await dl.playStream(row)
    deps.downloadGroups.value = new Map([
      ['Episode 1', { video: { translationId: 10 } } as unknown as EpisodeGroup]
    ])
    await dl.playPartial(row)
    expect(api.playerFindLocalFile).toHaveBeenCalledWith(KEY, '1', 10, 'Episode 1')
    expect(open.mock.calls.map(([p]) => p.animeName)).toEqual([KEY, KEY, KEY])
  })
})
