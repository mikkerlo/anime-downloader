<script setup lang="ts">
import { computed, ref } from 'vue';
import { searchGenres } from '@shared/smotret-genres';

// The genre multi-select (#798): a click cycles a genre include → exclude →
// off. Labels are the bundled English names, with smotret's Russian title as
// the tooltip. The genres smotret shows only to a signed-in caller are listed
// while a smotret-anime token is set (`signedIn`).
const props = defineProps<{
  include: number[];
  exclude: number[];
  match: 'all' | 'any';
  disabled?: boolean;
  signedIn?: boolean;
}>();

const emit = defineEmits<{
  'update:include': [ids: number[]];
  'update:exclude': [ids: number[]];
  'update:match': [match: 'all' | 'any'];
}>();

const filter = ref('');
const shown = computed(() => {
  const q = filter.value.trim().toLowerCase();
  const genres = searchGenres(props.signedIn ?? false);
  if (!q) return genres;
  return genres.filter((g) => g.en.toLowerCase().includes(q) || g.ru.toLowerCase().includes(q));
});

function stateOf(id: number): 'include' | 'exclude' | 'off' {
  if (props.include.includes(id)) return 'include';
  if (props.exclude.includes(id)) return 'exclude';
  return 'off';
}

function cycle(id: number): void {
  const state = stateOf(id);
  if (state === 'off') {
    emit('update:include', [...props.include, id]);
  } else if (state === 'include') {
    emit(
      'update:include',
      props.include.filter((g) => g !== id)
    );
    emit('update:exclude', [...props.exclude, id]);
  } else {
    emit(
      'update:exclude',
      props.exclude.filter((g) => g !== id)
    );
  }
}
</script>

<template>
  <div class="genre-picker" data-testid="genre-picker">
    <div class="gp-head">
      <span class="fp-label">Genres</span>
      <div class="pill-tabs gp-match" role="radiogroup" aria-label="Included genres must match">
        <button
          type="button"
          class="pill-tab"
          :class="{ active: match === 'all' }"
          :disabled="disabled"
          data-testid="genre-match-all"
          @click="emit('update:match', 'all')"
        >
          All of
        </button>
        <button
          type="button"
          class="pill-tab"
          :class="{ active: match === 'any' }"
          :disabled="disabled"
          data-testid="genre-match-any"
          @click="emit('update:match', 'any')"
        >
          Any of
        </button>
      </div>
      <input
        v-model="filter"
        type="search"
        class="gp-search"
        placeholder="Find a genre…"
        :disabled="disabled"
        data-testid="genre-search"
      />
    </div>
    <div class="gp-list">
      <button
        v-for="g in shown"
        :key="g.id"
        type="button"
        class="gp-chip"
        :class="`is-${stateOf(g.id)}`"
        :data-genre-id="g.id"
        :data-state="stateOf(g.id)"
        :title="g.ru"
        :disabled="disabled"
        @click="cycle(g.id)"
      >
        <span v-if="stateOf(g.id) === 'include'" aria-hidden="true">+ </span
        ><span v-else-if="stateOf(g.id) === 'exclude'" aria-hidden="true">− </span>{{ g.en }}
      </button>
      <span v-if="shown.length === 0" class="gp-none">No genre matches</span>
    </div>
    <p class="gp-hint">
      Click a genre to include it, again to exclude it, and once more to clear it.
    </p>
  </div>
</template>

<style scoped>
.gp-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.gp-match .pill-tab {
  padding: 4px 10px;
}

.gp-search {
  flex: 1;
  min-width: 140px;
  max-width: 240px;
  padding: 6px 10px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-input);
  color: var(--text);
  font: inherit;
  font-size: 0.82rem;
  outline: none;
}

.gp-search:focus {
  border-color: var(--accent);
}

.gp-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
  max-height: 168px;
  overflow-y: auto;
}

.gp-chip {
  padding: 4px 10px;
  border-radius: var(--radius-chip);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-2);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.gp-chip:hover:not(:disabled) {
  color: var(--text);
  border-color: var(--border-strong);
}

.gp-chip.is-include {
  background: color-mix(in srgb, var(--st-green) 16%, transparent);
  border-color: var(--st-green);
  color: var(--text);
}

.gp-chip.is-exclude {
  background: color-mix(in srgb, var(--st-red) 14%, transparent);
  border-color: var(--st-red);
  color: var(--text);
  text-decoration: line-through;
}

.gp-chip:disabled,
.gp-search:disabled,
.gp-match .pill-tab:disabled {
  cursor: default;
  opacity: 0.55;
}

.gp-none,
.gp-hint {
  color: var(--text-3);
  font-size: 0.76rem;
}

.gp-hint {
  margin-top: 6px;
}
</style>
