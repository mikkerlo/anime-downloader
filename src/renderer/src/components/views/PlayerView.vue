<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue';
import { useMsePlayer } from '../../composables/use-mse-player';
import {
  useDriveDisconnect,
  DRIVE_DISCONNECTED_TEXT
} from '../../composables/use-drive-disconnect';
import {
  usePlaybackError,
  PLAYBACK_DECODE_TEXT,
  PLAYBACK_GONE_TEXT
} from '../../composables/use-playback-error';
import { useSharedLibrariesStore } from '../../stores/shared-libraries';
import { usePlayerEngineStore } from '../../stores/player-engine';
import { useAnime4K } from '../../composables/use-anime4k';
import { shownName } from '../../composables/use-title-language';
import { useMpvEngine } from '../../composables/use-mpv-engine';
import { usePlayerKeyboard, type PlayerAction } from '../../composables/use-player-keyboard';
import { useSubtitles } from '../../composables/use-subtitles';
import { useRemux } from '../../composables/use-remux';
import { useSkipMarkers } from '../../composables/use-skip-markers';
import { usePlayingEpisode } from '../../composables/use-playing-episode';
import {
  useSyncplayClient,
  AUTO_ADVANCE_PAUSE_EPS_S,
  type SyncplayPlaybackKind
} from '../../composables/use-syncplay-client';
import PlayerTitleBar from '../player/PlayerTitleBar.vue';
import EpisodeNavButton from '../player/EpisodeNavButton.vue';
import TranslationMenu from '../player/TranslationMenu.vue';
import QualityMenu from '../player/QualityMenu.vue';
import Anime4KMenu from '../player/Anime4KMenu.vue';
import {
  isOneOf,
  SHADER_PRESETS,
  SHADER_QUALITIES,
  UPSCALE_TARGETS,
  type RunningLevel,
  type ShaderPreset,
  type ShaderQuality,
  type UpscaleTo
} from '@shared/anime4k';
import type { MpvShadersOff } from '@shared/mpv-protocol';
import { SHADER_LEVEL_LABEL } from '../../lib/shader-labels';
import SyncplayMenu from '../player/SyncplayMenu.vue';
import MpvSurface from '../player/MpvSurface.vue';
import {
  previewSeek,
  resolveSeekTarget,
  resolveMkvSpawnTarget,
  sanitizeDuration,
  waitingToastVisible,
  toPlayerTranslations,
  walkEpisodeSteps,
  shouldSwallowLocalNext,
  FOLLOW_GRACE_MS,
  resolveEpisodeTranslation,
  type EpisodeStepOutcome,
  type PlayerTranslationEntry
} from '../../utils';
import { useGrowingFile } from '../../composables/use-growing-file';
import { PAGE_SIZE } from '../../composables/use-episode-list';
import { playerAuxMouseUp } from '../../lib/player-aux-mouse';
import type { PlayerMedia, PlayerMediaEvent } from '../../lib/player-media';

const props = defineProps<{
  filePath: string;
  streamUrl: string;
  subtitleContent: string;
  animeName: string;
  names?: TitleNames;
  episodeLabel: string;
  availableStreams: { height: number; url: string }[];
  translationId: number;
  translations: { id: number; label: string; type: string; height: number }[];
  downloadedTrIds: number[];
  allEpisodes: {
    // Upstream episode id (#419) — the key `getEpisodesBatch` takes, and the
    // only way to fill an off-page entry's empty `translations` on demand.
    id: number;
    episodeInt: string;
    episodeFull: string;
    translations: { id: number; label: string; type: string; height: number }[];
    downloadedTrIds: number[];
  }[];
  episodeIndex: number;
  animeId: number;
  malId: number;
  // The attached Shared Library `filePath` is on (#582); absent for any other file.
  attachedLibraryId?: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

// Refs for DOM elements
const videoRef = ref<HTMLVideoElement | null>(null);
// What is playing. Everything the engines share reads this, and only Built-in's
// own parts (MSE, SubtitlesOctopus, Anime4K, `load()`) read `videoRef` (#823).
// Its identity may change only at a source change; the rule is in `PlayerMedia`.
const media = (): PlayerMedia | null => (mpv.active.value ? mpv.media : videoRef.value);
const canvasRef = ref<HTMLCanvasElement | null>(null);
const containerRef = ref<HTMLElement | null>(null);

// Playback state
const playing = ref(false);
const currentTime = ref(0);
const duration = ref(0);
const volume = ref(1);
const muted = ref(false);
const isFullscreen = ref(false);
const seeking = ref(false);
const buffered = ref(0);
const seekTooltipVisible = ref(false);
const seekTooltipLeft = ref(0);
const seekTooltipTime = ref('0:00');

// Anime4K state — owned by useAnime4K composable, destructured here for
// template bindings + the watcher below.
// Built-in took over from an mpv that was too slow for HQ, which is all it has.
const builtInShadersOff = ref(false);
const a4k = useAnime4K({
  suspended: builtInShadersOff,
  getVideoEl: () => videoRef.value,
  getCanvasEl: () => canvasRef.value
});
const { anime4kPreset, webgpuAvailable, gpuName, anime4kActive, presetLabel } = a4k;

// UI state
const showControls = ref(true);
const showPresetMenu = ref(false);
const showQualityMenu = ref(false);
let controlsTimer: ReturnType<typeof setTimeout> | null = null;

// MKV remux state
const activeFilePath = ref(props.filePath);
const isMkv = computed(
  () => !!activeFilePath.value && activeFilePath.value.toLowerCase().endsWith('.mkv')
);
// Legacy MKV full-remux fallback (only used when MSE rejects the codecs).
const { remuxing, remuxedPath, runLegacyRemux: runLegacyRemuxIpc, clear: clearRemux } = useRemux();
const hevcPromptOpen = ref(false); // consent modal when MSE rejects HEVC and setting is 'ask'
type HevcPromptChoice = 'transcode' | 'always-transcode' | 'external' | 'cancel';
let hevcPromptResolver: ((c: HevcPromptChoice) => void) | null = null;

// Headless MSE state machine — owns MediaSource lifecycle, SourceBuffer feed,
// chunk eviction, ack backpressure, unbuffered-seek → ffmpeg respawn, and the
// HEVC transcode flag. See `src/renderer/src/composables/use-mse-player.ts`.
// The setSyncplayLocalReady dep forwards to useSyncplayClient (defined
// further down) via lazy reference — the arrow doesn't capture the value
// until called.
const msePlayer = useMsePlayer({
  getVideoEl: () => videoRef.value,
  setSyncplayLocalReady: (ready) => syncplay.setSyncplayLocalReady(ready),
  beginProgrammaticPlayback: (target, kind) => syncplay.beginProgrammaticPlayback(target, kind),
  beginProgrammaticSeek: (target) => syncplay.beginProgrammaticSeek(target),
  hasRemoteStateApplied: () => roomOwnsPlayhead(),
  savePosition: () => void saveProgress(true),
  onDriveDisconnected: () => driveDisconnect.onMseDisconnected(),
  // The room's ready gate is holding the element for local readiness (#653).
  isSyncplayHolding: () => syncplayStatus.value.state === 'ready' && !syncplay.shouldElementPlay()
});

// An attached Shared Library's drive going away mid-episode (#582). Which
// library each opened file is on, as `player:find-local-file` reported it.
const sharedLibraries = useSharedLibrariesStore();
const fileLibraries = new Map<string, string>();
if (props.attachedLibraryId) fileLibraries.set(props.filePath, props.attachedLibraryId);
function noteFileLibrary(result: PlayerLocalFileResult): void {
  if (result.libraryId) fileLibraries.set(result.filePath, result.libraryId);
}
const driveDisconnect = useDriveDisconnect({
  getLibraryId: () => fileLibraries.get(activeFilePath.value) ?? '',
  isAvailable: (id) => sharedLibraries.isAvailable(id),
  waitForUnavailable: (id, ms) => sharedLibraries.waitForUnavailable(id, ms),
  savePosition: () => void saveProgress(true),
  pause: () => media()?.pause(),
  reopen: () => reopenAfterDisconnect()
});
const {
  disconnected: driveDisconnected,
  retryEnabled: driveRetryEnabled,
  retrying: driveRetrying,
  retryError: driveRetryError
} = driveDisconnect;

// Any other `<video>` error on a local file (#788): the file gone, or one that
// can't be read or decoded. The #582 check runs first; the guards are read
// again after each of its awaits, so a swap meanwhile leaves the successor alone.
const playbackError = usePlaybackError({
  getFilePath: () => activeFilePath.value,
  isPartial: () => isPartial.value,
  isSourceSwapInFlight: () =>
    navigating.value || switchingTranslation.value || mkvPreparesInFlight > 0 || remuxing.value,
  isOverlayUp: () => !!remuxError.value || hevcPromptOpen.value,
  isUnmounted: () => unmounted,
  getSourceToken: () =>
    [
      activeFilePath.value,
      prepareEpoch,
      translationEpoch,
      navigationEpoch,
      streamSessionId.value
    ].join('\n'),
  driveDisconnect,
  checkFile: (filePath) => window.api.playerCheckFile(filePath),
  savePosition: () => void saveProgress(true),
  pause: () => media()?.pause(),
  // The translation switch's three steps. The kill is sent before the two
  // resets, all in one tick, so no successor's session can start in between.
  teardownMse: () => {
    if (unmounted) return;
    if (!remuxedPath.value && !streamSessionId.value) return;
    void window.api.playerCleanupRemux().catch(() => {});
    clearRemux();
    msePlayer.resetMseState();
  },
  reopen: () => reopenAfterDisconnect()
});
const {
  kind: playbackErrorKind,
  retrying: playbackRetrying,
  retryError: playbackRetryError
} = playbackError;
const {
  mseSrcUrl,
  mkvBuffering,
  playbackStalled,
  transcodingHevc,
  transcodeLabel,
  streamSessionId,
  remuxError,
  mseInitialSeek
} = msePlayer;

// What the overlay says and offers when it was mpv that failed (#836).
const mpvFailure = ref('');
const fallbackBlocked = ref('');
watch(playbackErrorKind, async (kind) => {
  mpvFailure.value = kind === 'decode' && mpv.active.value ? (mpv.media.error?.message ?? '') : '';
  fallbackBlocked.value = '';
  if (!mpvFailure.value || !isMkv.value) return;
  const ffmpeg = await window.api.ffmpegCheck().catch(() => null);
  if (!ffmpeg?.available) fallbackBlocked.value = 'The built-in player needs ffmpeg for MKV files';
});
// For the rest of this player: Next must not go back to an mpv that fails.
function playInBuiltIn(): void {
  if (
    anime4kPreset.value !== 'off' &&
    (mpvShadersOff.value === 'too-slow' || mpvLevel.value !== 'hq')
  ) {
    builtInShadersOff.value = true;
    showNavToast(SHADERS_OFF_MESSAGE['too-slow'], 8000);
  }
  mpv.giveUp();
  void playbackError.retry();
}

// Quality selector state
const activeStreamUrl = ref(props.streamUrl);
const selectedHeight = ref(0);
const hasQualities = computed(() => props.availableStreams.length > 0);

const isStreaming = computed(() => !!activeStreamUrl.value && !activeFilePath.value);
const streamingBannerVisible = ref(false);
let streamingBannerTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  isStreaming,
  (streaming) => {
    if (streamingBannerTimer) {
      clearTimeout(streamingBannerTimer);
      streamingBannerTimer = null;
    }
    if (streaming) {
      streamingBannerVisible.value = true;
      streamingBannerTimer = setTimeout(() => {
        streamingBannerTimer = null;
        streamingBannerVisible.value = false;
      }, 3500);
    } else {
      streamingBannerVisible.value = false;
    }
  },
  { immediate: true }
);

// ASS subtitle rendering — useSubtitles owns the SubtitlesOctopus instance,
// the fullscreen redraw workaround, and the stream-subtitle IPC sub. Seed
// the ref from props for the initial mount.
const subs = useSubtitles({
  getVideoEl: () => videoRef.value,
  getStreamSessionId: () => streamSessionId.value
});
const { activeSubtitleContent, destroySubtitles, waitingForSubtitles } = subs;
// mpv beside Built-in (#825). `openInEngine` decides at
// every source change which of the two plays.
const SHADERS_OFF_MESSAGE = {
  'too-slow': 'Anime4K is off for now: the graphics card can’t keep up with it.',
  failed: 'Anime4K is off for now: its shaders don’t run on this graphics card.'
};
const EARLY_END_RATIO = 0.1;
const mpv = useMpvEngine({
  getSize: () => {
    const box = containerRef.value?.getBoundingClientRect();
    const px = (css: number): number => Math.max(1, Math.round(css * window.devicePixelRatio));
    return {
      width: px(box?.width || window.innerWidth),
      height: px(box?.height || window.innerHeight)
    };
  },
  subtitles: activeSubtitleContent,
  // A header can claim a few seconds too many. More than that is a file that was
  // cut off or a drive that went away, and must not count as watched.
  isRealEnd: async (missing) => {
    if (missing > duration.value * EARLY_END_RATIO) return false;
    const check = await window.api.playerCheckFile(activeFilePath.value);
    return check.exists && !check.reason;
  },
  onMediaKey: (key) => {
    if (key === 'play-pause') togglePlay();
    else if (key === 'next') onPlayerAction('next-episode');
    else if (key === 'previous') onPlayerAction('prev-episode');
    else media()?.pause();
  },
  onShadersOff: (why) => {
    mpvShadersOff.value = why;
    showNavToast(SHADERS_OFF_MESSAGE[why], 8000);
  },
  onShadersLevel: (level, stepped) => {
    mpvShadersOff.value = null;
    mpvLevel.value = level;
    if (!stepped) return;
    const now = SHADER_LEVEL_LABEL[level];
    showNavToast(`Anime4K: switched to ${now}, this PC was dropping frames.`, 8000);
  }
});
// Anime4K (#829): one setting for both engines. mpv runs the original shaders
// itself, and where they are too slow they are off for this player only.
const mpvShadersOff = ref<MpvShadersOff | null>(null);
const mpvLevel = ref<RunningLevel>('hq');
const anime4kQuality = ref<ShaderQuality>('auto');
const anime4kUpscaleTo = ref<UpscaleTo>('screen');
const shaderChoice = computed(() => ({
  preset: anime4kPreset.value,
  quality: anime4kQuality.value,
  upscaleTo: anime4kUpscaleTo.value
}));
const shownPreset = computed(() =>
  (mpv.active.value ? mpvShadersOff.value : builtInShadersOff.value) ? 'off' : anime4kPreset.value
);
const canUseShaders = computed(() => webgpuAvailable.value || mpv.active.value);
watch(shaderChoice, (choice) => mpv.media.setShaders(choice));

// mpv draws the subtitles into its own picture.
const initSubtitles = (video: HTMLVideoElement): void => {
  if (!mpv.active.value) subs.initSubtitles(video);
};
activeSubtitleContent.value = props.subtitleContent;

// Translation selector state
const showTranslationMenu = ref(false);
const activeTranslationId = ref(props.translationId);
const switchingTranslation = ref(false);
const hasTranslations = computed(() => activeTranslations.value.length > 1);
const translationMenuLevel = ref<'types' | 'items'>('types');
const selectedTypeGroup = ref('');

// Watch-while-downloading (#63): growing .part playback — buffered-derived
// seek clamp, display-only download fill, "waiting for download" state.
const growingFile = useGrowingFile({
  activeFilePath,
  activeTranslationId,
  getVideoEl: () => media(),
  fetchSubtitles: () => window.api.playerGetLocalSubtitles(activeFilePath.value)
});
const { isPartial, downloadProgressPct, downloadDead, waitingForDownload } = growingFile;
// Single source of truth for the `.mkv-buffering-toast` slot: both the
// "Waiting for download…" toast and the #238 short-landing toast render into
// it, so both gates read this one computed rather than re-deriving the
// condition (they drifted otherwise, and the two toasts stacked).
const waitingToastUp = computed(() =>
  waitingToastVisible(waitingForDownload.value, downloadDead.value)
);

// Late subtitle load (#63): a .part session can open before its .ass lands —
// poll for the sibling subtitle and hot-attach it instead of leaving the
// whole watch subtitle-less.
watch(
  [isPartial, activeFilePath],
  () => {
    growingFile.stopSubtitlePolling();
    if (isPartial.value && !activeSubtitleContent.value) {
      growingFile.startSubtitlePolling((content) => {
        activeSubtitleContent.value = content;
        const video = videoRef.value;
        if (video) initSubtitles(video);
      });
    }
  },
  { immediate: true }
);

// Merge hold (#516): while any player view is open the main process starts no
// new merge. Raised synchronously in setup, never in the async `onMounted`, so
// no close can land before it (#280).
void window.api.playerViewOpened();

// Report which local file the player holds so the main process defers the
// .part → final rename + merge until we let go (player lock, #63).
watch(
  activeFilePath,
  (newPath, oldPath) => {
    if (oldPath) void window.api.playerClosed(oldPath);
    if (newPath) void window.api.playerOpened(newPath);
  },
  { immediate: true }
);

// Episode navigation state
const activeEpisodeIndex = ref(props.episodeIndex);
const activeEpisodeLabel = ref(props.episodeLabel);
const activeTranslations = ref(props.translations);
const activeDownloadedTrIds = ref(props.downloadedTrIds);
const navigating = ref(false);
const canPrev = computed(() => activeEpisodeIndex.value > 0);
const canNext = computed(() => activeEpisodeIndex.value < props.allEpisodes.length - 1);
const autoAdvanceCountdown = ref(0);
let autoAdvanceTimer: ReturnType<typeof setInterval> | null = null;
// #528: the pause-arming path has fired on this episode. Its own latch, not the
// `ended` path's: cleared by an episode change and a seek away from the end.
let autoAdvancePauseArmed = false;
const DEFAULT_PLAYER_SHORTCUTS: Record<string, string> = {
  playerPrevEpisode: 'Shift+ArrowLeft',
  playerNextEpisode: 'Shift+ArrowRight',
  shaderModeA: 'CmdOrCtrl+1',
  shaderModeB: 'CmdOrCtrl+2',
  shaderModeC: 'CmdOrCtrl+3',
  shaderOff: 'CmdOrCtrl+Backquote'
};
const playerShortcuts = ref<Record<string, string>>({ ...DEFAULT_PLAYER_SHORTCUTS });

// Watch progress tracking
const currentEpisodeInt = computed(
  () => props.allEpisodes[activeEpisodeIndex.value]?.episodeInt || ''
);

// #371 — the episode the element is DECODING, which is not the same thing as
// the episode the UI has navigated to. `goToEpisode` advances
// `activeEpisodeIndex` before the new source resolves, so `currentEpisodeInt`
// flips while the old media is still playing; anything that persists watch
// progress in that window would key the old element's `currentTime` under the
// new episode. Only readers about the media currently decoding take this ref —
// see `use-playing-episode.ts` for the opener-vs-playing rule that decides
// every call site.
const { playingEpisodeInt, seedPlayingEpisode, onLoadStart, isPlayingEpisode } = usePlayingEpisode({
  getSelectedEpisodeInt: () => currentEpisodeInt.value
});

// Skip Detection — useSkipMarkers owns the dual-mode detection (local
// playback uses stored per-episode boundaries; streamed playback asks
// main to fingerprint + match the live stream), the skip-button grace
// timer, the per-session "already-skipped" guard, and the
// `skip-detector:signature-updated` IPC subscription.
const skipMarkers = useSkipMarkers({
  getAnimeId: () => props.animeId,
  getCurrentEpisodeInt: () => currentEpisodeInt.value,
  getCurrentTime: () => currentTime.value,
  // The landing check must read the element, not the display ref: `currentTime`
  // is written only from `timeupdate` and is frozen while the scrubber-drag
  // latch is set (#238).
  getPlayheadTime: () => media()?.currentTime ?? 0,
  isStreaming,
  activeStreamUrl,
  onSeek: (t) => seek(t),
  onSkipLandedShort: () => {
    // "Waiting for download…" already occupies this slot and says the same
    // thing; don't stack a second toast on top of it. Fast path only — the
    // template re-checks `waitingToastUp` reactively, because `waiting`
    // usually fires a beat *after* the clamped landing.
    if (!waitingToastUp.value) showSkipClampToast();
  }
});
const {
  showSkipDetections,
  streamSkipDetection,
  streamSkipStatus,
  skipButtonVisible,
  currentEpisodeSkip,
  activeSkipRange,
  loadSkipDetections,
  onSkipClick,
  resetSkipUiState
} = skipMarkers;
// Suppress "value referenced but never read" warning for unused destructured
// fields (kept for template/use-site consumers).
void showSkipDetections;
void streamSkipDetection;

// #222: one element inside the <transition>, text bound to a computed — the
// same shape as the resume/prefetch/syncplay toasts. Two sibling v-if/v-else
// divs would need distinct keys or the detecting→failed swap wouldn't animate.
// This is the only place the status enum is turned into user-facing words.
const streamSkipToast = computed(() => {
  if (streamSkipStatus.value === 'detecting') return 'Detecting OP/ED markers…';
  if (streamSkipStatus.value === 'failed') return 'OP/ED markers unavailable';
  return '';
});

// Reset the per-range "already skipped" guard when the episode changes so the
// button appears for the new episode's OP/ED. Detections themselves come from
// the same per-show payload, so they don't need a refetch on episode flip.
watch(currentEpisodeInt, (epInt) => {
  resetSkipUiState();
  clearSkipClampToast();
  if (prefetchInFlight.value && prefetchInFlight.value.episodeInt === epInt) {
    prefetchInFlight.value = null;
    stopPrefetchPolling();
  }
});
let cumulativePlayTime = 0;
let lastTimeUpdateAt = 0;
let lastSaveAt = 0;
let watchedReported = false;
// This open's playback crossed the watched threshold (#572). Unlike
// `watchedReported`, which `resumeFromSavedPosition` restores from the saved
// row, opening an already-watched episode leaves this false, so a real re-watch
// still completes.
let completedThisOpen = false;
// One-shot, consumed by the next `saveProgress`: only the completing save sends
// `watched: true`, so main stamps `sync.watched` at the completion and not at
// every later save of the open (main keeps the flag sticky).
let completionPending = false;
// #262: the MKV ffmpeg session for this open was spawned at the room's position
// rather than the saved one. Read by `resumeFromSavedPosition` instead of a live
// `roomOwnsPlayhead()`: if the session drops between the spawn and
// `loadedmetadata`, the predicate goes false while the MSE land still puts the
// playhead on the room's position, and "Resumed at …" would name a position we
// are not at — exactly what #240 suppressed the toast for.
let mkvSpawnFromRoom = false;
// #497: this open is an episode change committed in a `ready` session. Set by
// `goToEpisode`'s commit, cleared with the open; read through `roomOwnsOpen()`.
let openedIntoRoom = false;
let episodeOpenedAt = Date.now();
let pendingPrevEpisodeInt = '';
const resumeToast = ref('');
let resumeToastTimer: ReturnType<typeof setTimeout> | null = null;

