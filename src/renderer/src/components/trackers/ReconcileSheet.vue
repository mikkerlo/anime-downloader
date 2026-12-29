<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { TRACKER_LABELS } from '@shared/trackers/labels';
import {
  reconcileSentText,
  useTrackersStore,
  type TrackerReconcilePick
} from '../../stores/trackers';
import { nameTooltip } from '../../composables/use-title-language';
import { LAYER } from '../overlay-layers';
import TitleName from '../shared/TitleName';

// The reconcile review (#708): the reviewed tracker's list against the
// primary's, by category, with a choice per row and in bulk. Main holds the
// review; the picks live in the trackers store for the session, so Close keeps
// them. "End review" drops the review; winners already queued stay queued.
// While a target is still sending, Close, Esc and "Finish in background" all
// leave it sending, shown in the sidebar (#774).
const props = defineProps<{ trackerId: TrackerId }>();
const store = useTrackersStore();
const {
  reconcileStates,
  reconcileErrors,
  reconcileReadProgress,
  reconcilePicks,
  reconcileTargets
} = storeToRefs(store);

const state = computed(() => reconcileStates.value[props.trackerId] ?? null);
const otherLabel = computed(() => TRACKER_LABELS[props.trackerId]);
const primaryLabel = computed(() => (state.value ? TRACKER_LABELS[state.value.primary] : ''));
const reading = computed(() => !state.value || state.value.phase === 'reading');
const startError = computed(() => reconcileErrors.value[props.trackerId] ?? '');
const readProgress = computed(() => reconcileReadProgress.value[props.trackerId] ?? null);

type Tab = 'differs' | 'only-primary' | 'only-other' | 'unmatched';
const TABS: Tab[] = ['differs', 'only-primary', 'only-other', 'unmatched'];
const tab = ref<Tab>('differs');

function tabLabel(t: Tab): string {
  if (t === 'differs') return 'Differs';
  if (t === 'only-primary') return `Only on ${primaryLabel.value}`;
  if (t === 'only-other') return `Only on ${otherLabel.value}`;
  return 'Can’t be matched';
}

const rows = computed(() => state.value?.rows ?? []);
function rowsOf(t: Tab): TrackerReconcileRow[] {
  return rows.value.filter((r) =>
    t === 'unmatched'
      ? r.category === 'unmatched' || r.category === 'pending-lookup'
      : r.category === t
  );
}
const tabRows = computed(() => rowsOf(tab.value));

const picks = computed(() => reconcilePicks.value[props.trackerId] ?? {});
const pickOf = (row: TrackerReconcileRow): TrackerReconcilePick | null =>
  picks.value[row.key] ?? null;

/** A row the user can still decide: matched, in a choice category, not held by main. */
function decidable(row: TrackerReconcileRow): boolean {
  return (
    row.malId !== null &&
    !row.decision &&
    (row.category === 'differs' || row.category === 'only-primary' || row.category === 'only-other')
  );
}

function choicesFor(row: TrackerReconcileRow): { value: TrackerReconcilePick; label: string }[] {
  const skip = { value: 'skip' as const, label: 'Skip' };
  if (row.category === 'differs') {
    return [
      { value: 'primary', label: `${primaryLabel.value} wins` },
      { value: 'other', label: `${otherLabel.value} wins` },
      skip
    ];
  }
  if (row.category === 'only-primary') {
    return [{ value: 'add-to-other', label: `Add to ${otherLabel.value}` }, skip];
  }
  if (row.category === 'only-other') {
    return [
      { value: 'add-to-primary', label: `Add to ${primaryLabel.value}` },
      ...(state.value?.canRemove
        ? [
            {
              value: 'remove' as const,
              label: `Remove from ${otherLabel.value} (deletes it there)`
            }
          ]
        : []),
      skip
    ];
  }
  return [];
}

function choiceLabel(choice: TrackerReconcileChoice): string {
  if (choice === 'primary') return `${primaryLabel.value} wins`;
  if (choice === 'other') return `${otherLabel.value} wins`;
  if (choice === 'add-to-other') return `Add to ${otherLabel.value}`;
  if (choice === 'add-to-primary') return `Add to ${primaryLabel.value}`;
  return `Remove from ${otherLabel.value}`;
}

function pick(row: TrackerReconcileRow, value: TrackerReconcilePick): void {
  store.setReconcilePick(props.trackerId, row.key, value);
}

