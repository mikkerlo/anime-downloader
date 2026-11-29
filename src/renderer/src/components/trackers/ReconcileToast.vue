<script setup lang="ts">
import { computed } from 'vue';
import { storeToRefs } from 'pinia';
import { TRACKER_LABELS } from '@shared/trackers/labels';
import { useLibraryStore } from '../../stores/library';
import { useTrackersStore } from '../../stores/trackers';

// A reconcile review that finished in the background (#774): "AniList review
// finished: N sent · M not sent · K to choose again", until dismissed. It
// shares the bottom toast slot (`.cleanup-toast`, App.vue) and waits behind
// the cleanup and found-library toasts (`blocked`). One review at a time.
defineProps<{ blocked?: boolean }>();
const store = useTrackersStore();
const libraryStore = useLibraryStore();
const { reconcileFinished } = storeToRefs(store);

const shown = computed(() => {
  const id = (Object.keys(reconcileFinished.value) as TrackerId[])[0];
  const summary = id ? reconcileFinished.value[id] : undefined;
  return id && summary ? { id, summary } : null;
});

const text = computed(() => {
  if (!shown.value) return '';
  const { id, summary } = shown.value;
  const parts = [
    summary.sent > 0 ? `${summary.sent} sent` : '',
    summary.notSent > 0 ? `${summary.notSent} not sent` : '',
    summary.chooseAgain > 0 ? `${summary.chooseAgain} to choose again` : ''
  ].filter(Boolean);
  const head = `${TRACKER_LABELS[id]} review finished`;
  return parts.length > 0 ? `${head}: ${parts.join(' · ')}` : head;
});

// Settings › Trackers with the review's sheet open; opening it clears the summary.
function open(id: TrackerId): void {
  libraryStore.navigateToSettingsTab('trackers', id);
  void store.openReconcileSheet(id);
}
</script>

<template>
  <div v-if="shown && !blocked" class="cleanup-toast" data-testid="reconcile-toast">
    <div class="cleanup-toast-body">
      <div class="cleanup-toast-title" data-testid="reconcile-toast-text">{{ text }}</div>
    </div>
    <div class="cleanup-toast-actions">
      <button class="cleanup-toast-btn primary" data-action="open-review" @click="open(shown.id)">
        Open review
      </button>
      <button
        class="cleanup-toast-btn subtle"
        data-action="dismiss"
        @click="store.dismissReconcileFinished(shown.id)"
      >
        Dismiss
      </button>
    </div>
  </div>
</template>
