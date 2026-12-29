// IPC surface contract: `window.api` (renderer ⇆ main) and the libass module shim.
//
// Domain types (AnimeDetail, ShikiUserRate, EpisodeGroup, …) were relocated to
// `src/shared/types/*.d.ts` in #84 Phase 1 (slice 1a). They are still declared as
// ambient globals there — no import is needed here or at any call site.
//
// Phase 4 slice 4a (#111) replaced the `on*`/`off*` subscription pairs with
// `EventSubscriber<T>`-shaped subscribers that return an `Unsubscribe` disposer.
// `Unsubscribe` is mirrored locally as an ambient alias so this file can stay
// declaration-only (importing from `@shared/ipc/channels` would convert it into
// a module and force renderer callers to import `Api`/`Window`).

type Unsubscribe = () => void

declare module 'libass-wasm/dist/js/subtitles-octopus.js' {
  export default class SubtitlesOctopus {
    constructor(options: Record<string, unknown>)
    dispose(): void
    setTrack(content: string): void
    freeTrack(): void
  }
}

interface Api {
  validateToken: () => Promise<{ valid: boolean; error?: string }>
  /** Applies and stores the smotret address (#801); rejects on an unknown one. */
  smotretSetDomain: (domain: SmotretDomain) => Promise<SmotretDomain>
  /** One unauthenticated request per smotret address; never rejects for a down host. */
  smotretProbeDomains: () => Promise<SmotretDomainProbe[]>
  searchAdvanced: (
    filters: AdvancedSearchFilters,
    cursor?: AdvancedSearchCursor
  ) => Promise<AdvancedSearchResponse>
  searchLocal: (query: string, filters?: LocalSearchFilters) => Promise<LocalSearchResponse>
  getAnime: (id: number) => Promise<ApiResponse<AnimeDetail>>
  getAnimeCache: (id: number) => Promise<AnimeCacheResult | null>
  getEpisode: (id: number, animeId?: number) => Promise<ApiResponse<EpisodeDetail>>
  getEpisodesBatch: (
    episodeIds: number[],
    animeId?: number
  ) => Promise<ApiResponse<EpisodeDetail[]>>
  getEpisodesBatchCached: (
    episodeIds: number[],
    animeId?: number
  ) => Promise<ApiResponse<EpisodeDetail[]>>
  probeEmbedQuality: (translationId: number, animeId?: number) => Promise<number | null>
  getCachedPoster: (animeId: number) => Promise<string | null>
  getCachedPosterIds: () => Promise<number[]>
  probeFullScanNeeded: (animeId: number, episodeCount: number) => Promise<boolean>
  probeFullScanDone: (animeId: number, episodeCount: number) => Promise<void>
  reportQualityMismatch: (data: {
    translationId: number
    author: string
    type: string
    reported: number
    actual: number
  }) => Promise<void>
  getQualityMismatchCount: () => Promise<number>
  dumpQualityMismatches: () => Promise<{ count: number; path: string }>
  debugGetMp4Stats: () => Promise<Mp4StreamingStats>
  /** `load` starts the mpv process and tries the library (#824). */
  mpvGetStatus: (load: boolean) => Promise<MpvStatus>
  /** Plays a file through mpv in this page, in place of the one before (#825). */
  mpvOpen: (request: MpvOpenRequest) => Promise<MpvOpenResult>
  /** Clears what Anime4K's `auto` has learned, from the next player on (#853). */
  mpvForgetShaderLevels: () => Promise<void>
  /** Opens the notices of the shipped mpv in the system's text viewer. */
  mpvOpenNotices: () => Promise<boolean>
  /** Resolves once mpv has let go of the file. */
  mpvClose: () => Promise<void>
  /** The mpv process ended or its picture is gone for good, with the reason. */
  onMpvLost: (listener: (reason: string) => void) => Unsubscribe
  /** A media key, only while mpv plays: Chromium handles them for a `<video>`. */
  onMpvMediaKey: (listener: (key: MpvMediaKey) => void) => Unsubscribe
  /** Straight to the mpv process. Dropped while there is none. */
  mpvSend: (intent: import('@shared/mpv-protocol').MpvIntent) => void
  onMpvReport: (listener: (report: import('@shared/mpv-protocol').MpvReport) => void) => Unsubscribe
  /** One listener at a time. It closes every frame it gets. */
  onMpvFrame: (listener: (frame: VideoFrame, width: number, height: number) => void) => Unsubscribe
  /** The picture's size in physical pixels. */
  mpvSetSize: (width: number, height: number) => void
  /** mpv draws nothing for a hidden page; the sound goes on. */
  mpvSetVisible: (visible: boolean) => void
  debugGetPlayerDiagLog: () => Promise<{ path: string; exists: boolean }>
  debugResetMp4Stats: () => Promise<void>
  libraryGet: () => Promise<AnimeSearchResult[]>
  libraryToggle: (anime: AnimeSearchResult) => Promise<boolean>
  libraryHas: (id: number) => Promise<boolean>
  libraryGetStatus: (
    ids: number[]
  ) => Promise<Record<number, { starred: boolean; downloaded: boolean }>>
  libraryGetNames: (ids: number[]) => Promise<Record<number, TitleNames>>
  libraryIsDownloaded: (id: number) => Promise<boolean>
  libraryGetPriority: () => Promise<string[]>
  librarySetPriority: (anime: AnimeSearchResult, priority: boolean) => Promise<string[]>
  downloadedAnimeAdd: (anime: AnimeSearchResult) => Promise<void>
  downloadedAnimeDelete: (animeId: number, animeName: string) => Promise<void>
  cleanupGetSize: (animeId: number, animeName: string) => Promise<{ bytes: number; files: number }>
  cleanupGetActiveDownloads: (animeName: string) => Promise<{ active: number }>
  cleanupExecute: (animeId: number, animeName: string) => Promise<void>
  cleanupGetSnoozed: () => Promise<Record<string, { animeName: string }>>
  cleanupSetSnoozed: (animeId: number, snoozed: boolean) => Promise<void>
  onCleanupPrompt: (
    callback: (data: {
      animeId: number
      animeName: string
      names?: TitleNames
      malId: number
    }) => void
  ) => Unsubscribe
  /** The window's Browser Back/Forward `app-command` (#805). */
  onNavCommand: (callback: (dir: NavDirection) => void) => Unsubscribe
  getSetting: (key: string) => Promise<unknown>
  setSetting: (key: string, value: unknown) => Promise<void>

