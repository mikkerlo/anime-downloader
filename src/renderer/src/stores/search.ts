import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  SEARCH_TYPE_OPTIONS,
  SMOTRET_GENRE_BY_ID,
  SMOTRET_TOKEN_GENRE_IDS
} from '@shared/smotret-genres'
import {
  SEARCH_AGE_RATINGS,
  SEARCH_SORTS,
  SHIKIMORI_SEARCH_ERROR,
  shikimoriOnlyFilters
} from '@shared/search-filters'
import { ipcErrorText } from '../lib/ipc-error'

// The remote Search (#798): the filters, the submitted query and the loaded
// pages. Search is `v-show`-mounted, so they survive opening a title and
// coming back; nothing persists across restarts. The view debounces filter
// changes and calls `run()`; each run bumps `generation`, and a reply for an
// older generation is dropped, so a slower earlier search can't overwrite a
// newer one.

/** The panel's filters: everything but the text query. */
export type SearchPanelFilters = Omit<AdvancedSearchFilters, 'query'>

export interface SearchChip {
  /** `clearFilter` takes this. */
  id: string
  label: string
  title?: string
  /** Set on a filter only Shikimori applies (#798 S2): the chip says so. */
  via?: 'Shikimori'
}

const SEASON_LABEL: Record<SmotretSeasonName, string> = {
  winter: 'Winter',
  spring: 'Spring',
  summer: 'Summer',
  autumn: 'Autumn'
}

function typeLabel(id: SmotretSeriesType): string {
  return SEARCH_TYPE_OPTIONS.find((t) => t.id === id)?.label ?? id
}

/** A genre's label: the bundled English name, with its Russian title as the tooltip. */
export function genreLabel(id: number): { label: string; title?: string } {
  const g = SMOTRET_GENRE_BY_ID.get(id)
  return g ? { label: g.en, title: g.ru } : { label: `Genre ${id}` }
}

export function yearRangeLabel(from?: number, to?: number): string {
  if (from !== undefined && to !== undefined) return from === to ? `${from}` : `${from}–${to}`
  return from !== undefined ? `From ${from}` : `Until ${to}`
}

function chipsOf(f: SearchPanelFilters): SearchChip[] {
  const chips: SearchChip[] = []
  for (const id of f.genres ?? []) chips.push({ id: `genre:${id}`, ...genreLabel(id) })
  for (const id of f.excludeGenres ?? []) {
    const { label, title } = genreLabel(id)
    chips.push({ id: `exclude:${id}`, label: `Not ${label}`, title })
  }
  for (const t of f.types ?? []) chips.push({ id: `type:${t}`, label: typeLabel(t) })
  if (f.season) {
    chips.push({ id: 'season', label: `${SEASON_LABEL[f.season.name]} ${f.season.year}` })
  } else if (f.yearFrom !== undefined || f.yearTo !== undefined) {
    chips.push({ id: 'year', label: yearRangeLabel(f.yearFrom, f.yearTo) })
  }
  if (f.status === 'announced') chips.push({ id: 'status', label: 'Announced', via: 'Shikimori' })
  else if (f.status) {
    chips.push({ id: 'status', label: f.status === 'ongoing' ? 'Ongoing' : 'Finished' })
  }
  if (f.minScore) chips.push({ id: 'minScore', label: `Score ${f.minScore}+` })
  if (f.onlyWithEpisodes) chips.push({ id: 'onlyWithEpisodes', label: 'With episodes' })
  for (const id of f.ageRatings ?? []) {
    const label = SEARCH_AGE_RATINGS.find((a) => a.id === id)?.label ?? id
    chips.push({ id: `age:${id}`, label, via: 'Shikimori' })
  }
  if (f.sort) {
    const label = SEARCH_SORTS.find((s) => s.id === f.sort)?.label ?? f.sort
    chips.push({ id: 'sort', label: `By ${label.toLowerCase()}`, via: 'Shikimori' })
  }
  return chips
}