// Growing .part (#238): a skip whose seek landed short of the band end. The
// button stays up, so the toast is the only feedback that the click did not
// take — keep the copy neutral, it must not claim the playhead moved.
const SKIP_CLAMP_TOAST_MS = 2500;
const skipClampToast = ref('');
let skipClampToastTimer: ReturnType<typeof setTimeout> | null = null;

function clearSkipClampToast(): void {
  skipClampToast.value = '';
  if (skipClampToastTimer) {
    clearTimeout(skipClampToastTimer);
    skipClampToastTimer = null;
  }
}

function showSkipClampToast(): void {
  skipClampToast.value = "Not downloaded yet — can't skip past the download";
  if (skipClampToastTimer) clearTimeout(skipClampToastTimer);
  skipClampToastTimer = setTimeout(() => {
    skipClampToast.value = '';
    skipClampToastTimer = null;
  }, SKIP_CLAMP_TOAST_MS);
}

// The slot changed hands. Hiding the short-landing notice in the template is
// not enough on its own: `showSkipClampToast` arms a `SKIP_CLAMP_TOAST_MS`
// timer, and a clamped landing parks the playhead `GROWING_SEEK_MARGIN_SEC`
// behind the frontier, so `waiting` typically fires well inside that window —
// the next `playing`/`canplay` would then fade a stale notice back in for the
// remainder. Retire it on the rise instead. The template gate still covers the
// case where the waiting toast is already up when the short landing fires, in
// which case this never runs.
watch(waitingToastUp, (up) => {
  if (up) clearSkipClampToast();
});

// The composable resets its own state on the stream-mode transition; the
// toast lives here, so it needs its own clear.
watch(isStreaming, () => clearSkipClampToast());

// Pre-fetch next episode (issue #78)
type PrefetchSetting = 'off' | 'open' | 'time-5min' | 'progress-50';
const prefetchSetting = ref<PrefetchSetting>('progress-50');
const prefetchFiredKeys = new Set<string>();
const prefetchInProgressKeys = new Set<string>();
const prefetchInFlight = ref<{
  animeId: number;
  episodeInt: string;
  translationId: number;
  progress: number;
  speed: number;
} | null>(null);
const prefetchToast = ref('');
let prefetchToastTimer: ReturnType<typeof setTimeout> | null = null;
let prefetchPollTimer: ReturnType<typeof setInterval> | null = null;
// Pause the in-flight pre-fetch during seek bursts so its disk writes don't
// fight ffmpeg's source reads on the same drive (regression observed when
// prefetch landed: seeks stuttered until the download completed).
let prefetchPausedForSeek = false;
let prefetchSeekResumeTimer: ReturnType<typeof setTimeout> | null = null;
const PREFETCH_SEEK_RESUME_DEBOUNCE_MS = 1500;

function showPrefetchToast(text: string, ms = 2500): void {
  prefetchToast.value = text;
  if (prefetchToastTimer) clearTimeout(prefetchToastTimer);
  prefetchToastTimer = setTimeout(() => {
    prefetchToast.value = '';
  }, ms);
}

// Episode-navigation failure notice (#419). Its own slot rather than
// `remuxError`, which paints `.remux-overlay` over the video: a prev/next that
// cannot resolve leaves the CURRENT episode playing, so covering it would be a
// worse outcome than the failure it reports. Same reason it is not
// `errorMessage`-style either — nothing here stops playback.
const navToast = ref('');
let navToastTimer: ReturnType<typeof setTimeout> | null = null;

function showNavToast(text: string, ms = 4000): void {
  navToast.value = text;
  if (navToastTimer) clearTimeout(navToastTimer);
  navToastTimer = setTimeout(() => {
    navToast.value = '';
  }, ms);
}

// One message for every way a step can fail to reach its target, because the
// user cannot act differently on any of them, and #354's finding applies
// verbatim: `playerGetStreamUrl` collapses "no stream for this translation" and
// "the API refused the request" to the same null, so the wording has to cover
// an expired token as well as a genuinely absent stream.
const NAV_FAILED_MESSAGE =
  'Could not open that episode. It may have no available translation, or your API token may have expired — check Settings → Connectors.';

function pausePrefetchForSeek(): void {
  const target = prefetchInFlight.value;
  if (!target) return;
  // Only pause when the seek will trigger a disk-heavy ffmpeg respawn —
  // i.e. MSE playback with the target outside the buffered range. In-buffer
  // seeks are pure SourceBuffer scrubs with no disk read, and non-MSE
  // playback (direct URL) doesn't read from the same disk we're writing to.
  if (msePlayer.isPlayheadBuffered()) return;
  if (prefetchSeekResumeTimer) {
    clearTimeout(prefetchSeekResumeTimer);
    prefetchSeekResumeTimer = null;
  }
  if (!prefetchPausedForSeek) {
    void window.api.downloadPause(`video-${target.translationId}`).catch(() => {
      /* ignore */
    });
    prefetchPausedForSeek = true;
  }
}

function scheduleResumePrefetchAfterSeek(): void {
  if (!prefetchPausedForSeek) return;
  if (prefetchSeekResumeTimer) clearTimeout(prefetchSeekResumeTimer);
  prefetchSeekResumeTimer = setTimeout(() => {
    prefetchSeekResumeTimer = null;
    if (!prefetchPausedForSeek) return;
    const target = prefetchInFlight.value;
    if (target) {
      void window.api.downloadResume(`video-${target.translationId}`).catch(() => {
        /* ignore */
      });
    }
    prefetchPausedForSeek = false;
  }, PREFETCH_SEEK_RESUME_DEBOUNCE_MS);
}

// Syncplay (Watch Together) — useSyncplayClient owns the connection state, all 6 IPC
// subscriptions, the 1s snapshot timer, the local-ready gate, the remote-state apply pipeline,
// the file-push helper, and the toast + pausedBy UI hooks. Lifecycle is managed inside the
// composable. The remote-episode-change handler still touches PlayerView's navigator
// (goToEpisode + activeEpisodeIndex), so the composable hands those events back via
// `onRemoteEpisodeChange`.
const syncplay = useSyncplayClient({
  getVideoEl: () => media(),
  getDuration: () => duration.value,
  getAnimeId: () => props.animeId,
  getMalId: () => props.malId || null,
  getFileTitle: () => props.animeName,
  getCurrentEpisodeInt: () => currentEpisodeInt.value,
  getActiveEpisodeLabel: () => activeEpisodeLabel.value,
  activeTranslationId,
  activeEpisodeIndex,
  formatTime: (s) => formatTime(s),
  onRemoteEpisodeChange: (ep) => handleRemoteEpisodeChange(ep)
});
const {
  syncplayStatus,
  syncplayRoomUsers,
  syncplayRoomInput,
  syncplayMenuOpen,
  syncplayToast,
  syncplayPausedBy,
  showSyncplayToast,
  pushSyncplayFile,
  toggleSyncplayConnection,
  onVideoSeeked,
  onVideoWaiting
} = syncplay;

// `seeked` is shared: syncplay uses it for echo suppression, and useSkipMarkers
// uses it as the landing oracle for a pending skip (#238). Order doesn't
// matter — neither reads the other's state.
function onVideoSeekedAll(): void {
  skipMarkers.onVideoSeeked();
  onVideoSeeked();
  onAutoAdvanceSeeked();
}

function handleRemoteEpisodeChange(ep: SyncplayRemoteEpisode): void {
  if (ep.animeId !== props.animeId) {
    showSyncplayToast(`${ep.fromUser} switched to a different anime — not loaded here`);
    return;
  }
  const idx = props.allEpisodes.findIndex((e) => e.episodeInt === ep.episodeInt);
  if (idx < 0) {
    showSyncplayToast(`${ep.fromUser} moved to episode ${ep.episodeInt} (not available)`);
    return;
  }
  if (idx === activeEpisodeIndex.value || syncplay.declineFollowShort(ep)) return;
  showSyncplayToast(`${ep.fromUser} moved to episode ${ep.episodeInt}`);
  const dir = idx > activeEpisodeIndex.value ? 'next' : 'prev';
  // goToEpisode moves one step; step toward target in a loop.
  //
  // A translation pick is a stop condition alongside `navigating` (#291). A
  // `selectTranslation` started mid-walk supersedes the in-flight step's
  // `prepareMkvForPlayback`; that step then unwinds and releases `navigating`
  // — it must, or the flag strands — and without this term the loop reads that
  // as permission to take another step, which supersedes the translation
  // switch in turn and drops the user's pick silently. An explicit pick
  // outranks the room's episode walk.
  //
  // The term reads the MONOTONIC `translationEpoch`, sampled once here, rather
  // than the transient `switchingTranslation` flag, which is only up while a
  // switch is in flight — and a switch can finish well inside a single step. A
  // pick that takes the stream fall-back is one `playerGetStreamUrl` round
  // trip and clears the flag in its own `nextTick`, which lands long before a
  // step parked on an MSE open resumes; the step then finishes (or unwinds and
  // releases `navigating`, which it still owns), the loop re-reads both flags
  // as false and steps again — the exact outcome this term exists to prevent.
  // A sampled epoch cannot be un-set.
  //
  // This also decides the ENTRY case on purpose, where the flag decided it by
  // accident: a switch already in flight when the room's episode change
  // arrives no longer suppresses the walk outright. `walkTranslation` is
  // sampled after that pick's bump, so the walk starts and stops at the first
  // pick made AFTER it began. A pick that predates the walk is not a response
  // to it, and suppressing the whole walk on one left the user toasted about a
  // room move the player then never followed.
  const walkTranslation = translationEpoch;
  // The fourth stop condition is the step's own outcome (#419), which is why
  // this is `walkEpisodeSteps` and not a bare `while` any more. The three terms
  // above are all state the walk observes from outside; none of them can see a
  // step that declined to move — the boundary no-op, an episode with no usable
  // translation, a failed on-demand fetch — because such a step leaves
  // `activeEpisodeIndex` where it was and releases `navigating` on the way out.
  // The loop then re-read both as permission and called again, with every term
  // unchanged: a tight retry of the same failing step, and because the step
  // could return without ever suspending on a real task (the boundary check is
  // the first statement), the `await` resolved in a microtask and the loop
  // starved timers, input and rAF for as long as the room stayed on that
  // episode. `walkEpisodeSteps` breaks on anything but `moved`; the toast is
  // `goToEpisode`'s, at the arm that knows which failure it was.
  //
  // `'follow'` is also what arms the pending-follow token (#487) at the step's
  // own commit, under its own `myNav` — set there rather than after `step()`
  // resolves, which would land after a failure arm's clear.
  //
  // The `!navigating.value` term only lets a second step through because a
  // step's `'moved'` resolves after its own release (#501): both source arms
  // await the `nextTick` that clears the flag. Every step after the first
  // passes `continuesWalk`, so the walk's first step owns the pending
  // mark-watched.
  //
  // The walk announces only where it ends up (#501). Each step's commit would
  // otherwise push the intermediate episode, a new key on the leader, whose own
  // walk then pulls it back toward that episode. `beginFollowWalk` holds every
  // file and snapshot push until `settleFollowWalk`, which pushes the reached
  // index once as a `'follow'` (or as a user's own commit it held). In
  // `finally`, so arrival, `unreachable`, a translation pick and a throw all
  // announce where this peer really is. A one-step follow takes the same path.
  // The outcome tells the settle whether a step failed, which on a walk that
  // never moved is what makes it announce its own episode marked short of the
  // pick (#502 review); a throw leaves it unset.
  let steps = 0;
  let outcome: EpisodeStepOutcome | 'arrived' | null = null;
  syncplay.beginFollowWalk(idx, ep.episodeInt);
  void walkEpisodeSteps(
    () =>
      activeEpisodeIndex.value !== idx && !navigating.value && translationEpoch === walkTranslation,
    () => goToEpisode(dir, 'follow', steps++ > 0)
  )
    .then((o) => (outcome = o))
    .finally(() => syncplay.settleFollowWalk(outcome === 'unreachable'));
}

// Disposers for the non-syncplay broadcast subs (syncplay owns its own).
let unsubPlayerStreamSubtitles: Unsubscribe | null = null;
let unsubPlayerStream: Unsubscribe | null = null;

// #280 teardown coordination. Both live on the component rather than inside
// `onMounted`, which is what extends the guarantee to `prepareMkvForPlayback`'s
// other two callers (`selectTranslation`, `goToEpisode`) for free.
//
// `unmounted` is set FIRST in `onBeforeUnmount` and consulted after every
// surviving `await` in `prepareMkvForPlayback` / `prepareHevcTranscode` and in
// `onMounted`'s tail. The rule is deliberately "after every await" rather than
// "above every `window.api.*` call": the continuation that resumes on a dead
// instance reaches ffmpeg spawns (`player:remux-mkv-stream-transcode`,
// `player:remux-mkv`), a *blanket* `player:cleanup-remux` that would kill a
// successor player's sessions, and `startMseSession` — which is not a
// `window.api` call at all but still leaks an object URL.
let unmounted = false;
// Held for the whole of `prepareMkvForPlayback`. Widens the unmount cleanup
// condition: main may have registered (and spawned) a session before the reply
// that lets us assign `streamSessionId`, in which case the old
// `remuxedPath || hadActiveStream` test read false and the ffmpeg was orphaned.
//
// A COUNTER, not a boolean latch. Nothing serialises the three call sites and
// the MSE open sits behind no blocking overlay (`remuxing` covers only the
// legacy full-remux path; `mkvBuffering` is a toast), so while `onMounted`'s
// open is parked in main's `probeMkvForMse` the user can pick another
// downloaded `.mkv` translation. A boolean's inner `finally` would clear the
// flag out from under the still-in-flight outer open, and if that inner call
// set neither `streamSessionId` nor `remuxedPath` (early `{ error }`, failed
// legacy remux, external-open or cancel arms) a close at that moment read all
// three terms of the unmount condition false and orphaned the outer ffmpeg —
// the exact case this term exists for.
let mkvPreparesInFlight = 0;
// #291 supersede. Component-scope — a top-level `let` in `<script setup>`, which
// is per-instance, exactly like `unmounted` and `mkvPreparesInFlight` above.
// NOT module-scope: two live `PlayerView` instances would share one counter and
// each would supersede the other's opens.
//
// `prepareMkvForPlayback` had no identity and no supersede semantics — it is
// re-entrant by accident, and the only thing that ever cleaned up a previous
// open was a caller-side `if (remuxedPath.value || streamSessionId.value)` that
// reads state a *parked* open has not written yet. While one open sits in main's
// `probeMkvForMse` (above `registerSession`, so there is nothing to sweep) the
// user can pick another translation; both handlers then register and spawn, the
// second reply wins `startMseSession`, and the loser's ffmpeg is orphaned in
// main until the next blanket cleanup.
let prepareEpoch = 0;
/**
 * The ladder's single bail predicate: this invocation must unwind because the
 * component is gone (#280) OR a newer `prepareMkvForPlayback` has superseded it
 * (#291). One predicate rather than two so there is one mental model, and so
 * the source scan in `player-lifecycle-scope.test.ts` covers both terms at
 * every checkpoint by construction.
 */
function shouldBail(myPrepare: number): boolean {
  return unmounted || myPrepare !== prepareEpoch;
}

// #291, the caller side of the unwind. `switchingTranslation` and `navigating`
// are each SET by exactly one flow (`selectTranslation` / `goToEpisode`) and
// cleared by whoever finishes it. A superseded run resumes on a live component,
// so its `!prep.ok` arm must not clear a flag a NEWER run of the same flow now
// owns — that drops the winner's `:loading` mid-open and, for `navigating`,
// re-opens the `if (navigating.value) return` re-entrancy guard while the
// winner is still running.
//
// But `prep === PLAYER_CLOSED_BAIL` is the wrong test for it: it says only THAT
// we were superseded, never BY WHOM. The two flows supersede each other freely
// — `selectTranslation` bumps `prepareEpoch` under a running `goToEpisode` and
// vice versa — and neither touches the other's flag. Skipping the clear on a
// cross-flow supersede therefore strands the flag for the life of the
// component: `navigating` stuck true disables prev/next — the two
// `EpisodeNavButton`s bind `:disabled="!canPrev || navigating"` and
// `:disabled="!canNext || navigating"` — and makes every later `goToEpisode` a
// no-op, and `switchingTranslation` stuck true holds `TranslationMenu`'s
// `:loading="switchingTranslation"` on, leaving its button on
// `pointer-events: none`. (Named by symbol, not by line: this pair has gone
// stale twice already, at two different line numbers, in a file whose numbers
// move by thirty across a single merge.)
//
// A per-flag token answers "by whom" exactly: skip only when the same flow took
// the flag over, and it will clear it itself.
//
// #302 makes that the rule for EVERY clear in each flow that can run while
// another run of the SAME flow is in flight — not just the `!prep.ok` arm. The
// scope line is that question and NOT "is there an await between here and my
// last resume point", which establishes only that no NEW run was admitted since
// the resume and says nothing about one that was already parked. Both flows can
// overlap without any of #291's machinery: `selectTranslation` has no
// re-entrancy guard at all (its early return only stops a re-pick of the
// already-active translation), and `goToEpisode`'s guard sits above
// `await saveProgress(true)`, so two runs entering inside that window both pass
// it. The loser landing first would otherwise clear the winner's flag mid-open.
//
// For the four `nextTick` callbacks the compare wraps the WHOLE CALLBACK BODY
// as an early return, never the flag write alone. There is only ever one
// `<video>` and it is never swapped, so a superseded callback steers THE
// ELEMENT THE WINNER IS NOW DRIVING: it seeks it to the loser's position, marks
// a programmatic seek the room never asked for, registers a playback operation
// against it, and on the navigation path attaches a second one-shot
// `loadedmetadata` restore while the winner's source is still loading. A guard
// that admits all of that and blocks only the bookkeeping declares the run
// superseded and then lets it drive anyway. Nothing strands: every statement in
// those callbacks is the loser's own continuation, and the winner runs its own.
//
// The compare is per-flow, and that is what keeps it safe rather than merely
// tidy. A cross-flow supersede leaves the OTHER counter untouched, so the
// loser's own compare is still true and it still releases its own flag.
let translationEpoch = 0;
let navigationEpoch = 0;

// The pending-follow token (#487): the index a room-driven Next step committed
// to, held until that step's source can show its first frame and
// `FOLLOW_GRACE_MS` more (#500), stamped with the `myNav` of the run that armed
// it. Set in exactly one place, `goToEpisode`'s commit — a token for a
// `'follow'` Next step, `null` for every other one, which is what makes any
// local navigation (auto-advance included) clear it. A remote Prev arms
// nothing: a local Next after it is not the press the room already answered.
// Cleared by the run that ARMED it (`pendingFollow?.nav === myNav`), not by
// whoever owns `navigationEpoch` now, when the grace timer its `loadeddata`
// started fires and on the three arms that return `'moved'` with no source
// behind them, and consumed by `onUserNext` — the one reader; see
// `shouldSwallowLocalNext`. Keyed to the owner because a later run can bump the
// epoch and then return before its own commit (the `unreachable` resolution
// arm): an epoch compare would disarm this source's clear and orphan the token
// on an episode that loaded long ago.
let pendingFollow: { index: number; nav: number } | null = null;
// The one grace timer (#500). The owner compare inside it is the guard; this
// handle exists so every commit, the three failure arms and the unmount can
// cancel it, and no timer outlives the token it was started for.
let followGraceTimer: ReturnType<typeof setTimeout> | null = null;

function cancelFollowGrace(): void {
  if (followGraceTimer) clearTimeout(followGraceTimer);
  followGraceTimer = null;
}

const WATCH_THRESHOLD_RATIO = 0.8;
const WATCH_THRESHOLD_SECONDS = 180;
const SAVE_INTERVAL_MS = 5000;
const NEXT_MARK_PREV_WATCHED_MS = 60_000;

function trackProgressDelta(now: number): void {
  if (lastTimeUpdateAt > 0 && playing.value && !seeking.value) {
    const delta = (now - lastTimeUpdateAt) / 1000;
    if (delta > 0 && delta < 2) cumulativePlayTime += delta;
  }
  lastTimeUpdateAt = now;
  if (prefetchSetting.value === 'time-5min' && cumulativePlayTime >= 300) {
    tryPrefetch();
  }
}

async function saveProgress(force = false): Promise<void> {
  // #371 — the PLAYING episode, not the selected one. This keys watch progress
  // for the media that is decoding, and `video.currentTime` below is that
  // element's clock; during the nav window the two disagree and the selected
  // index is the wrong answer.
  const epInt = playingEpisodeInt.value;
  if (!props.animeId || !epInt) return;
  const video = media();
  if (!video || !duration.value) return;
  // Don't persist trivial progress — avoids 0% ghost entries from brief opens
  if (!watchedReported && video.currentTime < 15) return;
  const now = Date.now();
  if (!force && now - lastSaveAt < SAVE_INTERVAL_MS) return;
  lastSaveAt = now;
  // When watched, clear the position so we don't try to resume near the end later
  const positionToSave = watchedReported ? 0 : video.currentTime;
  const completing = completionPending;
  completionPending = false;
  try {
    await window.api.watchProgressSave(
      props.animeId,
      epInt,
      positionToSave,
      duration.value,
      completing,
      activeTranslationId.value ?? undefined,
      'playback'
    );
    window.dispatchEvent(new CustomEvent('watch-progress-updated'));
  } catch (err) {
    // A lost completing save would lose the flip; the next save retries it.
    if (completing) completionPending = true;
    console.warn('[player] failed to save watch progress:', err);
  }
}

async function persistSelectedTranslation(translationId: number): Promise<void> {
  const epInt = currentEpisodeInt.value;
  if (!props.animeId || !epInt) return;
  const video = media();
  const vidDur = video?.duration && !Number.isNaN(video.duration) ? video.duration : 0;
  let pos = watchedReported ? 0 : (video?.currentTime ?? 0);
  let dur = duration.value || vidDur;
  // #371 — the KEY stays on the selected episode (the translation id being
  // recorded is about the episode being opened), but the POSITION must not.
  // `TranslationMenu` is not gated by `navigating` the way the two
  // `EpisodeNavButton`s are, and `goToEpisode` swaps `activeTranslations` to the
  // target episode's list in the same synchronous block as the index write — so
  // picking a translation *during* the nav window is a plausible user action,
  // not a contrived race. When it happens the element is still decoding the
  // previous episode, and its clock and duration belong to that episode, not to
  // `epInt`. Drop them and let the stored-row fetch below supply the truth;
  // that path already exists for the pre-loadedmetadata case and is the correct
  // behaviour here for the same reason.
  if (!isPlayingEpisode(epInt)) {
    pos = 0;
    dur = 0;
  }
  if (!dur) {
    // Pre-loadedmetadata switch: avoid clobbering existing resume position with 0/0
    try {
      const prev = await window.api.watchProgressGet(props.animeId, epInt);
      if (prev) {
        pos = prev.watched ? 0 : prev.position;
        dur = prev.duration;
      }
    } catch {
      /* ignore */
    }
  }
  try {
    await window.api.watchProgressSave(
      props.animeId,
      epInt,
      pos,
      dur,
      watchedReported,
      translationId,
      'choice'
    );
    window.dispatchEvent(new CustomEvent('watch-progress-updated'));
  } catch (err) {
    console.warn('[player] failed to persist translation choice:', err);
  }
}