  homeGetContinueWatching: () => Promise<ContinueWatchingEntry[]>

  // Recently viewed (#771): each call returns the normalized list.
  recentlyViewedList: () => Promise<RecentlyViewedEntry[]>
  recentlyViewedRecord: (
    anime: AnimeSearchResult,
    malId: number | null
  ) => Promise<RecentlyViewedEntry[]>
  recentlyViewedRemove: (animeId: number) => Promise<RecentlyViewedEntry[]>
  recentlyViewedClear: () => Promise<RecentlyViewedEntry[]>

  // Watch progress
  watchProgressSave: (
    animeId: number,
    episodeInt: string,
    position: number,
    duration: number,
    watched: boolean | undefined,
    translationId: number | undefined,
    source: WatchProgressSaveSource
  ) => Promise<void>
  watchProgressSetWatched: (
    animeId: number,
    episodeInt: string,
    watched: boolean
  ) => Promise<WatchProgressEntry | null>
  watchProgressGet: (animeId: number, episodeInt: string) => Promise<WatchProgressEntry | null>
  watchProgressGetAll: (animeId: number) => Promise<Record<string, WatchProgressEntry>>

  // Downloads
  downloadEnqueue: (requests: DownloadRequest[]) => Promise<void>
  downloadPause: (id: string) => Promise<void>
  downloadResume: (id: string) => Promise<void>
  downloadRestart: (id: string) => Promise<void>
  downloadRestartAllFailed: () => Promise<void>
  downloadPauseAll: () => Promise<void>
  downloadResumeAll: () => Promise<void>
  downloadCancel: (id: string) => Promise<void>
  downloadGetQueue: () => Promise<EpisodeGroup[]>
  downloadCancelByEpisode: (animeName: string, episodeLabel?: string) => Promise<void>
  downloadedEpisodesGet: (animeId: number) => Promise<Record<string, EpisodeMeta[]>>
  downloadClearCompleted: () => Promise<void>
  downloadCancelMerge: () => Promise<void>
  downloadMerge: () => Promise<void>
  downloadScanMerge: () => Promise<{ merged: number; failed: string[] }>
  downloadFixMetadata: () => Promise<{ fixed: number; failed: string[] }>
  onFixMetadataProgress: (
    callback: (data: { current: number; total: number; file: string }) => void
  ) => Unsubscribe
  ffmpegCheck: () => Promise<{
    available: boolean
    version: string
    path: string
    encoders: string[]
    /** Installed but can't run without Rosetta 2 (#652); only on macOS, only when unavailable. */
    needsRosetta?: true
  }>
  ffmpegDelete: () => Promise<void>
  downloadPickDir: () => Promise<StoragePickDirResult>
  // Storage
  storageGetMissingRoot: () => Promise<StorageRootsState>
  storageClearRoot: (key: StorageRootKey) => Promise<StorageRootsState>
  storageSetMode: (mode: StorageMode) => Promise<StorageSetModeResult>
  storagePickHotDir: () => Promise<StoragePickDirResult>
  /** Validated root move for a drive that came back at a different path (#451). */
  storageRebindRoot: () => Promise<StorageRebindRootResult>
  /** Still `string | null`: a cold root is a move target, never the manager's. */
  storagePickColdDir: () => Promise<string | null>
  storageMoveToCold: () => Promise<{ moved: number; failed: string[] }>
  onStorageMoveToColdProgress: (
    callback: (data: { current: number; total: number; file: string }) => void
  ) => Unsubscribe
  storageGetUsage: () => Promise<StorageUsage>
  storageRunCleanup: (opts?: { force?: boolean }) => Promise<CleanupResult>
  onStorageUsageProgress: (
    callback: (data: { scanned: number; total: number }) => void
  ) => Unsubscribe
  onStorageCleanupPending: (
    callback: (data: { candidates: CleanupCandidate[] }) => void
  ) => Unsubscribe
  onStorageCleanupFinished: (callback: (data: CleanupResult) => void) => Unsubscribe
  // File management
  fileCheckEpisodes: (
    animeName: string,
    episodeInts: string[]
  ) => Promise<Record<string, EpisodeFileEntry[]>>
  fileOpen: (filePath: string) => Promise<string>
  /** Play in the system's default app, with a mapped message when it can't (#788). */
  fileOpenInSystemPlayer: (filePath: string) => Promise<SystemOpenResult>
  fileShowInFolder: (filePath: string) => Promise<void>
  fileDeleteEpisode: (
    animeName: string,
    episodeInt: string,
    animeId?: number,
    translationId?: number
  ) => Promise<void>
  onFileEpisodesChanged: (
    callback: (animeName: string, data: Record<string, EpisodeFileEntry[]>) => void
  ) => Unsubscribe

