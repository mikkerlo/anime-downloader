// @vitest-environment happy-dom
// The Search filter panel and its active-filter chips (#798): each control
// emits its one filter key, the genre chip cycles include → exclude → off, and
// the panel is disabled offline with its note.
import { describe, it, expect } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import SearchFilterPanel from '../../../src/renderer/src/components/search/SearchFilterPanel.vue'
import ActiveFilterChips from '../../../src/renderer/src/components/search/ActiveFilterChips.vue'
import type { SearchPanelFilters } from '../../../src/renderer/src/stores/search'

function panel(filters: SearchPanelFilters = {}, disabled = false): VueWrapper {
  return mount(SearchFilterPanel, { props: { filters, disabled } })
}

const sets = (w: VueWrapper): unknown[][] => (w.emitted('set') ?? []) as unknown[][]
const lastSet = (w: VueWrapper): unknown[] => sets(w).at(-1)!
const genre = (w: VueWrapper, id: number) => w.find(`.gp-chip[data-genre-id="${id}"]`)

describe('SearchFilterPanel', () => {
  it('a genre chip cycles include → exclude → off', async () => {
    const w = panel()
    expect(genre(w, 2).attributes('data-state')).toBe('off')
    expect(genre(w, 2).text()).toBe('Adventure')
    expect(genre(w, 2).attributes('title')).toBe('Приключения')

    await genre(w, 2).trigger('click')
    expect(sets(w)).toEqual([['genres', [2]]])

    await w.setProps({ filters: { genres: [2, 10] } })
    expect(genre(w, 2).attributes('data-state')).toBe('include')
    await genre(w, 2).trigger('click')
    expect(sets(w).slice(1)).toEqual([
      ['genres', [10]],
      ['excludeGenres', [2]]
    ])

    await w.setProps({ filters: { genres: [10], excludeGenres: [2] } })
    expect(genre(w, 2).attributes('data-state')).toBe('exclude')
    await genre(w, 2).trigger('click')
    expect(lastSet(w)).toEqual(['excludeGenres', []])
  })

  it('all of / any of, and the search inside the genre list', async () => {
    const w = panel({ genres: [2] })
    expect(w.find('[data-testid="genre-match-all"]').classes()).toContain('active')
    await w.find('[data-testid="genre-match-any"]').trigger('click')
    expect(lastSet(w)).toEqual(['genreMatch', 'any'])

    await w.find('[data-testid="genre-search"]').setValue('horr')
    expect(w.findAll('.gp-chip').map((c) => c.text())).toEqual(['Horror'])
    await w.find('[data-testid="genre-search"]').setValue('ужас')
    expect(w.findAll('.gp-chip').map((c) => c.text())).toEqual(['Horror'])
  })

  it('type checkboxes emit the type list', async () => {
    const w = panel()
    await w.find('[data-testid="type-movie"]').setValue(true)
    expect(lastSet(w)).toEqual(['types', ['movie']])
    await w.setProps({ filters: { types: ['movie'] } })
    await w.find('[data-testid="type-ova"]').setValue(true)
    expect(lastSet(w)).toEqual(['types', ['movie', 'ova']])
    await w.find('[data-testid="type-movie"]').setValue(false)
    expect(lastSet(w)).toEqual(['types', []])
  })

  it('a year range, or a single season: switching modes clears the other', async () => {
    const w = panel()
    await w.find('[data-testid="year-from"]').setValue('2010')
    expect(lastSet(w)).toEqual(['yearFrom', 2010])
    await w.find('[data-testid="year-to"]').setValue('2012')
    expect(lastSet(w)).toEqual(['yearTo', 2012])
    await w.find('[data-testid="year-to"]').setValue('1800')
    expect(lastSet(w)).toEqual(['yearTo', undefined])

    await w.find('[data-testid="year-mode-season"]').trigger('click')
    expect(sets(w).slice(-2)).toEqual([
      ['yearFrom', undefined],
      ['yearTo', undefined]
    ])
    expect(w.find('[data-testid="year-from"]').exists()).toBe(false)
    await w.find('[data-testid="season-year"]').setValue('2023')
    await w.find('[data-testid="season-name"]').setValue('autumn')
    expect(lastSet(w)).toEqual(['season', { name: 'autumn', year: 2023 }])

    await w.setProps({ filters: { season: { name: 'autumn', year: 2023 } } })
    await w.find('[data-testid="season-year"]').setValue('2024')
    expect(lastSet(w)).toEqual(['season', { name: 'autumn', year: 2024 }])

    await w.find('[data-testid="year-mode-range"]').trigger('click')
    expect(lastSet(w)).toEqual(['season', undefined])
  })

  it('a set season opens the panel in season mode', () => {
    const w = panel({ season: { name: 'spring', year: 2020 } })
    expect(w.find('[data-testid="year-from"]').exists()).toBe(false)
    expect((w.find('[data-testid="season-name"]').element as HTMLSelectElement).value).toBe(
      'spring'
    )
  })

  it('status, minimum score and "only titles with episodes"', async () => {
    const w = panel()
    await w.find('[data-testid="status-ongoing"]').trigger('click')
    expect(lastSet(w)).toEqual(['status', 'ongoing'])
    await w.find('[data-testid="status-finished"]').trigger('click')
    expect(lastSet(w)).toEqual(['status', 'finished'])
    await w.find('[data-testid="status-any"]').trigger('click')
    expect(lastSet(w)).toEqual(['status', undefined])

    expect(w.find('[data-testid="min-score-value"]').text()).toBe('Any')
    await w.find('[data-testid="min-score"]').setValue('7.5')
    expect(lastSet(w)).toEqual(['minScore', 7.5])
    await w.find('[data-testid="min-score"]').setValue('0')
    expect(lastSet(w)).toEqual(['minScore', undefined])
    await w.setProps({ filters: { minScore: 8 } })
    expect(w.find('[data-testid="min-score-value"]').text()).toBe('8+')

    await w.find('[data-testid="only-with-episodes"]').setValue(true)
    expect(lastSet(w)).toEqual(['onlyWithEpisodes', true])
    expect(w.find('[data-testid="search-sort"]').text()).toBe('Sorted by MAL score')
  })

  it('offline: every control is disabled, with the note', () => {
    const w = panel({ genres: [2] }, true)
    expect(w.find('[data-testid="filters-offline-note"]').text()).toBe(
      'Filters need an internet connection. Searching titles saved on this PC.'
    )
    const controls = w.findAll('button, input, select')
    expect(controls.length).toBeGreaterThan(80)
    expect(controls.filter((c) => !(c.element as HTMLInputElement).disabled)).toEqual([])
  })

  it('online: no note, and the controls are enabled', () => {
    const w = panel()
    expect(w.find('[data-testid="filters-offline-note"]').exists()).toBe(false)
    expect((w.find('[data-testid="type-tv"]').element as HTMLInputElement).disabled).toBe(false)
  })

  it('the genres smotret shows only signed in are listed only with signedIn', async () => {
    const signedInOnly = [12, 26, 28, 33, 34, 65, 81]
    const ids = (w: VueWrapper): number[] =>
      w.findAll('.gp-chip').map((c) => Number(c.attributes('data-genre-id')))
    const w = panel()
    expect(ids(w)).toHaveLength(74)
    expect(ids(w).filter((id) => signedInOnly.includes(id))).toEqual([])

    const s = mount(SearchFilterPanel, { props: { filters: {}, signedIn: true } })
    expect(ids(s)).toHaveLength(81)
    expect(ids(s).filter((id) => signedInOnly.includes(id))).toEqual(signedInOnly)
    expect(ids(s)).toEqual([...ids(s)].sort((a, b) => a - b))
    expect(genre(s, 65).text()).toBe('Magical Sex Shift')
    await genre(s, 81).trigger('click')
    expect(lastSet(s)).toEqual(['genres', [81]])
  })

  // S2 (#798): the Shikimori-only controls.
  it('age-rating checkboxes emit the rating list, with their via Shikimori note', async () => {
    const w = panel()
    const labels = w
      .findAll('[data-testid^="age-"]')
      .filter((e) => e.element.tagName === 'INPUT')
      .map((e) => e.element.parentElement!.textContent!.trim())
    expect(labels).toEqual(['G', 'PG', 'PG-13', 'R-17+', 'R+'])
    expect(w.find('[data-testid="age-via"]').text()).toBe('via Shikimori')

    await w.find('[data-testid="age-pg_13"]').setValue(true)
    expect(lastSet(w)).toEqual(['ageRatings', ['pg_13']])
    await w.setProps({ filters: { ageRatings: ['pg_13'] } })
    expect((w.find('[data-testid="age-pg_13"]').element as HTMLInputElement).checked).toBe(true)
    await w.find('[data-testid="age-r_plus"]').setValue(true)
    expect(lastSet(w)).toEqual(['ageRatings', ['pg_13', 'r_plus']])
    await w.find('[data-testid="age-pg_13"]').setValue(false)
    expect(lastSet(w)).toEqual(['ageRatings', []])
  })

  it('Announced is a status, noted as via Shikimori', async () => {
    const w = panel()
    await w.find('[data-testid="status-announced"]').trigger('click')
    expect(lastSet(w)).toEqual(['status', 'announced'])
    await w.setProps({ filters: { status: 'announced' } })
    expect(w.find('[data-testid="status-announced"]').classes()).toContain('active')
    expect(w.find('[data-testid="status-via"]').text()).toBe('Announced via Shikimori')
  })

  it('the sort pills, and the label follows the sort', async () => {
    const w = panel()
    expect(w.find('[data-testid="sort-score"]').classes()).toContain('active')
    expect(w.find('[data-testid="search-sort"]').text()).toBe('Sorted by MAL score')
    await w.find('[data-testid="sort-popularity"]').trigger('click')
    expect(lastSet(w)).toEqual(['sort', 'popularity'])

    await w.setProps({ filters: { sort: 'popularity' } })
    expect(w.find('[data-testid="sort-popularity"]').classes()).toContain('active')
    expect(w.find('[data-testid="search-sort"]').text()).toBe('Sorted by popularity via Shikimori')
    await w.setProps({ filters: { sort: 'newest' } })
    expect(w.find('[data-testid="search-sort"]').text()).toBe('Sorted by newest via Shikimori')
    await w.find('[data-testid="sort-name"]').trigger('click')
    expect(lastSet(w)).toEqual(['sort', 'name'])
    await w.find('[data-testid="sort-score"]').trigger('click')
    expect(lastSet(w)).toEqual(['sort', undefined])
  })
})

