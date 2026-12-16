<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  SEARCH_MIN_YEAR,
  SEARCH_TYPE_OPTIONS,
  SEASON_NAMES,
  searchMaxYear
} from '@shared/smotret-genres';
import { SEARCH_AGE_RATINGS, SEARCH_SORTS } from '@shared/search-filters';
import GenrePicker from './GenrePicker.vue';
import type { SearchPanelFilters } from '../../stores/search';

// The Search filter panel (#798). It owns no filter state: each control emits
// `set` with one key, and the search store applies it (a season and a year
// range are exclusive there). Disabled offline, with the note below.
const props = defineProps<{
  filters: SearchPanelFilters;
  disabled?: boolean;
  /** A smotret-anime token is set: the signed-in-only genres are listed. */
  signedIn?: boolean;
}>();

const emit = defineEmits<{
  set: [key: keyof SearchPanelFilters, value: unknown];
}>();

const SEASON_OPTIONS: { id: SmotretSeasonName; label: string }[] = SEASON_NAMES.map((id) => ({
  id,
  label: id[0].toUpperCase() + id.slice(1)
}));
const MAX_YEAR = searchMaxYear();

const yearMode = ref<'range' | 'season'>(props.filters.season ? 'season' : 'range');
watch(
  () => props.filters.season,
  (season) => {
    if (season) yearMode.value = 'season';
  }
);
const seasonYear = ref<number>(props.filters.season?.year ?? new Date().getFullYear());

function setYearMode(mode: 'range' | 'season'): void {
  if (yearMode.value === mode) return;
  yearMode.value = mode;
  if (mode === 'season') {
    emit('set', 'yearFrom', undefined);
    emit('set', 'yearTo', undefined);
  } else {
    emit('set', 'season', undefined);
  }
}

function parseYear(raw: string): number | undefined {
  const n = Number(raw);
  return raw.trim() && Number.isInteger(n) && n >= SEARCH_MIN_YEAR && n <= MAX_YEAR ? n : undefined;
}

function onYear(key: 'yearFrom' | 'yearTo', event: Event): void {
  emit('set', key, parseYear((event.target as HTMLInputElement).value));
}

function onSeasonName(event: Event): void {
  const name = (event.target as HTMLSelectElement).value as SmotretSeasonName | '';
  emit('set', 'season', name ? { name, year: seasonYear.value } : undefined);
}

function onSeasonYear(event: Event): void {
  const year = parseYear((event.target as HTMLInputElement).value);
  if (year === undefined) return;
  seasonYear.value = year;
  if (props.filters.season) emit('set', 'season', { name: props.filters.season.name, year });
}

function toggleType(id: SmotretSeriesType, on: boolean): void {
  const types = props.filters.types ?? [];
  emit('set', 'types', on ? [...types, id] : types.filter((t) => t !== id));
}

const STATUS_OPTIONS: { id: AdvancedSearchFilters['status']; label: string }[] = [
  { id: undefined, label: 'Any' },
  { id: 'ongoing', label: 'Ongoing' },
  { id: 'finished', label: 'Finished' },
  { id: 'announced', label: 'Announced' }
];

function toggleAgeRating(id: SearchAgeRating, on: boolean): void {
  const ratings = props.filters.ageRatings ?? [];
  emit('set', 'ageRatings', on ? [...ratings, id] : ratings.filter((a) => a !== id));
}

// MAL score is smotret's own order; the others are Shikimori's (S2).
const SORT_OPTIONS: { id: SearchSort | undefined; label: string }[] = [
  { id: undefined, label: 'MAL score' },
  ...SEARCH_SORTS
];

const sortLabel = computed(() => {
  const sort = SEARCH_SORTS.find((s) => s.id === props.filters.sort);
  return sort ? `Sorted by ${sort.label.toLowerCase()} via Shikimori` : 'Sorted by MAL score';
});

const minScore = computed(() => props.filters.minScore ?? 0);

function onMinScore(event: Event): void {
  const v = Number((event.target as HTMLInputElement).value);
  emit('set', 'minScore', v > 0 ? v : undefined);
}
</script>