  onDownloadProgress: (callback: (data: EpisodeGroup[]) => void) => Unsubscribe
  onScanMergeProgress: (callback: (data: ScanMergeProgress) => void) => Unsubscribe
  onFfmpegDownloadProgress: (
    callback: (data: { status: string; progress?: number; message?: string }) => void
  ) => Unsubscribe
  onFpcalcDownloadProgress: (
    callback: (data: { status: string; progress?: number }) => void
  ) => Unsubscribe

  // Skip detection (Chromaprint)
  skipDetectorAnalyzeShow: (
    animeId: number,
    episodes: { episodeInt: string; episodeLabel: string; filePath: string }[]
  ) => Promise<ShowSkipDetections>
  skipDetectorGetDetections: (animeId: number) => Promise<ShowSkipDetections | null>
  skipDetectorDetectStream: (
    animeId: number,
    episodeInt: string,
    streamUrl: string
  ) => Promise<EpisodeSkipDetection | null>
  skipDetectorCancelStreamDetect: () => Promise<void>
  skipDetectorGetStatus: () => Promise<{
    animeId: number
    lastProgress: SkipDetectorProgress | null
  } | null>
  skipDetectorCancel: () => Promise<void>
  skipDetectorCacheStats: () => Promise<{ fingerprintCount: number }>
  skipDetectorBackfillAll: () => Promise<{
    queued: number
    alreadyAnalyzed: number
    skippedFewEpisodes: number
    total: number
  }>
  skipDetectorQueueStatus: () => Promise<{ currentAnimeId: number | null; queueLength: number }>
  onSkipDetectorProgress: (callback: (data: SkipDetectorProgress) => void) => Unsubscribe
  onSkipDetectorSignatureUpdated: (
    callback: (data: { animeId: number; perEpisode: Record<string, EpisodeSkipDetection> }) => void
  ) => Unsubscribe

