<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { TRACKER_LABELS } from '@shared/trackers/labels';
import { useLibraryStore, type LibraryView } from '../../stores/library';
import {
  labelOf,
  reconcileSentText,
  useTrackersStore,
  type ReconcileTargetProgress,
  type TrackerSyncBreakdownRow
} from '../../stores/trackers';
import { useDownloadsStore } from '../../stores/downloads';
import { useOfflineStore } from '../../stores/offline';
import SidebarUpdateBanner from './SidebarUpdateBanner.vue';
import { navShortcutLabel } from '../../composables/use-nav-inputs';
import { anyConnectedSource, resolvedSourceRenders } from './view-sources';

const libraryStore = useLibraryStore();
const trackersStore = useTrackersStore();
const downloadsStore = useDownloadsStore();
const offlineStore = useOfflineStore();
const { currentView, canGoBack, canGoForward } = storeToRefs(libraryStore);

// A view's item returns to the title last open there (#111). Re-clicking the
// active item goes to the view's root, as a browser's link to the current
// section does (#805).
function onNavItem(view: LibraryView): void {
  if (view === currentView.value) libraryStore.navigateToRoot(view);
  else libraryStore.navigate(view);
}
const {
  accounts,
  primary,
  connected,
  anyAccount,
  aggregateSyncState,
  reconcileBackground,
  reconcileTargets,
  reconcileStates
} = storeToRefs(trackersStore);
const { groups } = storeToRefs(downloadsStore);
const { isOffline, isManual, retrying } = storeToRefs(offlineStore);

// Offline pill (#567). Auto mode: a click probes now instead of waiting out the
// backoff. Manual mode: a click turns Work offline off.
const offlineLabel = computed(() => (isManual.value ? 'Offline (manual)' : 'Offline'));
const offlineTitle = computed(() =>
  isManual.value
    ? 'Work offline is on. Click to go online.'
    : 'The servers are unreachable. Click to check again now.'
);
function onOfflinePill(): void {
  if (isManual.value) void offlineStore.setManual(false);
  else void offlineStore.retry();
}

type MenuItem = { id: LibraryView; label: string; icon: string };

// Download icon — reused for the logo mark and the Downloads nav item.
const downloadIcon =
  'M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3';

const primaryItems: MenuItem[] = [
  {
    id: 'home',
    label: 'Home',
    icon: 'M2.25 12l8.954-8.955c.44-.439 1.152-.439 1.591 0L21.75 12M4.5 9.75v10.125c0 .621.504 1.125 1.125 1.125H9.75v-4.875c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21h4.125c.621 0 1.125-.504 1.125-1.125V9.75M8.25 21h8.25'
  },
  {
    id: 'search',
    label: 'Search',
    icon: 'M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z'
  },
  { id: 'downloads', label: 'Downloads', icon: downloadIcon },
  {
    id: 'watch-together',
    label: 'Watch Together',
    icon: 'M6 20.25h12m-7.5-3v3m3-3v3m-10.125-3h17.25c.621 0 1.125-.504 1.125-1.125V4.875c0-.621-.504-1.125-1.125-1.125H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125z'
  },
  {
    id: 'library',
    label: 'Library',
    icon: 'M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25'
  }
];

const listIcon =
  'M3.75 12h16.5m-16.5 3.75h16.5M3.75 19.5h16.5M5.625 4.5h12.75a1.875 1.875 0 010 3.75H5.625a1.875 1.875 0 010-3.75z';

// The tracker-backed views, in the group's order after the list page.
const trackerViewItems: MenuItem[] = [
  {
    id: 'activity-history',
    label: 'History',
    icon: 'M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z'
  },
  {
    id: 'recommendations',
    label: 'For You',
    icon: 'M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456zM16.894 20.567L16.5 21.75l-.394-1.183a2.25 2.25 0 00-1.423-1.423L13.5 18.75l1.183-.394a2.25 2.25 0 001.423-1.423l.394-1.183.394 1.183a2.25 2.25 0 001.423 1.423l1.183.394-1.183.394a2.25 2.25 0 00-1.423 1.423z'
  },
  {
    id: 'friends',
    label: 'Friends',
    icon: 'M15 19.128a9.38 9.38 0 002.625.372 9.337 9.337 0 004.121-.952 4.125 4.125 0 00-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 018.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0111.964-3.07M12 6.375a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zm8.25 2.25a2.625 2.625 0 11-5.25 0 2.625 2.625 0 015.25 0z'
  },
  {
    id: 'calendar',
    label: 'Calendar',
    icon: 'M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5'
  }
];

