// The Activity history page's pure parts (#864): joining pages, a fresh page 1
// over the loaded rows, the filters, the day groups and the wording.
import { describe, it, expect } from 'vitest'
import {
  appendPage,
  applyFirstPage,
  clockTime,
  dayLabel,
  filterHistory,
  filtersFor,
  groupByDay,
  sortHistory,
  type HistoryFilter
} from '../../src/renderer/src/lib/history-timeline'
import { historyActionText } from '../../src/renderer/src/lib/history-actions'
import { friendListUrl, userHistoryUrl } from '../../src/shared/trackers/friend-links'

/** A local wall-clock time, so the day groups hold in any zone. */
const at = (day: number, hour: number, minute = 0): string =>
  new Date(2026, 11, day, hour, minute).toISOString()

function row(id: number, over: Partial<TrackerHistoryEntry> = {}): TrackerHistoryEntry {
  return {
    source: 'shikimori',
    id,
    createdAt: at(1, 0, id % 60),
    action: { kind: 'episodes', episodes: [id] },
    malId: id,
    animeName: `Anime ${id}`,
    animeImage: '',
    smotretAnime: null,
    titleUrl: `https://shikimori.io/animes/${id}`,
    ...over
  }
}
const ids = (rows: readonly TrackerHistoryEntry[]): number[] => rows.map((r) => r.id)
const rows = (...list: number[]): TrackerHistoryEntry[] => list.map((id) => row(id))

describe('appendPage', () => {
  it('shows a row both pages carry once, as the newer read has it', () => {
    const newer = row(8, { action: { kind: 'rated', score: 9 } })
    const out = appendPage(rows(10, 9, 8), [newer, row(7)])
    expect(ids(out)).toEqual([10, 9, 8, 7])
    expect(out[2]).toBe(newer)
  })
})

describe('applyFirstPage', () => {
  it('replaces a row by id when its action changed, and moves it up', () => {
    const folded = row(8, { action: { kind: 'episodes', episodes: [5, 6] } })
    const out = applyFirstPage(rows(10, 9, 8, 7), [folded, row(10), row(9)], true)
    expect(ids(out.rows)).toEqual([8, 10, 9, 7])
    expect(out.rows[0]).toBe(folded)
    expect(out).toMatchObject({ restarted: false, removed: 0 })
  })

  it('puts new rows on top and keeps the ones pushed past page 1', () => {
    const out = applyFirstPage(rows(10, 9, 8, 7), rows(12, 11, 10, 9), true)
    expect(ids(out.rows)).toEqual([12, 11, 10, 9, 8, 7])
    expect(out).toMatchObject({ restarted: false, removed: 0 })
  })

  it('drops a loaded row the tracker removed from page 1’s span', () => {
    const out = applyFirstPage(rows(10, 9, 8, 7, 6), rows(10, 8, 7), true)
    expect(ids(out.rows)).toEqual([10, 8, 7, 6])
    expect(out).toMatchObject({ restarted: false, removed: 1 })
  })

  it('a row folded up from a deeper page takes none of its old neighbours with it', () => {
    const out = applyFirstPage(rows(10, 9, 8, 7, 6, 5), rows(5, 10, 9), true)
    expect(ids(out.rows)).toEqual([5, 10, 9, 8, 7, 6])
    expect(out.removed).toBe(0)
  })

  it('starts over when page 1 shares no row with the loaded ones', () => {
    const out = applyFirstPage(rows(10, 9, 8), rows(200, 199), true)
    expect(ids(out.rows)).toEqual([200, 199])
    expect(out.restarted).toBe(true)
  })

  it('starts over when the only shared row is an old one an edit moved up', () => {
    const edited = row(8, { action: { kind: 'rated', score: 9 } })
    const loaded = rows(10, 9, 8, 7, 6)
    // Rows 10 and 9 are on page 2 now, below a gap: they weren't removed.
    for (const page of [
      [row(30), edited, row(29), row(28)],
      [row(30), row(29), row(28), edited]
    ]) {
      expect(applyFirstPage(loaded, page, true)).toEqual({
        rows: page,
        restarted: true,
        removed: 0
      })
    }
  })

  it('starts over when a page’s worth of rows is gone', () => {
    const out = applyFirstPage(rows(10, 9, 8, 7, 6), rows(8, 7), true)
    expect(out).toMatchObject({ restarted: true, removed: 0 })
  })

  it('a page 1 with nothing after it is the whole history', () => {
    expect(ids(applyFirstPage(rows(10, 9, 8), rows(10), false).rows)).toEqual([10])
    expect(applyFirstPage(rows(10, 9), [], false).rows).toEqual([])
  })
})

describe('the day groups', () => {
  const NOW = new Date(2026, 11, 23, 15, 0)

  it('splits at local midnight: Today, Yesterday, then dates', () => {
    const list = [
      row(5, { createdAt: at(23, 0, 5) }),
      row(4, { createdAt: at(22, 23, 55) }),
      row(3, { createdAt: at(22, 1) }),
      row(2, { createdAt: at(21, 12) })
    ]
    expect(groupByDay(list, NOW).map((d) => [d.label, ids(d.entries)])).toEqual([
      ['Today', [5]],
      ['Yesterday', [4, 3]],
      ['Monday, 21 December', [2]]
    ])
    expect(dayLabel(new Date(2025, 11, 31), NOW)).toBe('Wednesday, 31 December 2025')
  })

  // Shikimori orders by the last edit but sends only `created_at`.
  it('sorts by creation first, so a row folded after midnight doesn’t split a day', () => {
    const arrived = [
      row(1, { createdAt: at(22, 23) }),
      row(3, { createdAt: at(23, 0, 10) }),
      row(2, { createdAt: at(22, 20) })
    ]
    const days = groupByDay(sortHistory(arrived), NOW)
    expect(days.map((d) => [d.label, ids(d.entries)])).toEqual([
      ['Today', [3]],
      ['Yesterday', [1, 2]]
    ])
  })

  it('the same time falls back to the newer id', () => {
    const same = at(22, 5)
    const list = [row(1, { createdAt: same }), row(2, { createdAt: same })]
    expect(ids(sortHistory(list))).toEqual([2, 1])
  })

  it('the time is local HH:mm', () => {
    expect(clockTime(at(22, 5, 7))).toBe('05:07')
    expect(clockTime('nonsense')).toBe('')
  })
})