  injectChapters: (
    animeId: number,
    episodes: { episodeInt: string; episodeLabel: string; filePath: string }[]
  ) => Promise<{ written: number; skipped: number; failed: number; total: number }>
  onChapterInjectProgress: (callback: (data: ChapterInjectProgress) => void) => Unsubscribe

  shellOpenExternal: (url: string) => Promise<boolean>
  shellOpenExternalFile: (
    filePath: string
  ) => Promise<{ ok: boolean; error?: string; kind?: SystemOpenFailureKind }>

  // Player
  playerGetStreamUrl: (
    translationId: number,
    maxHeight: number
  ) => Promise<{
    streamUrl: string
    subtitleContent: string | null
    availableStreams: { height: number; url: string }[]
  } | null>
  playerGetLocalSubtitles: (filePath: string) => Promise<string | null>
  /** With `animeId`, an attached Shared Library's copy when nothing local resolves (#578). */
  playerFindLocalFile: (
    animeName: string,
    episodeInt: string,
    translationId: number,
    episodeLabel: string,
    animeId?: number
  ) => Promise<PlayerLocalFileResult | null>
  /** After a `<video>` error: is the playing file still there (#788)? */
  playerCheckFile: (filePath: string) => Promise<PlayerFileCheck>
  /** Report a local file opened/closed in the built-in player — gates deferred .part finalize (#63). */
  playerOpened: (filePath: string) => Promise<void>
  playerClosed: (filePath: string) => Promise<void>
  /** Report a player view mounted/unmounted — holds new merges while any is open (#516). */
  playerViewOpened: () => Promise<void>
  playerViewClosed: () => Promise<void>
  /** A failure's `reason` is `drive-disconnected` for a file on an unplugged attached drive (#582). */
  playerRemuxMkv: (
    mkvPath: string
  ) => Promise<{ mp4Path: string; subtitleContent?: string } | PlayerOpenError>
  /** Extracts and caches a local `.mkv`'s subtitles ahead of its open. */
  playerPrefetchSubtitles: (filePath: string) => Promise<void>
  playerRemuxMkvStream: (
    mkvPath: string,
    initialSeek?: number
  ) => Promise<MseOpenResult | { requiresTranscode: true } | PlayerOpenError>
  playerRemuxMkvStreamTranscode: (
    mkvPath: string,
    initialSeek?: number
  ) => Promise<MseOpenResult | PlayerOpenError>
  playerStreamStart: (sessionId: string) => Promise<void>
  playerStreamAck: (sessionId: string, bytes: number) => Promise<void>
  /** One always-on line for player-diag.log, from the MSE stall watchdog or the
   *  tracker-empty eviction fallback (#653). */
  playerDiagReport: (line: string) => Promise<void>
  playerStreamSeek: (
    sessionId: string,
    seekSeconds: number
  ) => Promise<{ ok: true; generation: number; timestampOffset: number } | { error: string }>
  playerCleanupRemux: () => Promise<void>
  /**
   * Reap ONE stream session by id (#291) — the targeted counterpart to the
   * blanket `playerCleanupRemux`. Used by a superseded `prepareMkvForPlayback`
   * to close the session its own open registered without touching the winning
   * open's session or the shared tmpDir. Refused (`{ closed: false }`) when the
   * calling `webContents` does not own the session.
   */
  playerCloseStreamSession: (sessionId: string) => Promise<PlayerCloseStreamSessionResult>
  onPlayerStreamSubtitles: (
    callback: (data: { sessionId: string; content: string | null }) => void
  ) => Unsubscribe
  onPlayerStreamChunk: (
    callback: (data: { sessionId: string; gen: number; data: Uint8Array }) => void
  ) => Unsubscribe
  onPlayerStreamEnd: (callback: (data: { sessionId: string }) => void) => Unsubscribe
  /** `reason` is set when main classified the ffmpeg exit (#582). */
  onPlayerStreamError: (callback: (data: PlayerStreamErrorPayload) => void) => Unsubscribe
  onPlayerStreamProgress: (
    callback: (data: {
      sessionId: string
      gen: number
      speed: number | null
      time: number | null
    }) => void
  ) => Unsubscribe

