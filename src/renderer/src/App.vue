<script setup lang="ts">
import { computed, ref, nextTick, onMounted, onBeforeUnmount, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useLibraryStore } from './stores/library';
import { usePlayerStore } from './stores/player';
import { usePlayerEngineStore } from './stores/player-engine';
import { useSettingsStore } from './stores/settings';
import { useSyncplayStore } from './stores/syncplay';
import { useShikimoriStore } from './stores/shikimori';
import { useKeyboardShortcuts, type ShortcutAction } from './composables/keyboard-shortcuts';
import { shownName } from './composables/use-title-language';
import { useNavInputs } from './composables/use-nav-inputs';
import { useTitlePeek } from './composables/use-title-peek';
import Sidebar from './components/shared/Sidebar.vue';
import CleanupModal from './components/shared/CleanupModal.vue';
import StartupNoticeBanner from './components/shared/StartupNoticeBanner.vue';
import SearchView from './components/views/SearchView.vue';
import LibraryView from './components/views/LibraryView.vue';
import SettingsView from './components/views/SettingsView.vue';
import DownloadsView from './components/views/DownloadsView.vue';
import WatchTogetherView from './components/views/WatchTogetherView.vue';
import AnimeDetailView from './components/views/AnimeDetailView.vue';
import TrackerListView from './components/views/TrackerListView.vue';
import ActivityHistoryView from './components/views/ActivityHistoryView.vue';
import FriendsActivityView from './components/views/FriendsActivityView.vue';
import CalendarView from './components/views/CalendarView.vue';
import RecommendationsView from './components/views/RecommendationsView.vue';
import HomeView from './components/views/HomeView.vue';
import PlayerView from './components/views/PlayerView.vue';
import OpenLibraryDialog from './components/shared-library/OpenLibraryDialog.vue';
import DuplicatePrompt from './components/shared-library/DuplicatePrompt.vue';
import SyncToast from './components/sync/SyncToast.vue';
import ConflictReviewSheet from './components/sync/ConflictReviewSheet.vue';
import SyncHistory from './components/sync/SyncHistory.vue';
import ReconcileToast from './components/trackers/ReconcileToast.vue';
import PrepareOfflinePanel from './components/settings/PrepareOfflinePanel.vue';
import { usePrepareOfflineStore } from './stores/prepare-offline';
import { foundText, newerReplicaText, useSharedLibrariesStore } from './stores/shared-libraries';
import { useSyncStore } from './stores/sync';
import { useTrackersStore } from './stores/trackers';
import { formatBytes } from './utils';

const libraryStore = useLibraryStore();
const playerStore = usePlayerStore();
const settingsStore = useSettingsStore();
const shikimoriStore = useShikimoriStore();
// Created here for its first status: a player that opens in a room has to know.
useSyncplayStore();
// Shared Libraries found on a newly mounted drive (#581): one toast per drive.
const sharedLibraries = useSharedLibrariesStore();
const { found: foundLibraries, openingFound, newerReplicas } = storeToRefs(sharedLibraries);
// An older copy's newer copy reappeared (#789): the toast after the found one, never a switch on its own.
const newerToast = computed(() =>
  !cleanupToast.value && foundLibraries.value.length === 0 ? (newerReplicas.value[0] ?? null) : null
);
// The merge's toast, review sheet and history (#585), over any view.
const syncStore = useSyncStore();
const { reviewOpen, history: syncHistory } = storeToRefs(syncStore);
const { panelOpen: prepareOfflinePanelOpen } = storeToRefs(usePrepareOfflineStore());
// A reconcile review that finished in the background (#774): the bottom slot's third toast.
const { anyReconcileFinished } = storeToRefs(useTrackersStore());

function showFoundLibrary(): void {
  openingFound.value = null;
  sharedLibraries.focusTab = true;
  libraryStore.navigate('library');
}
const { currentView, activeAnimeId, activeFocusEpisodeInt } = storeToRefs(libraryStore);
const { playerState, openSeq, animePrefs } = storeToRefs(playerStore);
const { shortcuts, ffmpegDownloading, ffmpegProgress, ffmpegError } = storeToRefs(settingsStore);

const searchViewRef = ref<InstanceType<typeof SearchView> | null>(null);

// The views behind an open player are inert, which blurs the control that opened
// it. Hand focus back to that control once the player closes and the inert has
// lifted, so a keyboard user resumes where they were instead of at <body>.
let playerOpener: HTMLElement | null = null;
watch(playerState, (next, prev) => {
  if (next && !prev) {
    const el = document.activeElement;
    playerOpener = el instanceof HTMLElement && el !== document.body ? el : null;
  } else if (!next && prev) {
    const el = playerOpener;
    playerOpener = null;
    // Only from <body>: a dialog painted above the player that holds focus
    // keeps it.
    if (el)
      void nextTick(() => {
        if (el.isConnected && document.activeElement === document.body) el.focus();
      });
  }
});