async function markEpisodeWatched(episodeInt: string): Promise<void> {
  if (!props.animeId || !episodeInt) return;
  try {
    await window.api.watchProgressSave(props.animeId, episodeInt, 0, 0, true, undefined, 'mark');
    window.dispatchEvent(new CustomEvent('watch-progress-updated'));
  } catch (err) {
    console.warn('[player] failed to mark episode watched:', err);
  }

  if (!props.malId) return;
  const epNum = parseInt(episodeInt, 10);
  if (!Number.isFinite(epNum) || epNum <= 0) return;
  try {
    await window.api.trackerMarkEpisodeWatched(props.malId, epNum);
  } catch (err) {
    console.warn('[player] failed to update the tracker episode count:', err);
  }
}

async function maybeMarkWatched(): Promise<void> {
  if (completedThisOpen) return;
  const video = media();
  if (!video || !duration.value) return;
  const ratio = video.currentTime / duration.value;
  if (ratio < WATCH_THRESHOLD_RATIO) return;
  if (cumulativePlayTime < WATCH_THRESHOLD_SECONDS) return;

  // A re-watch of an episode that was already watched when it opened gets its
  // `sync.watched` stamp from the save below, but no tracker mark (#572).
  const rewatch = watchedReported;
  completedThisOpen = true;
  completionPending = true;
  watchedReported = true;
  await saveProgress(true);

  if (rewatch || !props.malId) return;
  // #371 — the PLAYING episode, matching `saveProgress(true)` above. Both halves
  // of this function share one completion; if they keyed differently
  // it would report episode N+1 watched to the trackers while writing episode N's
  // progress row. "Which episode did the user actually watch" has one answer,
  // and it is the one that was decoding while `cumulativePlayTime` accrued.
  const epNum = parseInt(playingEpisodeInt.value, 10);
  if (!Number.isFinite(epNum) || epNum <= 0) return;
  try {
    // Main fans it out and sends or queues each, so an offline or expired mark isn't lost (#565).
    await window.api.trackerMarkEpisodeWatched(props.malId, epNum);
  } catch (err) {
    console.warn('[player] failed to update the tracker episode count:', err);
  }
}

function resetEpisodeTracking(): void {
  cumulativePlayTime = 0;
  lastTimeUpdateAt = 0;
  lastSaveAt = 0;
  watchedReported = false;
  completedThisOpen = false;
  completionPending = false;
  autoAdvancePauseArmed = false;
  // Belongs to one open (#262). `prepareMkvForPlayback` re-decides it on every
  // MKV open and `mkvSessionSeededFromRoom()` pairs it with the live session id,
  // so this is belt rather than braces — but an episode switch is exactly the
  // boundary the flag must not cross.
  mkvSpawnFromRoom = false;
  openedIntoRoom = false;
  episodeOpenedAt = Date.now();
}

// Extracts the next episode's embedded subtitles while this one plays, so its
// open doesn't wait for them. Local files only, so it ignores the prefetch
// setting, which is about downloads. Only the translation `goToEpisode` would
// open: each one is a read of the whole file from the disk that is playing.
let subtitlesPrefetchedFor = '';
async function prefetchNextSubtitles(): Promise<void> {
  const nextIndex = activeEpisodeIndex.value + 1;
  const nextEp = canNext.value ? props.allEpisodes[nextIndex] : undefined;
  if (!nextEp || nextEp.downloadedTrIds.length === 0) return;
  const translationId = activeTranslationId.value;
  const key = `${nextEp.episodeInt}:${translationId}`;
  if (subtitlesPrefetchedFor === key) return;
  subtitlesPrefetchedFor = key;
  try {
    const next = await resolveEpisodeTranslation(
      {
        translations: fetchedTranslations.get(nextEp.id) || nextEp.translations,
        downloadedTrIds: nextEp.downloadedTrIds
      },
      {
        translationId,
        type: activeTranslations.value.find((t) => t.id === translationId)?.type || ''
      },
      () => fetchEpisodeWindowTranslations(nextIndex)
    );
    if (unmounted || next.outcome !== 'resolved' || !next.forceLocal) return;
    const local = await window.api.playerFindLocalFile(
      props.animeName,
      nextEp.episodeInt,
      next.translation.id,
      nextEp.episodeFull,
      props.animeId
    );
    if (unmounted || !local || local.subtitleContent) return;
    if (local.filePath.toLowerCase().endsWith('.mkv')) {
      await window.api.playerPrefetchSubtitles(local.filePath);
    }
  } catch (err) {
    console.warn('[player] subtitle prefetch failed:', err);
  }
}

async function tryPrefetch(): Promise<void> {
  if (prefetchSetting.value === 'off') return;
  if (!canNext.value) return;
  const nextEp = props.allEpisodes[activeEpisodeIndex.value + 1];
  if (!nextEp) return;
  const key = `${props.animeId}:${nextEp.episodeInt}`;
  if (prefetchFiredKeys.has(key)) return;
  // De-dupe concurrent attempts (timeupdate fires often) without permanently
  // blocking the key — a guard-induced bail must allow a future retry if the
  // underlying state changes (e.g. user unsubscribes mid-session).
  if (prefetchInProgressKeys.has(key)) return;
  prefetchInProgressKeys.add(key);
  console.log(`[prefetch] checking ${key}`);

  try {
    // Guard 1: subscribed shows — defer to the auto-downloader for episodes
    // that aired AFTER the subscription was created. Older episodes (including
    // the entire pre-subscription backlog and any episode the user later
    // deleted) are still pre-fetched.
    const sub = await window.api.autoDlGetSubscription(props.animeId);
    if (sub) {
      const nextNum = parseInt(nextEp.episodeInt, 10);
      const boundary = sub.initialEpisodesAired ?? sub.lastEnqueuedEpisodeInt;
      if (Number.isFinite(nextNum) && nextNum > boundary) {
        console.log(
          `[prefetch] skip: ep ${nextEp.episodeInt} aired after subscription (boundary=${boundary})`
        );
        return;
      }
    }

    // Guard 2: already on disk.
    const downloaded = await window.api.downloadedEpisodesGet(props.animeId);
    if (downloaded[nextEp.episodeInt] && downloaded[nextEp.episodeInt].length > 0) {
      console.log(`[prefetch] skip: ep ${nextEp.episodeInt} already on disk`);
      prefetchFiredKeys.add(key);
      return;
    }

    // Guard 3: already in the live download queue (any non-terminal state).
    const queue = await window.api.downloadGetQueue();
    const inQueue = queue.some(
      (g) =>
        g.animeId === props.animeId &&
        g.episodeInt === nextEp.episodeInt &&
        (!g.video || ['queued', 'downloading', 'paused', 'failed'].includes(g.video.status))
    );
    if (inQueue) {
      console.log(`[prefetch] skip: ep ${nextEp.episodeInt} already in queue`);
      prefetchFiredKeys.add(key);
      return;
    }

    // Resolve translation: match the current episode's (type, label) where
    // `label` carries the author tag (authorsSummary). Fallback: same type,
    // best quality.
    const currentTr = activeTranslations.value.find((t) => t.id === activeTranslationId.value);
    if (!currentTr) {
      console.log('[prefetch] skip: no active translation found in activeTranslations');
      return;
    }
    const candidates = nextEp.translations;
    let pick =
      candidates.find((t) => t.type === currentTr.type && t.label === currentTr.label) || null;
    if (!pick) {
      const sameType = candidates.filter((t) => t.type === currentTr.type);
      pick = [...sameType].sort((a, b) => b.height - a.height)[0] || null;
    }
    if (!pick) {
      console.log(
        `[prefetch] skip: no candidate translation on ep ${nextEp.episodeInt} matching type=${currentTr.type}`
      );
      prefetchFiredKeys.add(key);
      return;
    }
    console.log(
      `[prefetch] enqueueing ep ${nextEp.episodeInt} via translation ${pick.id} (${pick.type}/${pick.label})`
    );

    const targetHeight = selectedHeight.value || pick.height;
    await window.api.downloadEnqueue([
      {
        translationId: pick.id,
        height: targetHeight,
        animeName: props.animeName,
        episodeLabel: nextEp.episodeFull,
        episodeInt: nextEp.episodeInt,
        animeId: props.animeId,
        translationType: pick.type,
        author: pick.label
      }
    ]);

    prefetchFiredKeys.add(key);
    prefetchInFlight.value = {
      animeId: props.animeId,
      episodeInt: nextEp.episodeInt,
      translationId: pick.id,
      progress: 0,
      speed: 0
    };
    showPrefetchToast(`Pre-fetching episode ${nextEp.episodeInt}…`);
    startPrefetchPolling();
  } catch (err) {
    console.warn('[prefetch] failed:', err);
  } finally {
    prefetchInProgressKeys.delete(key);
  }
}

function stopPrefetchPolling(): void {
  if (prefetchPollTimer) {
    clearInterval(prefetchPollTimer);
    prefetchPollTimer = null;
  }
  // Reset the seek-pause flag so a future pre-fetch on the next episode starts
  // from a clean slate; no resume IPC needed because the entry is gone.
  if (prefetchSeekResumeTimer) {
    clearTimeout(prefetchSeekResumeTimer);
    prefetchSeekResumeTimer = null;
  }
  prefetchPausedForSeek = false;
}

function startPrefetchPolling(): void {
  stopPrefetchPolling();
  prefetchPollTimer = setInterval(async () => {
    const target = prefetchInFlight.value;
    if (!target) {
      stopPrefetchPolling();
      return;
    }
    try {
      const queue = await window.api.downloadGetQueue();
      const entry = queue.find((g) => g.translationId === target.translationId);
      if (!entry) {
        prefetchInFlight.value = null;
        stopPrefetchPolling();
        return;
      }
      if (entry.video?.status === 'completed' || entry.mergeStatus === 'completed') {
        prefetchInFlight.value = null;
        stopPrefetchPolling();
        return;
      }
      if (entry.video?.status === 'failed' || entry.video?.status === 'cancelled') {
        prefetchInFlight.value = null;
        stopPrefetchPolling();
        return;
      }
      const v = entry.video;
      const progress =
        v && v.totalBytes > 0 ? Math.round((v.bytesReceived / v.totalBytes) * 100) : 0;
      prefetchInFlight.value = {
        ...target,
        progress,
        speed: v?.speed || 0
      };
    } catch {
      // Ignore transient polling errors
    }
  }, 1000);
}

// #240: true when the syncplay room owns the playhead — a remote state is
// parked, or one has been applied since the last reset, in a live session.
// Both resume paths defer to it: `resumeFromSavedPosition` below (direct-file
// seek + toast) and the MSE composable's initial land, which is the *only*
// thing that moves the playhead on a stream session. Read through one predicate
// so the two can't drift apart and re-open the bounce (room → saved → room).
// `hasRemoteStateApplied()` and not `state === 'ready'` alone: main only emits
// `remote-state` for a non-null, non-self `setBy`, so a user alone in a room
// never receives one and must keep their saved position.
// The second term is #497's, scoped to one open: an in-room episode change
// clears `remoteStateApplied` with the index, and the room's position for the
// new episode reaches a follower ~300 ms after `loadedmetadata`, so without it
// all three resume paths went to the saved position for that gap.
function roomOwnsPlayhead(): boolean {
  return (
    (syncplayStatus.value.state === 'ready' && syncplay.hasRemoteStateApplied()) || roomOwnsOpen()
  );
}

// #497: the room owns this open's playhead because it is an episode change
// committed in the room, until its first `remote-state` lands. The peer gate is
// read live, not latched at the commit: a room that empties, or a reconnect
// that rejoins alone, before `loadedmetadata` gets no `remote-state` and keeps
// the saved position, as a solo room always has.
function roomOwnsOpen(): boolean {
  return syncplayStatus.value.state === 'ready' && openedIntoRoom && syncplayHasPeer();
}

// Anyone on the roster but us. The roster carries our own entry, so a solo
// room is a roster of one — the same test as main's `alone` in
// `src/main/syncplay.ts`'s `getRoomPosition()`.
function syncplayHasPeer(): boolean {
  const me = syncplayStatus.value.username;
  return syncplayRoomUsers.value.some((u) => u.username !== me);
}

// #262: this open's MSE session was spawned at the room's position, so its
// buffer starts one second ahead of it and the saved position is guaranteed to
// be outside it. Deliberately *not* the live `roomOwnsPlayhead()` reading — a
// session that drops between the spawn and `loadedmetadata` flips that
// predicate false while the playhead is still landing where the room was.
// Paired with the live session id so the flag can never outlive the session it
// describes and suppress a later direct-file resume.
function mkvSessionSeededFromRoom(): boolean {
  return mkvSpawnFromRoom && streamSessionId.value !== '';
}

async function resumeFromSavedPosition(): Promise<void> {
  const video = media();
  if (!video) return;
  // #371 — `currentEpisodeInt`, deliberately, and NOT `playingEpisodeInt`. This
  // is an opener: it restores the position for the episode being *opened*, and
  // it is the restore half of the transaction `prepareMkvForPlayback` spawns
  // ffmpeg for. One of its four call sites is a direct synchronous call in
  // `onMounted` under `readyState >= 1`, so it does not even run strictly after
  // a `loadstart`. Retargeting it at the playing ref would resume the new
  // episode from the outgoing one's record.
  const epInt = currentEpisodeInt.value;
  if (!props.animeId || !epInt) return;
  try {
    const saved = await window.api.watchProgressGet(props.animeId, epInt);
    if (!saved) return;
    watchedReported = !!saved.watched;
    if (saved.watched) return;
    // #240: the room outranks our saved position. This function is `async` and
    // awaits an IPC round-trip, so it always lands *after* the synchronous
    // syncplay apply in the same `loadedmetadata` dispatch — without this guard
    // it would silently overwrite the room's position on every episode open.
    // The "Resumed at …" toast goes with the resume it describes: leaving it up
    // over the room's position states the playhead is somewhere it is not, and
    // the remote-seek toast already explains the movement. `watchedReported` is
    // set above, from the saved record, either way.
    // Above the MSE early return on purpose, and only correct because the same
    // predicate cancels the composable's initial land: that branch performs no
    // seek of its own, so suppressing its toast is the whole of its share of the
    // rule and the land is where the room's position would otherwise be lost.
    // The second half is #262's: the room may no longer own the playhead by the
    // time this runs, but the ffmpeg session was already spawned at its
    // position, so the saved one is both unreachable (outside the buffer) and
    // false as a toast.
    if (roomOwnsPlayhead() || mkvSessionSeededFromRoom()) return;
    const d = video.duration || saved.duration;
    if (!d) return;
    // For MSE MKV streams the composable lands the playhead on the saved position
    // itself once the first fragment arrives (the buffer starts at the leading
    // keyframe with a matching timestampOffset, so the target plays in sync). Do
    // NOT also set video.currentTime here — a second seek would race the
    // composable's land and can force an unnecessary ffmpeg respawn (#198).
    if (streamSessionId.value && mseInitialSeek.value > 0) {
      resumeToast.value = `Resumed at ${formatTime(saved.position)}`;
      if (resumeToastTimer) clearTimeout(resumeToastTimer);
      resumeToastTimer = setTimeout(() => {
        resumeToast.value = '';
      }, 3000);
      return;
    }
    if (saved.position > 5 && saved.position / d < 0.95) {
      seekProgrammatically(video, saved.position);
      currentTime.value = saved.position;
      resumeToast.value = `Resumed at ${formatTime(saved.position)}`;
      if (resumeToastTimer) clearTimeout(resumeToastTimer);
      resumeToastTimer = setTimeout(() => {
        resumeToast.value = '';
      }, 3000);
    }
  } catch (err) {
    console.warn('[player] failed to load watch progress:', err);
  }
}

function maybeMarkPendingPrevWatched(): void {
  if (!pendingPrevEpisodeInt) return;
  if (Date.now() - episodeOpenedAt < NEXT_MARK_PREV_WATCHED_MS) return;
  const prev = pendingPrevEpisodeInt;
  pendingPrevEpisodeInt = '';
  markEpisodeWatched(prev);
}

const videoSrc = computed(() => {
  if (mpv.active.value) return '';
  if (activeFilePath.value) {
    // For MKV files, prefer the MSE stream URL; fall back to legacy full remux.
    if (isMkv.value) {
      if (mseSrcUrl.value) return mseSrcUrl.value;
      if (remuxedPath.value) return 'anime-video://' + encodeURIComponent(remuxedPath.value);
      return '';
    }
    return 'anime-video://' + encodeURIComponent(activeFilePath.value);
  }
  return activeStreamUrl.value;
});

// #280: the bail value every `unmounted` checkpoint below returns. `{ ok: false }`
// rather than `{ ok: true }` on purpose — the `!prep.ok` arms in
// `selectTranslation` / `goToEpisode` / `onMounted` return early, which on the
// way out also skips the `initSubtitles(video)` calls that would otherwise
// construct an orphan `SubtitlesOctopus` worker. The `remuxError.value` write
// those arms do lands on discarded component state; harmless, but it can show
// up in a log.
const PLAYER_CLOSED_BAIL = { ok: false, error: 'player closed' } as const;

// Holds the start of an `.mkv` until its embedded subtitles are there, before
// the MSE session starts, so the `<video>` never plays without them. Main keeps
// them cached, so only the first open of a file waits. In a room nobody is held
// up: the subtitles attach when they arrive.
//
// The caller re-checks `shouldBail` right after. A switch to a CDN stream takes
// over without bumping `prepareEpoch`, but it always moves `activeFilePath`, so
// this open then supersedes itself.
async function holdForSubtitles(
  opened: MseOpenResult,
  filePath: string,
  myPrepare: number
): Promise<void> {
  if (activeSubtitleContent.value) return;
  let content = opened.subtitleContent ?? null;
  if (!content && opened.hasSubtitlesPending) {
    content = await subs.awaitStreamSubtitles(opened.sessionId, { hold: !syncplaySessionLive() });
  }
  if (shouldBail(myPrepare)) return;
  if (activeFilePath.value !== filePath) prepareEpoch++;
  else if (content) activeSubtitleContent.value = content;
}
watch(activeFilePath, () => subs.skipSubtitleWait(), { flush: 'sync' });

/**
 * Surface a failed prepare in the player's error UI — unless the "failure" is
 * the ladder's own unwind.
 *
 * For the #280 unmount half the write was harmless (it landed on discarded
 * component state). The #291 supersede half makes it visible: a superseded open
 * unwinds on a **live** component, and the user did not hit an error, they
 * picked a different translation. Writing `player closed` into `remuxError`
 * there replaces the winner's video with an error banner.
 *
 * Identity against the singleton, not a string compare — a genuine open failure
 * that happened to carry the same message could not be mistaken for an unwind.
 */
// `reason` is main's `drive-disconnected` for a file whose drive is gone (#582).
type PrepareFailure = { ok: false; error: string; reason?: PlayerFailureReason };

function reportPrepareError(prep: PrepareFailure): void {
  if (prep === PLAYER_CLOSED_BAIL) return;
  // The drive was already gone when the session opened (#582).
  if (prep.reason === 'drive-disconnected') {
    driveDisconnect.onMseDisconnected();
    return;
  }
  remuxError.value = prep.error;
}

