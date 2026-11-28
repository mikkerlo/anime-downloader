// Single source of truth for IPC channel names (epic #84, decision 1).
//
// Channel names live here once, as an `as const` object, and are dereferenced
// by symbol on both sides of the boundary — `main` registers handlers against
// these constants and `preload` builds `window.api` from them (wired in the
// Phase 1c slice). A rename becomes a compile error instead of a silent miss,
// retiring the error-prone "update the same string literal in 4 files" rule.
//
// This module is intentionally additive: nothing imports it yet, so Phase 1b
// is behavior-identical. The literals below are the exhaustive set extracted
// from the existing `src/main/index.ts` + `src/preload/index.ts` (verified by
// test/ipc-channels.test.ts).

/**
 * Request/response channels — renderer `ipcRenderer.invoke` (or fire-and-forget
 * `send`) handled by a single `ipcMain.handle`/`ipcMain.on` in main.
 */
export const CHANNELS = {
  // App
  APP_VERSION: 'app:version',
  APP_GET_STARTUP_NOTICE: 'app:get-startup-notice',

  // Updates
  UPDATE_CHECK: 'update:check',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_INSTALL: 'update:install',

  // Auto-downloader
  AUTO_DL_GET_ENABLED: 'auto-dl:get-enabled',
  AUTO_DL_GET_STATUS: 'auto-dl:get-status',
  AUTO_DL_GET_SUBSCRIPTION: 'auto-dl:get-subscription',
  AUTO_DL_LIST_SUBSCRIPTIONS: 'auto-dl:list-subscriptions',
  AUTO_DL_SET_ENABLED: 'auto-dl:set-enabled',
  AUTO_DL_SET_SUBSCRIPTION: 'auto-dl:set-subscription',
  AUTO_DL_TRIGGER: 'auto-dl:trigger',

  // Cache
  CACHE_GET_POSTER_IDS: 'cache:get-poster-ids',

  // Cleanup
  CLEANUP_EXECUTE: 'cleanup:execute',
  CLEANUP_GET_ACTIVE_DOWNLOADS: 'cleanup:get-active-downloads',
  CLEANUP_GET_SIZE: 'cleanup:get-size',
  CLEANUP_GET_SNOOZED: 'cleanup:get-snoozed',
  CLEANUP_SET_SNOOZED: 'cleanup:set-snoozed',

  // Debug
  DEBUG_GET_MP4_STATS: 'debug:get-mp4-stats',
  DEBUG_GET_PLAYER_DIAG_LOG: 'debug:get-player-diag-log',
  DEBUG_RESET_MP4_STATS: 'debug:reset-mp4-stats',

  // Downloads
  DOWNLOAD_CANCEL: 'download:cancel',
  DOWNLOAD_CANCEL_BY_EPISODE: 'download:cancel-by-episode',
  DOWNLOAD_CANCEL_MERGE: 'download:cancel-merge',
  DOWNLOAD_CLEAR_COMPLETED: 'download:clear-completed',
  DOWNLOAD_ENQUEUE: 'download:enqueue',
  DOWNLOAD_FIX_METADATA: 'download:fix-metadata',
  DOWNLOAD_GET_QUEUE: 'download:get-queue',
  DOWNLOAD_INJECT_CHAPTERS: 'download:inject-chapters',
  DOWNLOAD_MERGE: 'download:merge',
  DOWNLOAD_PAUSE: 'download:pause',
  DOWNLOAD_PAUSE_ALL: 'download:pause-all',
  DOWNLOAD_PICK_DIR: 'download:pick-dir',
  DOWNLOAD_RESTART: 'download:restart',
  DOWNLOAD_RESTART_ALL_FAILED: 'download:restart-all-failed',
  DOWNLOAD_RESUME: 'download:resume',
  DOWNLOAD_RESUME_ALL: 'download:resume-all',
  DOWNLOAD_SCAN_MERGE: 'download:scan-merge',

  // Shared Library export (#574)
  EXPORT_CANCEL: 'export:cancel',
  EXPORT_LIST_JOBS: 'export:list-jobs',
  EXPORT_LOCATE_TARGET: 'export:locate-target',
  EXPORT_PAUSE: 'export:pause',
  EXPORT_PICK_TARGET: 'export:pick-target',
  EXPORT_PLAN: 'export:plan',
  EXPORT_RESUME: 'export:resume',
  EXPORT_START: 'export:start',

  // Copy to this PC from a Shared Library (#579)
  IMPORT_CANCEL: 'import:cancel',
  IMPORT_LIST_JOBS: 'import:list-jobs',
  IMPORT_PAUSE: 'import:pause',
  IMPORT_PLAN: 'import:plan',
  IMPORT_RESOLVE_DUPLICATE: 'import:resolve-duplicate',
  IMPORT_RESUME: 'import:resume',
  IMPORT_START: 'import:start',

  // ffmpeg
  FFMPEG_CHECK: 'ffmpeg:check',
  FFMPEG_DELETE: 'ffmpeg:delete',

  // File management
  FILE_CHECK_EPISODES: 'file:check-episodes',
  FILE_DELETE_EPISODE: 'file:delete-episode',
  FILE_OPEN: 'file:open',
  FILE_SHOW_IN_FOLDER: 'file:show-in-folder',

  // Home
  HOME_GET_CONTINUE_WATCHING: 'home:get-continue-watching',

  // Offline
  OFFLINE_GET_STATE: 'offline:get-state',
  OFFLINE_RETRY: 'offline:retry',
  OFFLINE_SET_MANUAL: 'offline:set-manual',
  PREPARE_OFFLINE_CANCEL: 'prepare-offline:cancel',
  PREPARE_OFFLINE_GET_STATE: 'prepare-offline:get-state',
  PREPARE_OFFLINE_START: 'prepare-offline:start',

  // Player
  PLAYER_CLEANUP_REMUX: 'player:cleanup-remux',
  PLAYER_CLOSE_STREAM_SESSION: 'player:close-stream-session',
  PLAYER_CLOSED: 'player:closed',
  PLAYER_FIND_LOCAL_FILE: 'player:find-local-file',
  PLAYER_OPENED: 'player:opened',
  PLAYER_VIEW_CLOSED: 'player:view-closed',
  PLAYER_VIEW_OPENED: 'player:view-opened',
  PLAYER_GET_LOCAL_SUBTITLES: 'player:get-local-subtitles',
  PLAYER_GET_STREAM_URL: 'player:get-stream-url',
  PLAYER_REMUX_MKV: 'player:remux-mkv',
  PLAYER_REMUX_MKV_STREAM: 'player:remux-mkv-stream',
  PLAYER_REMUX_MKV_STREAM_TRANSCODE: 'player:remux-mkv-stream-transcode',
  PLAYER_DIAG_REPORT: 'player:diag-report',
  PLAYER_STREAM_ACK: 'player:stream-ack',
  PLAYER_STREAM_SEEK: 'player:stream-seek',
  PLAYER_STREAM_START: 'player:stream-start',

  // Shared Library
  SHARED_LIBRARY_ATTACH: 'shared-library:attach',
  SHARED_LIBRARY_DISMISS_PROMPT: 'shared-library:dismiss-prompt',
  SHARED_LIBRARY_FORGET: 'shared-library:forget',
  SHARED_LIBRARY_GET_TITLE: 'shared-library:get-title',
  SHARED_LIBRARY_LIST: 'shared-library:list',
  SHARED_LIBRARY_PICK_AND_DISCOVER: 'shared-library:pick-and-discover',
  SHARED_LIBRARY_RELOCATE: 'shared-library:relocate',
  SHARED_LIBRARY_SYNC_NOW: 'shared-library:sync-now',

  // Shell
  SHELL_OPEN_EXTERNAL: 'shell:open-external',
  SHELL_OPEN_EXTERNAL_FILE: 'shell:open-external-file',

  // Shikimori
  SHIKIMORI_DISCARD_PARKED_QUEUE: 'shikimori:discard-parked-queue',
  SHIKIMORI_EXCHANGE_CODE: 'shikimori:exchange-code',
  SHIKIMORI_GET_ANIME_DETAILS: 'shikimori:get-anime-details',
  SHIKIMORI_GET_ANIME_RATES: 'shikimori:get-anime-rates',
  SHIKIMORI_GET_AUTH_URL: 'shikimori:get-auth-url',
  SHIKIMORI_GET_CALENDAR: 'shikimori:get-calendar',
  SHIKIMORI_GET_FRIENDS: 'shikimori:get-friends',
  SHIKIMORI_GET_FRIENDS_ACTIVITY: 'shikimori:get-friends-activity',
  SHIKIMORI_GET_FRIENDS_RATES: 'shikimori:get-friends-rates',
  SHIKIMORI_GET_OFFLINE_QUEUE_LENGTH: 'shikimori:get-offline-queue-length',
  SHIKIMORI_GET_PARKED_QUEUES: 'shikimori:get-parked-queues',
  SHIKIMORI_GET_PROFILE: 'shikimori:get-profile',
  SHIKIMORI_GET_RATE: 'shikimori:get-rate',
  SHIKIMORI_GET_RECOMMENDATIONS: 'shikimori:get-recommendations',
  SHIKIMORI_GET_RELATED: 'shikimori:get-related',
  SHIKIMORI_GET_SYNC_STATUS: 'shikimori:get-sync-status',
  SHIKIMORI_GET_USER: 'shikimori:get-user',
  SHIKIMORI_LOGOUT: 'shikimori:logout',
  SHIKIMORI_MARK_EPISODE_WATCHED: 'shikimori:mark-episode-watched',
  SHIKIMORI_TRIGGER_DETAIL_PREFETCH: 'shikimori:trigger-detail-prefetch',
  SHIKIMORI_TRIGGER_SYNC: 'shikimori:trigger-sync',
  SHIKIMORI_UPDATE_RATE: 'shikimori:update-rate',

  // Trackers (#694): rates, sync status and queues, per `trackerId`. The nine
  // `SHIKIMORI_*` counterparts above are aliases of these until v7.0 (#717).
  // Accounts, auth and logout (#695): `SHIKIMORI_GET_AUTH_URL`,
  // `SHIKIMORI_EXCHANGE_CODE`, `SHIKIMORI_LOGOUT` and `SHIKIMORI_GET_USER` stay
  // as delegating aliases until #717.
  TRACKER_BEGIN_AUTH: 'tracker:begin-auth',
  TRACKER_CANCEL_AUTH: 'tracker:cancel-auth',
  TRACKER_COMPLETE_AUTH: 'tracker:complete-auth',
  // The detail page's "Copy from primary" to one mirror (#705).
  TRACKER_COPY_FROM_PRIMARY: 'tracker:copy-from-primary',
  TRACKER_DISCARD_PARKED_QUEUE: 'tracker:discard-parked-queue',
  // The airing calendar from the resolved `calendar` source (#709).
  TRACKER_GET_CALENDAR: 'tracker:get-calendar',
  TRACKER_GET_CLIENT_CONFIG: 'tracker:get-client-config',
  // AniList's or MyAnimeList's cached details (#706); never the network.
  TRACKER_GET_DETAILS: 'tracker:get-details',
  // The merged Friends page and detail block (#712). `SHIKIMORI_GET_FRIENDS`,
  // `_FRIENDS_ACTIVITY` and `_FRIENDS_RATES` stay as delegating aliases until #717.
  TRACKER_GET_FRIENDS: 'tracker:get-friends',
  TRACKER_GET_FRIENDS_ACTIVITY: 'tracker:get-friends-activity',
  TRACKER_GET_FRIENDS_RATES: 'tracker:get-friends-rates',
  TRACKER_GET_OFFLINE_QUEUE_LENGTH: 'tracker:get-offline-queue-length',
  TRACKER_GET_PARKED_QUEUES: 'tracker:get-parked-queues',
  TRACKER_GET_RATE: 'tracker:get-rate',
  TRACKER_GET_RATES: 'tracker:get-rates',
  // For You from the resolved `forYou` source (#711), `{ force? }`. Shikimori's
  // branch is `SHIKIMORI_GET_RECOMMENDATIONS`' body, which stays until #717.
  TRACKER_GET_RECOMMENDATIONS: 'tracker:get-recommendations',
  // The chronology from the resolved `chronology` source (#710).
  TRACKER_GET_RELATED: 'tracker:get-related',
  TRACKER_GET_SYNC_STATUS: 'tracker:get-sync-status',
  TRACKER_LIST_ACCOUNTS: 'tracker:list-accounts',
  TRACKER_LOGOUT: 'tracker:logout',
  TRACKER_MARK_EPISODE_WATCHED: 'tracker:mark-episode-watched',
  // The connect-time reconcile review of one tracker against the primary (#708).
  TRACKER_RECONCILE_APPLY: 'tracker:reconcile-apply',
  TRACKER_RECONCILE_CANCEL: 'tracker:reconcile-cancel',
  TRACKER_RECONCILE_GET: 'tracker:reconcile-get',
  TRACKER_RECONCILE_START: 'tracker:reconcile-start',
  TRACKER_SET_CLIENT_CONFIG: 'tracker:set-client-config',
  TRACKER_SET_FEATURE_SOURCE: 'tracker:set-feature-source',
  TRACKER_SET_MIRROR: 'tracker:set-mirror',
  TRACKER_SET_PRIMARY: 'tracker:set-primary',
  // The MAL card's Test of the saved client ID (#702).
  TRACKER_TEST_CLIENT_CONFIG: 'tracker:test-client-config',
  TRACKER_TRIGGER_SYNC: 'tracker:trigger-sync',
  TRACKER_UPDATE_RATE: 'tracker:update-rate',

  // Skip detection
  SKIP_DETECTOR_ANALYZE_SHOW: 'skip-detector:analyze-show',
  SKIP_DETECTOR_BACKFILL_ALL: 'skip-detector:backfill-all',
  SKIP_DETECTOR_CACHE_STATS: 'skip-detector:cache-stats',
  SKIP_DETECTOR_CANCEL: 'skip-detector:cancel',
  SKIP_DETECTOR_CANCEL_STREAM_DETECT: 'skip-detector:cancel-stream-detect',
  SKIP_DETECTOR_DETECT_STREAM: 'skip-detector:detect-stream',
  SKIP_DETECTOR_GET_DETECTIONS: 'skip-detector:get-detections',
  SKIP_DETECTOR_GET_STATUS: 'skip-detector:get-status',
  SKIP_DETECTOR_QUEUE_STATUS: 'skip-detector:queue-status',

  // Storage
  STORAGE_CLEAR_ROOT: 'storage:clear-root',
  STORAGE_GET_MISSING_ROOT: 'storage:get-missing-root',
  STORAGE_GET_USAGE: 'storage:get-usage',
  STORAGE_MOVE_TO_COLD: 'storage:move-to-cold',
  STORAGE_PICK_COLD_DIR: 'storage:pick-cold-dir',
  STORAGE_PICK_HOT_DIR: 'storage:pick-hot-dir',
  STORAGE_REBIND_ROOT: 'storage:rebind-root',
  STORAGE_RUN_CLEANUP: 'storage:run-cleanup',
  STORAGE_SET_MODE: 'storage:set-mode',

  // Shared Library merge (#584)
  SYNC_GET_STATUS: 'sync:get-status',
  // The review sheet and the history (#585)
  SYNC_LIST_CONFLICTS: 'sync:list-conflicts',
  SYNC_RESOLVE: 'sync:resolve',
  SYNC_LIST_HISTORY: 'sync:list-history',

  // Syncplay
  SYNCPLAY_CONNECT: 'syncplay:connect',
  SYNCPLAY_DISCONNECT: 'syncplay:disconnect',
  SYNCPLAY_GET_ROOM_POSITION: 'syncplay:get-room-position',
  SYNCPLAY_GET_ROOM_USERS: 'syncplay:get-room-users',
  SYNCPLAY_GET_STATUS: 'syncplay:get-status',
  SYNCPLAY_HAS_PASSWORD: 'syncplay:has-password',
  SYNCPLAY_LOCAL_SNAPSHOT: 'syncplay:local-snapshot',
  SYNCPLAY_LOCAL_STATE: 'syncplay:local-state',
  SYNCPLAY_PLAYER_CLOSED: 'syncplay:player-closed',
  SYNCPLAY_SET_FILE: 'syncplay:set-file',
  SYNCPLAY_SET_PASSWORD: 'syncplay:set-password',
  SYNCPLAY_SET_READY: 'syncplay:set-ready',

  // Watch progress
  WATCH_PROGRESS_GET: 'watch-progress:get',
  WATCH_PROGRESS_GET_ALL: 'watch-progress:get-all',
  WATCH_PROGRESS_SAVE: 'watch-progress:save',
  WATCH_PROGRESS_SET_WATCHED: 'watch-progress:set-watched',

  // Core / legacy un-namespaced
  CACHE_GET_POSTER: 'cache-get-poster',
  DOWNLOADED_ANIME_ADD: 'downloaded-anime-add',
  DOWNLOADED_ANIME_DELETE: 'downloaded-anime-delete',
  DOWNLOADED_EPISODES_GET: 'downloaded-episodes-get',
  DUMP_QUALITY_MISMATCHES: 'dump-quality-mismatches',
  GET_ANIME: 'get-anime',
  GET_ANIME_CACHE: 'get-anime-cache',
  GET_EPISODE: 'get-episode',
  GET_EPISODES_BATCH: 'get-episodes-batch',
  GET_EPISODES_BATCH_CACHED: 'get-episodes-batch-cached',
  GET_QUALITY_MISMATCH_COUNT: 'get-quality-mismatch-count',
  GET_SETTING: 'get-setting',
  LIBRARY_GET: 'library-get',
  LIBRARY_GET_PRIORITY: 'library-get-priority',
  LIBRARY_GET_STATUS: 'library-get-status',
  LIBRARY_HAS: 'library-has',
  LIBRARY_IS_DOWNLOADED: 'library-is-downloaded',
  LIBRARY_SET_PRIORITY: 'library-set-priority',
  LIBRARY_TOGGLE: 'library-toggle',
  PROBE_EMBED_QUALITY: 'probe-embed-quality',
  PROBE_FULL_SCAN_DONE: 'probe-full-scan-done',
  PROBE_FULL_SCAN_NEEDED: 'probe-full-scan-needed',
  REPORT_QUALITY_MISMATCH: 'report-quality-mismatch',
  SEARCH_ANIME: 'search-anime',
  SEARCH_LOCAL: 'search:local',
  SET_SETTING: 'set-setting',
  VALIDATE_TOKEN: 'validate-token'
} as const