  // Shikimori's own (#717): the rest is on the `tracker*` methods below.
  shikimoriGetAuthUrl: () => Promise<string>
  shikimoriExchangeCode: (code: string) => Promise<ShikiUser>
  shikimoriGetUser: () => Promise<ShikiUser | null>
  shikimoriGetProfile: () => Promise<ShikimoriProfile | null>
  onShikimoriProfileRefreshed: (callback: (profile: ShikimoriProfile) => void) => Unsubscribe
  onShikimoriFriendsRefreshed: (callback: (friends: ShikiFriendCard[]) => void) => Unsubscribe
  shikimoriGetAnimeDetails: (malId: number) => Promise<ShikiAnimeDetails | null>
  shikimoriTriggerDetailPrefetch: () => Promise<void>
  onShikimoriAnimeDetailsUpdated: (
    callback: (data: { malId: number; details: ShikiAnimeDetails }) => void
  ) => Unsubscribe

  // Trackers (#694)
  trackerGetRate: (trackerId: TrackerId, malId: number) => Promise<TrackerRateResult | null>
  trackerGetRates: (
    trackerId: TrackerId,
    status?: ShikiUserRateStatus
  ) => Promise<TrackerRatesSnapshot>
  trackerUpdateRate: (
    malId: number,
    change: TrackerRateValues,
    opts?: TrackerUpdateRateOptions
  ) => Promise<TrackerRateValues>
  trackerMarkEpisodeWatched: (malId: number, epNum: number) => Promise<TrackerRateValues | null>
  // "Copy from primary" (#705): resolves that tracker's projection afterwards.
  trackerCopyFromPrimary: (trackerId: TrackerId, malId: number) => Promise<TrackerRateValues | null>
  trackerGetSyncStatus: (trackerId: TrackerId) => Promise<TrackerSyncStatus>
  trackerGetOfflineQueueLength: (trackerId: TrackerId) => Promise<number>
  trackerTriggerSync: (trackerId?: TrackerId) => Promise<void>
  trackerGetParkedQueues: (trackerId: TrackerId) => Promise<TrackerParkedQueueSummary[]>
  trackerDiscardParkedQueue: (trackerId: TrackerId, ownerId: string | null) => Promise<void>
  onTrackerRateUpdated: (callback: (data: TrackerRateUpdatedEvent) => void) => Unsubscribe
  onTrackerRatesRefreshed: (callback: (data: TrackerRatesRefreshedEvent) => void) => Unsubscribe
  onTrackerSyncStatus: (callback: (data: TrackerSyncStatusEvent) => void) => Unsubscribe
  onTrackerOfflineQueueChanged: (
    callback: (data: TrackerOfflineQueueChangedEvent) => void
  ) => Unsubscribe
  // The calendar (#709)
  trackerGetCalendar: (force?: boolean) => Promise<TrackerCalendarResult>
  // Details (#706)
  trackerGetDetails: (malId: number, trackerId?: TrackerId) => Promise<TrackerDetails | null>
  onTrackerDetailsUpdated: (callback: (data: TrackerDetailsUpdatedEvent) => void) => Unsubscribe
  // The chronology (#710)
  trackerGetRelated: (malId: number) => Promise<ShikiRelatedEntry[]>
  // Friends (#712)
  trackerGetFriends: () => Promise<TrackerFriendsResult>
  trackerGetFriendsActivity: () => Promise<TrackerFriendsActivityResult>
  trackerGetFriendsRates: (malId: number) => Promise<TrackerFriendRates[]>
  onTrackerFriendsRefreshed: (callback: (data: TrackerFriendsRefreshedEvent) => void) => Unsubscribe
  // Activity history (#864)
  trackerGetHistory: (trackerId: TrackerId, page: number) => Promise<TrackerHistoryResult>
  // For You (#711)
  trackerGetRecommendations: (
    opts?: TrackerGetRecommendationsOptions
  ) => Promise<TrackerRecommendationsResult>
  onTrackerRecommendationsRefreshed: (
    callback: (data: TrackerRecommendationsRefreshedEvent) => void
  ) => Unsubscribe
  // Accounts, auth and logout (#695)
  trackerListAccounts: () => Promise<TrackerAccountsState>
  trackerBeginAuth: (trackerId: TrackerId) => Promise<TrackerAuthResult>
  trackerCompleteAuth: (trackerId: TrackerId, urlOrToken: string) => Promise<TrackerAuthResult>
  trackerCancelAuth: (trackerId: TrackerId) => Promise<void>
  trackerLogout: (trackerId: TrackerId, opts?: TrackerLogoutOptions) => Promise<TrackerLogoutResult>
  trackerGetClientConfig: (trackerId: TrackerId) => Promise<TrackerClientConfig>
  trackerSetClientConfig: (
    trackerId: TrackerId,
    config: TrackerClientConfigInput
  ) => Promise<TrackerClientConfig>
  trackerTestClientConfig: (trackerId: TrackerId) => Promise<TrackerTestClientConfigResult>
  // The primary, mirrors and feature sources (#696)
  trackerSetPrimary: (trackerId: TrackerId) => Promise<TrackerAccountsState>
  trackerSetMirror: (
    trackerId: TrackerId,
    enabled: boolean,
    opts?: TrackerSetMirrorOptions
  ) => Promise<TrackerSetMirrorResult>
  trackerSetFeatureSource: (
    feature: TrackerFeature,
    trackerId: TrackerId | null
  ) => Promise<TrackerAccountsState>
  onTrackerAccountsChanged: (callback: (data: TrackerAccountsState) => void) => Unsubscribe
  // The connect-time reconcile review (#708).
  trackerReconcileStart: (trackerId: TrackerId) => Promise<TrackerReconcileState>
  trackerReconcileGet: (trackerId: TrackerId) => Promise<TrackerReconcileState | null>
  trackerReconcileApply: (
    trackerId: TrackerId,
    decisions: TrackerReconcileDecision[]
  ) => Promise<TrackerReconcileState>
  trackerReconcileCancel: (trackerId: TrackerId) => Promise<void>
  onTrackerReconcileProgress: (
    callback: (data: TrackerReconcileProgressEvent) => void
  ) => Unsubscribe