async function prepareMkvForPlayback(filePath: string): Promise<{ ok: true } | PrepareFailure> {
  // Take the supersede id FIRST, before any early return: entering at all is
  // what supersedes whatever open was in flight, and a bail that skipped the
  // bump would leave a parked predecessor believing it is still current.
  const myPrepare = ++prepareEpoch;
  // A predecessor waiting for its subtitles unwinds now, not at its timeout.
  subs.skipSubtitleWait();
  // Entry checkpoint. The two other callers (`selectTranslation`,
  // `goToEpisode`) reach here from their own resumed continuations, so the
  // component can already be gone before the first await below. The supersede
  // term cannot fire here (we just bumped), but the ladder uses one predicate
  // everywhere so no site can be written with only half the test.
  if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
  msePlayer.resetMseState();
  clearRemux();
  remuxError.value = '';
  // mpv plays the file as it is, and `openInEngine` has opened it already.
  if (mpv.active.value) return { ok: true };

  // The `finally` must wrap the WHOLE body, not just the spawn: there are ten
  // early returns below (two `emit('close')` pairs, the external-open failure,
  // and the `unmounted` bails) and every one of them has to release the count.
  mkvPreparesInFlight++;
  try {
    let initialSeek = 0;
    let resumeTarget = 0;
    mkvSpawnFromRoom = false;
    try {
      // #371 — `currentEpisodeInt`, deliberately, and NOT `playingEpisodeInt`.
      // This is the sharpest opener in the file: it runs *after* the index
      // write, so the racy-looking value is the correct one. It fetches the
      // saved position that feeds `resolveMkvSpawnTarget`, i.e. the offset the
      // ffmpeg session for the episode being opened starts at — reading the
      // playing ref here would spawn ffmpeg at the outgoing episode's offset.
      const epInt = currentEpisodeInt.value;
      // Both reads are issued together, not in sequence (#262): main projects the
      // room position at reply time, so a concurrent read is no staler, and this
      // sits on the open path in front of the ffmpeg spawn.
      const [saved, roomPosition] = await Promise.all([
        props.animeId && epInt ? window.api.watchProgressGet(props.animeId, epInt) : null,
        // Scoped to the file we are opening, not merely ordered after the push
        // that announced it: main answers null unless the room's position was
        // reported for this same canonical name, so a fresh mount for a different
        // episode cannot inherit the previous episode's position if the two
        // `onMounted` hooks ever reorder.
        //
        // Fail-soft on its own: a rejected room read must not cost us the saved
        // position, which is what a shared `catch` around both would do.
        window.api.syncplayGetRoomPosition(syncplay.buildCanonicalName()).catch(() => null)
      ]);
      // #497: an open the room owns spawns at the room's position even before
      // main has one for the new file (the null case is a follow's first
      // ~300 ms); the room's position for a new episode is 0. A real position
      // still goes through the helper's #275 end bound.
      const target = resolveMkvSpawnTarget(
        saved,
        roomOwnsOpen() ? (roomPosition ?? 0) : roomPosition
      );
      initialSeek = target.initialSeek;
      resumeTarget = target.resumeTarget;
      mkvSpawnFromRoom = target.fromRoom;
    } catch {
      /* ignore */
    }

    // Nothing has been spawned yet on this path, so there is nothing to reap.
    // The next statement issues AND awaits the open in one go: no checkpoint may
    // ever be placed between issuing an open and awaiting it, or the unwind
    // drops the in-flight promise on the floor and recreates the very orphan
    // #291 is about. The rule for every ordering (A registers before B, after B,
    // or never) collapses to one: always await the open you issued, and close
    // whatever id comes back.
    if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
    const streamResult = await window.api.playerRemuxMkvStream(filePath, initialSeek);
    // Everything reachable from here without another `await` runs on a dead
    // instance if the close landed inside that call: the transcode spawn, the
    // MSE session, and the blanket `playerCleanupRemux` below. Bailing leaks
    // nothing — the unmount's own cleanup (widened by `mkvPreparesInFlight`) has
    // either already killed the session main registered, or main's own
    // generation self-reap converted this reply into `{ error: 'cancelled' }`.
    //
    // A *superseded* bail is the other half (#291), and it does leak unless it
    // reaps: main has registered and spawned by the time this reply lands, and
    // nothing else in the app knows this id. So close it — targeted, by id,
    // never `playerCleanupRemux()`, which would SIGKILL the winner's session and
    // unlink the shared tmpDir. Fire-and-forget: nothing runs after the return,
    // so there is nothing to order against it, and an `await` here would become
    // the preceding suspension point for every checkpoint below.
    //
    // `'sessionId' in streamResult`, not `!('error' in streamResult)`: this
    // reply is a three-way union whose `{ requiresTranscode: true }` arm carries
    // no id — main short-circuits before spawning on it, so there is nothing to
    // close there or on the `{ error }` arm.
    if (shouldBail(myPrepare)) {
      if ('sessionId' in streamResult)
        void window.api.playerCloseStreamSession(streamResult.sessionId).catch(() => {});
      return PLAYER_CLOSED_BAIL;
    }
    // `cancelled` means main reaped this open because a cleanup overtook it
    // (#280). Unwind — never fall through to the legacy full-file remux below,
    // which is the one spawn nothing can kill once issued. Without this it is
    // indistinguishable from a genuine open failure, and the worst available
    // response to "a cleanup overtook your open" is to issue the
    // uninterruptible full-file remux. Reachable on a live component in the
    // #291 overlap: an earlier open parks in `probeMkvForMse` and some *other*
    // path bumps the generation before it resumes — the unguarded
    // `playerCleanupRemux()` on the unsupported-codecs branch below, or a later
    // `selectTranslation` / `goToEpisode` once a concurrent open has re-set
    // `streamSessionId` (their own kills sit behind `remuxedPath.value ||
    // streamSessionId.value`, which the parked open's own caller just cleared,
    // so the immediate next action does not bump). Awaiting the cleanup before
    // opening protects the *new* open, not the concurrent earlier one, whose
    // reply-time re-read then answers `cancelled` with the component still
    // mounted. On the unmount path the bail above returns first.
    if ('error' in streamResult && streamResult.error === 'cancelled') {
      return { ok: false, error: 'stream cancelled' };
    }
    // `hevcTranscodeOnPlay === 'always'` forces the transcode (clean re-encoded
    // timeline) even when the browser CAN decode HEVC natively — an escape hatch
    // for HEVC stream-copy seek/sync issues on some platforms (#198). Main
    // short-circuits before spawning anything, so there is no copy session to
    // clean up here.
    if ('requiresTranscode' in streamResult) {
      console.log('[player] forcing HEVC→H.264 transcode (hevcTranscodeOnPlay=always)');
      return await prepareHevcTranscode(filePath, initialSeek, resumeTarget, myPrepare);
    }
    if (!('error' in streamResult)) {
      const mseOk =
        typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(streamResult.mimeType);
      console.log(`[player] MSE negotiate mime="${streamResult.mimeType}" supported=${mseOk}`);
      if (mseOk) {
        // `startMseSession` allocates a `MediaSource` + object URL whose only
        // revoke is `resetMseState()`, which already ran at unmount. A
        // superseded prepare must not start it either — it would overwrite the
        // winner's `streamSessionId` with the id of a session it is about to
        // reap.
        await holdForSubtitles(streamResult, filePath, myPrepare);
        if (shouldBail(myPrepare)) {
          if ('sessionId' in streamResult)
            void window.api.playerCloseStreamSession(streamResult.sessionId).catch(() => {});
          return PLAYER_CLOSED_BAIL;
        }
        msePlayer.startMseSession({
          sessionId: streamResult.sessionId,
          generation: streamResult.generation,
          duration: streamResult.duration,
          mimeType: streamResult.mimeType,
          resumeTarget,
          timestampOffset: streamResult.contentStart,
          // Main's own out-of-file decision, transported (#275/#295) — the
          // composable reads it instead of re-deriving the comparison.
          refusedSeek: streamResult.refusedSeek
        });
        mkvBuffering.value = true;
        return { ok: true };
      }
      console.warn('[player] MSE does not support codecs:', streamResult.mimeType);
      // The failure mode most likely to be missed (#291): this blanket kill is
      // INSIDE the function, below several awaits, and it is not on the "unwind
      // path" as such. A superseded prepare falling into it reaps the *winner's*
      // session and unlinks the shared tmpDir. So the supersede bail sits
      // immediately above it, unwinding through the targeted close instead.
      if (shouldBail(myPrepare)) {
        if ('sessionId' in streamResult)
          void window.api.playerCloseStreamSession(streamResult.sessionId).catch(() => {});
        return PLAYER_CLOSED_BAIL;
      }
      await window.api.playerCleanupRemux();
      // Below the blanket kill there is no session of ours left to name — it
      // reaped every registered session, this one included — so the remaining
      // checkpoints in this function bail without a close.
      if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;

      if (/hvc1|hev1/i.test(streamResult.mimeType)) {
        const pref =
          ((await window.api.getSetting('hevcTranscodeOnPlay')) as
            | 'ask'
            | 'always'
            | 'never'
            | undefined) ?? 'ask';
        // Above the choice resolution, not merely above `askHevcChoice()`: this
        // one checkpoint covers the prompt, the external-player launch and the
        // `setSetting` write. It is also what stops the resolver deadlock — the
        // unmount's `hevcPromptResolver` unblock is conditional, so a close
        // during the two awaits above leaves it null and a prompt opened here
        // would never be settled by anyone.
        if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
        let choice: HevcPromptChoice;
        if (pref === 'always') choice = 'transcode';
        else if (pref === 'never') choice = 'external';
        else choice = await askHevcChoice();
        if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
        if (choice === 'external') {
          const res = await window.api.shellOpenExternalFile(filePath);
          if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
          if (res.ok) {
            emit('close');
            return { ok: true };
          }
          // Keep the player open so the error can surface in remuxError UI.
          // Not main's message: that one says to switch to the built-in
          // player, which is where the user already is (#788).
          return { ok: false, error: hevcExternalFailedText(res.kind) };
        }
        if (choice === 'cancel') {
          emit('close');
          return { ok: true };
        }
        if (choice === 'always-transcode') {
          try {
            await window.api.setSetting('hevcTranscodeOnPlay', 'always');
          } catch {
            /* ignore */
          }
        }
        if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
        return await prepareHevcTranscode(filePath, initialSeek, resumeTarget, myPrepare);
      }
    } else if (streamResult.reason === 'drive-disconnected') {
      // No legacy remux of a file whose drive is gone (#582).
      return { ok: false, error: streamResult.error, reason: streamResult.reason };
    } else {
      console.warn(
        '[player] MSE stream open failed, falling back to legacy remux:',
        streamResult.error
      );
    }

    // The most important checkpoint of the ladder. `player:remux-mkv` never
    // registers a session, so `playerCleanupRemux` cannot kill it — not at
    // unmount, not on the next open, not ever. It is a full-file `ffmpeg -c
    // copy` that runs to completion writing an `.mp4` a later sweep unlinks out
    // from under it. This check is the only thing in the codebase that can stop
    // it.
    if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
    const legacy = await runLegacyRemuxIpc(filePath);
    if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
    if (!legacy.ok) return legacy;
    if (!activeSubtitleContent.value && legacy.subtitleContent) {
      activeSubtitleContent.value = legacy.subtitleContent;
    }
    return { ok: true };
  } finally {
    mkvPreparesInFlight--;
  }
}

function askHevcChoice(): Promise<HevcPromptChoice> {
  return new Promise((resolve) => {
    // If a previous resolver is somehow still pending, settle it as cancel so
    // the old caller can unwind and doesn't deadlock.
    if (hevcPromptResolver) hevcPromptResolver('cancel');
    hevcPromptResolver = resolve;
    hevcPromptOpen.value = true;
  });
}

// The HEVC prompt's "Open in external player" didn't open the file (#788).
function hevcExternalFailedText(kind: SystemOpenFailureKind | undefined): string {
  const lead =
    kind === 'no-app'
      ? 'No app on this computer opens this file.'
      : "The external player didn't open this file.";
  return `${lead} Play the episode again and choose "Transcode this file", or set HEVC transcoding on play to Always in Settings → Player.`;
}

function resolveHevcPrompt(choice: HevcPromptChoice): void {
  hevcPromptOpen.value = false;
  const fn = hevcPromptResolver;
  hevcPromptResolver = null;
  if (fn) fn(choice);
}

async function prepareHevcTranscode(
  filePath: string,
  initialSeek: number,
  resumeTarget: number,
  // Threaded in from the caller rather than re-taken here (#291): the transcode
  // is a CONTINUATION of the same prepare, not a new one. Bumping the epoch here
  // would make this call supersede its own copy-path caller, and the id it is
  // compared against would then be a second authority disagreeing with the
  // first. Both call sites are `return await`, so passing it is mechanical.
  myPrepare: number
): Promise<{ ok: true } | { ok: false; error: string }> {
  // First statement of the function, above `setTranscoding(true)` — this one
  // site covers the transcode spawn from BOTH entries (the `requiresTranscode`
  // short-circuit and the `always-transcode` prompt choice) and from any future
  // third caller. A check at either call site instead would leave the other
  // open, and putting it below `setTranscoding(true)` would latch that flag on
  // a dead instance.
  if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
  msePlayer.setTranscoding(true);
  const r = await window.api.playerRemuxMkvStreamTranscode(filePath, initialSeek);
  // Guards the blanket `playerCleanupRemux` below as much as the MSE session:
  // on a dead instance that call kills every registered session — including a
  // successor `PlayerView`'s — and unlinks the whole temp dir.
  //
  // On the supersede half (#291) main has already registered and spawned the
  // transcode by now, so bailing without reaping orphans it. Close the id this
  // invocation opened, fire-and-forget, and touch nothing else — in particular
  // NOT `setTranscoding(false)`: by the time this runs the flag belongs to the
  // superseder, which set it in its own `prepareHevcTranscode` (or cleared it in
  // `resetMseState()`), and clearing it here would drop the *winner's* live
  // transcode overlay.
  if (shouldBail(myPrepare)) {
    if ('sessionId' in r) void window.api.playerCloseStreamSession(r.sessionId).catch(() => {});
    return PLAYER_CLOSED_BAIL;
  }
  if ('error' in r) {
    msePlayer.setTranscoding(false);
    // `cancelled` is main's self-reap, not a decode failure (#280). No
    // fall-through hazard on this path — unlike the copy path there is nothing
    // below to fall into — so this is only about not surfacing a bare
    // `cancelled` in `remuxError`.
    return { ok: false, error: r.error === 'cancelled' ? 'stream cancelled' : r.error };
  }
  const mseOk = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(r.mimeType);
  if (!mseOk) {
    // Above `setTranscoding(false)`, not merely above the blanket kill: both are
    // the winner's to own once this invocation is superseded. The kill would
    // reap the winner's session and unlink the shared tmpDir; the flag clear
    // would switch off its live transcode overlay.
    if (shouldBail(myPrepare)) {
      if ('sessionId' in r) void window.api.playerCloseStreamSession(r.sessionId).catch(() => {});
      return PLAYER_CLOSED_BAIL;
    }
    msePlayer.setTranscoding(false);
    await window.api.playerCleanupRemux();
    // Nothing of ours survives the blanket kill, so no close below it.
    if (shouldBail(myPrepare)) return PLAYER_CLOSED_BAIL;
    return { ok: false, error: `Browser rejected transcoded mime: ${r.mimeType}` };
  }
  await holdForSubtitles(r, filePath, myPrepare);
  if (shouldBail(myPrepare)) {
    if ('sessionId' in r) void window.api.playerCloseStreamSession(r.sessionId).catch(() => {});
    return PLAYER_CLOSED_BAIL;
  }
  msePlayer.startMseSession({
    sessionId: r.sessionId,
    generation: r.generation,
    duration: r.duration,
    mimeType: r.mimeType,
    resumeTarget,
    timestampOffset: r.contentStart,
    // Same as the copy path (#275/#295) — main's decision, not a re-derivation.
    refusedSeek: r.refusedSeek
  });
  mkvBuffering.value = true;
  return { ok: true };
}

async function cancelHevcTranscode(): Promise<void> {
  try {
    await window.api.playerCleanupRemux();
  } catch {
    /* ignore */
  }
  msePlayer.setTranscoding(false);
  emit('close');
}

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Playback controls
// The disconnect overlay's Retry (#582): the drive may be back at another path,
// so the episode is resolved again through `player:find-local-file`, then
// reopened at the position saved when the drive went away. An `.mkv` respawns
// through the same open as any other, so ffmpeg gets `spawnPathFor`'s form of
// the new path.
async function reopenAfterDisconnect(): Promise<boolean> {
  // The same key `selectTranslation` resolves the playing episode's file by.
  const epLabel = activeEpisodeLabel.value;
  const ep = props.allEpisodes[activeEpisodeIndex.value];
  const trId = activeTranslationId.value;
  if (!epLabel || trId === undefined || trId === null) return false;
  const localResult = await window.api.playerFindLocalFile(
    props.animeName,
    epLabel,
    trId,
    ep?.episodeFull || epLabel,
    props.animeId
  );
  if (unmounted || !localResult) return false;
  noteFileLibrary(localResult);
  activeStreamUrl.value = '';
  const wasMpv = mpv.active.value;
  if (activeFilePath.value === localResult.filePath) openInEngine(localResult.filePath);
  else activeFilePath.value = localResult.filePath;
  // Usually the same path, which no watcher sees, and always a new source: an
  // operation still waiting for the old one must not take its events. After mpv it
  // is a new player for the room as well, whichever engine goes on.
  if (wasMpv) syncplay.announceNewPlayer();
  else syncplay.bumpPlaybackSourceGeneration();
  activeSubtitleContent.value = localResult.subtitleContent || '';
  if (mpv.active.value) {
    remuxError.value = '';
    media()?.addEventListener('loadedmetadata', () => resumeFromSavedPosition(), { once: true });
  } else if (localResult.filePath.toLowerCase().endsWith('.mkv')) {
    // A failed open keeps the overlay up, with Retry's own message.
    const prep = await prepareMkvForPlayback(localResult.filePath);
    if (!prep.ok) return false;
  } else {
    await nextTick();
    const v = videoRef.value;
    if (!v || unmounted) return false;
    v.addEventListener('loadedmetadata', () => resumeFromSavedPosition(), { once: true });
    v.load();
  }
  if (unmounted) return false;
  const video = videoRef.value;
  destroySubtitles();
  if (video && activeSubtitleContent.value) initSubtitles(video);
  const active = media();
  if (active) playProgrammatically(active, 'restore');
  return true;
}

// A `<video>` error on a local file, MSE (`.mkv`) and `anime-video://` alike:
// the #582 overlay once the store reports an attached library unavailable, and
// otherwise the playback-error overlay (#788). On MSE the element stops
// acking, so main's stream error never arrives and this is the only signal.
function onVideoElementError(): void {
  syncplay.endEpisodeSwitchHold();
  if (activeFilePath.value) void playbackError.onElementError(media()?.error ?? null);
}

function togglePlay(): void {
  cancelAutoAdvance();
  const video = media();
  if (!video) return;
  if (video.paused) {
    video.play();
  } else {
    video.pause();
  }
}

// Every `.play()` this view makes *for* the user rather than *as* the user
// (#306). `togglePlay` above is the sixth `.play()` in this file and the only
// one that is the user's own action: it stays unregistered on purpose, because
// registering it would swallow the very press it is reporting.
//
// The kind is the contract, not a label. `restore` carries the playing intent
// captured before a source swap; `episode-start` establishes the new episode's
// intent once. Both consume their physical `play` echo without sending a second
// copy of the command — the room hears the resulting intent on the next
// heartbeat, through `intentOr()`.
//
// Registering these plays *without* kinds would be worse than leaving them
// unregistered: they would take the generic echo branch, which returns above the
// intent and room-mirror writes, and the nested ready-gate evaluation would then
// pause the element they just resumed. That is the stuck pause; see the registry
// block in `use-syncplay-client.ts`.
//
// `Promise.resolve` because `HTMLMediaElement.play()` returns a promise in
// Chromium but `undefined` in older/DOM-shim environments, and a rejection that
// escaped here would leave the operation registered until its TTL.
function playProgrammatically(
  v: PlayerMedia,
  kind: SyncplayPlaybackKind,
  origin?: SyncplayEpisodeSwitch
): void {
  // A `restore` replays a `wasPlaying` latched *before* an await — the remux
  // prepare in `selectTranslation`'s local-file arm, or the `playerGetStreamUrl`
  // round trip in its stream arm (622 ms in #343's capture) — so by the time it
  // runs the world may have moved. If the user pressed pause inside that window,
  // replaying the latch un-pauses them *and* announces it: `pushSyncplaySnapshot`
  // reads the clobbered intent as `paused: intentOr(v)` and the room resumes
  // (#347). Neither existing guard sees it — the epoch guard defends against a
  // newer *switch*, and the operation's intent-revision test compares the instant
  // the op was registered, which is already after the pause.
  //
  // So the latch is checked against the present rather than trusted: the ready
  // gate's own predicate, read live in this call stack. Refusing here means no
  // `v.play()` and no operation registered at all, which is why it is the
  // mechanism and the composable's intent backstop is only the second line.
  //
  // Not re-reading `v.paused` instead: after a src rebind the element is paused
  // regardless, so that reads false every time and no legitimate restore would
  // ever fire.
  //
  // Session term, deliberately `!== 'idle' && !== 'disconnected'` rather than
  // `=== 'ready'`. The markers the predicate reads are session-scoped and
  // `useSyncplayClient` clears them on `idle`/`disconnected` only — a *reconnect*
  // keeps every one of them, same room, same player, same user — so a
  // `ready`-only term would be off in exactly the window where a pause made
  // across a socket blip is still live, and a translation switch taken there
  // would undo it. Outside a session the veto must stay off entirely:
  // `syncplayLastRemotePlaying` initialises `false`, so an ungated veto would
  // refuse every restore in a player that never joined a room.
  //
  // Keyed on `restore` only. `episode-start` establishes the new episode's
  // intent rather than replaying a stale one, so the premise does not apply —
  // and folding it in on symmetry grounds would break the binge auto-resume the
  // way `use-syncplay-client.ts`'s `clearPendingUserPause()` note describes:
  // across an episode switch taken during a divergence the projection still says
  // `outOfFile` and the ready gate declines the resume.
  if (kind === 'restore' && syncplaySessionLive() && !syncplay.shouldElementPlay()) return;
  const op = syncplay.beginProgrammaticPlayback('play', kind, origin);
  void Promise.resolve(v.play()).catch(() => op.retract());
}

// The session term the veto above reads, and `selectQuality`'s #498 disarm with it.
function syncplaySessionLive(): boolean {
  const state = syncplay.syncplayStatus.value.state;
  return state !== 'idle' && state !== 'disconnected';
}

// The seek twin of the helper above (#306 Phase B), and the single place every
// `currentTime` this file writes on the user's behalf goes through — the
// saved-position resume, the three `savedTime` restores across a source swap,
// and the two episode-nav rewinds to 0.
//
// The user's own seek does not come here: `seek()` (scrubber, keys, skip OP/ED)
// calls `syncplay.seekAsUser`, which registers a strict `value` operation,
// writes, and announces the seek at intent rather than on its `seeked` (#488).
//
// There is no kind to choose, unlike a play: a seek operation writes no intent,
// it only decides that the resulting `seeked` is not the user's. Whether it is
// matched by value or consumes the next `seeked` outright is decided inside
// `beginProgrammaticSeek` from `readyState`, so nothing here — and nothing at a
// future eighth site — has to get that right.
//
// The write is registered first, because that is the only ordering in which the
// element's event cannot beat the operation into the registry. If the assignment
// throws, the operation is retracted (exactly this one, never a neighbour's) and
// the error is rethrown, so this helper changes what is *tracked* and not what
// the caller sees.
function seekProgrammatically(v: PlayerMedia, target: number): void {
  const op = syncplay.beginProgrammaticSeek(target);
  try {
    v.currentTime = target;
  } catch (err) {
    op.retract();
    throw err;
  }
}

// Which engine plays `activeFilePath`, decided in the same task as the source
// change, so that `media()` is the right one for whatever seeks or plays next.
function openInEngine(filePath: string): void {
  const wasMpv = mpv.active.value;
  if (!mpv.takes(filePath)) {
    if (!wasMpv) return;
    mpv.close();
    syncplay.bumpPlaybackSourceGeneration();
    const video = videoRef.value;
    if (!video) return;
    applyVolume(video);
    video.addEventListener(
      'loadedmetadata',
      () => {
        if (!mpv.active.value) void a4k.startPipeline();
      },
      { once: true }
    );
    return;
  }
  mpv.open(filePath);
  syncplay.bumpPlaybackSourceGeneration();
  applyVolume(mpv.media);
  if (wasMpv) return;
  // Without its source removed, the `<video>` would play on under mpv's picture.
  a4k.stopPipeline();
  videoRef.value?.removeAttribute('src');
  videoRef.value?.load();
}
function applyVolume(to: PlayerMedia): void {
  to.volume = volume.value;
  to.muted = muted.value;
}
watch(activeFilePath, openInEngine, { flush: 'sync' });
openInEngine(activeFilePath.value);

function seek(time: number): void {
  const video = media();
  if (!video) return;
  const target = resolveSeekTarget(growingFile.clampSeekTarget(time), {
    elementDuration: video.duration,
    refDuration: duration.value
  });
  if (target === null) return;
  syncplay.seekAsUser(target);
}

function seekRelative(delta: number): void {
  const video = media();
  if (!video) return;
  seek(video.currentTime + delta);
}

function setVolume(v: number): void {
  const video = media();
  if (!video) return;
  volume.value = Math.max(0, Math.min(1, v));
  video.volume = volume.value;
  if (volume.value > 0 && muted.value) {
    muted.value = false;
    video.muted = false;
  }
}