/** "a", "a and b", "a, b and c". */
function listPhrase(parts: string[]): string {
  return parts.length <= 1
    ? (parts[0] ?? '')
    : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/** A failed search's source and its text, from the rejection main sent. */
function failureOf(
  err: unknown,
  req: AdvancedSearchFilters
): { source: AdvancedSearchResponse['source']; text: string; reason: string } {
  const text = ipcErrorText(err)
  const tag = `${SHIKIMORI_SEARCH_ERROR}: `
  if (!text.startsWith(tag)) return { source: 'smotret', text, reason: '' }
  return {
    source: 'shikimori',
    text: text.slice(tag.length),
    reason: listPhrase(shikimoriOnlyFilters(req))
  }
}

/** A structured-clone-safe copy of reactive state, for IPC. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export const useSearchStore = defineStore('search', () => {
  const filters = ref<SearchPanelFilters>({})
  /** The last submitted text query; a filter change searches with this, not the box. */
  const query = ref('')
  const results = ref<AdvancedSearchResult[]>([])
  const next = ref<AdvancedSearchCursor | null>(null)
  const loading = ref(false)
  const loadingMore = ref(false)
  /** The first page's failure. */
  const error = ref<string | null>(null)
  /** A "Load more" failure; the loaded cards stay. */
  const moreError = ref<string | null>(null)
  const searched = ref(false)
  const generation = ref(0)
  /** Where the loaded pages came from: Shikimori when a Shikimori-only filter is set (S2). */
  const source = ref<AdvancedSearchResponse['source']>('smotret')
  /** Matching titles the loaded Shikimori pages had that smotret-anime doesn't. */
  const hiddenCount = ref(0)
  /** Which host `error` / `moreError` is about. */
  const errorSource = ref<AdvancedSearchResponse['source']>('smotret')
  /** For a Shikimori failure, the filters that needed it: "the age-rating filter". */
  const errorReason = ref('')
  let lastRequest: AdvancedSearchFilters = {}

  function setFailure(err: unknown): string {
    const failure = failureOf(err, lastRequest)
    errorSource.value = failure.source
    errorReason.value = failure.reason
    return failure.text
  }

  const activeChips = computed(() => chipsOf(filters.value))
  /** True when any panel filter is set: the filter object holds no defaults. */
  const isActive = computed(() => activeChips.value.length > 0)

  function setQuery(q: string): void {
    query.value = q.trim()
  }

  function setFilter<K extends keyof SearchPanelFilters>(
    key: K,
    value: SearchPanelFilters[K] | undefined
  ): void {
    const f: SearchPanelFilters = { ...filters.value }
    const empty =
      value === undefined ||
      value === null ||
      value === false ||
      (Array.isArray(value) && value.length === 0) ||
      (key === 'minScore' && !value)
    if (empty) delete f[key]
    else f[key] = value
    // A season and a year range are exclusive.
    if (!empty && key === 'season') {
      delete f.yearFrom
      delete f.yearTo
    }
    if (!empty && (key === 'yearFrom' || key === 'yearTo')) delete f.season
    // `genreMatch` stays without included genres, so "Any of" picked before
    // the first genre (or kept past the last one) sticks; the URL builder and
    // the chips ignore it until a genre is included.
    filters.value = f
  }

  function clearFilter(chipId: string): void {
    const [kind, arg] = chipId.split(':')
    const f = filters.value
    switch (kind) {
      case 'genre':
        setFilter(
          'genres',
          f.genres?.filter((id) => id !== Number(arg))
        )
        break
      case 'exclude':
        setFilter(
          'excludeGenres',
          f.excludeGenres?.filter((id) => id !== Number(arg))
        )
        break
      case 'type':
        setFilter(
          'types',
          f.types?.filter((t) => t !== arg)
        )
        break
      case 'year': {
        const rest = { ...f }
        delete rest.yearFrom
        delete rest.yearTo
        filters.value = rest
        break
      }
      case 'age':
        setFilter(
          'ageRatings',
          f.ageRatings?.filter((a) => a !== arg)
        )
        break
      case 'season':
      case 'status':
      case 'minScore':
      case 'onlyWithEpisodes':
      case 'sort':
        setFilter(kind, undefined)
        break
    }
  }

  function clearAll(): void {
    filters.value = {}
  }

  /**
   * Signed out of smotret-anime: the genres it shows only to a signed-in
   * caller go, since main would drop them and the chip would do nothing.
   */
  function dropSignedInGenres(): void {
    const keep = (ids?: number[]): number[] | undefined =>
      ids?.filter((id) => !SMOTRET_TOKEN_GENRE_IDS.has(id))
    const f = filters.value
    if (
      ![...(f.genres ?? []), ...(f.excludeGenres ?? [])].some((id) =>
        SMOTRET_TOKEN_GENRE_IDS.has(id)
      )
    ) {
      return
    }
    setFilter('genres', keep(f.genres))
    setFilter('excludeGenres', keep(filters.value.excludeGenres))
  }

  function request(): AdvancedSearchFilters {
    return plain({ ...(query.value ? { query: query.value } : {}), ...filters.value })
  }

  /** The first page for the submitted query and the filters. False when it failed or was superseded. */
  function run(): Promise<boolean> {
    return firstPage(request())
  }

  async function firstPage(req: AdvancedSearchFilters): Promise<boolean> {
    const gen = ++generation.value
    lastRequest = req
    loading.value = true
    loadingMore.value = false
    searched.value = true
    error.value = null
    moreError.value = null
    try {
      const res = await window.api.searchAdvanced(req)
      if (gen !== generation.value) return false
      results.value = res.data
      next.value = res.next
      source.value = res.source
      hiddenCount.value = res.hiddenCount ?? 0
      return true
    } catch (err) {
      if (gen !== generation.value) return false
      console.error('Search failed:', err)
      results.value = []
      next.value = null
      hiddenCount.value = 0
      error.value = setFailure(err)
      return false
    } finally {
      if (gen === generation.value) loading.value = false
    }
  }

  /** The next page, appended. Answers the rows it added, for the star overlay. */
  async function loadMore(): Promise<AdvancedSearchResult[]> {
    const cursor = next.value
    if (!cursor || loading.value || loadingMore.value) return []
    const gen = generation.value
    loadingMore.value = true
    moreError.value = null
    try {
      const res = await window.api.searchAdvanced(lastRequest, plain(cursor))
      if (gen !== generation.value) return []
      const have = new Set(results.value.map((r) => r.id))
      const added = res.data.filter((r) => !have.has(r.id))
      results.value = [...results.value, ...added]
      next.value = res.next
      hiddenCount.value += res.hiddenCount ?? 0
      return added
    } catch (err) {
      if (gen === generation.value) {
        console.error('Search load more failed:', err)
        moreError.value = setFailure(err)
      }
      return []
    } finally {
      if (gen === generation.value) loadingMore.value = false
    }
  }

  /**
   * Re-sends what failed: the same filters, and the same cursor for "Load
   * more". Answers the rows it put on screen, for the star overlay.
   */
  async function retry(): Promise<AdvancedSearchResult[]> {
    if (moreError.value) return loadMore()
    return (await firstPage(lastRequest)) ? results.value : []
  }

  /** Back to "nothing searched": no query and no filters. */
  function reset(): void {
    generation.value++
    results.value = []
    next.value = null
    loading.value = false
    loadingMore.value = false
    error.value = null
    moreError.value = null
    searched.value = false
    hiddenCount.value = 0
  }

  return {
    filters,
    query,
    results,
    next,
    loading,
    loadingMore,
    error,
    moreError,
    searched,
    generation,
    source,
    hiddenCount,
    errorSource,
    errorReason,
    activeChips,
    isActive,
    setQuery,
    setFilter,
    clearFilter,
    clearAll,
    dropSignedInGenres,
    run,
    loadMore,
    retry,
    reset
  }
})