describe('ActiveFilterChips', () => {
  const chips = [
    { id: 'genre:2', label: 'Adventure', title: 'Приключения' },
    { id: 'type:movie', label: 'Movie' }
  ]

  it('renders a chip per filter; × removes one and Clear all clears them', async () => {
    const w = mount(ActiveFilterChips, { props: { chips } })
    const rendered = w.findAll('[data-testid="active-chip"]')
    expect(rendered.map((c) => c.find('.af-label').text())).toEqual(['Adventure', 'Movie'])
    expect(rendered[0].attributes('title')).toBe('Приключения')

    await rendered[1].find('[data-testid="active-chip-remove"]').trigger('click')
    expect(w.emitted('remove')).toEqual([['type:movie']])
    await w.find('[data-testid="clear-all-filters"]').trigger('click')
    expect(w.emitted('clearAll')).toHaveLength(1)
  })

  it('a Shikimori-only chip says via Shikimori; the others do not', () => {
    const w = mount(ActiveFilterChips, {
      props: { chips: [...chips, { id: 'age:pg_13', label: 'PG-13', via: 'Shikimori' as const }] }
    })
    const rendered = w.findAll('[data-testid="active-chip"]')
    expect(rendered.map((c) => c.find('[data-testid="active-chip-via"]').exists())).toEqual([
      false,
      false,
      true
    ])
    expect(rendered[2].find('[data-testid="active-chip-via"]').text()).toBe('via Shikimori')
  })

  it('renders nothing with no active filter', () => {
    const w = mount(ActiveFilterChips, { props: { chips: [] } })
    expect(w.find('[data-testid="active-chips"]').exists()).toBe(false)
  })
})
