<script setup lang="ts">
// The system player didn't take the file (#788). Two ways forward: play this
// episode in the built-in player once (the host runs it; `playerMode` stays as
// it is), or change the default in Settings → Player.
import { useLibraryStore } from '../../stores/library';

defineProps<{ message: string }>();
const emit = defineEmits<{ 'play-builtin': [] }>();

const libraryStore = useLibraryStore();
</script>

<template>
  <div class="system-open-failed" role="alert" data-testid="system-open-failed">
    <p class="sof-message">{{ message }}</p>
    <div class="sof-actions">
      <button
        type="button"
        class="sof-btn"
        data-testid="system-open-play-builtin"
        @click="emit('play-builtin')"
      >
        Play in built-in player
      </button>
      <button
        type="button"
        class="sof-btn"
        data-testid="system-open-settings"
        @click="libraryStore.navigateToSettingsTab('player')"
      >
        Open Settings → Player
      </button>
    </div>
  </div>
</template>

<style scoped>
.system-open-failed {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sof-message {
  margin: 0;
}

.sof-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.sof-btn {
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border-strong);
  padding: 6px 12px;
  border-radius: var(--radius-btn);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
}

.sof-btn:hover {
  background: var(--surface-3);
}
</style>