function toggleMute(): void {
  const video = media();
  if (!video) return;
  muted.value = !muted.value;
  video.muted = muted.value;
}

let persistVolumeTimer: ReturnType<typeof setTimeout> | null = null;
let suppressVolumePersist = true; // don't write the restored values back on mount
watch([volume, muted], ([v, m]) => {
  if (suppressVolumePersist) return;
  if (persistVolumeTimer) clearTimeout(persistVolumeTimer);
  persistVolumeTimer = setTimeout(() => {
    persistVolumeTimer = null;
    window.api.setSetting('playerVolume', v);
    window.api.setSetting('playerMuted', m);
  }, 400);
});

function toggleFullscreen(): void {
  if (!document.fullscreenElement) {
    containerRef.value?.requestFullscreen();
  } else {
    document.exitFullscreen();
  }
}

function onFullscreenChange(): void {
  isFullscreen.value = !!document.fullscreenElement;
  subs.redrawAfterFullscreen();
}

// Controls visibility
function showControlsBriefly(): void {
  showControls.value = true;
  if (controlsTimer) clearTimeout(controlsTimer);
  if (playing.value) {
    controlsTimer = setTimeout(() => {
      showControls.value = false;
      showPresetMenu.value = false;
      showQualityMenu.value = false;
      showTranslationMenu.value = false;
    }, 3000);
  }
}

function onMouseMove(): void {
  showControlsBriefly();
}

// True while the mount's source is still waiting on its first autostart: the
// initial load relies on the bare `autoplay` alone (`onMounted` never calls
// `play()`), so until the element's first `play` or `pause` event a paused
// element is not one the user paused. `selectQuality` reads it to keep its
// #498 disarm off an autostart the user is still waiting for. Cleared on that
// first event, on the disarm itself, and on session entry; never set again,
// because every later load either plays programmatically or follows a play/pause
// the user saw.
//
// Session entry (#510): a live session owns the element, and the apply site's
// #348 arm disarms it with a bare `pause()` that fires no event, so after a mount
// into a paused room neither handler would ever clear the latch, and a switch
// after leaving would skip the disarm and autostart solo. `immediate`, because
// the status lives in the Pinia store and outlives this view: a mount into a
// session that is already live sees no transition. Declared right here, since
// `immediate` runs during setup and the `let` above is in its TDZ until now.
// The term is `syncplaySessionLive()`, the one the disarm reads, so a connect
// that fails before `ready` clears it too though nothing disarmed — narrow, and
// the disarm already treats `connecting` as live. The watch only clears, so a
// flap through `reconnecting` cannot set it again.
let awaitingFirstAutostart = true;
watch(
  syncplaySessionLive,
  (live) => {
    if (live) awaitingFirstAutostart = false;
  },
  { immediate: true }
);

// Video event handlers
function onPlay(): void {
  awaitingFirstAutostart = false;
  playing.value = true;
  showControlsBriefly();
  lastTimeUpdateAt = Date.now();
  syncplay.onLocalPlay();
}

function onPause(): void {
  awaitingFirstAutostart = false;
  playing.value = false;
  showControls.value = true;
  if (controlsTimer) clearTimeout(controlsTimer);
  lastTimeUpdateAt = 0;
  saveProgress(true);
  syncplay.onLocalPause();
  maybeArmAutoAdvanceOnPause();
}

function onTimeUpdate(): void {
  const v = media();
  if (!seeking.value && v) {
    currentTime.value = v.currentTime;
  }
  syncplay.onVideoTimeUpdate();
  trackProgressDelta(Date.now());
  saveProgress();
  maybeMarkWatched();
  maybeMarkPendingPrevWatched();
  if (duration.value > 0 && currentTime.value / duration.value >= 0.5) {
    if (prefetchSetting.value === 'progress-50') tryPrefetch();
    void prefetchNextSubtitles();
  }
}

function onDurationChange(): void {
  const v = media();
  if (v) {
    duration.value = sanitizeDuration(v.duration);
  }
  pushSyncplayFile();
  if (prefetchSetting.value === 'open') {
    tryPrefetch();
  }
}

function onProgress(): void {
  const video = media();
  if (!video || video.buffered.length === 0) return;
  buffered.value = video.buffered.end(video.buffered.length - 1);
}

function onCanPlay(): void {
  if (mkvBuffering.value) mkvBuffering.value = false;
  growingFile.onPlaying();
  syncplay.onLocalCanPlay();
}

function onWaiting(): void {
  growingFile.onWaiting();
  onVideoWaiting();
  // A drive gone under `anime-video://` or mpv stalls rather than errors (#582).
  // An `.mkv` in Built-in has the #653 watchdog instead.
  if (activeFilePath.value && (!isMkv.value || mpv.active.value))
    void driveDisconnect.onVideoError();
}

function onSeekStart(): void {
  seeking.value = true;
}

function onSeekInput(event: Event): void {
  // Preview only: update the displayed time, do NOT touch video.currentTime
  // mid-drag. Each currentTime assignment fires `seeking` on the video
  // element, which churns the MSE pipeline (one ffmpeg respawn per debounce
  // window plus repeated SourceBuffer parser resets). On Linux/WSL that's
  // observed to produce repeated `readyState=1` stalls and audio dropout
  // (#127). Commit the seek once on @change (mouseup) in onSeekEnd instead.
  previewSeek((event.target as HTMLInputElement).value, currentTime);
}

function onSeekEnd(): void {
  seeking.value = false;
  // Growing .part (#63): don't let the release land beyond the download
  // frontier — snap the preview position back to the clamped target too.
  currentTime.value = growingFile.clampSeekTarget(currentTime.value);
  seek(currentTime.value);
}

function onSeekMouseMove(e: MouseEvent): void {
  const container = (e.currentTarget as HTMLElement).parentElement;
  if (!container || duration.value <= 0) return;
  const rect = container.getBoundingClientRect();
  const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
  const ratio = x / rect.width;
  const time = ratio * duration.value;
  // Append OP/ED label when hovering inside a detected band so the user gets
  // feedback even though the bands themselves are pointer-events: none.
  const ep = currentEpisodeSkip.value;
  let label = formatTime(time);
  if (ep) {
    if (ep.op && time >= ep.op.startSec && time < ep.op.endSec) {
      label = `${formatTime(time)} · OP`;
    } else if (ep.ed && time >= ep.ed.startSec && time < ep.ed.endSec) {
      label = `${formatTime(time)} · ED`;
    }
  }
  seekTooltipTime.value = label;
  seekTooltipLeft.value = x;
  seekTooltipVisible.value = true;
}

function onSeekMouseLeave(): void {
  seekTooltipVisible.value = false;
}

function onVolumeInput(event: Event): void {
  const target = event.target as HTMLInputElement;
  setVolume(parseFloat(target.value));
}

function handleClose(): void {
  if (document.fullscreenElement) {
    document.exitFullscreen();
  } else {
    emit('close');
  }
}

function onAuxMouseUp(e: MouseEvent): void {
  playerAuxMouseUp(e, { close: handleClose, togglePlay });
}

// Suppress middle-click autoscroll cursor; the actual toggle happens on mouseup.
function onAuxMouseDown(e: MouseEvent): void {
  if (e.button === 1) e.preventDefault();
}

// Keyboard shortcuts
// Keyboard handling — usePlayerKeyboard owns the document-level keydown
// listener + binding matching; we map dispatched actions back to the
// component-local helpers below.
function onPlayerAction(action: PlayerAction): void {
  switch (action) {
    case 'prev-episode':
      if (canPrev.value) goToEpisode('prev', 'local');
      break;
    case 'next-episode':
      onUserNext();
      break;
    case 'shader-mode-a':
      selectPreset('mode-a');
      showControlsBriefly();
      break;
    case 'shader-mode-b':
      selectPreset('mode-b');
      showControlsBriefly();
      break;
    case 'shader-mode-c':
      selectPreset('mode-c');
      showControlsBriefly();
      break;
    case 'shader-off':
      selectPreset('off');
      showControlsBriefly();
      break;
    case 'play-toggle':
      togglePlay();
      break;
    case 'seek-back':
      seekRelative(-5);
      showControlsBriefly();
      break;
    case 'seek-forward':
      seekRelative(5);
      showControlsBriefly();
      break;
    case 'volume-up':
      setVolume(volume.value + 0.05);
      showControlsBriefly();
      break;
    case 'volume-down':
      setVolume(volume.value - 0.05);
      showControlsBriefly();
      break;
    case 'fullscreen':
      toggleFullscreen();
      break;
    case 'mute-toggle':
      toggleMute();
      showControlsBriefly();
      break;
    case 'close':
      handleClose();
      break;
  }
}
usePlayerKeyboard({
  shortcuts: playerShortcuts,
  shadersAvailable: canUseShaders,
  onAction: onPlayerAction
});

// Anime4K WebGPU pipeline is owned by `a4k` (useAnime4K composable) above.
// Persist the preset change + drive the pipeline lifecycle from here, since
// only the component knows about IPC + the loadedmetadata-gated start.
watch(anime4kPreset, async (newPreset) => {
  await window.api.setSetting('anime4kPreset', newPreset);
  if (newPreset === 'off') {
    a4k.stopPipeline();
  } else if (mpv.active.value) {
    // Built-in's pipeline. mpv has the preset from the watch on `shaderChoice`.
    return;
  } else if (webgpuAvailable.value && videoRef.value?.videoWidth) {
    await a4k.startPipeline();
  }
});

// Picking one again is asking for another try.
function askForShaders(change: () => void): void {
  const mpvRetry = !!mpvShadersOff.value && mpv.active.value;
  const builtInRetry = builtInShadersOff.value && !mpv.active.value;
  mpvShadersOff.value = null;
  builtInShadersOff.value = false;
  const before = anime4kPreset.value;
  change();
  showPresetMenu.value = false;
  if (anime4kPreset.value === 'off') return;
  if (mpvRetry) mpv.media.setShaders(shaderChoice.value, true);
  // A change of preset starts it by itself.
  else if (builtInRetry && anime4kPreset.value === before) void a4k.startPipeline();
}

function selectPreset(preset: ShaderPreset): void {
  askForShaders(() => (anime4kPreset.value = preset));
}

function selectShaderQuality(quality: ShaderQuality): void {
  askForShaders(() => (anime4kQuality.value = quality));
  void window.api.setSetting('anime4kQuality', quality);
}

function selectQuality(stream: { height: number; url: string }): void {
  if (stream.height === selectedHeight.value) {
    showQualityMenu.value = false;
    return;
  }
  const video = media();
  const savedTime = video ? video.currentTime : 0;
  const wasPlaying = video ? !video.paused : false;

  activeStreamUrl.value = stream.url;
  selectedHeight.value = stream.height;
  showQualityMenu.value = false;
  // The one source swap no watcher in `useSyncplayClient` can see: neither the
  // episode index nor the translation id changes, but the element is rebound and
  // reloads (#306). Any playback operation outstanding against the old source is
  // retired here, before the restore below registers its own.
  syncplay.bumpPlaybackSourceGeneration();

  nextTick(() => {
    const v = media();
    if (!v) return;
    seekProgrammatically(v, savedTime);
    // The rebind above re-armed `autoplay`, and no watcher sees this swap, so a
    // paused player is disarmed here or a fast reload autostarts it and
    // `onLocalPlay` announces a play nobody pressed (#498). A bare pause on an
    // already-paused element that registers nothing, under the #348 contract
    // written above use-syncplay-client.ts:1763 ("if (effectivePaused && v.paused && v.readyState < HAVE_FUTURE_DATA) v.pause()").
    // Except while the mount's first autostart is still pending outside a
    // session: that element is paused because it has not started yet, not
    // because anyone paused it, and the re-armed `autoplay` is what starts it.
    // In a session `shouldElementPlay()` decides, so the disarm stands there.
    const autostartPending = awaitingFirstAutostart && !syncplaySessionLive();
    if (!wasPlaying && v.paused && !autostartPending) {
      awaitingFirstAutostart = false;
      v.pause();
    }
    if (wasPlaying) playProgrammatically(v, 'restore');
  });
}

// Translation selector
const TRANSLATION_TYPE_LABELS: Record<string, string> = {
  subRu: 'RU SUB',
  subEn: 'EN SUB',
  voiceRu: 'RU DUB',
  voiceEn: 'EN DUB',
  raw: 'RAW'
};

function translationTypeLabel(type: string): string {
  return TRANSLATION_TYPE_LABELS[type] || type;
}

const currentTranslation = computed(() =>
  activeTranslations.value.find((t) => t.id === activeTranslationId.value)
);

const currentTranslationLabel = computed(() => {
  const tr = currentTranslation.value;
  if (!tr) return 'Translation';
  return `${tr.label}`;
});

// Two-line title-bar subtitle (mock parity, #167): "Episode N of M · 1080p · <translation>".
const playerSubtitle = computed(() => {
  const total = props.allEpisodes.length;
  const epn = currentEpisodeInt.value || activeEpisodeLabel.value;
  const parts: string[] = [total > 1 ? `Episode ${epn} of ${total}` : `Episode ${epn}`];
  if (selectedHeight.value) parts.push(`${selectedHeight.value}p`);
  const tr = currentTranslationLabel.value;
  if (tr && tr !== 'Translation') parts.push(tr);
  return parts.join(' · ');
});

const translationTypeGroups = computed(() => {
  const groups: Record<string, { id: number; label: string; type: string; height: number }[]> = {};
  for (const tr of activeTranslations.value) {
    const key = tr.type;
    if (!groups[key]) groups[key] = [];
    groups[key].push(tr);
  }
  return Object.entries(groups).map(([type, items]) => ({
    type,
    label: translationTypeLabel(type),
    items
  }));
});

const selectedGroupItems = computed(() => {
  const group = translationTypeGroups.value.find((g) => g.type === selectedTypeGroup.value);
  return group ? group.items : [];
});

function toggleTranslationMenu(): void {
  showTranslationMenu.value = !showTranslationMenu.value;
  if (showTranslationMenu.value) {
    const groups = translationTypeGroups.value;
    const current = currentTranslation.value;
    if (groups.length === 1) {
      translationMenuLevel.value = 'items';
      selectedTypeGroup.value = groups[0].type;
    } else if (current && groups.some((g) => g.type === current.type)) {
      translationMenuLevel.value = 'items';
      selectedTypeGroup.value = current.type;
    } else {
      translationMenuLevel.value = 'types';
      selectedTypeGroup.value = '';
    }
  }
}

function openTypeGroup(type: string): void {
  selectedTypeGroup.value = type;
  translationMenuLevel.value = 'items';
}

function backToTypes(): void {
  translationMenuLevel.value = 'types';
  selectedTypeGroup.value = '';
}

async function selectTranslation(tr: {
  id: number;
  label: string;
  type: string;
  height: number;
}): Promise<void> {
  if (tr.id === activeTranslationId.value) {
    showTranslationMenu.value = false;
    return;
  }

  const video = videoRef.value;
  const active = media();
  const savedTime = active ? active.currentTime : 0;
  const wasPlaying = active ? !active.paused : false;

  switchingTranslation.value = true;
  const mySwitch = ++translationEpoch;
  showTranslationMenu.value = false;

  try {
    // Check if this translation has a local file
    if (activeDownloadedTrIds.value.includes(tr.id)) {
      const currentEp = props.allEpisodes[activeEpisodeIndex.value];
      const friendlyLabel = currentEp?.episodeFull || activeEpisodeLabel.value;
      const localResult = await window.api.playerFindLocalFile(
        props.animeName,
        activeEpisodeLabel.value,
        tr.id,
        friendlyLabel,
        props.animeId
      );
      // The ladder does not stop at `prepareMkvForPlayback`'s boundary (#280).
      // `playerCleanupRemux()` below is a BLANKET kill of every registered
      // session plus an `unlinkSync` sweep of the shared tmpDir, and its guard
      // condition survives unmount: `resetMseState()` clears `streamSessionId`,
      // but nothing clears `remuxedPath` — `onBeforeUnmount` never calls
      // `clearRemux()`. So on the legacy-remux population this continuation
      // would resume on a dead instance and kill a *successor* `PlayerView`'s
      // session. Bail on the whole continuation, not just the kill.
      if (unmounted) return;
      // The ownership half (#317), a SEPARATE statement rather than a term
      // folded into the bail above — the two conditions have different failure
      // modes and combining them makes them indistinguishable. #302 put this
      // compare on the `nextTick` below, which stops a superseded pick steering
      // the element but not installing its own state on the way there: the two
      // writes below would persist the LOSING translation as the user's choice.
      if (translationEpoch !== mySwitch) return;
      if (localResult) {
        noteFileLibrary(localResult);
        activeTranslationId.value = tr.id;
        persistSelectedTranslation(tr.id);

        // Clean up previous remux / stream session if any
        if (remuxedPath.value || streamSessionId.value) {
          await window.api.playerCleanupRemux();
          clearRemux();
          msePlayer.resetMseState();
        }
        // BELOW the clears, never above them (#317). `clearRemux()` /
        // `resetMseState()` are this run's own bookkeeping for a kill it has
        // already issued — main SIGKILLed every registered session and swept
        // the shared tmpDir — so a bail placed above them would leave
        // `remuxedPath` pointing at an unlinked file on a LIVE component, and
        // `remuxedPath.value || streamSessionId.value` would then read true for
        // the next run. Below them, and above the first write the winner owns:
        // that ordering is the whole rule, not a "checkpoint after every await".
        if (translationEpoch !== mySwitch) return;

        // Switch to local file
        activeFilePath.value = localResult.filePath;
        activeStreamUrl.value = '';
        activeSubtitleContent.value = localResult.subtitleContent || '';

        if (localResult.filePath.toLowerCase().endsWith('.mkv')) {
          // #497: a translation switch is not an episode change, so the
          // episode open's flag must not pick this spawn's target.
          // `resetEpisodeTracking()` is only reached from `goToEpisode`.
          openedIntoRoom = false;
          const prep = await prepareMkvForPlayback(localResult.filePath);
          // The callee's `shouldBail(myPrepare)` ladder says nothing about the
          // CALLER's continuation (#317), and the gap is not theoretical: only
          // `prepareMkvForPlayback` bumps `prepareEpoch`, so a superseder that
          // took the stream branch never bumps at all — the loser's prepare
          // runs to completion uncancelled and falls straight through to here.
          // It has to sit ABOVE `if (!prep.ok)`, not below it: that arm's
          // `reportPrepareError` writes `remuxError`, which the WINNER owns and
          // which paints `.remux-overlay` over the winner's playing video — and
          // `remuxError` is cleared in exactly one place, at the top of
          // `prepareMkvForPlayback`, so a winner that took the stream branch
          // never clears it for the life of the component. Past that arm the
          // same argument covers `destroySubtitles()` below, which would tear
          // down the WINNER's live `SubtitlesOctopus` with no recovery path
          // either: the winner has already run its own `initSubtitles` and
          // nothing re-runs it.
          if (translationEpoch !== mySwitch) return;
          if (!prep.ok) {
            reportPrepareError(prep);
            // Ownership, not `prep !== PLAYER_CLOSED_BAIL` (#291): release the
            // flag unless a later `selectTranslation` owns it, in which case it
            // clears it in its own `nextTick`. That "unless" is no longer
            // reachable: with the compare above this arm and no await between,
            // `translationEpoch === mySwitch` is provably true — a later
            // `selectTranslation` means the compare above this arm already
            // returned. It stays because #302's classifier scans every flag
            // clear for the compare and goes red without one, not because
            // anything can still reach the clear with the epoch moved. Same at
            // the matching prepare arm in `goToEpisode`.
            if (translationEpoch === mySwitch) switchingTranslation.value = false;
            return;
          }
        }

        // Update subtitles
        destroySubtitles();
        // `video` is the const captured at the top of this function — still
        // non-null after unmount even though `videoRef.value` is not — and
        // `SubtitlesOctopus` is a Web Worker + canvas whose only disposer,
        // `destroySubtitles()`, already ran at unmount (#280).
        if (activeSubtitleContent.value && video && !unmounted) {
          initSubtitles(video);
        }

        nextTick(() => {
          // #302, kept as defence in depth under #317's write-side compares
          // rather than made redundant by them: this callback runs a frame
          // LATER than every compare above it, so a pick that supersedes in
          // between is caught only here. The two layers answer different
          // questions — "may I install state?" above, "may I steer the one
          // `<video>` element?" here — and the same pairing holds at the other
          // three `nextTick` callbacks in these two functions.
          if (translationEpoch !== mySwitch) return;
          const v = media();
          if (v) {
            seekProgrammatically(v, savedTime);
            if (wasPlaying) playProgrammatically(v, 'restore');
          }
          switchingTranslation.value = false;
        });
        return;
      }
    }

    // Fall back to streaming
    const result = await window.api.playerGetStreamUrl(tr.id, tr.height);
    // Same blanket-kill guard as the local-file branch (#280); the window is
    // wider here because `playerGetStreamUrl` is a network round trip.
    if (unmounted) return;
    // The ownership half (#317). It sits above `if (!result)`, so a superseded
    // run no longer reports its own stream-resolution failure — which loses
    // nothing: a run only skips that arm by FAILING this compare, and the
    // winner passes it by definition and reaches its own. The failure being
    // swallowed is the loser's, about a source nobody is going to play.
    // Consequence for the arm below: with this compare above it and no await
    // between, its `translationEpoch === mySwitch` is provably true and is no
    // longer live protection. It stays because #302's classifier scans every
    // flag clear for the compare and goes red without one, not because
    // anything can still reach the clear with the epoch moved. Same at the
    // matching `!result` arm in `goToEpisode`.
    if (translationEpoch !== mySwitch) return;
    if (!result) {
      if (translationEpoch === mySwitch) switchingTranslation.value = false;
      return;
    }

    activeTranslationId.value = tr.id;
    persistSelectedTranslation(tr.id);

    // Clean up previous remux / MSE stream if switching from local to stream
    if (remuxedPath.value || streamSessionId.value) {
      await window.api.playerCleanupRemux();
      clearRemux();
      msePlayer.resetMseState();
    }
    // Below the clears, above the writes (#317) — same ordering argument as the
    // local-file branch above. Without it a superseded pick still points the
    // element at its own stream and the quality dropdown at that stream's
    // height, then declines to play either at the `nextTick`, leaving the
    // player parked on the loser's source; and `destroySubtitles()` below tears
    // down the winner's subtitle worker on the way past.
    if (translationEpoch !== mySwitch) return;

    activeFilePath.value = '';
    activeStreamUrl.value = result.streamUrl;
    activeSubtitleContent.value = result.subtitleContent || '';

    // Update available quality streams
    if (result.availableStreams.length > 0) {
      const current = result.availableStreams.find((s) => s.url === result.streamUrl);
      selectedHeight.value = current ? current.height : result.availableStreams[0].height;
    }

    // Update subtitles
    destroySubtitles();
    // Same orphan-worker guard as the local-file branch above (#280). The
    // window here is wider: `playerGetStreamUrl` is a network round trip.
    if (result.subtitleContent && video && !unmounted) {
      initSubtitles(video);
    }

    nextTick(() => {
      if (translationEpoch !== mySwitch) return;
      const v = media();
      if (v) {
        seekProgrammatically(v, savedTime);
        if (wasPlaying) playProgrammatically(v, 'restore');
      }
      switchingTranslation.value = false;
    });
  } catch {
    if (translationEpoch === mySwitch) switchingTranslation.value = false;
  }
}