  // Syncplay (Watch Together)
  syncplayConnect: (cfg: SyncplayConnectConfig) => Promise<void>
  syncplayDisconnect: () => Promise<void>
  syncplaySetFile: (file: SyncplayFilePayload) => Promise<void>
  syncplaySendLocalState: (payload: {
    paused: boolean
    position: number
    cause: 'play' | 'pause' | 'seek'
  }) => Promise<void>
  syncplaySendLocalSnapshot: (snap: { position: number; paused: boolean }) => Promise<void>
  /** The player was torn down (#288). Main clears the snapshot clock, the
   *  adoption latch and the seek intent **unconditionally** — no payload is
   *  consulted for those. The optional `playerSessionId` (#307) is the mount ID
   *  this player announced its file under, and it gates only the file half:
   *  nulling main's `currentFile` and sending `Set: {file: null}`. Omitted, or
   *  quoting an ID a newer mount has replaced, that half is skipped. */
  syncplayPlayerClosed: (playerSessionId?: string) => Promise<void>
  syncplaySetReady: (isReady: boolean) => Promise<void>
  syncplayGetStatus: () => Promise<SyncplayStatus>
  syncplayGetRoomUsers: () => Promise<SyncplayRoomUser[]>
  syncplayGetRoomPosition: (canonicalName: string) => Promise<number | null>
  syncplaySetPassword: (password: string) => Promise<void>
  syncplayHasPassword: () => Promise<boolean>
  onSyncplayConnectionStatus: (callback: (status: SyncplayStatus) => void) => Unsubscribe
  onSyncplayRemoteState: (callback: (state: SyncplayRemoteState) => void) => Unsubscribe
  onSyncplayRoomUsers: (callback: (users: SyncplayRoomUser[]) => void) => Unsubscribe
  onSyncplayRoomEvent: (callback: (ev: SyncplayRoomEvent) => void) => Unsubscribe
  onSyncplayRemoteEpisodeChange: (callback: (ep: SyncplayRemoteEpisode) => void) => Unsubscribe
  onSyncplayTrace: (
    callback: (entry: { dir: 'in' | 'out'; keys: string; msg: unknown }) => void
  ) => Unsubscribe

