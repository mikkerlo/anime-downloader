<script setup lang="ts">
// The primary tracker's rate editor (#704), renamed from ShikimoriPanel.vue.
// With a Shikimori primary its header, link and banner copy are Shikimori's.
import { computed, inject } from 'vue';
import { storeToRefs } from 'pinia';
import { TRACKER_LABELS } from '@shared/trackers/labels';
import { TRACKER_BADGES, trackerTitleUrl } from '@shared/trackers/title-links';
import { useTrackersStore } from '../../stores/trackers';
import { useLibraryStore } from '../../stores/library';
import { useOfflineStore } from '../../stores/offline';
import { TrackerKey } from './keys';
import TrackerMirrorChips from './TrackerMirrorChips.vue';

const props = defineProps<{
  anime: AnimeDetail;
}>();

const trackerRate = inject(TrackerKey);
if (!trackerRate) throw new Error('TrackerPanel: missing TrackerKey injection');

const {
  rateStale,
  mediaId,
  rateStatus,
  notOnList,
  rateEpisodes,
  rateScore,
  rateRewatches,
  loading,
  saving,
  saveError,
  syncState,
  lastSyncError,
  save,
  triggerSyncNow
} = trackerRate;

const trackersStore = useTrackersStore();
const { primary, multiAccount } = storeToRefs(trackersStore);
const label = computed(() => (primary.value ? TRACKER_LABELS[primary.value] : ''));
const badge = computed(() => (primary.value ? TRACKER_BADGES[primary.value] : ''));
const titleUrl = computed(() =>
  primary.value && props.anime.myAnimeListId
    ? trackerTitleUrl(primary.value, props.anime.myAnimeListId, mediaId.value)
    : null
);
const offlineQueueLength = computed(() => trackersStore.queueLengthFor(primary.value));
const sessionExpired = computed(() => trackersStore.syncStatusFor(primary.value).sessionExpired);
// A cached rate (#570) carries the detail page's stamp, without a date: the
// list has no fetch time per title.
const { isOffline: appOffline } = storeToRefs(useOfflineStore());
const libraryStore = useLibraryStore();

const SHIKI_STATUSES: { value: ShikiUserRateStatus; label: string }[] = [
  { value: 'planned', label: 'Planned' },
  { value: 'watching', label: 'Watching' },
  { value: 'rewatching', label: 'Rewatching' },
  { value: 'completed', label: 'Completed' },
  { value: 'on_hold', label: 'On Hold' },
  { value: 'dropped', label: 'Dropped' }
];
</script>

