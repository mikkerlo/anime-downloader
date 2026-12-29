import { ipcMain } from 'electron'
import { markSlow, SLOW_IPC_MS } from '../lib/perf'
import type { StorageService } from '../store/types'
import type { CredentialVault } from '../trackers/credential-vault'
import type { TrackerLifecycle } from '../trackers/lifecycle'
import type { TrackerAuthSessions } from '../trackers/auth-session'
import type { MalSetup } from '../trackers/mal/setup'
import type { AniListCalendar } from '../trackers/anilist/calendar'
import type { AniListRelated } from '../trackers/anilist/related'
import type { MalRelated } from '../trackers/mal/related'
import type { TrackerRecommendations } from '../trackers/recommendations'
import type { TrackerRateEntry } from '../trackers/types'
import type { SmotretApi, AnimeDetail, AnimeSearchResult } from '../smotret-api'
import type { AnimeCacheService } from '../services/anime-cache'
import type { ColdStorageService } from '../services/cold-storage'
import type { SkipAnalysisService } from '../services/skip-analysis'
import type { ShikimoriSyncService } from '../services/shikimori-sync'
import type { TrackerFanOut } from '../services/trackers/fan-out'
import type { TrackerRates } from '../services/trackers/rates'
import type { TrackerChoices } from '../services/trackers/choices'
import type { TrackerFriends } from '../services/trackers/friends'
import type { TrackerHistory } from '../services/trackers/history'
import type { TrackerReconcile } from '../services/trackers/reconcile'
import type { DownloadManager } from '../download-manager'
import type { ShikiUserRateStatus } from '../shikimori'
import type { AutoDlReason, AutoDlTickResult } from '../auto-downloader'
import type { StreamingService } from '../streaming'
import type { Mp4StatsService } from '../services/mp4-stats'
import type { PlayerLockService } from '../services/player-lock'
import type { SubtitleCache } from '../services/subtitle-cache'
import type { PlayerPresenceService } from '../services/player-presence'
import type { MpvService } from '../mpv-host'
import type { MpvPlayerService } from '../services/mpv-player'
import type { ShaderLevels } from '../services/mpv-player/shader-levels'
import type { OfflineService } from '../services/offline'
import type { RecentWatchIndex } from '../lib/recent-watch'
import type { AttachedLibraryService } from '../services/attached-library'
import * as appRouter from './app.ipc'
import * as animeRouter from './anime.ipc'
import * as libraryRouter from './library.ipc'
import * as cacheRouter from './cache.ipc'
import * as homeRouter from './home.ipc'
import * as recentlyViewedRouter from './recently-viewed.ipc'
import * as downloadsRouter from './downloads.ipc'
import * as ffmpegRouter from './ffmpeg.ipc'
import * as cleanupRouter from './cleanup.ipc'
import * as downloadedAnimeRouter from './downloaded-anime.ipc'
import * as shikimoriRouter from './shikimori.ipc'
import * as trackersRouter from './trackers.ipc'
import * as skipDetectorRouter from './skip-detector.ipc'
import * as storageRouter from './storage.ipc'
import * as fileRouter from './file.ipc'
import * as shellRouter from './shell.ipc'
import * as settingsRouter from './settings.ipc'
import * as watchProgressRouter from './watch-progress.ipc'
import * as autoDownloadRouter from './auto-download.ipc'
import * as playerRouter from './player.ipc'
import * as mpvRouter from './mpv.ipc'
import * as syncplayRouter from './syncplay.ipc'
import * as debugRouter from './debug.ipc'
import * as offlineRouter from './offline.ipc'
import * as sharedLibraryRouter from './shared-library.ipc'
import type { SharedLibraryExportService } from '../services/shared-library-export'
import type { SharedLibraryImportService } from '../services/shared-library-import'
import type { SyncRunner } from '../services/sync-runner'
import type { PrepareOfflineService } from '../services/prepare-offline'
import type { FileCheckResult } from '../lib/episode-file-scan'

import type { FfmpegInfo } from '../ffmpeg-binaries'
export type { FfmpegInfo }

// The episode-file scan result type lives with the scanner (#196). Re-exported
// here so the long-standing `import { FileCheckResult } from './ipc'` sites stay
// put.
export type { FileCheckResult }

/**
 * Dependencies passed to every per-domain IPC router (refactor epic #84,
 * Phase 3 — decision 3). Grows as later slices extract more services out of
 * `index.ts`; routers must never reach for module-level singletons.
 */