// On-demand translation lists for episodes the payload was handed none for
// (#419). Both producers build `allEpisodes` from a detail map that only ever
// holds ONE PAGE_SIZE page — `use-episode-downloads` the page the detail view is
// showing, `use-open-episode` the page around the join target — while
// `downloadedTrIds` is anime-wide. So every off-page entry arrives with
// `translations: []`, and before this the resolution chain below simply found
// nothing in it and bailed: prev/next dead-ended at the page edge on any anime
// longer than 30 episodes, with no message. Keyed by episode id, which is what
// `getEpisodesBatch` takes and what `episodeInt` is not.
const fetchedTranslations = new Map<number, PlayerTranslationEntry[]>();

// Fetch the whole PAGE_SIZE page the target sits in, not just the target. One
// round trip then covers every further step until the walk leaves the page,
// which matters most for the room-driven walk in `handleRemoteEpisodeChange`:
// per-episode fetches would make a jump across a page boundary a burst of
// single-id requests. The page granularity is deliberately the detail view's,
// so a step lands on exactly the set a visit to that page would have cached.
async function fetchEpisodeWindowTranslations(
  targetIndex: number
): Promise<PlayerTranslationEntry[]> {
  const pageStart = Math.floor(targetIndex / PAGE_SIZE) * PAGE_SIZE;
  const page = props.allEpisodes.slice(pageStart, pageStart + PAGE_SIZE);
  const wanted = page.filter((ep) => !fetchedTranslations.has(ep.id)).map((ep) => ep.id);
  if (wanted.length > 0) {
    // Cache first, network for the gaps — the same two-step
    // `use-open-episode` does. `getEpisodesBatchCached` only returns what a
    // prior detail-view visit stored, so on a cold cache it returns nothing
    // and the network call does all the work; on a warm one it saves the
    // round trip entirely.
    const store = (details: EpisodeDetail[]): void => {
      for (const d of details) fetchedTranslations.set(d.id, toPlayerTranslations(d));
    };
    const cached = await window.api.getEpisodesBatchCached(wanted, props.animeId);
    store(cached.data);
    if (unmounted) return [];
    const missing = wanted.filter((id) => !fetchedTranslations.has(id));
    if (missing.length > 0) {
      // Let this reject: the caller maps a failed fetch to `unreachable`, which
      // is the whole point of the issue's "network or API error must take the
      // same path" rule. Swallowing it here would resurrect the silent
      // dead end for the one case the user is most likely to hit.
      const fetched = await window.api.getEpisodesBatch(missing, props.animeId);
      store(fetched.data);
    }
  }
  return fetchedTranslations.get(props.allEpisodes[targetIndex].id) || [];
}

// `origin` says who started the move (#486): `'follow'` only from
// `handleRemoteEpisodeChange`'s walk, `'auto-advance'` only from the end-of-episode
// countdown (#512), `'local'` from every other user-driven caller. It rides the
// file push this step's index commit triggers and the step's `episode-start`,
// and main forces the room to 0 for the two that are not `'follow'`, playing
// for `'auto-advance'`. A `'follow'` Next step also arms the pending-follow
// token (#487) at the commit.
//
// `continuesWalk` is true for the second and later steps of one room walk
// (#501). Such a step keeps the `pendingPrevEpisodeInt` the walk's first step
// set: a room jump N → N+2 leaves the user having watched N, and the
// intermediate N+1 is an episode nobody watched.
async function goToEpisode(
  direction: 'prev' | 'next',
  origin: SyncplayEpisodeSwitch,
  continuesWalk = false
): Promise<EpisodeStepOutcome> {
  const targetIndex =
    direction === 'prev' ? activeEpisodeIndex.value - 1 : activeEpisodeIndex.value + 1;
  // Off the end of the list (#419). `unreachable`, not a third kind of "no" —
  // the walk's stop condition is "anything but `moved`", and this is the one
  // `unreachable` the caller must NOT toast about, so the toast lives at the
  // arms below rather than being hoisted into the caller. The buttons are
  // hidden at a single-episode anime and disabled at either end, so only the
  // keyboard shortcut and the room walk can reach here, and neither wants to
  // be told there is no episode before the first.
  if (targetIndex < 0 || targetIndex >= props.allEpisodes.length) return 'unreachable';
  // Not this run's turn: another `goToEpisode` (or a `selectTranslation` that
  // unwound) owns `navigating`. `superseded`, so the walk stops silently.
  if (navigating.value) return 'superseded';

  // Persist current episode progress before leaving
  await saveProgress(true);
  // A close landing in that write resumes here on a dead instance, and the
  // blanket `playerCleanupRemux()` below would kill a successor player's
  // session (#280) — `remuxedPath` is not cleared at unmount.
  if (unmounted) return 'superseded';
  const prevEpisodeInt = currentEpisodeInt.value;

  cancelAutoAdvance();
  navigating.value = true;
  const myNav = ++navigationEpoch;
  const video = videoRef.value;
  const targetEp = props.allEpisodes[targetIndex];
  // Both source arms' one-shot `loadedmetadata`: the resume, and only the
  // resume. The token outlives metadata (#500).
  const onTargetMetadata = (): void => {
    resumeFromSavedPosition();
  };
  // Both source arms' one-shot `loadeddata`, the first frame the element can
  // render, playing or paused: it starts the grace timer that clears the token
  // (#487, #500). Both carry their own owner compare: they fire long after the
  // `nextTick` guard that installed them, on whatever source the element has by
  // then, and a later run's token is not this source's to clear. The compare is
  // on the token's owner, not on `navigationEpoch`: a later run that bumped the
  // epoch and failed before its commit leaves this run's token in place, and
  // only this listener is still coming to clear it.
  const onTargetFirstFrame = (): void => {
    if (pendingFollow?.nav !== myNav) return;
    cancelFollowGrace();
    followGraceTimer = setTimeout(() => {
      followGraceTimer = null;
      if (pendingFollow?.nav === myNav) pendingFollow = null;
    }, FOLLOW_GRACE_MS);
  };

  // Find the current translation type for resolution
  const currentTr = activeTranslations.value.find((t) => t.id === activeTranslationId.value);
  const currentType = currentTr?.type || '';

  // The (a)-(d) resolution chain lives in `resolveEpisodeTranslation` (#419) so
  // that it can suspend: an off-page target arrives with `translations: []` and
  // the chain has to fetch the list before it can rank anything. Deliberately
  // below `const myNav = ++navigationEpoch` and above the `try`, which is what
  // makes `navigating` cover the wait — both nav buttons read
  // `:disabled="!canPrev || navigating"`, so a slow fetch cannot be
  // double-submitted, and a second call taken during it is turned away by the
  // `navigating` guard at the top with `superseded`.
  //
  // Overlay before payload: a list this component fetched is fresher than the
  // snapshot assembled when the player opened, and identical whenever both are
  // non-empty.
  const resolution = await resolveEpisodeTranslation(
    {
      translations: fetchedTranslations.get(targetEp.id) || targetEp.translations,
      downloadedTrIds: targetEp.downloadedTrIds
    },
    { translationId: activeTranslationId.value, type: currentType },
    () => fetchEpisodeWindowTranslations(targetIndex)
  );
  // An await now DOES intervene between the epoch bump and the clear below,
  // which is why this function no longer has a bare clear (#419, amending
  // #302). The fetch is a network round trip, so a second `goToEpisode` can be
  // admitted across it the moment the first one's own arms release
  // `navigating` — the resolution arm below is reached from a resume point like
  // every other clear in this function, and carries the same ownership compare.
  // The premise that made the bare form provably safe is simply gone; nothing
  // about the other six changed.
  if (unmounted) return 'superseded';
  if (navigationEpoch !== myNav) return 'superseded';
  if (resolution.outcome === 'unreachable') {
    // The dead end this issue closes, now reported. Nothing was written, so the
    // current episode keeps playing and a toast is the right surface — see
    // `showNavToast`. Both halves land here: an episode with no usable
    // translation at all, and a fetch that failed (network down, API refused),
    // because the user cannot act differently on the two.
    //
    // No token clear here (#487): this run armed nothing, and a token still set
    // belongs to an earlier step whose own `loadeddata` timer clears it, because
    // that clear compares on the token's owner, not on this run's epoch bump.
    // Nor a grace-timer cancel: that timer is the earlier step's too.
    if (navigationEpoch === myNav) navigating.value = false;
    showNavToast(NAV_FAILED_MESSAGE);
    return 'unreachable';
  }
  const resolvedTr = resolution.translation;
  const forceLocal = resolution.forceLocal;
  // The list the resolution actually ranked — for an off-page target that is
  // the freshly fetched one, and writing `targetEp.translations` to
  // `activeTranslations` below would leave the translation menu empty while a
  // translation from outside it plays.
  const targetTranslations = resolution.translations;

  // Whether `activeEpisodeIndex` has moved. Decides the outcome the `catch`
  // reports: a throw before the write left nothing changed and the caller
  // should hear `unreachable`, while a throw after it has already committed the
  // UI to the new episode, so the walk must treat the step as taken or it
  // spins re-attempting an episode it is already on.
  let committed = false;

  try {
    // Clean up previous remux / MSE stream
    if (remuxedPath.value || streamSessionId.value) {
      await window.api.playerCleanupRemux();
      clearRemux();
      msePlayer.resetMseState();
    }
    // Below the clears, above the writes (#317) — see `selectTranslation` for
    // why that ordering rather than "checkpoint immediately after the await".
    //
    // The block below is the worst of the clobbers this issue closes, and it is
    // reached from a DIFFERENT resume point than the source writes further down
    // — the `playerCleanupRemux` above, not `playerGetStreamUrl` — which is why
    // an audit scoped to the source writes misses it entirely. A superseded run
    // resuming here would point the episode label and translation list at ITS
    // target while the winner's stream plays, so `saveProgress` attributes
    // progress to the wrong episode; reset all six of the winner's tracking
    // fields mid-playback via `resetEpisodeTracking()`; and drop the winner's
    // pending mark-watched, which nothing reports as a failure because
    // `maybeMarkPendingPrevWatched()` is gated on the `episodeOpenedAt` this
    // same block just reset.
    if (navigationEpoch !== myNav) return 'superseded';

    // Update episode state
    committed = true;
    syncplay.markEpisodeSwitch(origin);
    activeEpisodeIndex.value = targetIndex;
    activeEpisodeLabel.value = targetEp.episodeInt;
    activeTranslations.value = targetTranslations;
    activeDownloadedTrIds.value = targetEp.downloadedTrIds;
    activeTranslationId.value = resolvedTr.id;
    resetEpisodeTracking();
    // #497, after the reset above, which clears it. Every step of a walk
    // commits here, so a superseded step's listener reads the winner's value.
    openedIntoRoom = syncplayStatus.value.state === 'ready';
    if (!continuesWalk) pendingPrevEpisodeInt = direction === 'next' ? prevEpisodeInt : '';
    cancelFollowGrace();
    pendingFollow =
      origin === 'follow' && direction === 'next' ? { index: targetIndex, nav: myNav } : null;

    // Try local file first if downloaded (forceLocal means we specifically chose a downloaded translation)
    if (forceLocal || targetEp.downloadedTrIds.includes(resolvedTr.id)) {
      const localResult = await window.api.playerFindLocalFile(
        props.animeName,
        targetEp.episodeInt,
        resolvedTr.id,
        targetEp.episodeFull,
        props.animeId
      );
      // Guards the second blanket `playerCleanupRemux()` in this function
      // (#280), the one inside the `.mkv` branch below.
      //
      // `moved`, like every return below the index write (#419): the outcome
      // answers "did `activeEpisodeIndex` reach the target", and it did, one
      // statement above the `try`'s first await. A `superseded` here would tell
      // the walk to stop at an index it has already left, and an `unreachable`
      // would toast about an episode the UI is showing.
      if (unmounted) return 'moved';
      // The ownership half (#317), separate from the `unmounted` term above:
      // the source writes below belong to whichever run owns `myNav` now.
      if (navigationEpoch !== myNav) return 'moved';
      if (localResult) {
        noteFileLibrary(localResult);
        activeFilePath.value = localResult.filePath;
        activeStreamUrl.value = '';
        activeSubtitleContent.value = localResult.subtitleContent || '';

        if (localResult.filePath.toLowerCase().endsWith('.mkv')) {
          if (remuxedPath.value || streamSessionId.value) {
            await window.api.playerCleanupRemux();
            clearRemux();
            msePlayer.resetMseState();
          }
          // Below the clears, above the call (#317) — and here the call itself
          // is the mutation, not merely the suspension point. The first
          // effectful statements inside `prepareMkvForPlayback` are
          // `msePlayer.resetMseState(); clearRemux(); remuxError.value = '';`,
          // above every await, and the one `shouldBail(myPrepare)` above them
          // cannot fire on a supersede — no statement separates it from that
          // function's own `prepareEpoch` bump — so on a live component they
          // always run. A loser
          // reaching the call therefore wipes the winner's `remuxedPath` and MSE
          // state before doing anything else. The renderer only ever names a
          // session id it got back from its own open reply, so once
          // `resetMseState()` clears `streamSessionId` the winner's session
          // survives in main with no renderer handle on it until the next
          // blanket `playerCleanupRemux` — the unmount one, or the next `.mkv`
          // open's — sweeps it.
          if (navigationEpoch !== myNav) return 'moved';
          const prep = await prepareMkvForPlayback(localResult.filePath);
          // As in `selectTranslation` (#317): the callee's `shouldBail` ladder
          // covers the callee, not this continuation, and a superseder that
          // took the stream branch never bumps `prepareEpoch` — so a loser's
          // prepare runs to completion uncancelled and falls through to here.
          // Above `if (!prep.ok)` rather than below it, because that arm's
          // `reportPrepareError` writes `remuxError` — the winner's, painting
          // `.remux-overlay` over the winner's playing video, and cleared
          // nowhere but at the top of `prepareMkvForPlayback`, so a winner on
          // the stream branch never clears it. This is the more reachable of
          // the two arms: holding next past the end of the downloaded range
          // with `saveProgress` stalled puts the winner on the stream branch
          // with the loser's prepare guaranteed to run all the way through.
          // Past the arm it also covers `destroySubtitles()` below, which
          // would tear down the winner's live subtitle worker.
          if (navigationEpoch !== myNav) return 'moved';
          if (!prep.ok) {
            reportPrepareError(prep);
            // No new source will reach `loadedmetadata` (#486).
            syncplay.endEpisodeSwitchHold();
            // As in `selectTranslation` (#291). Skipping this unconditionally
            // on a superseded unwind would leave `navigating` true forever
            // whenever the superseder was a `selectTranslation` — nothing
            // outside this function ever clears it. The walk in
            // `handleRemoteEpisodeChange` is stopped by its own sampled
            // `translationEpoch` term instead, not by a stranded flag. And as
            // there, `navigationEpoch === myNav` is provably true under the
            // compare above this arm with no await between them — kept for
            // #302's flag-clear classifier, not as live protection.
            if (navigationEpoch === myNav) navigating.value = false;
            // No `loadeddata` is coming for this step, so its pending-follow
            // token (#487) goes here, with no grace (#500), or it swallows a
            // press once the user is already looking at the failure.
            if (pendingFollow?.nav === myNav) pendingFollow = null;
            cancelFollowGrace();
            // `moved`, not `unreachable`: the remux failed, but the episode
            // switch itself happened and `reportPrepareError` already put the
            // reason on screen, so a nav toast would be a second notice for one
            // failure.
            return 'moved';
          }
        }

        destroySubtitles();
        // Orphan-`SubtitlesOctopus` guard (#280) — see `selectTranslation`.
        if (activeSubtitleContent.value && video && !unmounted) initSubtitles(video);

        // Awaited, so `'moved'` resolves only after `navigating` is released
        // (#501). The source writes above queued a render, so `nextTick(fn)`
        // chains `fn` behind that flush; un-awaited, the walk resumed first,
        // read `navigating` still true and stopped one step into a room jump.
        // A superseded run's early return still settles it, and a throw inside
        // now lands in the `catch` below instead of escaping unhandled.
        await nextTick(() => {
          if (navigationEpoch !== myNav) return;
          const v = media();
          if (v) {
            seekProgrammatically(v, 0);
            v.addEventListener('loadedmetadata', onTargetMetadata, { once: true });
            v.addEventListener('loadeddata', onTargetFirstFrame, { once: true });
            playProgrammatically(v, 'episode-start', origin);
          }
          navigating.value = false;
        });
        return 'moved';
      }
    }

    // Fall back to streaming
    const result = await window.api.playerGetStreamUrl(resolvedTr.id, resolvedTr.height);
    // The ladder's rule (#280): a checkpoint after every await whose
    // continuation resumes with none of its own. Not the widest window in this
    // function — `prepareMkvForPlayback` above is wider — but the widest
    // unchecked one: that await comes back through `shouldBail`, this one
    // returns a stream URL whether or not the component is still alive.
    if (unmounted) return 'moved';
    // The ownership half (#317), above `if (!result)` for the same reason as
    // `selectTranslation`'s: the only failure it swallows is a superseded run's,
    // about a source nobody is going to play. And as there, the arm's own
    // `navigationEpoch === myNav` is provably true under this compare with no
    // await between them — kept for #302's flag-clear classifier, not as live
    // protection.
    if (navigationEpoch !== myNav) return 'moved';
    if (!result) {
      if (navigationEpoch === myNav) navigating.value = false;
      syncplay.endEpisodeSwitchHold();
      // No source, so no `loadeddata` to clear the follow token (#487) — left
      // set, the user's next press after this failure would be swallowed.
      if (pendingFollow?.nav === myNav) pendingFollow = null;
      cancelFollowGrace();
      // The other arm this issue makes audible (#419). Until now this returned
      // with the episode label and translation list already pointed at the new
      // episode and no source behind them — a blank player and no message. It is
      // still `moved`, because it is, so the walk carries on; the toast is what
      // changes. #354's finding is exactly this call: the null covers "no stream
      // for this translation" and "the API refused", hence the shared wording.
      showNavToast(NAV_FAILED_MESSAGE);
      return 'moved';
    }

    activeFilePath.value = '';
    activeStreamUrl.value = result.streamUrl;
    activeSubtitleContent.value = result.subtitleContent || '';

    if (result.availableStreams.length > 0) {
      const current = result.availableStreams.find((s) => s.url === result.streamUrl);
      selectedHeight.value = current ? current.height : result.availableStreams[0].height;
    }

    destroySubtitles();
    // Orphan-`SubtitlesOctopus` guard (#280), after a network round trip.
    if (result.subtitleContent && video && !unmounted) initSubtitles(video);

    // Awaited for the same reason as the local-file arm's (#501).
    await nextTick(() => {
      if (navigationEpoch !== myNav) return;
      const v = media();
      if (v) {
        seekProgrammatically(v, 0);
        v.addEventListener('loadedmetadata', onTargetMetadata, { once: true });
        v.addEventListener('loadeddata', onTargetFirstFrame, { once: true });
        playProgrammatically(v, 'episode-start', origin);
      }
      navigating.value = false;
    });
    return 'moved';
  } catch {
    // Same ladder as the arms above, in the order the rest of this function
    // uses: the inverse compare first, so a superseded run neither clears a flag
    // it no longer owns nor toasts about a step nobody is waiting on, then the
    // guarded clear #302's classifier expects at a post-resume site.
    if (navigationEpoch !== myNav) return 'superseded';
    if (navigationEpoch === myNav) navigating.value = false;
    if (committed) syncplay.endEpisodeSwitchHold();
    // The third arm with no `loadeddata` behind it (#487). The grace timer is
    // cancelled only past the commit: above it, the timer still running is an
    // earlier step's, for a token this run never replaced.
    if (pendingFollow?.nav === myNav) pendingFollow = null;
    if (committed) cancelFollowGrace();
    if (unmounted) return committed ? 'moved' : 'superseded';
    // A throw below the index write is a #354-shaped failure of the SOURCE, with
    // the UI already switched — so `moved`, and the walk keeps going. Above it,
    // nothing changed and the step genuinely did not happen. Both get the toast:
    // either way the user asked for an episode and did not get one playing.
    showNavToast(NAV_FAILED_MESSAGE);
    return committed ? 'moved' : 'unreachable';
  }
}

function cancelAutoAdvance(): void {
  if (autoAdvanceTimer) {
    clearInterval(autoAdvanceTimer);
    autoAdvanceTimer = null;
  }
  autoAdvanceCountdown.value = 0;
}

// The one guard against a double countdown is the timer check: an `ended` after
// a pause-armed countdown, or a second pause, returns there.
function armAutoAdvance(): void {
  if (!canNext.value) return;
  if (autoAdvanceTimer) return;
  autoAdvanceCountdown.value = 5;
  autoAdvanceTimer = setInterval(() => {
    autoAdvanceCountdown.value--;
    if (autoAdvanceCountdown.value <= 0) {
      cancelAutoAdvance();
      // Its own origin, not `'local'` (#512): in a room `ended` paused the room,
      // and this start must resume it. Passed here because `goToEpisode`'s own
      // `markEpisodeSwitch(origin)` would overwrite an earlier mark.
      goToEpisode('next', 'auto-advance');
    }
  }, 1000);
}

function onVideoEnded(): void {
  armAutoAdvance();
}

// #528: in a room, a pause that leaves the element within a frame of the end is
// this peer's `ended`. Hooked on the element's `pause`, so every route the
// composable pauses by (the apply, the ready gate) reaches it. Not while
// `goToEpisode` runs: a pause on the old source then would arm N+2. A walk that
// pulls us to N+1 first clears a running countdown with its own
// `cancelAutoAdvance()`.
//
// #533: so is a pause while the room sits paused at our end, however far short the element is:
// a room position `>= v.duration` is refused as out of file at any drift, so a trailing peer is
// paused where it stands. `roomPausedAtEnd` keys on the room being paused too, as the ready
// gate's down-arm reaches here and a room still playing at its end must not arm. Nothing moves
// the element, and both paths take the one latch, so a second pause after a Cancel arms neither.
function maybeArmAutoAdvanceOnPause(): void {
  const v = media();
  if (!v || autoAdvancePauseArmed || navigating.value) return;
  if (syncplayStatus.value.state !== 'ready') return;
  if (v.ended || !Number.isFinite(v.duration)) return;
  const ownGapWithinFrame = v.duration - v.currentTime <= AUTO_ADVANCE_PAUSE_EPS_S;
  if (!ownGapWithinFrame && !syncplay.roomPausedAtEnd(v.duration)) return;
  autoAdvancePauseArmed = true;
  armAutoAdvance();
}