const settingsItem: MenuItem = {
  id: 'settings',
  label: 'Settings',
  icon: 'M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.325.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.241-.438.613-.43.992a6.759 6.759 0 010 .255c-.008.378.137.75.43.991l1.004.827c.424.35.534.955.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.991a6.932 6.932 0 010-.255c.007-.38-.138-.751-.43-.992l-1.004-.827a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.28z M15 12a3 3 0 11-6 0 3 3 0 016 0z'
};

// The "Lists" group (#707). The list page is named after the primary, so a
// Shikimori-only user still reads "Shikimori". The other items show only for
// a view that can render a connected tracker (`view-sources.ts`).
function itemVisible(id: LibraryView): boolean {
  switch (id) {
    // CalendarView reads `featureSource('calendar')` since #709, and
    // RecommendationsView `featureSource('forYou')` since #711.
    case 'calendar':
      return resolvedSourceRenders('calendar', trackersStore.featureSource('calendar'));
    case 'recommendations':
      return resolvedSourceRenders('forYou', trackersStore.featureSource('forYou'));
    case 'activity-history':
      return anyConnectedSource('history', connected.value);
    case 'friends':
      return anyConnectedSource('friends', connected.value);
    default:
      return true;
  }
}

const listsItems = computed<MenuItem[]>(() => {
  const listTracker = primary.value ?? connected.value[0] ?? null;
  const listItem: MenuItem = {
    id: 'tracker-list',
    label: listTracker ? TRACKER_LABELS[listTracker] : 'Lists',
    icon: listIcon
  };
  return [listItem, ...trackerViewItems.filter((item) => itemVisible(item.id))];
});

// Active downloads + subtitles still in flight — surfaced as the count pill.
const downloadCount = computed(
  () =>
    groups.value.filter((g) =>
      [g.video, g.subtitle].some(
        (item) => item != null && (item.status === 'downloading' || item.status === 'queued')
      )
    ).length
);

// The chip is the primary account's (#699): for a Shikimori-only user, today's.
const user = computed(
  () => accounts.value.find((a) => a.trackerId === primary.value)?.user ?? null
);
const userInitial = computed(() => user.value?.nickname?.charAt(0).toUpperCase() ?? '?');

// The worst state across the connected trackers, pending counts summed, so
// pending changes or an in-flight sync never read as a green "Synced".
const syncLabel = computed(() => aggregateSyncState.value.label);
const fullySynced = computed(() => aggregateSyncState.value.state === 'synced');
// Gated on `sessionExpired` alone, not `&& queueLength > 0`: with an empty queue
// the drain returns immediately and never runs, so an expired user with nothing
// pending would otherwise get no indication anywhere (#244).
const sessionExpired = computed(() => aggregateSyncState.value.state === 'session-expired');
const syncRows = computed(() => aggregateSyncState.value.trackers);
// One tracker: the chip as it always was. Two or more: it opens the breakdown.
const multiTracker = computed(() => syncRows.value.length >= 2);
// One tracker that needs the user in Settings: the chip is the deep link.
const needsSettings = computed(
  () => sessionExpired.value || aggregateSyncState.value.state === 'needs-setup'
);

function rowTitle(row: TrackerSyncBreakdownRow): string {
  const name = TRACKER_LABELS[row.trackerId];
  return row.state === 'session-expired'
    ? `${name} rejected the stored session — sign in again`
    : `${name} needs setup — open Settings`;
}

// ---- The 2+-tracker popover -------------------------------------------------
const popoverOpen = ref(false);
const chipRef = ref<HTMLButtonElement | null>(null);
const popoverRef = ref<HTMLElement | null>(null);

function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') closePopover();
}
function onDocPointerdown(e: Event): void {
  const target = e.target as Node | null;
  if (target && (popoverRef.value?.contains(target) || chipRef.value?.contains(target))) return;
  closePopover({ outside: true });
}
function unlisten(): void {
  document.removeEventListener('keydown', onDocKeydown);
  document.removeEventListener('pointerdown', onDocPointerdown, true);
}