<template>
  <div class="side-panel">
    <template v-if="primary">
      <h4>
        <span class="sk-logo">{{ badge }}</span
        >{{ label }}
        <span v-if="!loading && rateStale" class="sk-saved" data-testid="shiki-saved-badge">{{
          appOffline ? 'Saved, offline' : 'Saved'
        }}</span>
        <a
          v-if="titleUrl"
          :href="titleUrl"
          target="_blank"
          class="sk-open"
          :title="`Open on ${label}`"
        >
          Open ↗
        </a>
      </h4>
      <!-- The mirrors (#705): only with two or more trackers connected. -->
      <TrackerMirrorChips v-if="multiAccount" :anime="props.anime" />
      <div v-if="loading" class="shiki-loading">Loading…</div>
      <template v-else>
        <!-- Only on the primary's "no row" answer, never on a failed read (#770). -->
        <div v-if="notOnList" class="sk-not-listed" data-testid="tracker-not-on-list">
          Not on your list
        </div>
        <div class="sk-field">
          <span class="select-label">Status</span>
          <div class="status-seg">
            <button
              v-for="s in SHIKI_STATUSES"
              :key="s.value"
              :class="{ on: rateStatus === s.value }"
              @click="rateStatus = s.value"
            >
              {{ s.label }}
            </button>
          </div>
        </div>
        <div class="sk-field">
          <span class="select-label">
            Your score
            <button v-if="rateScore > 0" type="button" class="sk-clear" @click="rateScore = 0">
              Clear
            </button>
          </span>
          <div class="score-pick">
            <button
              v-for="n in 10"
              :key="n"
              :class="{ on: rateScore === n }"
              @click="rateScore = n"
            >
              {{ n }}
            </button>
          </div>
        </div>
        <div class="sk-field sk-inline">
          <label class="select-label" for="shiki-ep">Episodes</label>
          <div class="sk-inline-control">
            <input
              id="shiki-ep"
              v-model.number="rateEpisodes"
              type="number"
              min="0"
              :max="props.anime.numberOfEpisodes || undefined"
              class="sk-num-input"
            />
            <span v-if="props.anime.numberOfEpisodes" class="sk-ep-total"
              >/ {{ props.anime.numberOfEpisodes }}</span
            >
          </div>
        </div>
        <div class="sk-field sk-inline" title="Number of times you've rewatched this anime">
          <label class="select-label" for="shiki-rw">Rewatches</label>
          <input
            id="shiki-rw"
            v-model.number="rateRewatches"
            type="number"
            min="0"
            class="sk-num-input"
          />
        </div>
        <div v-if="props.anime.numberOfEpisodes" class="sk-field">
          <span class="select-label">Progress</span>
          <div class="sk-progress">
            <div class="pbar">
              <span
                :style="{
                  width:
                    Math.min(
                      100,
                      Math.round(((rateEpisodes || 0) / props.anime.numberOfEpisodes) * 100)
                    ) + '%'
                }"
              ></span>
            </div>
            <span class="ptext">{{ rateEpisodes || 0 }} / {{ props.anime.numberOfEpisodes }}</span>
          </div>
        </div>
        <button class="sk-save-btn" :disabled="saving || rateStatus === null" @click="save">
          {{ saving ? 'Saving…' : notOnList ? 'Add to list' : 'Save' }}
        </button>
        <div
          v-if="notOnList && rateStatus === null"
          class="sk-add-hint"
          data-testid="tracker-add-hint"
        >
          Pick a status to add this title
        </div>
      </template>
      <!-- Expiry replaces both the raw error string and the "working offline"
           chip: the edit is queued either way, but only one of them is
           actionable and only one is true (#244). -->
      <div v-if="sessionExpired" class="shiki-expired">
        <div class="shiki-expired-title">{{ label }} session expired</div>
        <p class="shiki-expired-body">
          {{ label }} rejected the saved sign-in. Your changes are kept and will sync once you sign
          in again.
          <template v-if="offlineQueueLength > 0">
            {{ offlineQueueLength }} change{{ offlineQueueLength > 1 ? 's' : '' }} pending.
          </template>
        </p>
        <button
          type="button"
          class="shiki-expired-btn"
          @click="libraryStore.navigateToSettingsTab('trackers', primary ?? undefined)"
        >
          Sign in again
        </button>
      </div>
      <div v-else-if="saveError" class="shiki-error">{{ saveError }}</div>
      <div
        v-if="offlineQueueLength > 0 && !sessionExpired"
        class="shiki-offline"
        :class="{ 'shiki-syncing': syncState === 'syncing' }"
        :title="lastSyncError || ''"
      >
        <svg
          v-if="syncState === 'syncing'"
          class="shiki-offline-spin"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          width="14"
          height="14"
        >
          <path stroke-linecap="round" stroke-linejoin="round" d="M21 12a9 9 0 11-6.219-8.56" />
        </svg>
        <svg
          v-else
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          width="14"
          height="14"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M3 3l18 18M12 5a7 7 0 016.95 6.155A4 4 0 0118 19H9m-3-2a4 4 0 01-1.9-7.516"
          />
        </svg>
        <span v-if="syncState === 'syncing'">
          Syncing {{ offlineQueueLength }} change{{ offlineQueueLength > 1 ? 's' : '' }}…
        </span>
        <span v-else>
          Working offline — {{ offlineQueueLength }} change{{ offlineQueueLength > 1 ? 's' : '' }}
          queued
        </span>
        <button
          v-if="syncState === 'idle'"
          type="button"
          class="shiki-offline-retry"
          @click="triggerSyncNow"
        >
          Retry now
        </button>
      </div>
    </template>
    <div v-else class="shiki-loading">Loading…</div>
  </div>
</template>

<style scoped>
.side-panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  padding: 18px;
}