// ---- Bulk --------------------------------------------------------------------
const decidableInTab = computed(() => tabRows.value.filter(decidable));
const confirmRemove = ref(false);

function pickAll(value: TrackerReconcilePick): void {
  for (const row of decidableInTab.value) pick(row, value);
}

function skipTheRest(): void {
  for (const row of decidableInTab.value) if (!pickOf(row)) pick(row, 'skip');
}

function confirmRemoveAll(): void {
  confirmRemove.value = false;
  pickAll('remove');
}

// ---- Apply -------------------------------------------------------------------
// Only a pick that is still a choice for the row's current category: a
// re-read can move a row (Differs to Only on ‹primary›) under its pick.
const writes = computed(() =>
  rows.value.filter((r) => {
    const p = pickOf(r);
    if (!decidable(r) || p === null || p === 'skip') return false;
    return choicesFor(r).some((c) => c.value === p);
  })
);
const busy = ref(false);
const applyError = ref('');

function winnerOf(row: TrackerReconcileRow, choice: TrackerReconcileChoice): TrackerRateValues {
  const side = choice === 'primary' || choice === 'add-to-other' ? row.primary : row.other;
  return { ...(side as TrackerRateValues) };
}

// A `differs` choice's other side as shown: main returns the row if it moved.
function loserOf(
  row: TrackerReconcileRow,
  choice: TrackerReconcileChoice
): TrackerRateValues | null {
  if (choice === 'primary') return { ...(row.other as TrackerRateValues) };
  if (choice === 'other') return { ...(row.primary as TrackerRateValues) };
  return null;
}

async function apply(): Promise<void> {
  const decisions: TrackerReconcileDecision[] = writes.value.map((row) => {
    const choice = pickOf(row) as TrackerReconcileChoice;
    return {
      malId: row.malId as number,
      choice,
      fields: [...row.fields],
      values: winnerOf(row, choice),
      loser: loserOf(row, choice)
    };
  });
  if (decisions.length === 0) return;
  busy.value = true;
  applyError.value = '';
  try {
    await store.applyReconcile(props.trackerId, decisions);
  } catch (err) {
    applyError.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = false;
  }
}

// ---- Progress ----------------------------------------------------------------
const targets = computed(() => (state.value?.targets ?? []).filter((t) => t.total > 0));
// Main's `final` says a target is done, never its counts.
const sending = computed(() =>
  Object.values(reconcileTargets.value[props.trackerId] ?? {}).some((t) => !t.final)
);

// ---- Values ------------------------------------------------------------------
const STATUS_LABEL: Record<string, string> = {
  planned: 'Planned',
  watching: 'Watching',
  rewatching: 'Rewatching',
  completed: 'Completed',
  on_hold: 'On Hold',
  dropped: 'Dropped'
};
const FIELDS: SyncRateField[] = ['status', 'episodes', 'score', 'rewatches'];

function cell(values: TrackerRateValues | null, f: SyncRateField): string {
  if (!values) return '—';
  if (f === 'status') return STATUS_LABEL[values.status] ?? values.status;
  if (f === 'episodes') return `${values.episodes} ep`;
  if (f === 'score') return values.score > 0 ? `Score ${values.score}` : 'No score';
  return `${values.rewatches} rewatch${values.rewatches === 1 ? '' : 'es'}`;
}

function reasonOf(row: TrackerReconcileRow): string {
  if (row.category === 'pending-lookup') {
    return row.error ? `Lookup failed: ${row.error}` : 'Not looked up yet';
  }
  if (row.reason === 'no-mal-id') return 'No MyAnimeList id, so it can’t be matched';
  const missing = row.reason?.replace(/^not-on-/, '') as TrackerId | undefined;
  return missing && TRACKER_LABELS[missing] ? `Not on ${TRACKER_LABELS[missing]}` : '';
}

const pendingLookups = computed(() => rows.value.some((r) => r.category === 'pending-lookup'));

function retry(): void {
  void store.openReconcileSheet(props.trackerId);
}

function close(): void {
  store.closeReconcile();
}

