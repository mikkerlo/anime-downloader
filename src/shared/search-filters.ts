// Search's Shikimori-backed filters (#798 S2). smotret-anime has no age
// rating, no "announced" status and no sort but its MAL-score order, so any of
// these sends `search:advanced` to Shikimori's public `/api/animes` instead
// (`src/main/lib/shikimori-search.ts`). Main routes on `needsShikimori`; the
// renderer names the same filters in a Shikimori error.

/** The age ratings the panel offers, in its order, with their labels. */
export const SEARCH_AGE_RATINGS: readonly { id: SearchAgeRating; label: string }[] = [
  { id: 'g', label: 'G' },
  { id: 'pg', label: 'PG' },
  { id: 'pg_13', label: 'PG-13' },
  { id: 'r', label: 'R-17+' },
  { id: 'r_plus', label: 'R+' }
]

/** The Shikimori sorts the panel offers after the default MAL-score order. */
export const SEARCH_SORTS: readonly { id: SearchSort; label: string }[] = [
  { id: 'popularity', label: 'Popularity' },
  { id: 'newest', label: 'Newest' },
  { id: 'name', label: 'Name' }
]

/**
 * The `name` of the error main throws when the Shikimori read itself failed.
 * Electron keeps a named error's name in the rejection text, so the renderer
 * tells it from a failed smotret lookup after a good Shikimori page.
 */
export const SHIKIMORI_SEARCH_ERROR = 'ShikimoriSearchError'

/** What each set Shikimori-only filter is, for "Couldn't reach Shikimori for …". */
export function shikimoriOnlyFilters(filters: AdvancedSearchFilters): string[] {
  const out: string[] = []
  if (filters.ageRatings?.length) out.push('the age-rating filter')
  if (filters.status === 'announced') out.push('the Announced status')
  if (filters.sort) {
    const label = SEARCH_SORTS.find((s) => s.id === filters.sort)?.label ?? filters.sort
    out.push(`the ${label.toLowerCase()} sort`)
  }
  return out
}

/** True when a filter only Shikimori can apply is set. */
export function needsShikimori(filters: AdvancedSearchFilters): boolean {
  return shikimoriOnlyFilters(filters).length > 0
}