export interface AppDeps {
  store: StorageService
  /** Why this launch didn't start from the `config.json` it found, or null (#648). */
  startupNotice: StartupNotice | null
  /**
   * The AniList / MyAnimeList credential vault (#690): the settings guard and
   * `tracker:set-client-config` (#695) use it.
   */
  credentialVault: CredentialVault
  smotretApi: SmotretApi
  animeCacheService: AnimeCacheService
  coldStorageService: ColdStorageService
  skipAnalysisService: SkipAnalysisService
  downloadManager: DownloadManager
  /**
   * Updates `store.recentAnimeMeta[detail.id]` with the freshest poster/title
   * snapshot. Hoisted as a dep so the anime + home routers don't import the
   * index.ts closure.
   */
  rememberAnimeMeta: (detail: AnimeDetail) => void
  /**
   * Live readers for the ffmpeg/ffprobe paths set by `ensureFfmpeg`. The
   * paths are mutated by `FFMPEG_DELETE`, so handlers must read through the
   * getter on every invocation instead of capturing the value at register-time.
   */
  getFfmpegPath: () => string
  getFfprobePath: () => string
  /** Resets the file-existence cache in `index.ts` after a delete. */
  invalidateFileCache: (animeName: string) => void
  /** `FFMPEG_DELETE`: stops an update, deletes the programs and clears their paths. */
  deleteFfmpeg: () => Promise<void>
  sumShowFiles: (animeName: string) => Promise<{ bytes: number; files: number }>
  checkFfmpeg: () => Promise<FfmpegInfo>
  shikimoriSyncService: ShikimoriSyncService
  /**
   * The fan-out writer (#692): every list change goes through its
   * `applyChange`. The Shikimori router sets Shikimori's primary branch on it.
   */
  trackers: TrackerFanOut
  /**
   * The reads and writes behind the `tracker:*` rate, status and queue channels
   * (#694).
   */
  trackerRates: TrackerRates
  /**
   * The primary tracker's cached entries, read-side normalized with `native`
   * kept (#698): what the Home rail and local search read. `[]` with no
   * account. `index.ts` passes `trackerRates.primaryEntries`.
   */
  primaryEntries: () => TrackerRateEntry<unknown>[]
  /**
   * The account lifecycle per tracker (#695): login, switch and logout with
   * #588's park/restore, the session generation, and the accounts state. The
   * Shikimori router sets Shikimori's timer, drain and status steps on it.
   */
  trackerLifecycle: TrackerLifecycle
  /** The sign-in attempts behind `tracker:begin-auth` / `complete-auth` / `cancel-auth` (#695). */
  trackerAuth: TrackerAuthSessions
  /** The primary, mirror and feature-source setters (#696). */
  trackerChoices: TrackerChoices
  /**
   * The AniList and MyAnimeList cards (`trackers/flags.ts`, #703/#702),
   * computed once from `app.isPackaged`. While false, `tracker:begin-auth` and
   * `tracker:complete-auth` refuse both trackers.
   */
  newTrackerCardsEnabled: boolean
  /**
   * Connecting a second tracker (`trackers/flags.ts`, #701), computed once
   * from `app.isPackaged`; the lifecycle gets the same value. While false,
   * `tracker:begin-auth` and `shikimori:get-auth-url` refuse a tracker when
   * another one has a user, so no browser opens and no port is bound.
   */
  secondTrackerEnabled: boolean
  /** The MAL card's redirect URL and client-ID Test (#702). */
  malSetup?: MalSetup
  /** AniList's calendar, `tracker:get-calendar`'s AniList branch (#709). */
  anilistCalendar?: AniListCalendar
  /** AniList's chronology walk, `tracker:get-related`'s AniList branch (#710). */
  anilistRelated?: AniListRelated
  /** MyAnimeList's chronology walk and its 1-hour cache, `tracker:get-related`'s MAL branch (#710). */
  malRelated?: MalRelated
  /**
   * The merged Friends reads (#712), behind `tracker:get-friends*`. Without it
   * the `tracker:*` reads have no sources.
   */
  trackerFriends?: TrackerFriends
  /** One tracker's own list history (#864), behind `tracker:get-history`; empty without it. */
  trackerHistory?: TrackerHistory
  /**
   * For You from the resolved `forYou` source (#711), behind
   * `tracker:get-recommendations`. The Shikimori router hands it its own
   * build as the Shikimori branch. Without it the channel has no source.
   */
  trackerRecommendations?: TrackerRecommendations
  /**
   * The connect-time reconcile review (#708) behind `tracker:reconcile-*`.
   * Without it those channels refuse.
   */
  trackerReconcile?: TrackerReconcile
  /** Resolves smotret-anime entries for a batch of MAL ids (poster-enriched). */
  lookupByMalIds: (malIds: number[]) => Promise<Record<number, AnimeSearchResult>>
  /** Emits `cleanup:prompt` when a downloaded show transitions to `completed`. */
  maybeBroadcastCleanupPrompt: (
    smotretAnime: unknown,
    malId: number,
    status: ShikiUserRateStatus,
    prevStatus?: ShikiUserRateStatus
  ) => Promise<void>
  runAutoDownloadTick: (reason: AutoDlReason) => Promise<AutoDlTickResult>
  /**
   * Fan-out broadcaster to every renderer window: `index.ts`'s `broadcastToAll`
   * through the Shikimori bridge (#694), which shapes Shikimori's raw payloads
   * on the four `tracker:*` rate, queue and status channels.
   */
  broadcast: (channel: string, ...args: unknown[]) => void
  /**
   * Episode-file scanner for `CHANNELS.FILE_CHECK_EPISODES` — cache-first, with
   * a background rescan kicked off when a cache hit is served. The scan cache +
   * helpers stay in `index.ts` because `coldStorageService` also feeds off them.
   */
  checkEpisodeFiles: (animeName: string, episodeInts: string[]) => Promise<FileCheckResult>
  /** Drops the file-scan cache entry whose key sanitizes to `dirName`. */
  invalidateFileCacheByDirName: (dirName: string) => void
  /** Clears the entire file-scan cache (used before a bulk move-to-cold). */
  clearFileCache: () => void
  /** MSE remux/transcode session manager backing the `player:*` channels. */
  streamingService: StreamingService
  /** mp4-faststart sampling service backing `player:find-local-file` + the mp4 debug channels. */
  mp4StatsService: Mp4StatsService
  /** Files the built-in player holds open — gates .part rename + merge (#63). */
  playerLockService: PlayerLockService
  /** Embedded subtitles of local `.mkv` files. */
  subtitleCache: SubtitleCache
  /** Whether any player view is open — holds new merges (#516). */
  playerPresenceService: PlayerPresenceService
  /** libmpv in its own process (#824). Main never loads it. */
  mpvService: MpvService
  /** Plays downloaded files through mpv (#825). */
  mpvPlayerService: MpvPlayerService
  /** What Anime4K's `auto` has learned on this PC (#853). */
  shaderLevels: ShaderLevels
  /** Offline state (#567): Work offline, auto-detect, and the gates that read it. */
  offlineService: OfflineService
  /** Titles watched in the last 90 days, part of the anime-cache scope (#570). */
  recentWatch: RecentWatchIndex
  /**
   * Attached Shared Libraries (#578): the only holder of their roots, which are
   * never storage roots. `player.ipc.ts` asks it after the local resolution.
   */
  attachedLibraryService: AttachedLibraryService
  /** Export to a Shared Library: plan, jobs, re-plug (#574). */
  sharedLibraryExport: SharedLibraryExportService
  /** Copy to this PC and Import all from an attached library (#579). */
  sharedLibraryImport: SharedLibraryImportService
  /** The Shared Library merge (#584): Sync now, the login trigger, status. */
  syncRunner?: SyncRunner
  /** Prepare for offline (#592): start, cancel, state. */
  prepareOffline?: PrepareOfflineService
}