.side-panel h4 {
  font-family: var(--font-display);
  font-size: 0.92rem;
  font-weight: 700;
  margin-bottom: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.side-panel h4 .sk-logo {
  /* Grows only for a three-letter badge ("MAL"). */
  min-width: 18px;
  padding: 0 3px;
  box-sizing: border-box;
  height: 18px;
  border-radius: 5px;
  background: var(--st-blue);
  display: grid;
  place-items: center;
  color: #fff;
  font-size: 0.6rem;
  font-weight: 800;
}

.sk-saved {
  font-family: var(--font-ui);
  font-size: 0.7rem;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: var(--radius-chip);
  background: var(--surface-2);
  color: var(--text-3);
}

.sk-open {
  margin-left: auto;
  font-size: 0.74rem;
  font-weight: 600;
  color: var(--st-blue);
  text-decoration: none;
}

.sk-open:hover {
  text-decoration: underline;
}

.shiki-loading {
  font-size: 0.85rem;
  color: var(--text-3);
}

.sk-not-listed {
  margin: -4px 0 12px;
  font-size: 0.8rem;
  color: var(--text-3);
}

.sk-field {
  margin-bottom: 14px;
}

.select-label {
  font-size: 0.66rem;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-faint);
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.sk-clear {
  margin-left: auto;
  background: none;
  border: none;
  color: var(--text-3);
  font-size: 0.66rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  cursor: pointer;
}

.sk-clear:hover {
  color: var(--accent);
}

.status-seg {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  background: var(--surface-2);
  padding: 4px;
  border-radius: var(--radius-btn);
}

.status-seg button {
  padding: 8px 4px;
  border: none;
  background: none;
  border-radius: calc(var(--radius-btn) - 2px);
  color: var(--text-3);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.12s;
}

.status-seg button:hover {
  color: var(--text);
}

.status-seg button.on {
  background: var(--accent);
  color: var(--accent-ink);
}

.score-pick {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}

.score-pick button {
  width: 30px;
  height: 30px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text-3);
  font-family: var(--font-data);
  font-size: 0.8rem;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.12s;
}

.score-pick button:hover {
  border-color: var(--accent);
  color: var(--text);
}

.score-pick button.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}

.sk-inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.sk-inline .select-label {
  margin-bottom: 0;
}

.sk-inline-control {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sk-num-input {
  width: 64px;
  padding: 6px 8px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-input);
  color: var(--text);
  font-family: var(--font-data);
  font-size: 0.84rem;
  text-align: center;
}

.sk-num-input:focus {
  outline: none;
  border-color: var(--accent);
}

.sk-ep-total {
  color: var(--text-3);
  font-family: var(--font-data);
  font-size: 0.8rem;
}

.sk-progress {
  display: flex;
  align-items: center;
  gap: 10px;
}

.ptext {
  font-family: var(--font-data);
  font-size: 0.76rem;
  color: var(--text-3);
  white-space: nowrap;
}

.sk-save-btn {
  width: 100%;
  padding: 9px 16px;
  background: var(--accent);
  border: 1px solid var(--accent);
  border-radius: var(--radius-btn);
  color: var(--accent-ink);
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
}

.sk-save-btn:hover:not(:disabled) {
  background: var(--accent-hover);
}

.sk-save-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.sk-add-hint {
  margin-top: 6px;
  font-size: 0.74rem;
  color: var(--text-3);
  text-align: center;
}

.shiki-error {
  margin-top: 8px;
  font-size: 0.8rem;
  color: var(--st-red);
}

.shiki-expired {
  margin-top: 10px;
  padding: 10px 12px;
  border: 1px solid var(--st-red);
  border-radius: var(--radius-card);
  background: color-mix(in srgb, var(--st-red) 10%, transparent);
}

.shiki-expired-title {
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--st-red);
}

.shiki-expired-body {
  margin: 4px 0 8px;
  font-size: 0.78rem;
  color: var(--text-2);
  line-height: 1.4;
}

.shiki-expired-btn {
  border: 0;
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 0.78rem;
  font-weight: 600;
  color: #fff;
  background: var(--st-red);
  cursor: pointer;
}

.shiki-expired-btn:hover {
  filter: brightness(1.1);
}

.shiki-offline {
  margin-top: 10px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  font-size: 0.76rem;
  color: var(--st-orange);
  background: color-mix(in srgb, var(--st-orange) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--st-orange) 32%, transparent);
  border-radius: var(--radius-btn);
}

.shiki-offline.shiki-syncing {
  color: var(--st-blue);
  background: color-mix(in srgb, var(--st-blue) 12%, transparent);
  border-color: color-mix(in srgb, var(--st-blue) 32%, transparent);
}

.shiki-offline-spin {
  animation: shiki-offline-rotate 0.9s linear infinite;
}

@keyframes shiki-offline-rotate {
  to {
    transform: rotate(360deg);
  }
}

.shiki-offline-retry {
  margin-left: 4px;
  padding: 2px 8px;
  font-size: 0.72rem;
  color: inherit;
  background: transparent;
  border: 1px solid currentColor;
  border-radius: 5px;
  cursor: pointer;
  opacity: 0.85;
}

.shiki-offline-retry:hover {
  opacity: 1;
}
</style>