// Reload shortcuts when leaving the settings view in case the user rebound any.
watch(currentView, (next, prev) => {
  if (prev === 'settings' && next !== 'settings') void settingsStore.loadShortcuts();
});

useKeyboardShortcuts({
  bindings: shortcuts,
  suppressWhen: playerState,
  onAction: (action: ShortcutAction) => {
    switch (action) {
      case 'back':
        if (activeAnimeId.value) libraryStore.goBackOrRoot();
        break;
      case 'focusSearch':
        libraryStore.navigateToRoot('search');
        nextTick(() => searchViewRef.value?.focusInput());
        break;
      case 'goDownloads':
        libraryStore.navigate('downloads');
        break;
    }
  }
});

// Back/Forward (#805). Called after useKeyboardShortcuts on purpose: its keydown
// listener goes on the window after that one's, so a `back` rebound to
// Alt+ArrowLeft is already handled (defaultPrevented) and moves once.
useNavInputs({
  suppressWhen: playerState,
  onNav: (dir) => (dir === 'back' ? libraryStore.goBack() : libraryStore.goForward())
});
useTitlePeek({ suppressWhen: playerState });

// Cleanup prompt (the primary tracker's "completed" transition, user changes only)
const cleanupToast = ref<{
  animeId: number;
  animeName: string;
  names?: TitleNames;
  bytes: number;
  files: number;
  loading: boolean;
} | null>(null);
const cleanupModal = ref<{ animeId: number; animeName: string; names?: TitleNames } | null>(null);
let cleanupToastTimer: ReturnType<typeof setTimeout> | null = null;

function dismissCleanupToast(): void {
  if (cleanupToastTimer) {
    clearTimeout(cleanupToastTimer);
    cleanupToastTimer = null;
  }
  cleanupToast.value = null;
}

async function handleCleanupPrompt(data: {
  animeId: number;
  animeName: string;
  names?: TitleNames;
  malId: number;
}): Promise<void> {
  dismissCleanupToast();
  cleanupToast.value = {
    animeId: data.animeId,
    animeName: data.animeName,
    names: data.names,
    bytes: 0,
    files: 0,
    loading: true
  };
  cleanupToastTimer = setTimeout(dismissCleanupToast, 30000);
  try {
    const size = await window.api.cleanupGetSize(data.animeId, data.animeName);
    if (cleanupToast.value && cleanupToast.value.animeId === data.animeId) {
      cleanupToast.value.bytes = size.bytes;
      cleanupToast.value.files = size.files;
      cleanupToast.value.loading = false;
    }
  } catch {
    if (cleanupToast.value && cleanupToast.value.animeId === data.animeId) {
      cleanupToast.value.loading = false;
    }
  }
}

function openCleanupModalFromToast(): void {
  if (!cleanupToast.value) return;
  cleanupModal.value = {
    animeId: cleanupToast.value.animeId,
    animeName: cleanupToast.value.animeName,
    names: cleanupToast.value.names
  };
  dismissCleanupToast();
}

async function snoozeCleanupFromToast(): Promise<void> {
  if (!cleanupToast.value) return;
  const id = cleanupToast.value.animeId;
  dismissCleanupToast();
  try {
    await window.api.cleanupSetSnoozed(id, true);
  } catch {
    /* ignore */
  }
}

function closeCleanupModal(): void {
  cleanupModal.value = null;
}

let unsubCleanupPrompt: Unsubscribe | null = null;

onMounted(async () => {
  void usePlayerEngineStore().load();
  await settingsStore.loadShortcuts();
  await shikimoriStore.refreshUser();
  unsubCleanupPrompt = window.api.onCleanupPrompt(handleCleanupPrompt);
  // Expose test hook for Playwright screenshot script
  (window as any).__openTestPlayer = (payload: Parameters<typeof playerStore.openPlayer>[0]) =>
    playerStore.openPlayer(payload);
});

onBeforeUnmount(() => {
  unsubCleanupPrompt?.();
  if (cleanupToastTimer) clearTimeout(cleanupToastTimer);
});
</script>

