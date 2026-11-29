import { TRACKER_LABELS } from '@shared/trackers/labels'
import type { CardListRate } from '../stores/trackers'

// Presentation for the list statuses — labels + swatch colors for the list
// page's breakdown bar/legend and recent-activity chips, and the grids' card
// pill (#783). Keyed on the raw status names the Shikimori stats block returns.
export const LIST_META: Record<string, { label: string; color: string; chip: string }> = {
  watching: { label: 'Watching', color: 'var(--st-blue)', chip: 'blue' },
  completed: { label: 'Completed', color: 'var(--st-green)', chip: 'green' },
  rewatching: { label: 'Rewatching', color: 'var(--st-purple)', chip: 'purple' },
  planned: { label: 'Planned', color: 'var(--text-3)', chip: 'neutral' },
  on_hold: { label: 'On hold', color: 'var(--st-orange)', chip: 'orange' },
  dropped: { label: 'Dropped', color: 'var(--st-red)', chip: 'neutral' }
}

export function listLabel(status: string): string {
  return LIST_META[status]?.label ?? status
}

export function listColor(status: string): string {
  return LIST_META[status]?.color ?? 'var(--text-3)'
}

// The grids' card pill (#783). Watching and Rewatching show progress once an
// episode is in; `fallbackTotal` (the card's own episode count) stands in
// when the tracker has no total.
const WITH_PROGRESS: ReadonlySet<string> = new Set(['watching', 'rewatching'])

function progressOf(
  rate: CardListRate,
  fallbackTotal: number | null
): { episodes: number; total: number | null } | null {
  if (!WITH_PROGRESS.has(rate.status) || rate.episodes <= 0) return null
  return { episodes: rate.episodes, total: rate.total || fallbackTotal || null }
}

/** "Planned", "Watching 5/12", "Watching 5" with no known total. */
export function cardStatusLabel(rate: CardListRate, fallbackTotal: number | null = null): string {
  const label = listLabel(rate.status)
  const p = progressOf(rate, fallbackTotal)
  if (!p) return label
  return p.total ? `${label} ${p.episodes}/${p.total}` : `${label} ${p.episodes}`
}

/** "On your Shikimori list: Watching, 5 of 12 episodes". */
export function cardStatusTitle(rate: CardListRate, fallbackTotal: number | null = null): string {
  const head = `On your ${TRACKER_LABELS[rate.trackerId]} list: ${listLabel(rate.status)}`
  const p = progressOf(rate, fallbackTotal)
  if (!p) return head
  const unit = (p.total ?? p.episodes) === 1 ? 'episode' : 'episodes'
  return p.total ? `${head}, ${p.episodes} of ${p.total} ${unit}` : `${head}, ${p.episodes} ${unit}`
}
