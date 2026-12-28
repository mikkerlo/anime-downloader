<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { storeToRefs } from 'pinia';
import { becauseYouLiked } from '@shared/anime-title';
import { TRACKER_LABELS } from '@shared/trackers/labels';
import { useLibraryStore } from '../../stores/library';
import { useTrackersStore } from '../../stores/trackers';
import { nameTooltip, shownName } from '../../composables/use-title-language';
import { useScrollRestoration } from '../../composables/use-scroll-restoration';
import TitleName from '../shared/TitleName';

// The reason's seed in the chosen language (#859). A feed cached before it had
// `reasonSeed`, and every other reason, is main's own sentence.
function reasonOf(rec: RecommendationEntry): string {
  if (!rec.reasonSeed) return rec.reason;
  const reason = becauseYouLiked(shownName(rec.reasonSeed.title, rec.reasonSeed.names));
  return rec.airing ? `Airing now · ${reason}` : reason;
}

const libraryStore = useLibraryStore();
// Back/Forward restores this page's scroll (#805).
const scrollRoot = ref<HTMLElement | null>(null);
useScrollRestoration(scrollRoot, 'recommendations:');
const trackersStore = useTrackersStore();
// The resolved `forYou` source's feed (#711); main resolves the source per read.
const { recommendations, recommendationsTrackerId } = storeToRefs(trackersStore);

// The empty state names the source tracker: for Shikimori, today's copy.
const sourceLabel = computed(() => TRACKER_LABELS[recommendationsTrackerId.value ?? 'shikimori']);

// The cached feed is one flat list; the `airing` flag marks row membership
// (assigned in the main process by `splitAiringRow`), so partitioning here is
// a pure filter.
const sections = computed(() => {
  const airing = recommendations.value.filter((r) => r.airing);
  const main = recommendations.value.filter((r) => !r.airing);
  const out: { key: string; title: string; items: RecommendationEntry[] }[] = [];
  if (airing.length > 0) out.push({ key: 'airing', title: 'Airing now for you', items: airing });
  if (main.length > 0)
    out.push({ key: 'main', title: airing.length > 0 ? 'More for you' : '', items: main });
  return out;
});

const loading = ref(false);
const error = ref('');
const loaded = ref(false);

// The mount reads the cache-first feed; Refresh passes `force` (#711), which
// rebuilds an AniList or MyAnimeList feed. Shikimori ignores it.
async function load(force = false): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const res = await trackersStore.refreshRecommendations(force ? { force: true } : {});
    if (res.trackerId === null) {
      // Every tracker can be the `forYou` source (#711), as the Friends page names its sources.
      error.value =
        'Connect Shikimori, AniList or MyAnimeList in Settings to get personalized recommendations.';
    } else if (
      res.entries === null &&
      res.trackerId !== 'shikimori' &&
      recommendations.value.length === 0
    ) {
      // A failed or dropped AniList / MyAnimeList build with nothing on screen
      // is an error, not an empty list. Shikimori's null keeps today's state.
      error.value = `Couldn't load recommendations from ${TRACKER_LABELS[res.trackerId]}. Try Refresh.`;
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to load recommendations';
  } finally {
    loading.value = false;
    loaded.value = true;
  }
}

function open(rec: RecommendationEntry): void {
  if (rec.animeId !== null) libraryStore.openAnime(rec.animeId);
}

function scoreLabel(score: number): string {
  return score.toFixed(1);
}

onMounted(() => load());
</script>

<template>
  <main class="rec-view">
    <header class="topbar">
      <h2>For You</h2>
      <span v-if="recommendations.length > 0" class="sub"
        >· {{ recommendations.length }} picks</span
      >
      <div class="topbar-controls">
        <button
          class="icon-btn"
          :disabled="loading"
          @click="load(true)"
          title="Refresh recommendations"
        >
          <svg
            :class="{ spinning: loading }"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            width="18"
            height="18"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182M20.015 4.356v4.992"
            />
          </svg>
        </button>
      </div>
    </header>

    <div ref="scrollRoot" class="body">
      <div v-if="loading && recommendations.length === 0" class="empty-state">
        <p>Finding shows you'll love…</p>
      </div>
      <div v-else-if="error" class="empty-state">
        <div class="es-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"
            />
          </svg>
        </div>
        <p>{{ error }}</p>
      </div>
      <div v-else-if="loaded && recommendations.length === 0" class="empty-state">
        <div class="es-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"
            />
          </svg>
        </div>
        <p>Rate a few shows on the {{ sourceLabel }} tab and we'll suggest what to watch next.</p>
      </div>
      <template v-else>
        <section v-for="section in sections" :key="section.key" class="rec-section">
          <h3 v-if="section.title" class="section-title">{{ section.title }}</h3>
          <div class="poster-grid">
            <div
              v-for="rec in section.items"
              :key="rec.malId"
              class="acard rec-card"
              data-peek
              :class="{ clickable: rec.animeId !== null }"
              @click="open(rec)"
            >
              <div class="poster-wrap">
                <img
                  :src="rec.posterUrl"
                  :alt="shownName(rec.title, rec.names)"
                  class="poster"
                  loading="lazy"
                />
                <span v-if="rec.airing" class="airing-badge">Airing</span>
                <span v-if="rec.communityScore > 0" class="score-badge"
                  >★ {{ scoreLabel(rec.communityScore) }}</span
                >
                <span v-if="rec.animeId === null" class="rec-unavailable"
                  >Not on smotret-anime</span
                >
              </div>
              <div class="acard-info">
                <div class="acard-title" :title="nameTooltip(rec.title, rec.names)">
                  <TitleName :title="rec.title" :names="rec.names" />
                </div>
                <div class="rec-reason" :title="reasonOf(rec)">{{ reasonOf(rec) }}</div>
              </div>
            </div>
          </div>
        </section>
      </template>
    </div>
  </main>
</template>

<style scoped>
.rec-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  min-width: 0;
}

.topbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 var(--pad-x);
  height: 64px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg) 86%, transparent);
  backdrop-filter: blur(8px);
}

.topbar h2 {
  font-family: var(--font-display);
  font-size: 1.32rem;
  font-weight: 700;
  letter-spacing: -0.015em;
}

.topbar .sub {
  color: var(--text-3);
  font-size: 0.9rem;
}

.topbar-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.icon-btn {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-btn);
  color: var(--text-3);
  padding: 7px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
}

.icon-btn:hover:not(:disabled) {
  color: var(--text);
  border-color: var(--accent);
}

.icon-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.spinning {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.body {
  flex: 1;
  overflow-y: auto;
  padding: var(--pad-y) var(--pad-x) 48px;
}

.rec-section + .rec-section {
  margin-top: 28px;
}

.section-title {
  font-family: var(--font-display);
  font-size: 1.02rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  margin-bottom: 14px;
}

.airing-badge {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 3;
  font-size: 0.66rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 2px 7px;
  border-radius: 6px;
  color: #fff;
  background: color-mix(in srgb, var(--accent) 78%, black);
}

.rec-card.clickable {
  cursor: pointer;
}

.rec-card:not(.clickable) {
  cursor: default;
}

.rec-unavailable {
  position: absolute;
  bottom: 8px;
  left: 8px;
  right: 8px;
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  color: var(--text-2);
  font-size: 0.68rem;
  text-align: center;
  padding: 3px 6px;
  border-radius: var(--radius-btn);
  backdrop-filter: blur(4px);
}

.rec-reason {
  margin-top: 4px;
  font-size: 0.72rem;
  color: var(--accent);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