<template>
  <div class="app">
    <!-- Out of the Tab order while the player covers them (#790). -->
    <Sidebar :inert="!!playerState" />
    <div class="app-main" :inert="!!playerState">
      <!-- Why this launch didn't start from its config.json (#648); above every view. -->
      <StartupNoticeBanner />
      <div class="app-views">
        <AnimeDetailView
          v-if="activeAnimeId"
          :key="activeAnimeId"
          :anime-id="activeAnimeId"
          :initial-prefs="animePrefs[activeAnimeId]"
          :focus-episode-int="activeFocusEpisodeInt"
        />
        <HomeView v-show="currentView === 'home' && !activeAnimeId" />
        <SearchView ref="searchViewRef" v-show="currentView === 'search' && !activeAnimeId" />
        <LibraryView v-if="currentView === 'library' && !activeAnimeId" />
        <TrackerListView v-show="currentView === 'tracker-list' && !activeAnimeId" />
        <ActivityHistoryView v-show="currentView === 'activity-history' && !activeAnimeId" />
        <FriendsActivityView v-show="currentView === 'friends' && !activeAnimeId" />
        <CalendarView v-if="currentView === 'calendar' && !activeAnimeId" />
        <RecommendationsView v-if="currentView === 'recommendations' && !activeAnimeId" />
        <SettingsView v-if="currentView === 'settings'" />
        <DownloadsView v-if="currentView === 'downloads'" />
        <WatchTogetherView v-if="currentView === 'watch-together'" />
      </div>
    </div>
    <!-- One instance per open request (#790): a second open while one plays remounts. -->
    <PlayerView
      v-if="playerState"
      :key="openSeq"
      :file-path="playerState.filePath"
      :stream-url="playerState.streamUrl"
      :subtitle-content="playerState.subtitleContent"
      :anime-name="playerState.animeName"
      :names="playerState.names"
      :episode-label="playerState.episodeLabel"
      :available-streams="playerState.availableStreams"
      :translation-id="playerState.translationId"
      :translations="playerState.translations"
      :downloaded-tr-ids="playerState.downloadedTrIds"
      :all-episodes="playerState.allEpisodes"
      :episode-index="playerState.episodeIndex"
      :anime-id="playerState.animeId"
      :mal-id="playerState.malId"
      :attached-library-id="playerState.attachedLibraryId"
      @close="playerStore.closePlayer()"
    />
    <CleanupModal
      v-if="cleanupModal"
      :anime-id="cleanupModal.animeId"
      :anime-name="cleanupModal.animeName"
      :names="cleanupModal.names"
      @closed="closeCleanupModal"
    />
    <div v-if="cleanupToast" class="cleanup-toast">
      <div class="cleanup-toast-body">
        <div class="cleanup-toast-title">
          ✓ You finished «{{ shownName(cleanupToast.animeName, cleanupToast.names) }}»
        </div>
        <div class="cleanup-toast-size">
          <template v-if="cleanupToast.loading">Calculating size…</template>
          <template v-else-if="cleanupToast.files === 0">No local files</template>
          <template v-else
            >{{ cleanupToast.files }} file{{ cleanupToast.files === 1 ? '' : 's' }} ·
            {{ formatBytes(cleanupToast.bytes) }} on disk</template
          >
        </div>
      </div>
      <div class="cleanup-toast-actions">
        <button class="cleanup-toast-btn primary" @click="openCleanupModalFromToast">
          Cleanup files
        </button>
        <button class="cleanup-toast-btn" @click="dismissCleanupToast">Keep</button>
        <button class="cleanup-toast-btn subtle" @click="snoozeCleanupFromToast">
          Don't ask for this show
        </button>
      </div>
    </div>
    <div
      v-if="foundLibraries.length > 0 && !cleanupToast"
      class="cleanup-toast"
      data-testid="library-found-toast"
    >
      <div class="cleanup-toast-body">
        <div class="cleanup-toast-title">{{ foundText(foundLibraries[0]) }}</div>
      </div>
      <div class="cleanup-toast-actions">
        <button
          class="cleanup-toast-btn primary"
          data-testid="found-open"
          @click="sharedLibraries.openFound(foundLibraries[0])"
        >
          Open
        </button>
        <button class="cleanup-toast-btn" @click="sharedLibraries.dropFound(foundLibraries[0])">
          Not now
        </button>
        <button
          class="cleanup-toast-btn subtle"
          data-testid="found-dont-ask"
          @click="sharedLibraries.dontAskFound(foundLibraries[0])"
        >
          Don't ask for this drive
        </button>
      </div>
    </div>
    <div
      v-if="newerToast && newerToast.olderCopy"
      class="cleanup-toast"
      data-testid="newer-copy-toast"
    >
      <div class="cleanup-toast-body">
        <div class="cleanup-toast-title">
          {{ newerReplicaText(newerToast.name, newerToast.olderCopy) }}
        </div>
      </div>
      <div class="cleanup-toast-actions">
        <button
          class="cleanup-toast-btn primary"
          data-testid="newer-switch-back"
          @click="sharedLibraries.switchToNewest(newerToast.libraryId)"
        >
          Switch back
        </button>
        <button
          class="cleanup-toast-btn"
          data-testid="newer-not-now"
          @click="sharedLibraries.dropNewer(newerToast.libraryId)"
        >
          Not now
        </button>
      </div>
    </div>
    <ReconcileToast
      :blocked="!!cleanupToast || foundLibraries.length > 0 || newerReplicas.length > 0"
    />
    <OpenLibraryDialog
      v-if="openingFound"
      :found="openingFound"
      @close="openingFound = null"
      @show="showFoundLibrary"
    />
    <!-- A copy to this PC asks about an episode this PC already has (#579), over any view. -->
    <DuplicatePrompt />
    <SyncToast
      :raised="
        !!cleanupToast ||
        foundLibraries.length > 0 ||
        newerReplicas.length > 0 ||
        anyReconcileFinished
      "
    />
    <ConflictReviewSheet v-if="reviewOpen" />
    <SyncHistory v-if="syncHistory" />
    <!-- Prepare for offline (#592): opened from Settings or a missing-ffmpeg banner. -->
    <PrepareOfflinePanel v-if="prepareOfflinePanelOpen" />
    <div v-if="ffmpegDownloading || ffmpegError" class="ffmpeg-overlay">
      <div v-if="ffmpegError" class="ffmpeg-modal">
        <p class="ffmpeg-title">ffmpeg install failed</p>
        <p class="ffmpeg-error">{{ ffmpegError }}</p>
        <p class="ffmpeg-hint">Merging video and subtitles stays unavailable until this works.</p>
        <button class="ffmpeg-dismiss" @click="settingsStore.clearFfmpegError()">Dismiss</button>
      </div>
      <div v-else class="ffmpeg-modal">
        <div class="ffmpeg-spinner"></div>
        <p class="ffmpeg-title">Downloading ffmpeg...</p>
        <div class="ffmpeg-progress-bar">
          <div class="ffmpeg-progress-fill" :style="{ width: ffmpegProgress + '%' }"></div>
        </div>
        <p class="ffmpeg-percent">{{ ffmpegProgress }}%</p>
        <p class="ffmpeg-hint">Required for merging video and subtitles</p>
      </div>
    </div>
  </div>
</template>

<style>
/* Base reset, body, scrollbar, and `.app` now live in assets/theme.css
   (the shared token foundation, #161). What stays here is App.vue-local
   chrome — the ffmpeg first-launch overlay and the cleanup toast. */
.app-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
}

.app-views {
  flex: 1;
  display: flex;
  min-height: 0;
}

.placeholder {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  font-size: 1.2rem;
}

.ffmpeg-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
}

.ffmpeg-modal {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  padding: 2rem 2.5rem;
  text-align: center;
  min-width: 320px;
}

.ffmpeg-spinner {
  width: 40px;
  height: 40px;
  border: 3px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  margin: 0 auto 1rem;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.ffmpeg-title {
  font-size: 1.1rem;
  font-weight: 600;
  margin-bottom: 1rem;
}

.ffmpeg-progress-bar {
  width: 100%;
  height: 6px;
  background: var(--surface-3);
  border-radius: 3px;
  overflow: hidden;
}

.ffmpeg-progress-fill {
  height: 100%;
  background: var(--accent);
  border-radius: 3px;
  transition: width 0.3s ease;
}

.ffmpeg-percent {
  margin-top: 0.5rem;
  font-size: 0.9rem;
  color: var(--text-2);
}

.ffmpeg-hint {
  margin-top: 0.5rem;
  font-size: 0.75rem;
  color: var(--text-3);
}

.ffmpeg-error {
  max-width: 420px;
  margin: 0 auto;
  font-size: 0.85rem;
  line-height: 1.5;
  color: var(--text-2);
  text-align: left;
  white-space: pre-wrap;
}

.ffmpeg-dismiss {
  margin-top: 1.25rem;
  padding: 0.5rem 1.25rem;
  background: var(--surface-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-btn);
  color: var(--text);
  font-size: 0.85rem;
  cursor: pointer;
}

.ffmpeg-dismiss:hover {
  background: var(--surface-2);
}

.cleanup-toast {
  position: fixed;
  right: 20px;
  bottom: 20px;
  width: 360px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-card);
  padding: 14px 16px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
  z-index: 8000;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cleanup-toast-title {
  font-size: 0.92rem;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 4px;
}

.cleanup-toast-size {
  font-size: 0.8rem;
  color: var(--text-2);
}

.cleanup-toast-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.cleanup-toast-btn {
  padding: 5px 10px;
  font-size: 0.78rem;
  border-radius: var(--radius-btn);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
}

.cleanup-toast-btn:hover {
  background: var(--surface-2);
}

.cleanup-toast-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}

.cleanup-toast-btn.primary:hover {
  background: var(--accent-hover);
}

.cleanup-toast-btn.subtle {
  color: var(--text-3);
  border-color: transparent;
}

.cleanup-toast-btn.subtle:hover {
  color: var(--text-2);
}
</style>