/**
 * Wires every per-domain `*.ipc.ts` router in order. As of Phase 3 slice 3g
 * this is the single IPC entry point — `src/main/index.ts` no longer carries
 * any `ipcMain.handle` calls of its own.
 */
export function registerIpcRouters(deps: AppDeps): void {
  // Every reply below shares the main-process event loop, so one slow handler
  // stalls all of them. Intercept `ipcMain.handle` for the duration of router
  // registration so every channel gets a wall-clock probe that logs replies
  // slower than SLOW_IPC_MS — the profiling that surfaced the store-thrash
  // behind the slow anime-detail open.
  const originalHandle = ipcMain.handle
  ipcMain.handle = ((
    channel: string,
    handler: (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown
  ) => {
    originalHandle.call(ipcMain, channel, async (event, ...args) => {
      const t0 = performance.now()
      try {
        return await handler(event, ...args)
      } finally {
        markSlow(`ipc ${channel}`, t0, SLOW_IPC_MS)
      }
    })
  }) as typeof ipcMain.handle
  try {
    registerAllRouters(deps)
  } finally {
    ipcMain.handle = originalHandle
  }
}

function registerAllRouters(deps: AppDeps): void {
  appRouter.register(deps)
  animeRouter.register(deps)
  libraryRouter.register(deps)
  cacheRouter.register(deps)
  homeRouter.register(deps)
  recentlyViewedRouter.register(deps)
  downloadsRouter.register(deps)
  ffmpegRouter.register(deps)
  cleanupRouter.register(deps)
  downloadedAnimeRouter.register(deps)
  shikimoriRouter.register(deps)
  trackersRouter.register(deps)
  skipDetectorRouter.register(deps)
  storageRouter.register(deps)
  fileRouter.register(deps)
  shellRouter.register(deps)
  settingsRouter.register(deps)
  watchProgressRouter.register(deps)
  autoDownloadRouter.register(deps)
  playerRouter.register(deps)
  mpvRouter.register(deps)
  syncplayRouter.register(deps)
  debugRouter.register(deps)
  offlineRouter.register(deps)
  sharedLibraryRouter.register(deps)
}