  // Offline (#567)
  offlineGetState: () => Promise<OfflineState>
  offlineSetManual: (on: boolean) => Promise<OfflineState>
  offlineRetry: () => Promise<OfflineState>
  onOfflineStateChanged: (callback: (state: OfflineState) => void) => Unsubscribe
  // Prepare for offline (#592)
  prepareOfflineStart: () => Promise<{ runId: string }>
  prepareOfflineCancel: () => Promise<boolean>
  prepareOfflineGetState: () => Promise<PrepareOfflineState>
  onPrepareOfflineProgress: (callback: (run: PrepareOfflineRun) => void) => Unsubscribe

  // Shared Library export (#574)
  exportPlan: (req: ExportPlanRequest) => Promise<ExportPlan>
  exportStart: (req: ExportStartRequest) => Promise<ExportStartResult>
  exportPause: (jobId: string) => Promise<ExportJobView | null>
  exportResume: (jobId: string) => Promise<ExportJobView | null>
  exportCancel: (jobId: string) => Promise<ExportJobView | null>
  exportListJobs: () => Promise<ExportJobView[]>
  exportPickTarget: () => Promise<string | null>
  exportLocateTarget: (jobId: string) => Promise<{ ok: boolean; reason: string | null }>
  onExportJobUpdated: (callback: (job: ExportJobView) => void) => Unsubscribe

  // Copy to this PC from a Shared Library (#579)
  /** One title's tree (Copy to this PC), or every title's (`animeIds: null`, Import all). */
  importPlan: (req: ImportPlanRequest) => Promise<ImportPlan>
  importStart: (req: ImportStartRequest) => Promise<ImportStartResult>
  /** The answer to a job's open duplicate prompt. */
  importResolveDuplicate: (
    jobId: string,
    answer: ImportDuplicateAnswer
  ) => Promise<ImportJobView | null>
  importPause: (jobId: string) => Promise<ImportJobView | null>
  importResume: (jobId: string) => Promise<ImportJobView | null>
  /** Cancels a running job; on a finished one, dismisses it (null). */
  importCancel: (jobId: string) => Promise<ImportJobView | null>
  importListJobs: () => Promise<ImportJobView[]>
  onImportJobUpdated: (callback: (job: ImportJobView) => void) => Unsubscribe