/**
 * Broadcast channels — main `webContents.send`, observed by the renderer.
 * Their subscriptions must follow {@link EventSubscriber} (epic #84, decision 2).
 */
export const EVENT_CHANNELS = {
  // Updates
  UPDATE_STATUS: 'update:status',

  // Auto-downloader
  AUTO_DL_ENQUEUED: 'auto-dl:enqueued',
  AUTO_DL_TICK_RESULT: 'auto-dl:tick-result',

  // Cleanup
  CLEANUP_PROMPT: 'cleanup:prompt',

  // Downloads
  DOWNLOAD_PROGRESS: 'download:progress',

  // Shared Library export (#574)
  EXPORT_JOB_UPDATED: 'export:job-updated',

  // Copy to this PC from a Shared Library (#579)
  IMPORT_JOB_UPDATED: 'import:job-updated',

  // ffmpeg
  FFMPEG_DOWNLOAD_PROGRESS: 'ffmpeg:download-progress',

  // fpcalc
  FPCALC_DOWNLOAD_PROGRESS: 'fpcalc:download-progress',

  // Fix metadata
  FIX_METADATA_PROGRESS: 'fix-metadata:progress',

  // Scan-merge
  SCAN_MERGE_PROGRESS: 'scan-merge:progress',

  // Chapter injection
  CHAPTER_INJECT_PROGRESS: 'chapter-inject:progress',

  // File management
  FILE_EPISODES_CHANGED: 'file:episodes-changed',

  // Offline
  OFFLINE_STATE_CHANGED: 'offline:state-changed',
  PREPARE_OFFLINE_PROGRESS: 'prepare-offline:progress',

  // Player
  PLAYER_STREAM_CHUNK: 'player:stream-chunk',
  PLAYER_STREAM_END: 'player:stream-end',
  PLAYER_STREAM_ERROR: 'player:stream-error',
  PLAYER_STREAM_PROGRESS: 'player:stream-progress',
  PLAYER_STREAM_SUBTITLES: 'player:stream-subtitles',

  // Shared Library
  SHARED_LIBRARIES_CHANGED: 'shared-libraries:changed',
  SHARED_LIBRARY_FOUND: 'shared-library:found',

  // Shikimori
  SHIKIMORI_ANIME_DETAILS_UPDATED: 'shikimori:anime-details-updated',
  SHIKIMORI_FRIENDS_REFRESHED: 'shikimori:friends-refreshed',
  SHIKIMORI_OFFLINE_QUEUE_CHANGED: 'shikimori:offline-queue-changed',
  SHIKIMORI_PROFILE_REFRESHED: 'shikimori:profile-refreshed',
  SHIKIMORI_RATE_UPDATED: 'shikimori:rate-updated',
  SHIKIMORI_RATES_REFRESHED: 'shikimori:rates-refreshed',
  SHIKIMORI_RECOMMENDATIONS_REFRESHED: 'shikimori:recommendations-refreshed',
  SHIKIMORI_SYNC_STATUS: 'shikimori:sync-status',

  // Trackers (#694): each Shikimori rate, queue and status broadcast above is
  // double-emitted as one of these with `trackerId: 'shikimori'` (#717 ends it).
  // `TRACKER_ACCOUNTS_CHANGED` is the accounts state (#696).
  TRACKER_ACCOUNTS_CHANGED: 'tracker:accounts-changed',
  // An AniList or MyAnimeList details-cache write (#706); never Shikimori's.
  TRACKER_DETAILS_UPDATED: 'tracker:details-updated',
  // One source's friend cards after a background refresh (#712). Shikimori's
  // also go out on `SHIKIMORI_FRIENDS_REFRESHED`, its cards only, until #717.
  TRACKER_FRIENDS_REFRESHED: 'tracker:friends-refreshed',
  TRACKER_OFFLINE_QUEUE_CHANGED: 'tracker:offline-queue-changed',
  TRACKER_RATE_UPDATED: 'tracker:rate-updated',
  TRACKER_RATES_REFRESHED: 'tracker:rates-refreshed',
  // One tracker's For You feed after a background rebuild (#711). Shikimori's
  // also goes out on `SHIKIMORI_RECOMMENDATIONS_REFRESHED` until #717.
  TRACKER_RECOMMENDATIONS_REFRESHED: 'tracker:recommendations-refreshed',
  // The reconcile review's read and apply progress (#708).
  TRACKER_RECONCILE_PROGRESS: 'tracker:reconcile-progress',
  TRACKER_SYNC_STATUS: 'tracker:sync-status',

  // Skip detection
  SKIP_DETECTOR_ANALYZE_PROGRESS: 'skip-detector:analyze-progress',
  SKIP_DETECTOR_SIGNATURE_UPDATED: 'skip-detector:signature-updated',

  // Storage
  STORAGE_CLEANUP_FINISHED: 'storage:cleanup-finished',
  STORAGE_CLEANUP_PENDING: 'storage:cleanup-pending',
  STORAGE_MOVE_TO_COLD_PROGRESS: 'storage:move-to-cold-progress',
  STORAGE_USAGE_PROGRESS: 'storage:usage-progress',

  // Shared Library merge (#584)
  SYNC_RUN_FINISHED: 'sync:run-finished',

  // Syncplay
  SYNCPLAY_CONNECTION_STATUS: 'syncplay:connection-status',
  SYNCPLAY_REMOTE_EPISODE_CHANGE: 'syncplay:remote-episode-change',
  SYNCPLAY_REMOTE_STATE: 'syncplay:remote-state',
  SYNCPLAY_ROOM_EVENT: 'syncplay:room-event',
  SYNCPLAY_ROOM_USERS: 'syncplay:room-users',
  SYNCPLAY_TRACE: 'syncplay:trace'
} as const

export type RequestChannel = (typeof CHANNELS)[keyof typeof CHANNELS]
export type EventChannel = (typeof EVENT_CHANNELS)[keyof typeof EVENT_CHANNELS]

/**
 * Handle returned by every broadcast subscription. Calling it removes **only
 * the listener it was created for** — never `removeAllListeners` (epic #84,
 * decision 2), so independent subscribers on the same channel don't clobber
 * each other and nothing leaks if a caller forgets to unsubscribe before the
 * next subscribe.
 */
export type Unsubscribe = () => void

/**
 * Contract for a broadcast-channel subscription on `window.api`. Phase 1c
 * replaces the ad-hoc `on*`/`off*` pairs with functions of this shape;
 * renderer owners bind the returned {@link Unsubscribe} to `onUnmounted`
 * or a Pinia store's disposal (Phase 4).
 */
export type EventSubscriber<T> = (listener: (payload: T) => void) => Unsubscribe