<template>
  <section
    class="filter-panel"
    :class="{ disabled }"
    data-testid="search-filter-panel"
    :aria-disabled="disabled || undefined"
  >
    <p v-if="disabled" class="fp-offline" data-testid="filters-offline-note">
      Filters need an internet connection. Searching titles saved on this PC.
    </p>

    <GenrePicker
      :include="filters.genres ?? []"
      :exclude="filters.excludeGenres ?? []"
      :match="filters.genreMatch ?? 'all'"
      :disabled="disabled"
      :signed-in="signedIn"
      @update:include="emit('set', 'genres', $event)"
      @update:exclude="emit('set', 'excludeGenres', $event)"
      @update:match="emit('set', 'genreMatch', $event)"
    />

    <div class="fp-row">
      <span class="fp-label">Type</span>
      <label v-for="t in SEARCH_TYPE_OPTIONS" :key="t.id" class="fp-check">
        <input
          type="checkbox"
          :data-testid="`type-${t.id}`"
          :checked="filters.types?.includes(t.id) ?? false"
          :disabled="disabled"
          @change="toggleType(t.id, ($event.target as HTMLInputElement).checked)"
        />
        {{ t.label }}
      </label>
    </div>

    <div class="fp-row">
      <span class="fp-label">Year</span>
      <div class="pill-tabs fp-mode">
        <button
          type="button"
          class="pill-tab"
          :class="{ active: yearMode === 'range' }"
          :disabled="disabled"
          data-testid="year-mode-range"
          @click="setYearMode('range')"
        >
          Years
        </button>
        <button
          type="button"
          class="pill-tab"
          :class="{ active: yearMode === 'season' }"
          :disabled="disabled"
          data-testid="year-mode-season"
          @click="setYearMode('season')"
        >
          Season
        </button>
      </div>
      <template v-if="yearMode === 'range'">
        <input
          type="number"
          class="fp-year"
          placeholder="From"
          :min="SEARCH_MIN_YEAR"
          :max="MAX_YEAR"
          :value="filters.yearFrom ?? ''"
          :disabled="disabled"
          data-testid="year-from"
          aria-label="From year"
          @change="onYear('yearFrom', $event)"
        />
        <span class="fp-dash">–</span>
        <input
          type="number"
          class="fp-year"
          placeholder="To"
          :min="SEARCH_MIN_YEAR"
          :max="MAX_YEAR"
          :value="filters.yearTo ?? ''"
          :disabled="disabled"
          data-testid="year-to"
          aria-label="To year"
          @change="onYear('yearTo', $event)"
        />
      </template>
      <template v-else>
        <div class="select-wrap">
          <select
            :value="filters.season?.name ?? ''"
            :disabled="disabled"
            data-testid="season-name"
            aria-label="Season"
            @change="onSeasonName"
          >
            <option value="">Pick a season</option>
            <option v-for="s in SEASON_OPTIONS" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </div>
        <input
          type="number"
          class="fp-year"
          :min="SEARCH_MIN_YEAR"
          :max="MAX_YEAR"
          :value="filters.season?.year ?? seasonYear"
          :disabled="disabled"
          data-testid="season-year"
          aria-label="Season year"
          @change="onSeasonYear"
        />
      </template>
    </div>

    <div class="fp-row">
      <span class="fp-label">Status</span>
      <div class="pill-tabs">
        <button
          v-for="s in STATUS_OPTIONS"
          :key="s.label"
          type="button"
          class="pill-tab"
          :class="{ active: filters.status === s.id }"
          :disabled="disabled"
          :data-testid="`status-${s.id ?? 'any'}`"
          @click="emit('set', 'status', s.id)"
        >
          {{ s.label }}
        </button>
      </div>
      <span class="fp-via" data-testid="status-via">Announced via Shikimori</span>
    </div>

    <div class="fp-row">
      <span class="fp-label">Age rating</span>
      <label v-for="a in SEARCH_AGE_RATINGS" :key="a.id" class="fp-check">
        <input
          type="checkbox"
          :data-testid="`age-${a.id}`"
          :checked="filters.ageRatings?.includes(a.id) ?? false"
          :disabled="disabled"
          @change="toggleAgeRating(a.id, ($event.target as HTMLInputElement).checked)"
        />
        {{ a.label }}
      </label>
      <span class="fp-via" data-testid="age-via">via Shikimori</span>
    </div>

    <div class="fp-row">
      <span class="fp-label">Minimum score</span>
      <input
        type="range"
        class="fp-score"
        min="0"
        max="9.5"
        step="0.5"
        :value="minScore"
        :disabled="disabled"
        data-testid="min-score"
        aria-label="Minimum MAL score"
        @input="onMinScore"
      />
      <span class="fp-score-value" data-testid="min-score-value">{{
        minScore > 0 ? `${minScore}+` : 'Any'
      }}</span>
    </div>

    <div class="fp-row">
      <label class="fp-check">
        <input
          type="checkbox"
          data-testid="only-with-episodes"
          :checked="filters.onlyWithEpisodes ?? false"
          :disabled="disabled"
          @change="emit('set', 'onlyWithEpisodes', ($event.target as HTMLInputElement).checked)"
        />
        Only titles with episodes
      </label>
    </div>

    <div class="fp-row">
      <span class="fp-label">Sort</span>
      <div class="pill-tabs">
        <button
          v-for="s in SORT_OPTIONS"
          :key="s.label"
          type="button"
          class="pill-tab"
          :class="{ active: filters.sort === s.id }"
          :disabled="disabled"
          :data-testid="`sort-${s.id ?? 'score'}`"
          @click="emit('set', 'sort', s.id)"
        >
          {{ s.label }}
        </button>
      </div>
      <span class="fp-sort" data-testid="search-sort">{{ sortLabel }}</span>
    </div>
  </section>
</template>

<style scoped>
.filter-panel {
  margin-top: 12px;
  max-width: 860px;
  padding: 16px 18px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-card);
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.fp-offline {
  color: var(--text-2);
  font-size: 0.84rem;
}

.fp-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 14px;
}

:deep(.fp-label),
.fp-label {
  min-width: 108px;
  color: var(--text-3);
  font-size: 0.76rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.fp-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--text-2);
  font-size: 0.84rem;
  cursor: pointer;
}

.fp-check input {
  accent-color: var(--accent);
}

.fp-mode .pill-tab,
.fp-row .pill-tab {
  padding: 4px 12px;
}

.fp-year {
  width: 88px;
  padding: 6px 10px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-input);
  color: var(--text);
  font: inherit;
  font-size: 0.84rem;
}

.fp-year:focus {
  outline: none;
  border-color: var(--accent);
}

.fp-dash {
  color: var(--text-3);
}

.fp-score {
  width: 200px;
  accent-color: var(--star);
}

.fp-score-value {
  min-width: 40px;
  font-family: var(--font-data);
  font-size: 0.84rem;
  color: var(--star);
}

.fp-sort {
  margin-left: auto;
  color: var(--text-3);
  font-size: 0.8rem;
}

.fp-via {
  color: var(--text-3);
  font-size: 0.74rem;
  font-style: italic;
}

.filter-panel.disabled .fp-row,
.filter-panel.disabled :deep(.genre-picker) {
  opacity: 0.55;
}

.filter-panel.disabled .fp-check {
  cursor: default;
}
</style>