  // Shared Library (#578)
  /** Folder picker, then the libraries in it and one level below. */
  sharedLibraryPickAndDiscover: () => Promise<SharedLibraryDiscovery>
  /**
   * `choice` is the no-account answer: videos only, or a local claim. `from:
   * 'found'` attaches the root the found-on-a-drive toast offered (#581). An
   * older copy needs `confirmOlder` (#789); without it, `olderReplica` and nothing changes.
   */
  sharedLibraryAttach: (
    libraryId: string,
    choice?: SharedLibraryAttachChoice,
    from?: SharedLibraryAttachSource,
    opts?: SharedLibraryAttachOptions
  ) => Promise<SharedLibraryAttachResult>
  sharedLibraryList: () => Promise<AttachedLibraryInfo[]>
  sharedLibraryGetTitle: (libraryId: string, animeId: number) => Promise<AttachedTitleDetail | null>
  onSharedLibrariesChanged: (callback: () => void) => Unsubscribe
  /** Never touches the drive; `needsConfirm` first when pending changes would be discarded (#581). */
  sharedLibraryForget: (
    libraryId: string,
    opts?: { confirmDropPending?: boolean }
  ) => Promise<SharedLibraryForgetResult>
  /** Folder picker; accepted only when it holds this `libraryId`. */
  sharedLibraryRelocate: (libraryId: string) => Promise<SharedLibraryRelocateResult>
  /** Back to the newest copy this PC has read, while it is newer (#789). */
  sharedLibrarySwitchToNewest: (libraryId: string) => Promise<SharedLibraryRelocateResult>
  /** "Don't ask for this drive", by `libraryId`. */
  sharedLibraryDismissPrompt: (libraryIds: string[]) => Promise<void>
  onSharedLibraryFound: (callback: (found: SharedLibraryFound) => void) => Unsubscribe
  sharedLibrarySyncNow: (req?: SyncNowRequest) => Promise<SyncRunResult | null>
  syncGetStatus: () => Promise<SyncStatus>
  onSyncRunFinished: (callback: (result: SyncRunResult) => void) => Unsubscribe
  /** The held conflicts, with what the review sheet shows (#585). */
  syncListConflicts: () => Promise<SyncConflictItem[]>
  /** Turns review-sheet choices into forward edits; resolved records leave `conflicts.json`. */
  syncResolve: (
    conflictIds: string[],
    choices: Record<string, SyncConflictChoice>
  ) => Promise<SyncResolveResult>
  /** One page of the read-only sync history, newest first. */
  syncListHistory: (req?: SyncHistoryRequest) => Promise<SyncHistoryPage>

  // Auto-downloader
  autoDlGetSubscription: (animeId: number) => Promise<AutoDownloadSubscription | null>
  autoDlSetSubscription: (
    animeId: number,
    enabled: boolean,
    meta?: { malId: number; animeName: string }
  ) => Promise<AutoDownloadSubscription | null>
  autoDlListSubscriptions: () => Promise<AutoDownloadSubscription[]>
  autoDlTrigger: () => Promise<AutoDlTickResult>
  autoDlGetStatus: () => Promise<{
    lastResult: AutoDlTickResult | null
    locked: boolean
    enabled: boolean
  }>
  autoDlGetEnabled: () => Promise<boolean>
  autoDlSetEnabled: (enabled: boolean) => Promise<boolean>
  onAutoDlTickResult: (callback: (result: AutoDlTickResult) => void) => Unsubscribe
  onAutoDlEnqueued: (
    callback: (data: { animeId: number; episodeInt: string; animeName: string }) => void
  ) => Unsubscribe

  // Updates
  appVersion: () => Promise<string>
  /** Why this launch didn't start from the `config.json` it found, or null (#648). */
  getStartupNotice: () => Promise<StartupNotice | null>
  updateCheck: () => Promise<void>
  updateDownload: () => Promise<void>
  updateInstall: () => void
  onUpdateStatus: (callback: (data: UpdateStatus) => void) => Unsubscribe
}

interface Window {
  api: Api
}