describe('the filters', () => {
  const ACTIONS: [TrackerHistoryAction, HistoryFilter[]][] = [
    [{ kind: 'added' }, ['added']],
    [{ kind: 'status', status: 'planned' }, ['added', 'status']],
    [{ kind: 'status', status: 'watching' }, ['status']],
    [{ kind: 'episodes', episodes: [1] }, ['episodes']],
    [{ kind: 'episode-range', from: 1, to: 2 }, ['episodes']],
    [{ kind: 'episode-count', count: 3 }, ['episodes']],
    [{ kind: 'episodes-reset' }, ['episodes']],
    [{ kind: 'completed-all' }, ['episodes', 'status']],
    [{ kind: 'completed-rated', score: 9 }, ['status', 'scores']],
    [{ kind: 'rated', score: 9 }, ['scores']],
    [{ kind: 'score-changed', from: 1, to: 2 }, ['scores']],
    [{ kind: 'score-removed' }, ['scores']],
    [{ kind: 'removed' }, ['removed']],
    [{ kind: 'other', text: 'x' }, []]
  ]

  it.each(ACTIONS)('%o is under its chips', (action, filters) => {
    const under = filtersFor('shikimori')
      .map((f) => f.id)
      .filter((f) => filterHistory([row(1, { action })], f).length === 1)
    expect(under).toEqual(['all', ...filters])
  })

  it('AniList has no Scores and no Removed', () => {
    expect(filtersFor('anilist').map((f) => f.label)).toEqual([
      'All',
      'Recently added',
      'Episodes',
      'Status'
    ])
  })

  it('Recently added keeps each title once, at its newest add', () => {
    const added: TrackerHistoryAction = { kind: 'added' }
    const planned: TrackerHistoryAction = { kind: 'status', status: 'planned' }
    const list = [
      row(9, { action: planned, malId: 1 }),
      row(8, { action: added, malId: 1 }),
      row(7, { action: added, malId: 2 })
    ]
    expect(ids(filterHistory(list, 'added'))).toEqual([9, 7])
  })

  it('Recently added tells titles without a MAL id apart by their page', () => {
    const planned: TrackerHistoryAction = { kind: 'status', status: 'planned' }
    const unmapped = (id: number, media: number): TrackerHistoryEntry =>
      row(id, { action: planned, malId: null, titleUrl: `https://anilist.co/anime/${media}` })
    expect(ids(filterHistory([unmapped(9, 1), unmapped(8, 2), unmapped(7, 1)], 'added'))).toEqual([
      9, 8
    ])
  })
})

describe('the wording', () => {
  it.each<[TrackerHistoryAction, string]>([
    [{ kind: 'added' }, 'Added to list'],
    [{ kind: 'removed' }, 'Removed from list'],
    [{ kind: 'status', status: 'watching' }, 'Status: Watching'],
    [{ kind: 'status', status: 'dropped', atEpisode: 5 }, 'Status: Dropped at episode 5'],
    [{ kind: 'episodes', episodes: [5] }, 'Watched episode 5'],
    [{ kind: 'episodes', episodes: [6, 7] }, 'Watched episodes 6 and 7'],
    [{ kind: 'episodes', episodes: [8, 9, 10] }, 'Watched episodes 8, 9 and 10'],
    [{ kind: 'episodes', episodes: [] }, 'Watched an episode'],
    [{ kind: 'episodes', episodes: [2], rewatch: true }, 'Rewatched episode 2'],
    [{ kind: 'episode-range', from: 2, to: 5 }, 'Watched episodes 2–5'],
    [{ kind: 'episode-count', count: 7 }, 'Watched 7 episodes'],
    [{ kind: 'episode-count', count: 1 }, 'Watched 1 episode'],
    [{ kind: 'completed-all' }, 'Watched all episodes'],
    [{ kind: 'completed-all', rewatch: true }, 'Rewatched all episodes'],
    [{ kind: 'episodes-reset' }, 'Reset episode count'],
    [{ kind: 'rated', score: 7 }, 'Rated 7'],
    [{ kind: 'score-changed', from: 8, to: 9 }, 'Score 8 → 9'],
    [{ kind: 'score-removed' }, 'Score removed'],
    [{ kind: 'completed-rated', score: 7 }, 'Completed and rated 7'],
    [{ kind: 'other', text: 'Something' }, 'Something']
  ])('%o', (action, text) => {
    expect(historyActionText(action)).toBe(text)
  })
})

describe('userHistoryUrl', () => {
  it('Shikimori’s has no @, unlike its profile links', () => {
    expect(userHistoryUrl('shikimori', 'my name')).toBe('https://shikimori.io/my%20name/history')
    expect(friendListUrl('shikimori', 'me')).toBe('https://shikimori.io/@me/list/anime')
    expect(userHistoryUrl('anilist', 'me')).toBe('https://anilist.co/user/me')
    expect(userHistoryUrl('mal', 'me')).toBeNull()
  })
})
