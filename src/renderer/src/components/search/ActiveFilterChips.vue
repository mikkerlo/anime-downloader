<script setup lang="ts">
import type { SearchChip } from '../../stores/search';

// The active filters above Search's results (#798): one chip per filter with
// an ×, and Clear all. A genre chip reads the bundled English name, as the
// panel does, with the Russian title as its tooltip. A filter only Shikimori
// applies (#798 S2) says "via Shikimori".
defineProps<{ chips: SearchChip[] }>();

const emit = defineEmits<{
  remove: [id: string];
  clearAll: [];
}>();
</script>

<template>
  <div v-if="chips.length > 0" class="active-chips" data-testid="active-chips">
    <span
      v-for="c in chips"
      :key="c.id"
      class="af-chip"
      :data-chip-id="c.id"
      :title="c.title"
      data-testid="active-chip"
    >
      <span class="af-label">{{ c.label }}</span>
      <span v-if="c.via" class="af-via" data-testid="active-chip-via">via {{ c.via }}</span>
      <button
        type="button"
        class="af-x"
        :aria-label="`Remove ${c.label}`"
        data-testid="active-chip-remove"
        @click="emit('remove', c.id)"
      >
        ×
      </button>
    </span>
    <button
      type="button"
      class="af-clear"
      data-testid="clear-all-filters"
      @click="emit('clearAll')"
    >
      Clear all
    </button>
  </div>
</template>

<style scoped>
.active-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 14px;
}

.af-chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px 4px 3px 11px;
  border-radius: var(--radius-chip);
  background: var(--surface-2);
  border: 1px solid var(--border-strong);
  color: var(--text);
  font-size: 0.8rem;
  font-weight: 600;
}

.af-via {
  margin-left: 4px;
  color: var(--text-3);
  font-size: 0.72rem;
  font-weight: 500;
}

.af-x {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: none;
  background: none;
  color: var(--text-3);
  font-size: 0.95rem;
  line-height: 1;
  cursor: pointer;
}

.af-x:hover {
  background: var(--surface-3);
  color: var(--text);
}

.af-clear {
  margin-left: 4px;
  background: none;
  border: none;
  color: var(--accent);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
}

.af-clear:hover {
  text-decoration: underline;
}
</style>
