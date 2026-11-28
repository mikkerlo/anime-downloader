import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { CHANNELS, EVENT_CHANNELS, type Unsubscribe } from '@shared/ipc/channels'
import { subscribe } from './subscribe'

const api = {
  validateToken: () => ipcRenderer.invoke(CHANNELS.VALIDATE_TOKEN),
  searchAnime: (query: string) => ipcRenderer.invoke(CHANNELS.SEARCH_ANIME, query),
  searchLocal: (query: string, filters?: LocalSearchFilters) =>
    ipcRenderer.invoke(CHANNELS.SEARCH_LOCAL, query, filters),
  getAnime: (id: number) => ipcRenderer.invoke(CHANNELS.GET_ANIME, id),
  getAnimeCache: (id: number) =>
    ipcRenderer.invoke(CHANNELS.GET_ANIME_CACHE, id) as Promise<AnimeCacheResult | null>,
  getEpisode: (id: number, animeId?: number) =>
    ipcRenderer.invoke(CHANNELS.GET_EPISODE, id, animeId),
  getEpisodesBatch: (episodeIds: number[], animeId?: number) =>
    ipcRenderer.invoke(CHANNELS.GET_EPISODES_BATCH, episodeIds, animeId),
  getEpisodesBatchCached: (episodeIds: number[], animeId?: number) =>
    ipcRenderer.invoke(CHANNELS.GET_EPISODES_BATCH_CACHED, episodeIds, animeId),
  probeEmbedQuality: (translationId: number, animeId?: number) =>
    ipcRenderer.invoke(CHANNELS.PROBE_EMBED_QUALITY, translationId, animeId) as Promise<
      number | null
    >,
  probeFullScanNeeded: (animeId: number, episodeCount: number) =>
    ipcRenderer.invoke(CHANNELS.PROBE_FULL_SCAN_NEEDED, animeId, episodeCount) as Promise<boolean>,
  probeFullScanDone: (animeId: number, episodeCount: number) =>
    ipcRenderer.invoke(CHANNELS.PROBE_FULL_SCAN_DONE, animeId, episodeCount) as Promise<void>,
  reportQualityMismatch: (data: {
    translationId: number
    author: string
    type: string
    reported: number
    actual: number
  }) => ipcRenderer.invoke(CHANNELS.REPORT_QUALITY_MISMATCH, data),
  getQualityMismatchCount: () =>
    ipcRenderer.invoke(CHANNELS.GET_QUALITY_MISMATCH_COUNT) as Promise<number>,
  dumpQualityMismatches: () =>
    ipcRenderer.invoke(CHANNELS.DUMP_QUALITY_MISMATCHES) as Promise<{
      count: number
      path: string
    }>,
  debugGetMp4Stats: () =>
    ipcRenderer.invoke(CHANNELS.DEBUG_GET_MP4_STATS) as Promise<Mp4StreamingStats>,
  debugGetPlayerDiagLog: () =>
    ipcRenderer.invoke(CHANNELS.DEBUG_GET_PLAYER_DIAG_LOG) as Promise<{
      path: string
      exists: boolean
    }>,
  debugResetMp4Stats: () => ipcRenderer.invoke(CHANNELS.DEBUG_RESET_MP4_STATS) as Promise<void>,
  getCachedPoster: (animeId: number) =>
    ipcRenderer.invoke(CHANNELS.CACHE_GET_POSTER, animeId) as Promise<string | null>,
  getCachedPosterIds: () => ipcRenderer.invoke(CHANNELS.CACHE_GET_POSTER_IDS) as Promise<number[]>,
  libraryGet: () => ipcRenderer.invoke(CHANNELS.LIBRARY_GET),
  libraryToggle: (anime: unknown) => ipcRenderer.invoke(CHANNELS.LIBRARY_TOGGLE, anime),
  libraryHas: (id: number) => ipcRenderer.invoke(CHANNELS.LIBRARY_HAS, id),
  libraryGetStatus: (ids: number[]) =>
    ipcRenderer.invoke(CHANNELS.LIBRARY_GET_STATUS, ids) as Promise<
      Record<number, { starred: boolean; downloaded: boolean }>
    >,
  libraryIsDownloaded: (id: number) => ipcRenderer.invoke(CHANNELS.LIBRARY_IS_DOWNLOADED, id),
  libraryGetPriority: () => ipcRenderer.invoke(CHANNELS.LIBRARY_GET_PRIORITY) as Promise<string[]>,
  librarySetPriority: (anime: unknown, priority: boolean) =>
    ipcRenderer.invoke(CHANNELS.LIBRARY_SET_PRIORITY, anime, priority) as Promise<string[]>,
  downloadedAnimeAdd: (anime: unknown) => ipcRenderer.invoke(CHANNELS.DOWNLOADED_ANIME_ADD, anime),
  downloadedAnimeDelete: (animeId: number, animeName: string) =>
    ipcRenderer.invoke(CHANNELS.DOWNLOADED_ANIME_DELETE, animeId, animeName),
  cleanupGetSize: (animeId: number, animeName: string) =>
    ipcRenderer.invoke(CHANNELS.CLEANUP_GET_SIZE, animeId, animeName) as Promise<{
      bytes: number
      files: number
    }>,
  cleanupGetActiveDownloads: (animeName: string) =>
    ipcRenderer.invoke(CHANNELS.CLEANUP_GET_ACTIVE_DOWNLOADS, animeName) as Promise<{
      active: number
    }>,
  cleanupExecute: (animeId: number, animeName: string) =>
    ipcRenderer.invoke(CHANNELS.CLEANUP_EXECUTE, animeId, animeName) as Promise<void>,
  cleanupGetSnoozed: () =>
    ipcRenderer.invoke(CHANNELS.CLEANUP_GET_SNOOZED) as Promise<
      Record<string, { animeName: string }>
    >,
  cleanupSetSnoozed: (animeId: number, snoozed: boolean) =>
    ipcRenderer.invoke(CHANNELS.CLEANUP_SET_SNOOZED, animeId, snoozed) as Promise<void>,
  onCleanupPrompt: subscribe<{ animeId: number; animeName: string; malId: number }>(
    EVENT_CHANNELS.CLEANUP_PROMPT
  ),
  getSetting: (key: string) => ipcRenderer.invoke(CHANNELS.GET_SETTING, key),
  setSetting: (key: string, value: unknown) => ipcRenderer.invoke(CHANNELS.SET_SETTING, key, value),

  homeGetContinueWatching: () =>
    ipcRenderer.invoke(CHANNELS.HOME_GET_CONTINUE_WATCHING) as Promise<ContinueWatchingEntry[]>,

  // Watch progress
  watchProgressSave: (
    animeId: number,
    episodeInt: string,
    position: number,
    duration: number,
    watched: boolean | undefined,
    translationId: number | undefined,
    source: WatchProgressSaveSource
  ) =>
    ipcRenderer.invoke(
      CHANNELS.WATCH_PROGRESS_SAVE,
      animeId,
      episodeInt,
      position,
      duration,
      watched,
      translationId,
      source
    ),
  watchProgressSetWatched: (animeId: number, episodeInt: string, watched: boolean) =>
    ipcRenderer.invoke(
      CHANNELS.WATCH_PROGRESS_SET_WATCHED,
      animeId,
      episodeInt,
      watched
    ) as Promise<WatchProgressEntry | null>,
  watchProgressGet: (animeId: number, episodeInt: string) =>
    ipcRenderer.invoke(CHANNELS.WATCH_PROGRESS_GET, animeId, episodeInt) as Promise<{
      position: number
      duration: number
      updatedAt: number
      watched?: boolean
      translationId?: number
    } | null>,
  watchProgressGetAll: (animeId: number) =>
    ipcRenderer.invoke(CHANNELS.WATCH_PROGRESS_GET_ALL, animeId) as Promise<
      Record<
        string,
        {
          position: number
          duration: number
          updatedAt: number
          watched?: boolean
          translationId?: number
        }
      >
    >,

  // Downloads
  downloadEnqueue: (requests: unknown[]) => ipcRenderer.invoke(CHANNELS.DOWNLOAD_ENQUEUE, requests),
  downloadPause: (id: string) => ipcRenderer.invoke(CHANNELS.DOWNLOAD_PAUSE, id),
  downloadResume: (id: string) => ipcRenderer.invoke(CHANNELS.DOWNLOAD_RESUME, id),
  downloadRestart: (id: string) => ipcRenderer.invoke(CHANNELS.DOWNLOAD_RESTART, id),
  downloadRestartAllFailed: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_RESTART_ALL_FAILED),
  downloadPauseAll: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_PAUSE_ALL),
  downloadResumeAll: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_RESUME_ALL),
  downloadCancel: (id: string) => ipcRenderer.invoke(CHANNELS.DOWNLOAD_CANCEL, id),
  downloadGetQueue: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_GET_QUEUE),
  downloadCancelByEpisode: (animeName: string, episodeLabel?: string) =>
    ipcRenderer.invoke(CHANNELS.DOWNLOAD_CANCEL_BY_EPISODE, animeName, episodeLabel),
  downloadedEpisodesGet: (animeId: number) =>
    ipcRenderer.invoke(CHANNELS.DOWNLOADED_EPISODES_GET, animeId),
  downloadClearCompleted: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_CLEAR_COMPLETED),
  downloadCancelMerge: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_CANCEL_MERGE),
  downloadMerge: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_MERGE),
  ffmpegCheck: () => ipcRenderer.invoke(CHANNELS.FFMPEG_CHECK),
  ffmpegDelete: () => ipcRenderer.invoke(CHANNELS.FFMPEG_DELETE),
  downloadPickDir: () =>
    ipcRenderer.invoke(CHANNELS.DOWNLOAD_PICK_DIR) as Promise<StoragePickDirResult>,
  // File management
  fileCheckEpisodes: (animeName: string, episodeInts: string[]) =>
    ipcRenderer.invoke(CHANNELS.FILE_CHECK_EPISODES, animeName, episodeInts),
  fileOpen: (filePath: string) => ipcRenderer.invoke(CHANNELS.FILE_OPEN, filePath),
  fileShowInFolder: (filePath: string) =>
    ipcRenderer.invoke(CHANNELS.FILE_SHOW_IN_FOLDER, filePath),
  fileDeleteEpisode: (
    animeName: string,
    episodeInt: string,
    animeId?: number,
    translationId?: number
  ) =>
    ipcRenderer.invoke(CHANNELS.FILE_DELETE_EPISODE, animeName, episodeInt, animeId, translationId),
  // FILE_EPISODES_CHANGED is broadcast with two positional args (animeName + map),
  // unlike every other channel which sends a single payload. Inlined rather than
  // shoehorning the helper to support multi-arg events.
  onFileEpisodesChanged: ((callback) => {
    type Episodes = Record<string, EpisodeFileEntry[]>
    const wrapped = (_event: IpcRendererEvent, animeName: string, data: Episodes): void =>
      callback(animeName, data)
    ipcRenderer.on(EVENT_CHANNELS.FILE_EPISODES_CHANGED, wrapped)
    return (): void => {
      ipcRenderer.removeListener(EVENT_CHANNELS.FILE_EPISODES_CHANGED, wrapped)
    }
  }) as (
    callback: (animeName: string, data: Record<string, EpisodeFileEntry[]>) => void
  ) => Unsubscribe,

  // Storage
  storageGetMissingRoot: () =>
    ipcRenderer.invoke(CHANNELS.STORAGE_GET_MISSING_ROOT) as Promise<StorageRootsState>,
  storageClearRoot: (key: StorageRootKey) =>
    ipcRenderer.invoke(CHANNELS.STORAGE_CLEAR_ROOT, key) as Promise<StorageRootsState>,
  storageSetMode: (mode: StorageMode) =>
    ipcRenderer.invoke(CHANNELS.STORAGE_SET_MODE, mode) as Promise<StorageSetModeResult>,
  storagePickHotDir: () =>
    ipcRenderer.invoke(CHANNELS.STORAGE_PICK_HOT_DIR) as Promise<StoragePickDirResult>,
  storageRebindRoot: () =>
    ipcRenderer.invoke(CHANNELS.STORAGE_REBIND_ROOT) as Promise<StorageRebindRootResult>,
  storagePickColdDir: () => ipcRenderer.invoke(CHANNELS.STORAGE_PICK_COLD_DIR),
  storageMoveToCold: () => ipcRenderer.invoke(CHANNELS.STORAGE_MOVE_TO_COLD),
  onStorageMoveToColdProgress: subscribe<{ current: number; total: number; file: string }>(
    EVENT_CHANNELS.STORAGE_MOVE_TO_COLD_PROGRESS
  ),
  storageGetUsage: () => ipcRenderer.invoke(CHANNELS.STORAGE_GET_USAGE) as Promise<StorageUsage>,
  storageRunCleanup: (opts?: { force?: boolean }) =>
    ipcRenderer.invoke(CHANNELS.STORAGE_RUN_CLEANUP, opts) as Promise<CleanupResult>,
  onStorageUsageProgress: subscribe<{ scanned: number; total: number }>(
    EVENT_CHANNELS.STORAGE_USAGE_PROGRESS
  ),
  onStorageCleanupPending: subscribe<{ candidates: CleanupCandidate[] }>(
    EVENT_CHANNELS.STORAGE_CLEANUP_PENDING
  ),
  onStorageCleanupFinished: subscribe<CleanupResult>(EVENT_CHANNELS.STORAGE_CLEANUP_FINISHED),

  downloadScanMerge: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_SCAN_MERGE),
  downloadFixMetadata: () => ipcRenderer.invoke(CHANNELS.DOWNLOAD_FIX_METADATA),
  onFixMetadataProgress: subscribe<unknown>(EVENT_CHANNELS.FIX_METADATA_PROGRESS),

  onDownloadProgress: subscribe<unknown>(EVENT_CHANNELS.DOWNLOAD_PROGRESS),
  onScanMergeProgress: subscribe<unknown>(EVENT_CHANNELS.SCAN_MERGE_PROGRESS),
  onFfmpegDownloadProgress: subscribe<{ status: string; progress?: number; message?: string }>(
    EVENT_CHANNELS.FFMPEG_DOWNLOAD_PROGRESS
  ),
  onFpcalcDownloadProgress: subscribe<{ status: string; progress?: number }>(
    EVENT_CHANNELS.FPCALC_DOWNLOAD_PROGRESS
  ),

  // Skip detection (Phase 1: debug panel only)
  skipDetectorAnalyzeShow: (
    animeId: number,
    episodes: { episodeInt: string; episodeLabel: string; filePath: string }[]
  ) =>
    ipcRenderer.invoke(
      CHANNELS.SKIP_DETECTOR_ANALYZE_SHOW,
      animeId,
      episodes
    ) as Promise<ShowSkipDetections>,
  skipDetectorGetDetections: (animeId: number) =>
    ipcRenderer.invoke(
      CHANNELS.SKIP_DETECTOR_GET_DETECTIONS,
      animeId
    ) as Promise<ShowSkipDetections | null>,
  skipDetectorDetectStream: (animeId: number, episodeInt: string, streamUrl: string) =>
    ipcRenderer.invoke(
      CHANNELS.SKIP_DETECTOR_DETECT_STREAM,
      animeId,
      episodeInt,
      streamUrl
    ) as Promise<EpisodeSkipDetection | null>,
  skipDetectorCancelStreamDetect: () =>
    ipcRenderer.invoke(CHANNELS.SKIP_DETECTOR_CANCEL_STREAM_DETECT) as Promise<void>,
  skipDetectorGetStatus: () =>
    ipcRenderer.invoke(CHANNELS.SKIP_DETECTOR_GET_STATUS) as Promise<{
      animeId: number
      lastProgress: SkipDetectorProgress | null
    } | null>,
  skipDetectorCancel: () => ipcRenderer.invoke(CHANNELS.SKIP_DETECTOR_CANCEL) as Promise<void>,
  skipDetectorCacheStats: () =>
    ipcRenderer.invoke(CHANNELS.SKIP_DETECTOR_CACHE_STATS) as Promise<{ fingerprintCount: number }>,
  skipDetectorBackfillAll: () =>
    ipcRenderer.invoke(CHANNELS.SKIP_DETECTOR_BACKFILL_ALL) as Promise<{
      queued: number
      alreadyAnalyzed: number
      skippedFewEpisodes: number
      total: number
    }>,
  skipDetectorQueueStatus: () =>
    ipcRenderer.invoke(CHANNELS.SKIP_DETECTOR_QUEUE_STATUS) as Promise<{
      currentAnimeId: number | null
      queueLength: number
    }>,
  onSkipDetectorProgress: subscribe<SkipDetectorProgress>(
    EVENT_CHANNELS.SKIP_DETECTOR_ANALYZE_PROGRESS
  ),
  onSkipDetectorSignatureUpdated: subscribe<{
    animeId: number
    perEpisode: Record<string, EpisodeSkipDetection>
  }>(EVENT_CHANNELS.SKIP_DETECTOR_SIGNATURE_UPDATED),

  injectChapters: (
    animeId: number,
    episodes: { episodeInt: string; episodeLabel: string; filePath: string }[]
  ) =>
    ipcRenderer.invoke(CHANNELS.DOWNLOAD_INJECT_CHAPTERS, animeId, episodes) as Promise<{
      written: number
      skipped: number
      failed: number
      total: number
    }>,
  onChapterInjectProgress: subscribe<ChapterInjectProgress>(EVENT_CHANNELS.CHAPTER_INJECT_PROGRESS),

  shellOpenExternal: (url: string) =>
    ipcRenderer.invoke(CHANNELS.SHELL_OPEN_EXTERNAL, url) as Promise<boolean>,

  // Player
  playerGetStreamUrl: (translationId: number, maxHeight: number) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_GET_STREAM_URL, translationId, maxHeight),
  playerGetLocalSubtitles: (filePath: string) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_GET_LOCAL_SUBTITLES, filePath) as Promise<string | null>,
  playerFindLocalFile: (
    animeName: string,
    episodeInt: string,
    translationId: number,
    episodeLabel: string,
    animeId?: number
  ) =>
    ipcRenderer.invoke(
      CHANNELS.PLAYER_FIND_LOCAL_FILE,
      animeName,
      episodeInt,
      translationId,
      episodeLabel,
      animeId
    ) as Promise<PlayerLocalFileResult | null>,
  playerOpened: (filePath: string) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_OPENED, filePath) as Promise<void>,
  playerClosed: (filePath: string) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_CLOSED, filePath) as Promise<void>,
  playerViewOpened: () => ipcRenderer.invoke(CHANNELS.PLAYER_VIEW_OPENED) as Promise<void>,
  playerViewClosed: () => ipcRenderer.invoke(CHANNELS.PLAYER_VIEW_CLOSED) as Promise<void>,
  playerRemuxMkv: (mkvPath: string) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_REMUX_MKV, mkvPath) as Promise<
      { mp4Path: string; subtitleContent?: string } | PlayerOpenError
    >,
  playerRemuxMkvStream: (mkvPath: string, initialSeek?: number) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_REMUX_MKV_STREAM, mkvPath, initialSeek) as Promise<
      MseOpenResult | { requiresTranscode: true } | PlayerOpenError
    >,
  playerRemuxMkvStreamTranscode: (mkvPath: string, initialSeek?: number) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_REMUX_MKV_STREAM_TRANSCODE, mkvPath, initialSeek) as Promise<
      MseOpenResult | PlayerOpenError
    >,
  shellOpenExternalFile: (filePath: string) =>
    ipcRenderer.invoke(CHANNELS.SHELL_OPEN_EXTERNAL_FILE, filePath) as Promise<{
      ok: boolean
      error?: string
    }>,
  playerStreamStart: (sessionId: string) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_STREAM_START, sessionId) as Promise<void>,
  playerStreamAck: (sessionId: string, bytes: number) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_STREAM_ACK, sessionId, bytes) as Promise<void>,
  playerDiagReport: (line: string) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_DIAG_REPORT, line) as Promise<void>,
  playerStreamSeek: (sessionId: string, seekSeconds: number) =>
    ipcRenderer.invoke(CHANNELS.PLAYER_STREAM_SEEK, sessionId, seekSeconds) as Promise<
      { ok: true; generation: number; timestampOffset: number } | { error: string }
    >,
  playerCleanupRemux: () => ipcRenderer.invoke(CHANNELS.PLAYER_CLEANUP_REMUX) as Promise<void>,
  playerCloseStreamSession: (sessionId: string) =>
    ipcRenderer.invoke(
      CHANNELS.PLAYER_CLOSE_STREAM_SESSION,
      sessionId
    ) as Promise<PlayerCloseStreamSessionResult>,
  onPlayerStreamSubtitles: subscribe<{ sessionId: string; content: string }>(
    EVENT_CHANNELS.PLAYER_STREAM_SUBTITLES
  ),
  onPlayerStreamChunk: subscribe<{ sessionId: string; gen: number; data: Uint8Array }>(
    EVENT_CHANNELS.PLAYER_STREAM_CHUNK
  ),
  onPlayerStreamEnd: subscribe<{ sessionId: string }>(EVENT_CHANNELS.PLAYER_STREAM_END),
  onPlayerStreamError: subscribe<PlayerStreamErrorPayload>(EVENT_CHANNELS.PLAYER_STREAM_ERROR),
  onPlayerStreamProgress: subscribe<{
    sessionId: string
    gen: number
    speed: number | null
    time: number | null
  }>(EVENT_CHANNELS.PLAYER_STREAM_PROGRESS),

  // Shikimori
  shikimoriGetAuthUrl: () => ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_AUTH_URL) as Promise<string>,
  shikimoriExchangeCode: (code: string) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_EXCHANGE_CODE, code),
  shikimoriLogout: (opts?: ShikiLogoutOptions) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_LOGOUT, opts),
  shikimoriGetParkedQueues: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_PARKED_QUEUES) as Promise<ShikiParkedQueueSummary[]>,
  shikimoriDiscardParkedQueue: (ownerId: number | null) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_DISCARD_PARKED_QUEUE, ownerId) as Promise<void>,
  shikimoriGetUser: () => ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_USER),
  shikimoriGetProfile: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_PROFILE) as Promise<ShikimoriProfile | null>,
  onShikimoriProfileRefreshed: subscribe<ShikimoriProfile>(
    EVENT_CHANNELS.SHIKIMORI_PROFILE_REFRESHED
  ),
  shikimoriGetFriends: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_FRIENDS) as Promise<ShikiFriendCard[] | null>,
  onShikimoriFriendsRefreshed: subscribe<ShikiFriendCard[]>(
    EVENT_CHANNELS.SHIKIMORI_FRIENDS_REFRESHED
  ),
  shikimoriGetRecommendations: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_RECOMMENDATIONS) as Promise<
      RecommendationEntry[] | null
    >,
  onShikimoriRecommendationsRefreshed: subscribe<RecommendationEntry[]>(
    EVENT_CHANNELS.SHIKIMORI_RECOMMENDATIONS_REFRESHED
  ),
  shikimoriGetRate: (malId: number) => ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_RATE, malId),
  shikimoriUpdateRate: (
    malId: number,
    episodes: number,
    status: string,
    score: number,
    rewatches: number
  ) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_UPDATE_RATE, malId, episodes, status, score, rewatches),
  shikimoriMarkEpisodeWatched: (malId: number, epNum: number) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_MARK_EPISODE_WATCHED, malId, epNum),
  shikimoriGetFriendsRates: (malId: number) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_FRIENDS_RATES, malId) as Promise<ShikiFriendRate[]>,
  shikimoriGetAnimeRates: (status?: string) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_ANIME_RATES, status) as Promise<
      ShikiAnimeRateEntry[]
    >,
  shikimoriGetFriendsActivity: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_FRIENDS_ACTIVITY) as Promise<
      ShikiSnapshotResult<ShikiFriendActivityEntry[]>
    >,
  shikimoriGetCalendar: (force = false) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_CALENDAR, force) as Promise<
      ShikiSnapshotResult<CalendarEntry[]>
    >,
  shikimoriGetRelated: (malId: number) =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_RELATED, malId) as Promise<ShikiRelatedEntry[]>,
  onShikimoriRateUpdated: subscribe<ShikiAnimeRateEntry>(EVENT_CHANNELS.SHIKIMORI_RATE_UPDATED),
  onShikimoriRatesRefreshed: subscribe<ShikiAnimeRateEntry[]>(
    EVENT_CHANNELS.SHIKIMORI_RATES_REFRESHED
  ),
  shikimoriGetOfflineQueueLength: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_OFFLINE_QUEUE_LENGTH) as Promise<number>,
  onShikimoriOfflineQueueChanged: subscribe<{ length: number }>(
    EVENT_CHANNELS.SHIKIMORI_OFFLINE_QUEUE_CHANGED
  ),
  shikimoriGetSyncStatus: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_GET_SYNC_STATUS) as Promise<{
      state: 'idle' | 'syncing'
      queueLength: number
      lastSyncAt: number
      lastSyncError: string | null
      sessionExpired: boolean
    }>,
  shikimoriTriggerSync: () => ipcRenderer.invoke(CHANNELS.SHIKIMORI_TRIGGER_SYNC) as Promise<void>,
  onShikimoriSyncStatus: subscribe<{
    state: 'idle' | 'syncing'
    queueLength: number
    lastSyncAt: number
    lastSyncError: string | null
    sessionExpired: boolean
  }>(EVENT_CHANNELS.SHIKIMORI_SYNC_STATUS),
  shikimoriGetAnimeDetails: (malId: number) =>
    ipcRenderer.invoke(
      CHANNELS.SHIKIMORI_GET_ANIME_DETAILS,
      malId
    ) as Promise<ShikiAnimeDetails | null>,
  shikimoriTriggerDetailPrefetch: () =>
    ipcRenderer.invoke(CHANNELS.SHIKIMORI_TRIGGER_DETAIL_PREFETCH) as Promise<void>,
  onShikimoriAnimeDetailsUpdated: subscribe<{ malId: number; details: ShikiAnimeDetails }>(
    EVENT_CHANNELS.SHIKIMORI_ANIME_DETAILS_UPDATED
  ),

  // Trackers (#694): flat names, so `check:subscription-contract` sees every `on*`.
  trackerGetRate: (trackerId: TrackerId, malId: number) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_GET_RATE,
      trackerId,
      malId
    ) as Promise<TrackerRateResult | null>,
  trackerGetRates: (trackerId: TrackerId, status?: ShikiUserRateStatus) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_GET_RATES,
      trackerId,
      status
    ) as Promise<TrackerRatesSnapshot>,
  trackerUpdateRate: (malId: number, change: TrackerRateValues, opts?: TrackerUpdateRateOptions) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_UPDATE_RATE,
      malId,
      change,
      opts
    ) as Promise<TrackerRateValues>,
  trackerMarkEpisodeWatched: (malId: number, epNum: number) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_MARK_EPISODE_WATCHED,
      malId,
      epNum
    ) as Promise<TrackerRateValues | null>,
  trackerCopyFromPrimary: (trackerId: TrackerId, malId: number) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_COPY_FROM_PRIMARY,
      trackerId,
      malId
    ) as Promise<TrackerRateValues | null>,
  trackerGetSyncStatus: (trackerId: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_GET_SYNC_STATUS, trackerId) as Promise<TrackerSyncStatus>,
  trackerGetOfflineQueueLength: (trackerId: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_GET_OFFLINE_QUEUE_LENGTH, trackerId) as Promise<number>,
  trackerTriggerSync: (trackerId?: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_TRIGGER_SYNC, trackerId) as Promise<void>,
  trackerGetParkedQueues: (trackerId: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_GET_PARKED_QUEUES, trackerId) as Promise<
      TrackerParkedQueueSummary[]
    >,
  trackerDiscardParkedQueue: (trackerId: TrackerId, ownerId: string | null) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_DISCARD_PARKED_QUEUE, trackerId, ownerId) as Promise<void>,
  onTrackerRateUpdated: subscribe<TrackerRateUpdatedEvent>(EVENT_CHANNELS.TRACKER_RATE_UPDATED),
  onTrackerRatesRefreshed: subscribe<TrackerRatesRefreshedEvent>(
    EVENT_CHANNELS.TRACKER_RATES_REFRESHED
  ),
  onTrackerSyncStatus: subscribe<TrackerSyncStatusEvent>(EVENT_CHANNELS.TRACKER_SYNC_STATUS),
  onTrackerOfflineQueueChanged: subscribe<TrackerOfflineQueueChangedEvent>(
    EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED
  ),
  // The calendar from the resolved `calendar` source (#709).
  trackerGetCalendar: (force = false) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_GET_CALENDAR, force) as Promise<TrackerCalendarResult>,
  // Details (#706): `trackerId` defaults to the `details` source.
  trackerGetDetails: (malId: number, trackerId?: TrackerId) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_GET_DETAILS,
      malId,
      trackerId
    ) as Promise<TrackerDetails | null>,
  onTrackerDetailsUpdated: subscribe<TrackerDetailsUpdatedEvent>(
    EVENT_CHANNELS.TRACKER_DETAILS_UPDATED
  ),
  // The chronology from the resolved `chronology` source (#710).
  trackerGetRelated: (malId: number) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_GET_RELATED, malId) as Promise<ShikiRelatedEntry[]>,
  // The merged Friends page and detail block (#712).
  trackerGetFriends: () =>
    ipcRenderer.invoke(CHANNELS.TRACKER_GET_FRIENDS) as Promise<TrackerFriendsResult>,
  trackerGetFriendsActivity: () =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_GET_FRIENDS_ACTIVITY
    ) as Promise<TrackerFriendsActivityResult>,
  trackerGetFriendsRates: (malId: number) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_GET_FRIENDS_RATES, malId) as Promise<TrackerFriendRates[]>,
  onTrackerFriendsRefreshed: subscribe<TrackerFriendsRefreshedEvent>(
    EVENT_CHANNELS.TRACKER_FRIENDS_REFRESHED
  ),
  // For You from the resolved `forYou` source (#711).
  trackerGetRecommendations: (opts: TrackerGetRecommendationsOptions = {}) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_GET_RECOMMENDATIONS,
      opts
    ) as Promise<TrackerRecommendationsResult>,
  onTrackerRecommendationsRefreshed: subscribe<TrackerRecommendationsRefreshedEvent>(
    EVENT_CHANNELS.TRACKER_RECOMMENDATIONS_REFRESHED
  ),
  // Accounts, auth and logout (#695).
  trackerListAccounts: () =>
    ipcRenderer.invoke(CHANNELS.TRACKER_LIST_ACCOUNTS) as Promise<TrackerAccountsState>,
  trackerBeginAuth: (trackerId: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_BEGIN_AUTH, trackerId) as Promise<TrackerAuthResult>,
  trackerCompleteAuth: (trackerId: TrackerId, urlOrToken: string) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_COMPLETE_AUTH,
      trackerId,
      urlOrToken
    ) as Promise<TrackerAuthResult>,
  trackerCancelAuth: (trackerId: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_CANCEL_AUTH, trackerId) as Promise<void>,
  trackerLogout: (trackerId: TrackerId, opts?: TrackerLogoutOptions) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_LOGOUT, trackerId, opts) as Promise<TrackerLogoutResult>,
  trackerGetClientConfig: (trackerId: TrackerId) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_GET_CLIENT_CONFIG,
      trackerId
    ) as Promise<TrackerClientConfig>,
  trackerSetClientConfig: (trackerId: TrackerId, config: TrackerClientConfigInput) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_SET_CLIENT_CONFIG,
      trackerId,
      config
    ) as Promise<TrackerClientConfig>,
  trackerTestClientConfig: (trackerId: TrackerId) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_TEST_CLIENT_CONFIG,
      trackerId
    ) as Promise<TrackerTestClientConfigResult>,
  // The primary, mirrors and feature sources (#696).
  trackerSetPrimary: (trackerId: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_SET_PRIMARY, trackerId) as Promise<TrackerAccountsState>,
  trackerSetMirror: (trackerId: TrackerId, enabled: boolean, opts?: TrackerSetMirrorOptions) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_SET_MIRROR,
      trackerId,
      enabled,
      opts
    ) as Promise<TrackerSetMirrorResult>,
  trackerSetFeatureSource: (feature: TrackerFeature, trackerId: TrackerId | null) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_SET_FEATURE_SOURCE,
      feature,
      trackerId
    ) as Promise<TrackerAccountsState>,
  onTrackerAccountsChanged: subscribe<TrackerAccountsState>(
    EVENT_CHANNELS.TRACKER_ACCOUNTS_CHANGED
  ),
  // The connect-time reconcile review (#708).
  trackerReconcileStart: (trackerId: TrackerId) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_RECONCILE_START,
      trackerId
    ) as Promise<TrackerReconcileState>,
  trackerReconcileGet: (trackerId: TrackerId) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_RECONCILE_GET,
      trackerId
    ) as Promise<TrackerReconcileState | null>,
  trackerReconcileApply: (trackerId: TrackerId, decisions: TrackerReconcileDecision[]) =>
    ipcRenderer.invoke(
      CHANNELS.TRACKER_RECONCILE_APPLY,
      trackerId,
      decisions
    ) as Promise<TrackerReconcileState>,
  trackerReconcileCancel: (trackerId: TrackerId) =>
    ipcRenderer.invoke(CHANNELS.TRACKER_RECONCILE_CANCEL, trackerId) as Promise<void>,
  onTrackerReconcileProgress: subscribe<TrackerReconcileProgressEvent>(
    EVENT_CHANNELS.TRACKER_RECONCILE_PROGRESS
  ),

  // Syncplay (Watch Together)
  syncplayConnect: (cfg: {
    host: string
    port: number
    room: string
    username: string
    password?: string
    autoReconnect: boolean
  }) => ipcRenderer.invoke(CHANNELS.SYNCPLAY_CONNECT, cfg) as Promise<void>,
  syncplayDisconnect: () => ipcRenderer.invoke(CHANNELS.SYNCPLAY_DISCONNECT) as Promise<void>,
  syncplaySetFile: (file: SyncplayFilePayload) =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_SET_FILE, file) as Promise<void>,
  syncplaySendLocalState: (payload: {
    paused: boolean
    position: number
    cause: 'play' | 'pause' | 'seek'
  }) => ipcRenderer.invoke(CHANNELS.SYNCPLAY_LOCAL_STATE, payload) as Promise<void>,
  syncplaySendLocalSnapshot: (snap: { position: number; paused: boolean }) =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_LOCAL_SNAPSHOT, snap) as Promise<void>,
  syncplayPlayerClosed: (playerSessionId?: string) =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_PLAYER_CLOSED, playerSessionId) as Promise<void>,
  syncplaySetReady: (isReady: boolean) =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_SET_READY, isReady) as Promise<void>,
  syncplayGetStatus: () =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_GET_STATUS) as Promise<SyncplayStatus>,
  syncplayGetRoomUsers: () =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_GET_ROOM_USERS) as Promise<SyncplayRoomUser[]>,
  syncplayGetRoomPosition: (canonicalName: string) =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_GET_ROOM_POSITION, canonicalName) as Promise<
      number | null
    >,
  syncplaySetPassword: (password: string) =>
    ipcRenderer.invoke(CHANNELS.SYNCPLAY_SET_PASSWORD, password) as Promise<void>,
  syncplayHasPassword: () => ipcRenderer.invoke(CHANNELS.SYNCPLAY_HAS_PASSWORD) as Promise<boolean>,
  onSyncplayConnectionStatus: subscribe<SyncplayStatus>(EVENT_CHANNELS.SYNCPLAY_CONNECTION_STATUS),
  onSyncplayRemoteState: subscribe<SyncplayRemoteState>(EVENT_CHANNELS.SYNCPLAY_REMOTE_STATE),
  onSyncplayRoomUsers: subscribe<SyncplayRoomUser[]>(EVENT_CHANNELS.SYNCPLAY_ROOM_USERS),
  onSyncplayRoomEvent: subscribe<SyncplayRoomEvent>(EVENT_CHANNELS.SYNCPLAY_ROOM_EVENT),
  onSyncplayRemoteEpisodeChange: subscribe<SyncplayRemoteEpisode>(
    EVENT_CHANNELS.SYNCPLAY_REMOTE_EPISODE_CHANGE
  ),
  onSyncplayTrace: subscribe<{ dir: 'in' | 'out'; keys: string; msg: unknown }>(
    EVENT_CHANNELS.SYNCPLAY_TRACE
  ),

  // Offline (#567)
  offlineGetState: () => ipcRenderer.invoke(CHANNELS.OFFLINE_GET_STATE) as Promise<OfflineState>,
  offlineSetManual: (on: boolean) =>
    ipcRenderer.invoke(CHANNELS.OFFLINE_SET_MANUAL, on) as Promise<OfflineState>,
  offlineRetry: () => ipcRenderer.invoke(CHANNELS.OFFLINE_RETRY) as Promise<OfflineState>,
  onOfflineStateChanged: subscribe<OfflineState>(EVENT_CHANNELS.OFFLINE_STATE_CHANGED),
  // Prepare for offline (#592)
  prepareOfflineStart: () =>
    ipcRenderer.invoke(CHANNELS.PREPARE_OFFLINE_START) as Promise<{ runId: string }>,
  prepareOfflineCancel: () =>
    ipcRenderer.invoke(CHANNELS.PREPARE_OFFLINE_CANCEL) as Promise<boolean>,
  prepareOfflineGetState: () =>
    ipcRenderer.invoke(CHANNELS.PREPARE_OFFLINE_GET_STATE) as Promise<PrepareOfflineState>,
  onPrepareOfflineProgress: subscribe<PrepareOfflineRun>(EVENT_CHANNELS.PREPARE_OFFLINE_PROGRESS),

  // Shared Library export (#574)
  exportPlan: (req: ExportPlanRequest) =>
    ipcRenderer.invoke(CHANNELS.EXPORT_PLAN, req) as Promise<ExportPlan>,
  exportStart: (req: ExportStartRequest) =>
    ipcRenderer.invoke(CHANNELS.EXPORT_START, req) as Promise<ExportStartResult>,
  exportPause: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.EXPORT_PAUSE, jobId) as Promise<ExportJobView | null>,
  exportResume: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.EXPORT_RESUME, jobId) as Promise<ExportJobView | null>,
  exportCancel: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.EXPORT_CANCEL, jobId) as Promise<ExportJobView | null>,
  exportListJobs: () => ipcRenderer.invoke(CHANNELS.EXPORT_LIST_JOBS) as Promise<ExportJobView[]>,
  exportPickTarget: () => ipcRenderer.invoke(CHANNELS.EXPORT_PICK_TARGET) as Promise<string | null>,
  exportLocateTarget: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.EXPORT_LOCATE_TARGET, jobId) as Promise<{
      ok: boolean
      reason: string | null
    }>,
  onExportJobUpdated: subscribe<ExportJobView>(EVENT_CHANNELS.EXPORT_JOB_UPDATED),

  // Copy to this PC from a Shared Library (#579)
  importPlan: (req: ImportPlanRequest) =>
    ipcRenderer.invoke(CHANNELS.IMPORT_PLAN, req) as Promise<ImportPlan>,
  importStart: (req: ImportStartRequest) =>
    ipcRenderer.invoke(CHANNELS.IMPORT_START, req) as Promise<ImportStartResult>,
  importResolveDuplicate: (jobId: string, answer: ImportDuplicateAnswer) =>
    ipcRenderer.invoke(
      CHANNELS.IMPORT_RESOLVE_DUPLICATE,
      jobId,
      answer
    ) as Promise<ImportJobView | null>,
  importPause: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.IMPORT_PAUSE, jobId) as Promise<ImportJobView | null>,
  importResume: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.IMPORT_RESUME, jobId) as Promise<ImportJobView | null>,
  importCancel: (jobId: string) =>
    ipcRenderer.invoke(CHANNELS.IMPORT_CANCEL, jobId) as Promise<ImportJobView | null>,
  importListJobs: () => ipcRenderer.invoke(CHANNELS.IMPORT_LIST_JOBS) as Promise<ImportJobView[]>,
  onImportJobUpdated: subscribe<ImportJobView>(EVENT_CHANNELS.IMPORT_JOB_UPDATED),

  // Shared Library (#578)
  sharedLibraryPickAndDiscover: () =>
    ipcRenderer.invoke(
      CHANNELS.SHARED_LIBRARY_PICK_AND_DISCOVER
    ) as Promise<SharedLibraryDiscovery>,
  sharedLibraryAttach: (
    libraryId: string,
    choice?: SharedLibraryAttachChoice,
    from?: SharedLibraryAttachSource
  ) =>
    ipcRenderer.invoke(
      CHANNELS.SHARED_LIBRARY_ATTACH,
      libraryId,
      choice,
      from
    ) as Promise<SharedLibraryAttachResult>,
  sharedLibraryList: () =>
    ipcRenderer.invoke(CHANNELS.SHARED_LIBRARY_LIST) as Promise<AttachedLibraryInfo[]>,
  sharedLibraryGetTitle: (libraryId: string, animeId: number) =>
    ipcRenderer.invoke(
      CHANNELS.SHARED_LIBRARY_GET_TITLE,
      libraryId,
      animeId
    ) as Promise<AttachedTitleDetail | null>,
  onSharedLibrariesChanged: subscribe<void>(EVENT_CHANNELS.SHARED_LIBRARIES_CHANGED),
  // Drive detection, Forget, Re-locate (#581)
  sharedLibraryForget: (libraryId: string, opts?: { confirmDropPending?: boolean }) =>
    ipcRenderer.invoke(
      CHANNELS.SHARED_LIBRARY_FORGET,
      libraryId,
      opts
    ) as Promise<SharedLibraryForgetResult>,
  sharedLibraryRelocate: (libraryId: string) =>
    ipcRenderer.invoke(
      CHANNELS.SHARED_LIBRARY_RELOCATE,
      libraryId
    ) as Promise<SharedLibraryRelocateResult>,
  sharedLibraryDismissPrompt: (libraryIds: string[]) =>
    ipcRenderer.invoke(CHANNELS.SHARED_LIBRARY_DISMISS_PROMPT, libraryIds) as Promise<void>,
  onSharedLibraryFound: subscribe<SharedLibraryFound>(EVENT_CHANNELS.SHARED_LIBRARY_FOUND),
  // The merge (#584)
  sharedLibrarySyncNow: (req: SyncNowRequest = {}) =>
    ipcRenderer.invoke(CHANNELS.SHARED_LIBRARY_SYNC_NOW, req) as Promise<SyncRunResult | null>,
  syncGetStatus: () => ipcRenderer.invoke(CHANNELS.SYNC_GET_STATUS) as Promise<SyncStatus>,
  onSyncRunFinished: subscribe<SyncRunResult>(EVENT_CHANNELS.SYNC_RUN_FINISHED),
  // The review sheet and the history (#585)
  syncListConflicts: () =>
    ipcRenderer.invoke(CHANNELS.SYNC_LIST_CONFLICTS) as Promise<SyncConflictItem[]>,
  syncResolve: (conflictIds: string[], choices: Record<string, SyncConflictChoice>) =>
    ipcRenderer.invoke(CHANNELS.SYNC_RESOLVE, conflictIds, choices) as Promise<SyncResolveResult>,
  syncListHistory: (req: SyncHistoryRequest = {}) =>
    ipcRenderer.invoke(CHANNELS.SYNC_LIST_HISTORY, req) as Promise<SyncHistoryPage>,

  // Auto-downloader
  autoDlGetSubscription: (animeId: number) =>
    ipcRenderer.invoke(
      CHANNELS.AUTO_DL_GET_SUBSCRIPTION,
      animeId
    ) as Promise<AutoDownloadSubscription | null>,
  autoDlSetSubscription: (
    animeId: number,
    enabled: boolean,
    meta?: { malId: number; animeName: string }
  ) =>
    ipcRenderer.invoke(
      CHANNELS.AUTO_DL_SET_SUBSCRIPTION,
      animeId,
      enabled,
      meta
    ) as Promise<AutoDownloadSubscription | null>,
  autoDlListSubscriptions: () =>
    ipcRenderer.invoke(CHANNELS.AUTO_DL_LIST_SUBSCRIPTIONS) as Promise<AutoDownloadSubscription[]>,
  autoDlTrigger: () => ipcRenderer.invoke(CHANNELS.AUTO_DL_TRIGGER) as Promise<AutoDlTickResult>,
  autoDlGetStatus: () =>
    ipcRenderer.invoke(CHANNELS.AUTO_DL_GET_STATUS) as Promise<{
      lastResult: AutoDlTickResult | null
      locked: boolean
      enabled: boolean
    }>,
  autoDlGetEnabled: () => ipcRenderer.invoke(CHANNELS.AUTO_DL_GET_ENABLED) as Promise<boolean>,
  autoDlSetEnabled: (enabled: boolean) =>
    ipcRenderer.invoke(CHANNELS.AUTO_DL_SET_ENABLED, enabled) as Promise<boolean>,
  onAutoDlTickResult: subscribe<AutoDlTickResult>(EVENT_CHANNELS.AUTO_DL_TICK_RESULT),
  onAutoDlEnqueued: subscribe<{ animeId: number; episodeInt: string; animeName: string }>(
    EVENT_CHANNELS.AUTO_DL_ENQUEUED
  ),

  // Updates
  appVersion: () => ipcRenderer.invoke(CHANNELS.APP_VERSION),
  getStartupNotice: () => ipcRenderer.invoke(CHANNELS.APP_GET_STARTUP_NOTICE),
  updateCheck: () => ipcRenderer.invoke(CHANNELS.UPDATE_CHECK),
  updateDownload: () => ipcRenderer.invoke(CHANNELS.UPDATE_DOWNLOAD),
  updateInstall: () => ipcRenderer.invoke(CHANNELS.UPDATE_INSTALL),
  onUpdateStatus: subscribe<unknown>(EVENT_CHANNELS.UPDATE_STATUS)
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore
  window.api = api
}