function openPopover(): void {
  popoverOpen.value = true;
  document.addEventListener('keydown', onDocKeydown);
  document.addEventListener('pointerdown', onDocPointerdown, true);
}
function closePopover(opts: { outside?: boolean } = {}): void {
  if (!popoverOpen.value) return;
  popoverOpen.value = false;
  unlisten();
  if (!opts.outside) {
    void nextTick(() => chipRef.value?.focus());
    return;
  }
  // An outside click: the press's own focus change lands after this handler,
  // so look once it has. A click on another control keeps its focus; a click
  // on nothing focusable returns focus to the chip.
  setTimeout(() => {
    const active = document.activeElement;
    if (!active || active === document.body) chipRef.value?.focus();
  });
}
function togglePopover(): void {
  if (popoverOpen.value) closePopover();
  else openPopover();
}
// Settings › Trackers, scrolled to that tracker's card (#700).
function openTrackerSettings(trackerId: TrackerId): void {
  closePopover();
  libraryStore.navigateToSettingsTab('trackers', trackerId);
}

// ---- Reviews sending in the background (#774) -------------------------------
// One row per review, then one line per target still sending. A review needs
// two connected trackers, so the popover is always there for it.
const backgroundReviews = computed(() =>
  reconcileBackground.value.map((id) => {
    const against = reconcileStates.value[id]?.primary ?? primary.value;
    const targets = Object.entries(reconcileTargets.value[id] ?? {}) as [
      TrackerId,
      ReconcileTargetProgress
    ][];
    return {
      id,
      title: `Reviewing ${TRACKER_LABELS[id]}${against ? ` vs ${TRACKER_LABELS[against]} (primary)` : ''}`,
      lines: targets
        .filter(([, t]) => !t.final)
        .map(([target, t]) => ({
          trackerId: target,
          text: `${TRACKER_LABELS[target]}: ${reconcileSentText(t)}`
        }))
    };
  })
);
const stopping = ref<TrackerId | null>(null);

// Settings › Trackers, as the tracker rows' links go, with the review's sheet open.
function openReview(id: TrackerId): void {
  closePopover();
  libraryStore.navigateToSettingsTab('trackers', id);
  void trackersStore.openReconcileSheet(id);
}

async function stopReview(id: TrackerId): Promise<void> {
  stopping.value = null;
  await trackersStore.cancelReconcile(id).catch(() => {});
}

watch(multiTracker, (multi) => {
  if (!multi) closePopover();
});
onBeforeUnmount(unlisten);
</script>