async function endReview(): Promise<void> {
  try {
    await store.cancelReconcile(props.trackerId);
  } catch (err) {
    applyError.value = err instanceof Error ? err.message : String(err);
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  e.stopImmediatePropagation();
  close();
}
onMounted(() => window.addEventListener('keydown', onKeydown, true));
onUnmounted(() => window.removeEventListener('keydown', onKeydown, true));
</script>

<template>
  <div
    class="sl-backdrop"
    data-testid="reconcile-backdrop"
    :style="{ zIndex: LAYER.reviewSheet }"
    @click.self="close"
  >
    <div class="sl-modal sheet" data-testid="reconcile-sheet">
      <div class="sl-title" data-testid="reconcile-title">
        Review differences: {{ otherLabel
        }}<template v-if="primaryLabel"> vs {{ primaryLabel }} (primary)</template>
      </div>

      <p v-if="startError" class="sl-error" data-testid="reconcile-start-error">
        {{ startError }}
      </p>

      <div v-if="reading && !startError" class="progress" data-testid="reconcile-reading">
        <p class="sl-muted">Reading your {{ otherLabel }} list…</p>
        <div v-if="readProgress" class="bar">
          <div
            class="fill"
            :style="{ width: `${(100 * readProgress.done) / Math.max(1, readProgress.total)}%` }"
          ></div>
        </div>
        <p v-if="readProgress" class="sl-muted" data-testid="reconcile-read-count">
          {{ readProgress.done }} of {{ readProgress.total }}
        </p>
      </div>

      <template v-if="state && !reading">
        <p v-if="state.readError" class="sl-warn" data-testid="reconcile-read-error">
          Couldn’t read {{ otherLabel }}: {{ state.readError }}
          <button class="sl-btn" @click="retry">Try again</button>
        </p>

        <div class="tabs" role="tablist">
          <button
            v-for="t in TABS"
            :key="t"
            class="tab"
            role="tab"
            :class="{ active: tab === t }"
            :data-tab="t"
            @click="tab = t"
          >
            {{ tabLabel(t) }}
            <span class="count" data-testid="tab-count">{{ rowsOf(t).length }}</span>
          </button>
        </div>

        <div v-if="decidableInTab.length > 0" class="bulk" data-testid="reconcile-bulk">
          <template v-if="tab === 'differs'">
            <button class="sl-btn" data-bulk="primary" @click="pickAll('primary')">
              {{ primaryLabel }} wins for all {{ decidableInTab.length }} differences
            </button>
            <button class="sl-btn" data-bulk="other" @click="pickAll('other')">
              {{ otherLabel }} wins for all {{ decidableInTab.length }}
            </button>
          </template>
          <button
            v-else-if="tab === 'only-primary'"
            class="sl-btn"
            data-bulk="add-to-other"
            @click="pickAll('add-to-other')"
          >
            Add all {{ decidableInTab.length }} to {{ otherLabel }}
          </button>
          <template v-else-if="tab === 'only-other'">
            <button class="sl-btn" data-bulk="add-to-primary" @click="pickAll('add-to-primary')">
              Add all {{ decidableInTab.length }} to {{ primaryLabel }}
            </button>
            <button
              v-if="state.canRemove"
              class="sl-btn"
              data-bulk="remove"
              @click="confirmRemove = true"
            >
              Remove all {{ decidableInTab.length }} from {{ otherLabel }}
            </button>
          </template>
          <button class="sl-btn" data-bulk="skip" @click="skipTheRest">Skip the rest</button>
        </div>
        <p v-if="confirmRemove" class="sl-warn" data-testid="reconcile-confirm-remove">
          Remove {{ decidableInTab.length }} title{{ decidableInTab.length === 1 ? '' : 's' }} from
          {{ otherLabel }}? This deletes them on {{ otherLabel }}.
          <button class="sl-btn" data-action="confirm-remove" @click="confirmRemoveAll">
            Remove
          </button>
          <button class="sl-btn" @click="confirmRemove = false">Cancel</button>
        </p>

        <p v-if="tabRows.length === 0" class="sl-text" data-testid="reconcile-empty">
          Nothing here.
        </p>
        <div v-if="tab === 'unmatched' && pendingLookups" class="sl-muted">
          Some titles couldn’t be looked up on {{ TRACKER_LABELS.anilist }}.
          <button class="sl-btn" data-action="retry-lookups" @click="retry">Retry</button>
        </div>

        <div
          v-for="row in tabRows"
          :key="row.key"
          class="row"
          data-peek
          :class="{ greyed: row.category === 'unmatched' || row.category === 'pending-lookup' }"
          :data-key="row.key"
          data-testid="reconcile-row"
        >
          <img v-if="row.poster" class="poster" :src="row.poster" alt="" />
          <div class="row-body">
            <div class="row-title" :title="nameTooltip(row.title, row.names)">
              <TitleName :title="row.title" :names="row.names" />
            </div>
            <div class="sides">
              <div class="side">
                <span class="side-label">{{ primaryLabel }}</span>
                <span
                  v-for="f in FIELDS"
                  :key="f"
                  class="value"
                  :class="{ diff: row.fields.includes(f) }"
                  :data-field="f"
                  >{{ cell(row.primary, f) }}</span
                >
              </div>
              <div class="side">
                <span class="side-label">{{ otherLabel }}</span>
                <span
                  v-for="f in FIELDS"
                  :key="f"
                  class="value"
                  :class="{ diff: row.fields.includes(f) }"
                  :data-field="f"
                  >{{ cell(row.other, f) }}</span
                >
              </div>
            </div>
            <p v-if="reasonOf(row)" class="sl-muted reason" data-testid="reconcile-reason">
              {{ reasonOf(row) }}
            </p>
            <p v-if="row.returned" class="sl-warn" data-testid="reconcile-returned">
              This title changed since you decided. Choose again.
            </p>
            <p
              v-if="row.error && row.category !== 'pending-lookup'"
              class="sl-error"
              data-testid="reconcile-row-error"
            >
              {{ row.error }}
            </p>
            <p v-if="row.decision" class="sl-muted" data-testid="reconcile-queued">
              Queued: {{ choiceLabel(row.decision) }}
            </p>
            <div v-else-if="decidable(row)" class="choices">
              <label v-for="c in choicesFor(row)" :key="c.value" class="choice">
                <input
                  type="radio"
                  :name="`reconcile-${row.key}`"
                  :value="c.value"
                  :checked="pickOf(row) === c.value"
                  :data-choice="c.value"
                  @change="pick(row, c.value)"
                />
                {{ c.label }}
              </label>
            </div>
          </div>
        </div>

        <div v-for="t in targets" :key="t.trackerId" class="target" data-testid="reconcile-target">
          <div class="bar">
            <div class="fill" :style="{ width: `${(100 * t.sent) / Math.max(1, t.total)}%` }"></div>
          </div>
          <p class="sl-muted" data-testid="reconcile-sent">
            {{ TRACKER_LABELS[t.trackerId] }}: {{ reconcileSentText(t) }}
          </p>
          <p v-if="t.error" class="sl-warn" data-testid="reconcile-target-error">
            {{ TRACKER_LABELS[t.trackerId] }}: {{ t.error }}
          </p>
        </div>
        <p v-if="sending" class="sl-muted" data-testid="reconcile-keep-open">
          You can keep using the app. Keep it open until this finishes: if you quit, titles not sent
          yet come back the next time you review differences.
        </p>

        <p class="sl-muted" data-testid="reconcile-skip-note">
          Skipped titles show up again next time you review. Titles that can’t be matched are never
          written.
        </p>
      </template>

      <p v-if="applyError" class="sl-error" data-testid="reconcile-apply-error">{{ applyError }}</p>

      <div class="sl-actions">
        <button class="sl-btn" data-action="close" @click="close">Close</button>
        <button class="sl-btn" data-action="end" :disabled="busy" @click="endReview">
          End review
        </button>
        <button v-if="sending" class="sl-btn" data-action="background" @click="close">
          Finish in background
        </button>
        <button
          class="sl-btn primary"
          data-action="apply"
          :disabled="busy || reading || writes.length === 0"
          @click="apply"
        >
          Apply ({{ writes.length }} {{ writes.length === 1 ? 'write' : 'writes' }})
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped src="../shared-library/shared-library.css"></style>

<style scoped>
.sheet {
  width: 820px;
  max-height: 90vh;
  overflow-y: auto;
}

.tabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.tab {
  background: none;
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--text-2);
  padding: 4px 10px;
  cursor: pointer;
}

.tab.active {
  color: var(--text);
  border-color: var(--accent);
}

.count {
  opacity: 0.7;
}

.bulk {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.row {
  display: flex;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}

.row.greyed {
  opacity: 0.55;
}

.poster {
  width: 32px;
  height: 46px;
  object-fit: cover;
  border-radius: 4px;
}

.row-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.row-title {
  font-weight: 700;
  color: var(--text);
}

.side {
  display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: 12px;
}

.side-label {
  width: 90px;
  color: var(--text-2);
}

.value.diff {
  color: var(--accent);
  font-weight: 700;
}

.choices {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 12px;
}

.bar {
  height: 6px;
  background: var(--border);
  border-radius: 3px;
  overflow: hidden;
}

.fill {
  height: 100%;
  background: var(--accent);
}
</style>