// A seek away from the end re-opens the pause-arming path for this episode.
function onAutoAdvanceSeeked(): void {
  const v = media();
  if (!v || !Number.isFinite(v.duration)) return;
  if (v.duration - v.currentTime > AUTO_ADVANCE_PAUSE_EPS_S) autoAdvancePauseArmed = false;
}

// The user's Next — the button and the keyboard shortcut, and nothing else
// (#487). A press after a room follow committed N+1 but before N+1 has loaded is
// the same press the follow already answered, so it is swallowed once with a
// toast instead of stepping to N+2. Auto-advance above and the room walk call
// `goToEpisode` directly on purpose: neither is a user reacting to N.
//
// The `navigating` term mirrors the button's `:disabled` for the keyboard path,
// and it has to sit above the swallow: a press taken while the follow's step is
// still in flight would be turned away by `goToEpisode` anyway, and consuming
// the token there would leave the press that lands after the source swap free
// to skip.
function onUserNext(): void {
  if (!canNext.value || navigating.value) return;
  if (shouldSwallowLocalNext(pendingFollow?.index ?? null, activeEpisodeIndex.value)) {
    pendingFollow = null;
    showNavToast(`Already switching to episode ${activeEpisodeLabel.value}`);
    return;
  }
  void goToEpisode('next', 'local');
}

function onPrefetchSettingChanged(ev: Event): void {
  const value = (ev as CustomEvent).detail as PrefetchSetting | undefined;
  if (value === 'off' || value === 'open' || value === 'time-5min' || value === 'progress-50') {
    prefetchSetting.value = value;
  }
}

// Diagnostic + pump listeners, the tail of `MEDIA_LISTENERS`. Lifted out of the
// watch callback so `onBeforeUnmount` can remove them (#280).
//
// They read the media off `e.currentTarget`, NOT `media()`: the
// inline versions closed over the watch callback's `v`, and routing through the
// ref instead would make removal ordering versus Vue's ref-nulling load-bearing
// for no reason.
const mediaOf = (e: Event): PlayerMedia => e.currentTarget as unknown as PlayerMedia;

const onDiagWaiting = (e: Event): void => {
  const v = mediaOf(e);
  console.warn(`[player] video 'waiting' t=${v.currentTime.toFixed(2)} readyState=${v.readyState}`);
};
const onDiagStalled = (e: Event): void => {
  const v = mediaOf(e);
  console.warn(`[player] video 'stalled' t=${v.currentTime.toFixed(2)} readyState=${v.readyState}`);
};
const onDiagError = (e: Event): void => {
  const v = mediaOf(e);
  const err = v.error;
  console.error(
    `[player] video element error: code=${err?.code} message=${err?.message} networkState=${v.networkState} readyState=${v.readyState}`
  );
};
const onDiagTimeUpdate = (): void => msePlayer.pumpAppendQueue();
// Fires on every seek attempt (slider drag, arrow-key auto-repeat). Debounce
// so a burst collapses into one respawn at the final target — native seeks
// inside the buffered range are filtered out in the debounced callback.
const onDiagSeeking = (): void => {
  msePlayer.maybeRespawnForUnbufferedPosition();
  pausePrefetchForSeek();
};
const onDiagSeeked = (): void => scheduleResumePrefetchAfterSeek();

// Every listener on the active media, in the order they run (#823): first the
// player's own handlers, then the diagnostics, and after both whatever once-
// listeners a source change adds. Not template `@play=…` bindings, because those
// can't be moved to another engine or taken off an inactive one.
const MEDIA_LISTENERS: [PlayerMediaEvent, (e: Event) => void][] = [
  ['play', onPlay],
  ['pause', onPause],
  ['seeked', onVideoSeekedAll],
  ['loadstart', onLoadStart],
  ['loadedmetadata', syncplay.onVideoLoadedMetadata],
  ['error', onVideoElementError],
  ['timeupdate', onTimeUpdate],
  ['durationchange', onDurationChange],
  ['progress', onProgress],
  ['canplay', onCanPlay],
  ['waiting', onWaiting],
  ['playing', growingFile.onPlaying],
  ['ended', onVideoEnded],
  ['waiting', onDiagWaiting],
  ['stalled', onDiagStalled],
  ['error', onDiagError],
  ['timeupdate', onDiagTimeUpdate],
  ['seeking', onDiagSeeking],
  ['seeked', onDiagSeeked]
];

onMounted(async () => {
  // The document-level keydown listener is owned by usePlayerKeyboard
  // (lifecycle wired inside the composable).
  document.addEventListener('fullscreenchange', onFullscreenChange);
  window.addEventListener('mouseup', onAuxMouseUp, true);
  window.addEventListener('mousedown', onAuxMouseDown, true);
  window.addEventListener('prefetch-setting-changed', onPrefetchSettingChanged as EventListener);

  // Everything from here to the `getSetting` await below is deliberately
  // hoisted ABOVE the first await (#280). Two reasons, both load-bearing:
  //   1. `watch()` only binds to the component's effect scope when it is called
  //      while that scope is active — i.e. synchronously, before any await.
  //      Created after an await it escapes the scope and is never stopped.
  //   2. `onBeforeUnmount` nulls `unsubPlayerStreamSubtitles`/`unsubPlayerStream`.
  //      A close landing during those awaits ran the hook against `null` and the
  //      resumed continuation then registered both subscriptions on a dead
  //      instance, leaking them into the preload listener list for the life of
  //      the process.
  // Nothing here reads a value the two `getSetting` awaits produce, and nothing
  // here awaits, so the hoist adds no await ahead of `prepareMkvForPlayback` —
  // which is what keeps `docs/syncplay.md`'s ordering rule intact.

  // #371 — seed the playing-episode ref from the current selection. Required,
  // not belt-and-braces: the resume block at the tail of this hook calls
  // `resumeFromSavedPosition()` directly when `video.readyState >= 1`, so on a
  // warm mount no `loadstart` has fired and a `loadstart`-only ref would be
  // empty for the whole first episode. Synchronous and above the first await
  // for the same reason as everything else in this block (#280).
  seedPlayingEpisode();

  const noMpv = usePlayerEngineStore().takeNotice();
  if (noMpv) showNavToast(`mpv can't play here: ${noMpv}. This is the built-in player.`, 8000);

  // useSkipMarkers already wires the signature-updated subscription via its
  // own onMounted hook — we just need to kick off the initial load.
  loadSkipDetections();

  // Subtitles extracted from MKV streams arrive asynchronously via IPC —
  // useSubtitles owns the filter + apply logic.
  unsubPlayerStreamSubtitles = subs.subscribeStreamSubtitles();

  // MSE fragmented MP4 chunks / end / error / progress events — routed
  // into the composable's headless state machine.
  unsubPlayerStream = msePlayer.subscribeStreamEvents();

  // Syncplay status load, settings load, all 6 IPC subscriptions, and
  // the 1s snapshot timer are owned by useSyncplayClient's onMounted.

  // The media listeners, from one table so `onBeforeUnmount`'s removal cannot
  // drift out of sync with the registration (#280). Above the first await, in
  // the task that mounted the element, so the first source's `loadstart` and the
  // autoplay `play` reach their handlers. `sync`, because an engine change has to
  // move them before the `nextTick` that adds once-listeners (#823).
  watch(
    media,
    (v, old) => {
      if (old)
        for (const [type, handler] of MEDIA_LISTENERS) old.removeEventListener(type, handler);
      if (v) for (const [type, handler] of MEDIA_LISTENERS) v.addEventListener(type, handler);
    },
    { immediate: true, flush: 'sync' }
  );

  const savedShortcuts = (await window.api.getSetting('keyboardShortcuts')) as Record<
    string,
    string
  > | null;
  playerShortcuts.value = { ...DEFAULT_PLAYER_SHORTCUTS, ...(savedShortcuts || {}) };

  const savedPrefetch = (await window.api.getSetting(
    'prefetchNextEpisode'
  )) as PrefetchSetting | null;
  if (
    savedPrefetch === 'off' ||
    savedPrefetch === 'open' ||
    savedPrefetch === 'time-5min' ||
    savedPrefetch === 'progress-50'
  ) {
    prefetchSetting.value = savedPrefetch;
  }
  // From here on the hook is checkpointed after every await (#280): a close
  // landing in any of these windows resumes on a dead instance.
  if (unmounted) return;

  // Start MKV remux stream (or fall back to legacy full remux)
  if (isMkv.value && props.filePath) {
    try {
      const prep = await prepareMkvForPlayback(props.filePath);
      if (!prep.ok) {
        reportPrepareError(prep);
        return;
      }
    } catch (e) {
      remuxError.value = String(e);
      return;
    }
  }
  if (unmounted) return;
  // Before the settings and WebGPU awaits below: the video is starting already.
  if (isMkv.value && videoRef.value) initSubtitles(videoRef.value);

  // Initialize quality from available streams
  if (props.streamUrl && props.availableStreams.length > 0) {
    const current = props.availableStreams.find((s) => s.url === props.streamUrl);
    selectedHeight.value = current ? current.height : props.availableStreams[0].height;
  }

  // Load saved preset
  const [savedPreset, savedQuality, savedUpscaleTo] = await Promise.all([
    window.api.getSetting('anime4kPreset'),
    window.api.getSetting('anime4kQuality'),
    window.api.getSetting('anime4kUpscaleTo')
  ]);
  if (unmounted) return;
  // Together, so that mpv gets one choice.
  if (isOneOf(SHADER_QUALITIES, savedQuality)) anime4kQuality.value = savedQuality;
  if (isOneOf(UPSCALE_TARGETS, savedUpscaleTo)) anime4kUpscaleTo.value = savedUpscaleTo;
  if (isOneOf(SHADER_PRESETS, savedPreset)) anime4kPreset.value = savedPreset;

  // Restore saved volume + mute
  const savedVolume = (await window.api.getSetting('playerVolume')) as number | null;
  if (unmounted) return;
  if (typeof savedVolume === 'number' && savedVolume >= 0 && savedVolume <= 1) {
    volume.value = savedVolume;
  }
  const savedMuted = (await window.api.getSetting('playerMuted')) as boolean | null;
  if (unmounted) return;
  if (typeof savedMuted === 'boolean') {
    muted.value = savedMuted;
  }
  await nextTick();
  suppressVolumePersist = false;

  // BEFORE `initWebGPU()`, never after: it allocates a `GPUDevice` whose only
  // release is `a4k.destroy()`, which already ran in `onBeforeUnmount`. A check
  // placed below this line leaks the device for the life of the process.
  if (unmounted) return;
  await a4k.initWebGPU();
  if (unmounted) return;

  // Wait for video to be ready, then start pipeline if needed
  await nextTick();
  if (unmounted) return;
  const active = media();
  if (active) {
    active.volume = volume.value;
    active.muted = muted.value;
  }
  const video = videoRef.value;
  if (video) {
    const onVideoReady = async (): Promise<void> => {
      if (anime4kPreset.value !== 'off' && webgpuAvailable.value) {
        await a4k.startPipeline();
      }
      if (activeSubtitleContent.value && !subs.hasRenderer()) {
        initSubtitles(video);
      }
    };

    if (video.readyState >= 1) {
      void onVideoReady();
    } else {
      video.addEventListener('loadedmetadata', onVideoReady, { once: true });
    }
  }
  if (active) {
    // Resume from saved position
    if (active.readyState >= 1) {
      resumeFromSavedPosition();
    } else {
      active.addEventListener('loadedmetadata', () => resumeFromSavedPosition(), { once: true });
    }
  }
});

onBeforeUnmount(() => {
  // FIRST, before anything that can await or throw (#280): every checkpoint in
  // `onMounted` / `prepareMkvForPlayback` / `prepareHevcTranscode` reads this,
  // and `saveProgress(true)` below is async.
  unmounted = true;
  // Release the merge hold (#516) ahead of everything that can throw.
  void window.api.playerViewClosed();
  subs.skipSubtitleWait();
  // Stream-skip detection cancel + signature-updated unsub + grace timer
  // cleanup all live inside useSkipMarkers' onBeforeUnmount.
  saveProgress(true);
  // Next's 60 s rule, once more: `onTimeUpdate` may not have run since the
  // minute passed (a paused player), and it doesn't run again (#823).
  maybeMarkPendingPrevWatched();
  stopPrefetchPolling();
  if (prefetchSeekResumeTimer) clearTimeout(prefetchSeekResumeTimer);
  if (prefetchPausedForSeek && prefetchInFlight.value) {
    // Don't leave the download stranded in 'paused' if the player closes
    // mid-seek-debounce — fire the resume so the queue keeps draining.
    void window.api.downloadResume(`video-${prefetchInFlight.value.translationId}`).catch(() => {
      /* ignore */
    });
    prefetchPausedForSeek = false;
  }
  if (prefetchToastTimer) clearTimeout(prefetchToastTimer);
  if (navToastTimer) clearTimeout(navToastTimer);
  cancelFollowGrace();
  if (resumeToastTimer) clearTimeout(resumeToastTimer);
  if (skipClampToastTimer) clearTimeout(skipClampToastTimer);
  // The document keydown listener is removed by usePlayerKeyboard's
  // onBeforeUnmount hook.
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  window.removeEventListener('mouseup', onAuxMouseUp, true);
  window.removeEventListener('mousedown', onAuxMouseDown, true);
  window.removeEventListener('prefetch-setting-changed', onPrefetchSettingChanged as EventListener);
  if (controlsTimer) clearTimeout(controlsTimer);
  if (streamingBannerTimer) {
    clearTimeout(streamingBannerTimer);
    streamingBannerTimer = null;
  }
  if (persistVolumeTimer) {
    clearTimeout(persistVolumeTimer);
    persistVolumeTimer = null;
  }
  // Unblock any awaiter of askHevcChoice() so prepareMkvForPlayback unwinds.
  if (hevcPromptResolver) {
    const fn = hevcPromptResolver;
    hevcPromptResolver = null;
    hevcPromptOpen.value = false;
    fn('cancel');
  }
  cancelAutoAdvance();
  a4k.destroy();
  destroySubtitles();
  // BEFORE the pause below (#280): the teardown pause can otherwise fire a
  // final `waiting`/`seeking` into `maybeRespawnForUnbufferedPosition()` after
  // `resetMseState()` is already queued.
  const active = media();
  if (active)
    for (const [type, handler] of MEDIA_LISTENERS) active.removeEventListener(type, handler);
  // Pause and release video
  const video = videoRef.value;
  if (video) {
    // Not registered with Watch Together: with the listeners off, the `pause`
    // can't reach `onLocalPause` and pause the room on the way out (#228).
    // Registering it would only leave an operation that no event consumes. Don't
    // move this above the unbinding: then only the `load()` below would drop the
    // event, because a source change cancels what is still queued.
    video.pause();
    // `src = ''` does not clear the source: an empty `src` attribute resolves
    // against the document URL, so `load()` selects the app's own index.html as
    // a media resource and fails it. `removeAttribute` is the form that
    // actually empties it. The template owns this attribute (`:src="videoSrc ||
    // undefined"`), so removing it imperatively is only safe because no patch
    // follows the teardown — a later `videoSrc` watcher must not quietly re-add
    // it here.
    video.removeAttribute('src');
    video.load();
  }
  // Ahead of the lock's release below: main lets go of the file first.
  mpv.close();
  // Release the player lock (#63) — lets a deferred .part rename + merge run.
  if (activeFilePath.value) {
    void window.api.playerClosed(activeFilePath.value);
  }
  growingFile.stopSubtitlePolling();
  // Stop listening for stream events
  unsubPlayerStreamSubtitles?.();
  unsubPlayerStreamSubtitles = null;
  unsubPlayerStream?.();
  unsubPlayerStream = null;
  // useSyncplayClient owns its own onBeforeUnmount cleanup for all 6 IPC
  // subs + the snapshot/toast/waiting timers.
  // Capture session state before resetMseState clears it, so we still know
  // whether to ask main to tear down the active stream session.
  const hadActiveStream = !!streamSessionId.value;
  msePlayer.resetMseState();
  // `mkvPreparesInFlight` (#280) covers the window where main has already
  // registered and spawned a session but the reply that assigns
  // `streamSessionId` has not landed — without it both other terms read false
  // and the ffmpeg was orphaned until the next `.mkv` open. A count, not a
  // flag: overlapping opens are reachable (see its declaration), and a boolean
  // would read false here while an outer open was still in flight. Safe as a
  // blanket kill only because it fires SYNCHRONOUSLY here, before any successor
  // `PlayerView` can mount: `playerCleanupRemux` kills every registered
  // session, so a post-`await` compensator would SIGKILL the next player's.
  if (remuxedPath.value || hadActiveStream || mkvPreparesInFlight > 0) {
    window.api.playerCleanupRemux();
  }
});

const seekProgress = computed(() => {
  if (duration.value <= 0) return 0;
  return (currentTime.value / duration.value) * 100;
});

const bufferedProgress = computed(() => {
  if (duration.value <= 0) return 0;
  return (buffered.value / duration.value) * 100;
});
</script>