<template>
  <aside class="sidebar">
    <div class="logo">
      <div class="logo-mark">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
          <path stroke-linecap="round" stroke-linejoin="round" :d="downloadIcon" />
        </svg>
      </div>
      <div class="logo-text">
        <span class="name">Anime DL</span>
        <span class="sub">smotret-anime</span>
      </div>
      <div class="nav-history">
        <button
          type="button"
          data-testid="nav-back"
          aria-label="Back"
          :title="`Back (${navShortcutLabel('back')})`"
          :disabled="!canGoBack"
          @click="libraryStore.goBack()"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18"
            />
          </svg>
        </button>
        <button
          type="button"
          data-testid="nav-forward"
          aria-label="Forward"
          :title="`Forward (${navShortcutLabel('forward')})`"
          :disabled="!canGoForward"
          @click="libraryStore.goForward()"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3"
            />
          </svg>
        </button>
      </div>
    </div>

    <nav class="nav-group">
      <button
        v-for="item in primaryItems"
        :key="item.id"
        class="nav-item"
        :class="{ active: currentView === item.id }"
        @click="onNavItem(item.id)"
      >
        <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <path stroke-linecap="round" stroke-linejoin="round" :d="item.icon" />
        </svg>
        <span>{{ item.label }}</span>
        <span v-if="item.id === 'downloads' && downloadCount > 0" class="count">{{
          downloadCount
        }}</span>
      </button>
    </nav>

    <nav v-if="anyAccount" class="nav-group">
      <div class="nav-label">Lists</div>
      <button
        v-for="item in listsItems"
        :key="item.id"
        class="nav-item"
        :class="{ active: currentView === item.id }"
        @click="onNavItem(item.id)"
      >
        <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <path stroke-linecap="round" stroke-linejoin="round" :d="item.icon" />
        </svg>
        <span>{{ item.label }}</span>
      </button>
    </nav>

    <nav class="nav-group">
      <button
        class="nav-item"
        :class="{ active: currentView === settingsItem.id }"
        @click="onNavItem(settingsItem.id)"
      >
        <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <path stroke-linecap="round" stroke-linejoin="round" :d="settingsItem.icon" />
        </svg>
        <span>{{ settingsItem.label }}</span>
      </button>
    </nav>

    <div class="sidebar-bottom">
      <SidebarUpdateBanner />
      <button
        v-if="isOffline"
        type="button"
        class="offline-pill"
        :class="{ manual: isManual }"
        :title="offlineTitle"
        :disabled="retrying"
        data-testid="offline-pill"
        @click="onOfflinePill"
      >
        <span class="dot"></span>{{ retrying ? 'Checking…' : offlineLabel }}
      </button>
      <div v-if="anyAccount && user" class="sidebar-foot">
        <div
          v-if="multiTracker && popoverOpen"
          ref="popoverRef"
          class="sync-popover"
          role="dialog"
          aria-label="Sync status per tracker"
          data-testid="sync-popover"
        >
          <div
            v-for="row in syncRows"
            :key="row.trackerId"
            class="sync-row"
            :data-tracker="row.trackerId"
          >
            <span class="sync-row-name">{{ TRACKER_LABELS[row.trackerId] }}</span>
            <span
              class="u-sync"
              :class="{
                offline: row.state !== 'synced' && row.state !== 'session-expired',
                expired: row.state === 'session-expired'
              }"
            >
              <span class="dot"></span>{{ labelOf(row.state, row.queueLength) }}
            </span>
            <span v-if="row.state !== 'pending' && row.queueLength > 0" class="sync-row-pending"
              >{{ row.queueLength }} pending</span
            >
            <button
              v-if="row.state === 'session-expired' || row.state === 'needs-setup'"
              type="button"
              class="sync-row-link"
              :title="rowTitle(row)"
              @click="openTrackerSettings(row.trackerId)"
            >
              Settings
            </button>
          </div>
          <div
            v-for="review in backgroundReviews"
            :key="review.id"
            class="sync-review"
            :data-tracker="review.id"
            data-testid="sync-review"
          >
            <div class="sync-review-head">
              <span class="sync-review-title">{{ review.title }}</span>
              <button
                type="button"
                class="sync-row-link"
                data-action="review-open"
                @click="openReview(review.id)"
              >
                Open
              </button>
              <button
                type="button"
                class="sync-row-link"
                data-action="review-stop"
                @click="stopping = review.id"
              >
                Stop
              </button>
            </div>
            <div
              v-if="stopping === review.id"
              class="sync-review-confirm"
              data-testid="sync-review-confirm"
            >
              <span>Stop sending? Up to 25 titles already queued still send.</span>
              <button
                type="button"
                class="sync-row-link"
                data-action="review-stop-confirm"
                @click="stopReview(review.id)"
              >
                Stop sending
              </button>
              <button
                type="button"
                class="sync-row-link"
                data-action="review-stop-cancel"
                @click="stopping = null"
              >
                Keep sending
              </button>
            </div>
            <div
              v-for="line in review.lines"
              :key="line.trackerId"
              class="sync-review-target"
              data-testid="sync-review-target"
            >
              {{ line.text }}
            </div>
          </div>
        </div>
        <div class="user-chip">
          <img v-if="user.avatar" :src="user.avatar" :alt="user.nickname" class="user-avatar" />
          <div v-else class="user-avatar">{{ userInitial }}</div>
          <div class="user-meta">
            <div class="u-name">{{ user.nickname }}</div>
            <button
              v-if="multiTracker"
              ref="chipRef"
              type="button"
              class="u-sync toggle"
              :class="{ offline: !fullySynced && !sessionExpired, expired: sessionExpired }"
              aria-haspopup="dialog"
              :aria-expanded="popoverOpen"
              @click="togglePopover"
            >
              <span class="dot"></span>{{ syncLabel }}
            </button>
            <button
              v-else-if="needsSettings && syncRows[0]"
              type="button"
              class="u-sync"
              :class="sessionExpired ? 'expired' : 'offline'"
              :title="rowTitle(syncRows[0])"
              @click="openTrackerSettings(syncRows[0].trackerId)"
            >
              <span class="dot"></span>{{ syncLabel }}
            </button>
            <div v-else class="u-sync" :class="{ offline: !fullySynced }">
              <span class="dot"></span>{{ syncLabel }}
            </div>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>
