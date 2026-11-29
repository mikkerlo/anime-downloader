// Presentation for the list statuses — labels + swatch colors for the list
// page's breakdown bar/legend and recent-activity chips. Keyed on the raw
// status names the Shikimori stats block returns.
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