<template>
  <div ref="containerRef" class="player-overlay" @mousemove="onMouseMove" @click.self="togglePlay">
    <!-- Remuxing MKV overlay (legacy full-remux fallback only) -->
    <div v-if="remuxing" class="remux-overlay">
      <div class="remux-modal">
        <div class="remux-spinner"></div>
        <p class="remux-title">Preparing MKV for playback...</p>
        <p class="remux-hint">Remuxing to MP4 (stream copy, no re-encoding)</p>
      </div>
    </div>

    <!-- First open of an MKV: its embedded subtitles are being extracted -->
    <div v-if="waitingForSubtitles" class="remux-overlay" data-testid="subtitle-wait">
      <div class="remux-modal">
        <div class="remux-spinner"></div>
        <p class="remux-title">Loading subtitles…</p>
        <p class="remux-hint">Only the first time this file is opened</p>
        <button class="remux-close-btn" @click="subs.skipSubtitleWait()">
          Start without subtitles
        </button>
      </div>
    </div>

    <!-- HEVC consent modal when MSE rejects the track -->
    <div v-if="hevcPromptOpen" class="remux-overlay">
      <div class="remux-modal">
        <p class="remux-title">HEVC not supported by the built-in player</p>
        <p class="remux-hint">
          This file uses HEVC (H.265) and your platform has no decoder Chromium can use. Transcoding
          to H.264 on the fly lets the built-in player play it, at the cost of extra CPU/GPU.
        </p>
        <div class="hevc-prompt-buttons">
          <button class="remux-close-btn" @click="resolveHevcPrompt('transcode')">
            Transcode this file
          </button>
          <button class="remux-close-btn" @click="resolveHevcPrompt('always-transcode')">
            Always transcode HEVC
          </button>
          <button class="remux-close-btn" @click="resolveHevcPrompt('external')">
            Open in external player
          </button>
          <button class="remux-close-btn" @click="resolveHevcPrompt('cancel')">Cancel</button>
        </div>
      </div>
    </div>

    <!-- Growing .part (#63): playhead caught the download frontier -->
    <transition name="fade">
      <div v-if="waitingToastUp" class="mkv-buffering-toast">Waiting for download…</div>
    </transition>

    <!-- Growing .part (#63): the backing download died mid-watch -->
    <transition name="fade">
      <div v-if="downloadDead" class="streaming-banner">
        Download stopped — only the downloaded portion can play
      </div>
    </transition>

    <!-- Streaming MKV: subtle toast while the first seconds buffer -->
    <transition name="fade">
      <div v-if="mkvBuffering" class="mkv-buffering-toast">
        {{ transcodingHevc ? transcodeLabel : 'Buffering MKV…' }}
        <button v-if="transcodingHevc" class="mkv-cancel-btn" @click="cancelHevcTranscode">
          Cancel
        </button>
      </div>
    </transition>

    <!-- Streaming MKV: the stall watchdog fired (#653) -->
    <transition name="fade">
      <div v-if="playbackStalled && !mkvBuffering" class="mkv-buffering-toast">
        Playback stalled. Seeking may recover it; details are in player-diag.log
      </div>
    </transition>

    <!-- Remux error overlay -->
    <div v-if="remuxError" class="remux-overlay">
      <div class="remux-modal">
        <p class="remux-title remux-error-title">Failed to prepare MKV</p>
        <p class="remux-hint">{{ remuxError }}</p>
        <button class="remux-close-btn" @click="emit('close')">Close</button>
      </div>
    </div>

    <!-- An attached drive went away mid-episode (#582). Never retries by itself. -->
    <div v-if="driveDisconnected" class="remux-overlay" data-testid="drive-disconnected">
      <div class="remux-modal">
        <p class="remux-title remux-error-title">{{ DRIVE_DISCONNECTED_TEXT }}</p>
        <p v-if="driveRetryError" class="remux-hint">{{ driveRetryError }}</p>
        <div class="hevc-prompt-buttons">
          <button
            class="remux-close-btn"
            data-testid="drive-retry"
            :disabled="!driveRetryEnabled"
            :title="driveRetryEnabled ? undefined : 'Reconnect the drive first'"
            @click="driveDisconnect.retry()"
          >
            {{ driveRetrying ? 'Retrying…' : 'Retry' }}
          </button>
          <button class="remux-close-btn" data-testid="drive-close" @click="emit('close')">
            Close
          </button>
        </div>
      </div>
    </div>

    <!-- Any other playback error on a local file (#788). Never retries by itself. -->
    <div v-if="playbackErrorKind" class="remux-overlay" data-testid="playback-error">
      <div class="remux-modal">
        <p class="remux-title remux-error-title">
          <span v-if="mpvFailure">Playback stopped: mpv couldn’t go on with this file.</span>
          <span v-else>
            {{ playbackErrorKind === 'gone' ? PLAYBACK_GONE_TEXT : PLAYBACK_DECODE_TEXT }}
          </span>
        </p>
        <p v-if="mpvFailure" class="remux-hint">{{ mpvFailure }}</p>
        <p v-if="fallbackBlocked" class="remux-hint">{{ fallbackBlocked }}</p>
        <p v-if="playbackRetryError" class="remux-hint">{{ playbackRetryError }}</p>
        <div class="hevc-prompt-buttons">
          <button
            v-if="mpvFailure"
            class="remux-close-btn"
            data-testid="playback-builtin"
            :disabled="playbackRetrying || !!fallbackBlocked"
            @click="playInBuiltIn"
          >
            Play in built-in player
          </button>
          <button
            class="remux-close-btn"
            data-testid="playback-retry"
            :disabled="playbackRetrying"
            @click="playbackError.retry()"
          >
            {{ playbackRetrying ? 'Retrying…' : 'Retry' }}
          </button>
          <button class="remux-close-btn" data-testid="playback-close" @click="emit('close')">
            Close
          </button>
        </div>
      </div>
    </div>

    <!-- Auto-advance countdown -->
    <div v-if="autoAdvanceCountdown > 0" class="auto-advance-overlay">
      <div class="auto-advance-modal">
        <p class="auto-advance-text">Next episode in {{ autoAdvanceCountdown }}...</p>
        <button class="auto-advance-cancel" @click="cancelAutoAdvance">Cancel</button>
      </div>
    </div>

    <!-- Streaming warning banner -->
    <transition name="fade">
      <div v-if="streamingBannerVisible" class="streaming-banner">Streaming from server</div>
    </transition>

    <transition name="fade">
      <div v-if="streamSkipToast" class="stream-skip-toast">{{ streamSkipToast }}</div>
    </transition>

    <!-- Resume toast -->
    <transition name="fade">
      <div v-if="resumeToast" class="resume-toast">{{ resumeToast }}</div>
    </transition>

    <!-- Pre-fetch start toast -->
    <transition name="fade">
      <div v-if="prefetchToast" class="prefetch-toast">{{ prefetchToast }}</div>
    </transition>

    <!-- Growing .part (#238): a skip click that couldn't clear the band -->
    <transition name="fade">
      <div v-if="skipClampToast && !waitingToastUp" class="mkv-buffering-toast">
        {{ skipClampToast }}
      </div>
    </transition>

    <!-- Syncplay toast -->
    <transition name="fade">
      <div v-if="syncplayToast" class="syncplay-toast">{{ syncplayToast }}</div>
    </transition>

    <!-- Episode navigation failed (#419): its own row, because a room-driven
         walk can raise this while the syncplay toast still names the move -->
    <transition name="fade">
      <div v-if="navToast" class="nav-toast">{{ navToast }}</div>
    </transition>

    <!-- Syncplay: persistent "paused by X" badge while paused -->
    <div
      v-if="!playing && syncplayPausedBy && syncplayStatus.state === 'ready'"
      class="syncplay-paused-by"
    >
      <span class="syncplay-paused-icon">⏸</span>
      Paused by {{ syncplayPausedBy === syncplayStatus.username ? 'you' : syncplayPausedBy }}
    </div>

    <!-- Video wrapper: SubtitlesOctopus inserts its canvas after the <video>, so this
         positioned container ensures the subtitle overlay covers the video area -->
    <div class="video-wrapper">
      <video
        ref="videoRef"
        :src="videoSrc || undefined"
        :class="{ hidden: anime4kActive || mpv.active.value }"
        class="player-video"
        crossorigin="anonymous"
        @click="togglePlay"
        @dblclick="toggleFullscreen"
        autoplay
      ></video>
      <MpvSurface v-if="mpv.active.value" @click="togglePlay" @dblclick="toggleFullscreen" />
    </div>

    <!-- Canvas for Anime4K rendering -->
    <canvas
      ref="canvasRef"
      v-show="anime4kActive && !mpv.active.value"
      class="player-canvas"
      @click="togglePlay"
      @dblclick="toggleFullscreen"
    />

    <!-- Title bar -->
    <transition name="fade">
      <PlayerTitleBar
        v-show="showControls"
        :anime-name="shownName(animeName, names)"
        :subtitle="playerSubtitle"
        :prefetch-in-flight="prefetchInFlight"
        @close="emit('close')"
      />
    </transition>

    <!-- Skip OP/ED overlay button. Anchored bottom-right above the controls
         bar; appears with a brief grace timer once playback enters a detected
         range, hides on rewind once the user has clicked it. -->
    <transition name="fade">
      <button
        v-if="skipButtonVisible && activeSkipRange"
        class="skip-button-overlay"
        @click.stop="onSkipClick"
      >
        Skip {{ activeSkipRange === 'op' ? 'OP' : 'ED' }}
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="currentColor"
          style="margin-left: 4px"
        >
          <path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" />
        </svg>
      </button>
    </transition>

    <!-- Controls bar -->
    <transition name="fade">
      <div v-show="showControls" class="controls-bar" @click.stop>
        <!-- Seek bar -->
        <div class="seek-container">
          <div class="seek-track">
            <div
              v-if="isPartial"
              class="seek-downloaded"
              :style="{ width: downloadProgressPct + '%' }"
            />
            <div class="seek-buffered" :style="{ width: bufferedProgress + '%' }" />
            <div class="seek-progress" :style="{ width: seekProgress + '%' }" />
            <div class="seek-knob" :style="{ left: seekProgress + '%' }" />
            <div
              v-if="currentEpisodeSkip?.op && duration > 0"
              class="seek-band seek-band-op"
              :style="{
                left: (currentEpisodeSkip.op.startSec / duration) * 100 + '%',
                width:
                  ((currentEpisodeSkip.op.endSec - currentEpisodeSkip.op.startSec) / duration) *
                    100 +
                  '%'
              }"
            />
            <div
              v-if="currentEpisodeSkip?.ed && duration > 0"
              class="seek-band seek-band-ed"
              :style="{
                left: (currentEpisodeSkip.ed.startSec / duration) * 100 + '%',
                width:
                  ((currentEpisodeSkip.ed.endSec - currentEpisodeSkip.ed.startSec) / duration) *
                    100 +
                  '%'
              }"
            />
          </div>
          <input
            type="range"
            class="seek-input"
            min="0"
            :max="duration || 0"
            step="0.1"
            :value="currentTime"
            @mousedown="onSeekStart"
            @input="onSeekInput"
            @change="onSeekEnd"
            @mousemove="onSeekMouseMove"
            @mouseleave="onSeekMouseLeave"
          />
          <div
            v-show="seekTooltipVisible"
            class="seek-tooltip"
            :style="{ left: seekTooltipLeft + 'px' }"
          >
            {{ seekTooltipTime }}
          </div>
        </div>

        <div class="controls-row">
          <!-- Previous episode -->
          <EpisodeNavButton
            v-if="props.allEpisodes.length > 1"
            direction="prev"
            :disabled="!canPrev || navigating"
            @nav="goToEpisode('prev', 'local')"
          />

          <!-- Play/Pause -->
          <button class="ctrl-btn big" @click="togglePlay" :title="playing ? 'Pause' : 'Play'">
            <svg v-if="!playing" width="30" height="30" viewBox="0 0 24 24" fill="currentColor">
              <path d="M8 5v14l11-7z" />
            </svg>
            <svg v-else width="30" height="30" viewBox="0 0 24 24" fill="currentColor">
              <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
            </svg>
          </button>

          <!-- Next episode -->
          <EpisodeNavButton
            v-if="props.allEpisodes.length > 1"
            direction="next"
            :disabled="!canNext || navigating"
            @nav="onUserNext"
          />

          <!-- Volume -->
          <button class="ctrl-btn" @click="toggleMute" :title="muted ? 'Unmute' : 'Mute'">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              <path
                v-if="muted || volume === 0"
                d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"
              />
              <path
                v-else-if="volume < 0.5"
                d="M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z"
              />
              <path
                v-else
                d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"
              />
            </svg>
          </button>
          <input
            type="range"
            class="volume-slider"
            min="0"
            max="1"
            step="0.01"
            :value="volume"
            @input="onVolumeInput"
          />

          <!-- Time -->
          <span class="time-display">
            {{ formatTime(currentTime) }} / {{ formatTime(duration) }}
          </span>

          <div class="controls-spacer" />

          <!-- Translation selector -->
          <TranslationMenu
            v-if="hasTranslations"
            :open="showTranslationMenu"
            :loading="switchingTranslation"
            :level="translationMenuLevel"
            :selected-type-group="selectedTypeGroup"
            :groups="translationTypeGroups"
            :selected-items="selectedGroupItems"
            :active-translation-id="activeTranslationId"
            :active-downloaded-tr-ids="activeDownloadedTrIds"
            :current-label="currentTranslationLabel"
            @toggle-menu="toggleTranslationMenu()"
            @open-group="openTypeGroup($event)"
            @back-to-types="backToTypes()"
            @select="selectTranslation($event)"
          />

          <!-- Quality selector -->
          <QualityMenu
            v-if="hasQualities && isStreaming"
            :open="showQualityMenu"
            :available-streams="availableStreams"
            :selected-height="selectedHeight"
            @toggle-menu="showQualityMenu = !showQualityMenu"
            @select="selectQuality($event)"
          />

          <!-- Anime4K preset -->
          <Anime4KMenu
            v-if="canUseShaders"
            :open="showPresetMenu"
            :preset="shownPreset"
            :preset-label="shownPreset === 'off' ? 'A4K Off' : presetLabel"
            :quality="mpv.active.value ? anime4kQuality : null"
            :level="mpvLevel"
            :gpu-name="gpuName"
            @toggle-menu="showPresetMenu = !showPresetMenu"
            @select="selectPreset($event)"
            @select-quality="selectShaderQuality($event)"
          />
          <div v-else class="no-gpu-hint" title="WebGPU not available — Anime4K shaders disabled">
            No GPU
          </div>

          <!-- Watch Together (Syncplay) — unavailable on a growing .part:
               Syncplay assumes fixed file identity/size (#63) -->
          <SyncplayMenu
            :open="syncplayMenuOpen"
            :status="syncplayStatus"
            :room-input="syncplayRoomInput"
            :room-users="syncplayRoomUsers"
            :disabled="isPartial"
            @toggle-menu="syncplayMenuOpen = !syncplayMenuOpen"
            @update:room-input="syncplayRoomInput = $event"
            @toggle="toggleSyncplayConnection()"
          />

          <!-- Fullscreen -->
          <button
            class="ctrl-btn"
            @click="toggleFullscreen"
            :title="isFullscreen ? 'Exit fullscreen' : 'Fullscreen'"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              <path
                v-if="!isFullscreen"
                d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"
              />
              <path
                v-else
                d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"
              />
            </svg>
          </button>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.player-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: #000;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: none;
}

.player-overlay:hover {
  cursor: default;
}

.video-wrapper {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* SubtitlesOctopus creates a .libassjs-canvas-parent wrapper after the <video>.
   Override its positioning so it overlays the video instead of pushing layout. */
.video-wrapper :deep(.libassjs-canvas-parent) {
  position: absolute !important;
  inset: 0;
  pointer-events: none;
  z-index: 1;
}

.video-wrapper :deep(.libassjs-canvas) {
  pointer-events: none;
}

.player-video {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.player-video.hidden {
  opacity: 0;
  position: absolute;
}

.player-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  pointer-events: auto;
}

.streaming-banner {
  position: absolute;
  top: 60px;
  left: 50%;
  transform: translateX(-50%);
  background: color-mix(in srgb, var(--accent) 88%, transparent);
  color: var(--accent-ink);
  padding: 7px 16px;
  border-radius: var(--radius-btn);
  font-size: 0.8rem;
  font-weight: 600;
  z-index: 10;
  pointer-events: none;
}

.resume-toast,
.stream-skip-toast,
.prefetch-toast,
.nav-toast,
.syncplay-toast {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  border: 1px solid var(--border);
  color: var(--text);
  padding: 7px 16px;
  border-radius: var(--radius-btn);
  font-size: 0.8rem;
  z-index: 10;
  pointer-events: none;
  backdrop-filter: blur(6px);
}

.resume-toast,
.stream-skip-toast {
  top: 100px;
}

.prefetch-toast {
  top: 140px;
}

.syncplay-toast {
  top: 140px;
  max-width: 60vw;
  text-align: center;
}

/* Below the 140px row: a room-driven walk that dead-ends shows both at once. */
.nav-toast {
  top: 180px;
  max-width: 60vw;
  text-align: center;
}

.mkv-buffering-toast {
  position: absolute;
  top: 100px;
  right: 24px;
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  border: 1px solid var(--border);
  color: var(--text);
  padding: 7px 14px;
  border-radius: var(--radius-btn);
  font-size: 0.8rem;
  z-index: 10;
  pointer-events: none;
  backdrop-filter: blur(6px);
}

.syncplay-paused-by {
  position: absolute;
  top: 72px;
  left: 24px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  color: var(--text);
  padding: 7px 12px;
  border-radius: var(--radius-btn);
  font-size: 0.8rem;
  z-index: 10;
  pointer-events: none;
  border: 1px solid var(--border-strong);
  backdrop-filter: blur(6px);
}

.syncplay-paused-icon {
  font-size: 0.9rem;
  line-height: 1;
}

/* Syncplay button + menu styles moved to player/SyncplayMenu.vue. */

/* Remux overlay */
.remux-overlay {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 20;
}

.remux-modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  padding: 2rem 2.5rem;
  text-align: center;
  min-width: 320px;
  box-shadow: var(--shadow-card);
}

.remux-spinner {
  width: 40px;
  height: 40px;
  border: 3px solid var(--surface-3);
  border-top-color: var(--accent);
  border-radius: 50%;
  margin: 0 auto 1rem;
  animation: remux-spin 0.8s linear infinite;
}

@keyframes remux-spin {
  to {
    transform: rotate(360deg);
  }
}

.remux-title {
  font-family: var(--font-display);
  font-size: 1.1rem;
  font-weight: 700;
  color: var(--text);
  margin-bottom: 0.5rem;
}

.remux-error-title {
  color: var(--st-red);
}

.remux-hint {
  font-size: 0.8rem;
  color: var(--text-3);
  line-height: 1.5;
}

.hevc-prompt-buttons {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-top: 1rem;
}

.mkv-cancel-btn {
  margin-left: 0.75rem;
  background: transparent;
  border: 1px solid var(--st-red);
  color: var(--st-red);
  border-radius: var(--radius-btn);
  padding: 3px 9px;
  cursor: pointer;
  font-size: 0.75rem;
  font-weight: 600;
}

.remux-close-btn {
  margin-top: 1rem;
  background: var(--accent);
  border: none;
  color: var(--accent-ink);
  padding: 9px 24px;
  border-radius: var(--radius-btn);
  cursor: pointer;
  font-size: 0.88rem;
  font-weight: 600;
}

.remux-close-btn:hover {
  background: var(--accent-hover);
}

/* Title-bar styles moved to player/PlayerTitleBar.vue. */

.auto-advance-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 15;
  pointer-events: none;
}

.auto-advance-modal {
  background: rgba(0, 0, 0, 0.8);
  border-radius: 12px;
  padding: 1.5rem 2rem;
  text-align: center;
  pointer-events: auto;
}

.auto-advance-text {
  color: #fff;
  font-size: 1.1rem;
  margin: 0 0 0.8rem 0;
}

.auto-advance-cancel {
  background: rgba(255, 255, 255, 0.15);
  border: 1px solid rgba(255, 255, 255, 0.3);
  color: #fff;
  padding: 6px 20px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 0.85rem;
}

.auto-advance-cancel:hover {
  background: rgba(255, 255, 255, 0.25);
}

/* Controls bar.
 *
 * z-index is load-bearing (#220), not decoration. `z-index` + `position`
 * makes this bar a *stacking context*, so the four `.preset-menu` dropdowns
 * that pop up out of it (Anime4K / Sync / Translation / Quality, all styled
 * by assets/player-menus.css) are trapped at the bar's level no matter what
 * z-index they declare for themselves — the bar is the only lever. At the
 * old `5` they painted under `.skip-button-overlay` (12), which covered
 * menu rows and stole clicks meant for them. See the overlay stacking table
 * in docs/player.md before changing this number: it must stay above the
 * skip button (12) and below `.auto-advance-overlay` (15) / `.remux-overlay`
 * (20). Sitting above the skip button is also why the button is offset to
 * clear this bar's box — see `.skip-button-overlay`. */
.controls-bar {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  background: linear-gradient(0deg, rgba(0, 0, 0, 0.82) 0%, transparent 100%);
  padding: 40px 24px 20px;
  z-index: 13;
}

/* Seek bar */
.seek-container {
  position: relative;
  /* Confines `.seek-knob` (2) and `.seek-band` (1) to this row (#445). Without
     a stacking context here, neither this rule nor `.seek-track` makes one
     (both positioned, both `z-index: auto`), so those two values were compared
     at `.controls-bar`'s level — where a positive z-index paints later than
     `auto` whatever the tree order, and so over the open `.preset-menu`
     dropdowns, which carry none by design (#220). */
  isolation: isolate;
  height: 16px;
  display: flex;
  align-items: center;
  margin-bottom: 16px;
}

.seek-track {
  position: absolute;
  left: 0;
  right: 0;
  height: 5px;
  background: rgba(255, 255, 255, 0.2);
  border-radius: 999px;
  pointer-events: none;
}

.seek-buffered {
  position: absolute;
  height: 100%;
  background: rgba(255, 255, 255, 0.28);
  border-radius: 999px;
}

/* Growing .part (#63): how much of the file is on disk. Display-only —
   sits under the buffered fill, tinted like the downloads UI. */
.seek-downloaded {
  position: absolute;
  height: 100%;
  background: color-mix(in srgb, var(--st-blue, #4a9eda) 45%, transparent);
  border-radius: 999px;
}

.seek-progress {
  position: absolute;
  height: 100%;
  background: var(--accent);
  border-radius: 999px;
}

.seek-knob {
  position: absolute;
  top: 50%;
  width: 14px;
  height: 14px;
  margin-left: -7px;
  border-radius: 50%;
  background: #fff;
  transform: translateY(-50%);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
  pointer-events: none;
  z-index: 2;
}

.seek-band {
  position: absolute;
  top: 0;
  height: 100%;
  border-radius: 2px;
  pointer-events: none;
  /* Sits above buffered/progress fills so the band tint is visible regardless
     of playback position. It paints *above* `.seek-input` too, which declares
     no z-index — clicks still seek because the band is `pointer-events: none`,
     not because of any stacking order. Confined to the row by
     `.seek-container`'s isolation (#445). */
  z-index: 1;
  opacity: 0.55;
  transition: opacity 0.15s;
}

.seek-container:hover .seek-band {
  opacity: 0.8;
}

.seek-band-op {
  background: var(--st-green);
}

.seek-band-ed {
  background: var(--st-blue);
}

/* Skip OP/ED overlay button — anchored bottom-right of the player so it
   doesn't obscure the seek bar but is still mouse-reachable while paused.

   `bottom` must clear the controls bar's whole box, not just look like it
   does (#220). Both boxes are `position: absolute` children of
   `.player-overlay`, so the two `bottom` values measure from the same edge,
   and the bar is 130px tall: 40 top padding + 16 seek-container height + 16
   seek margin + 38 controls-row (the `.ctrl-btn.big` play button: 4px
   padding around a 30px svg) + 20 bottom padding. At the old 120px the bar
   overlapped the button's lower ~10px. That cost nothing while the bar was
   below the button, but the bar now paints *above* it, and `.controls-bar`
   carries `@click.stop` with no `pointer-events: none` — the overlap would
   be an invisible dead strip on a live button (the gradient is ~0.06 alpha
   up there). 145px leaves 15px of clearance. The
   `player-overlay-stacking` test pins both the ordering and this sum. */
.skip-button-overlay {
  position: absolute;
  right: 32px;
  bottom: 145px;
  z-index: 12;
  display: inline-flex;
  align-items: center;
  background: rgba(255, 255, 255, 0.92);
  color: #111;
  border: none;
  border-radius: var(--radius-btn);
  padding: 12px 22px;
  font-size: 0.9rem;
  font-weight: 700;
  cursor: pointer;
  gap: 8px;
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.5);
  transition:
    background 0.15s var(--ease),
    transform 0.15s var(--ease);
}

.skip-button-overlay:hover {
  background: #fff;
  transform: translateY(-1px);
}

.seek-input {
  position: absolute;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
  -webkit-appearance: none;
  appearance: none;
}

/* Zero-width thumb keeps the input's click-to-value mapping linear so it
   matches the seek tooltip's `x / width * duration` math. With the browser's
   default ~16px thumb, the input clamps the value range to the thumb's
   reachable center positions — at the right edge of a 1000px bar that's a
   ~10s offset for a 1420s episode, which manifests as "tooltip says 22:18 but
   click lands at 22:25". */
.seek-input::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 0;
  height: 0;
  border: 0;
}
.seek-input::-moz-range-thumb {
  width: 0;
  height: 0;
  border: 0;
}

.seek-container:hover .seek-track {
  height: 6px;
}

.seek-tooltip {
  position: absolute;
  top: -30px;
  transform: translateX(-50%);
  background: rgba(0, 0, 0, 0.88);
  color: #fff;
  font-family: var(--font-data);
  font-size: 0.72rem;
  font-variant-numeric: tabular-nums;
  padding: 3px 7px;
  border-radius: var(--radius-btn);
  pointer-events: none;
  white-space: nowrap;
  user-select: none;
}

/* Controls row */
.controls-row {
  display: flex;
  align-items: center;
  gap: 14px;
}

/* `.pctrl` from the mock — transparent, opacity-only hover, no box. */
.ctrl-btn {
  background: none;
  border: none;
  color: #fff;
  cursor: pointer;
  padding: 4px;
  display: grid;
  place-items: center;
  font-size: 0.8rem;
  font-weight: 600;
  opacity: 0.86;
  transition: opacity 0.15s var(--ease);
}

.ctrl-btn:hover {
  opacity: 1;
}

.ctrl-btn.big svg {
  width: 30px;
  height: 30px;
}

.volume-slider {
  width: 80px;
  height: 5px;
  -webkit-appearance: none;
  appearance: none;
  background: rgba(255, 255, 255, 0.25);
  border-radius: 999px;
  cursor: pointer;
}

.volume-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: #fff;
  cursor: pointer;
}

.volume-slider::-moz-range-thumb {
  width: 13px;
  height: 13px;
  border: 0;
  border-radius: 50%;
  background: #fff;
  cursor: pointer;
}

.time-display {
  color: rgba(255, 255, 255, 0.82);
  font-family: var(--font-data);
  font-size: 0.82rem;
  font-variant-numeric: tabular-nums;
  user-select: none;
}

.controls-spacer {
  flex: 1;
}

/* Anime4K + Translation + Syncplay menu styles moved to
 * player/Anime4KMenu.vue, player/TranslationMenu.vue,
 * player/SyncplayMenu.vue. Shared `.preset-*` and `.ctrl-btn` base rules
 * live in assets/player-menus.css, imported via `<style scoped src>` by
 * each child component. The PlayerView controls bar still uses `.ctrl-btn`
 * directly on the play/pause/volume/fullscreen buttons — keep the rule
 * here as well so the parent's scoped scope sees it. */
.no-gpu-hint {
  color: var(--text-3);
  font-size: 0.7rem;
  font-weight: 600;
  padding: 0 4px;
}

/* Transitions */
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
