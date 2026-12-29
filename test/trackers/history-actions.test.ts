// A tracker's history rows as typed actions (#864): every Shikimori wording,
// Russian as its API sends it and English from its locale files, and AniList's
// activity statuses.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import {
  anilistHistoryAction,
  historyText,
  parseShikimoriHistory
} from '../../src/main/trackers/history-actions'

const LIVE = JSON.parse(
  readFileSync(resolve(__dirname, '../fixtures/shikimori/user-history.json'), 'utf8')
) as { description: string }[]

describe('parseShikimoriHistory', () => {
  it('types every wording seen live', () => {
    expect(LIVE.map((r) => parseShikimoriHistory(r.description))).toEqual([
      { kind: 'added' },
      { kind: 'removed' },
      { kind: 'status', status: 'planned' },
      { kind: 'status', status: 'watching' },
      { kind: 'status', status: 'completed' },
      { kind: 'status', status: 'on_hold' },
      { kind: 'status', status: 'dropped' },
      { kind: 'status', status: 'rewatching' },
      { kind: 'episodes', episodes: [5] },
      { kind: 'episodes', episodes: [6, 7] },
      { kind: 'episodes', episodes: [8, 9, 10] },
      { kind: 'episode-range', from: 2, to: 5 },
      { kind: 'episode-count', count: 7 },
      { kind: 'episode-count', count: 3 },
      { kind: 'episode-count', count: 1 },
      { kind: 'rated', score: 7 },
      { kind: 'score-changed', from: 8, to: 9 },
      { kind: 'completed-rated', score: 10 }
    ])
  })

  it.each<[string, TrackerHistoryAction]>([
    ['Просмотрены все эпизоды', { kind: 'completed-all' }],
    ['Просмотрен фильм', { kind: 'completed-all' }],
    ['Сброшено число эпизодов', { kind: 'episodes-reset' }],
    ['Отменена оценка', { kind: 'score-removed' }],
    ['Added to list', { kind: 'added' }],
    ['Removed from list', { kind: 'removed' }],
    ['Planned to Watch', { kind: 'status', status: 'planned' }],
    ['Watching', { kind: 'status', status: 'watching' }],
    ['Rewatching', { kind: 'status', status: 'rewatching' }],
    ['Completed', { kind: 'status', status: 'completed' }],
    ['On Hold', { kind: 'status', status: 'on_hold' }],
    ['Dropped', { kind: 'status', status: 'dropped' }],
    ['Watched episode 5', { kind: 'episodes', episodes: [5] }],
    ['Watched 6 and 7 episodes', { kind: 'episodes', episodes: [6, 7] }],
    ['Watched 8, 9 and 10 episodes', { kind: 'episodes', episodes: [8, 9, 10] }],
    ['Watched episodes 2-5', { kind: 'episode-range', from: 2, to: 5 }],
    ['Watched episodes 3', { kind: 'episode-count', count: 3 }],
    ['Watched 7 episodes', { kind: 'episode-count', count: 7 }],
    ['Watched all episodes', { kind: 'completed-all' }],
    ['Watched movie', { kind: 'completed-all' }],
    ['Reset episodes count', { kind: 'episodes-reset' }],
    ['Rated <b>7</b>', { kind: 'rated', score: 7 }],
    ['Score changed from <b>8</b> to <b>9</b>', { kind: 'score-changed', from: 8, to: 9 }],
    ['Score removed', { kind: 'score-removed' }],
    ['Completed and rated <b>10</b>', { kind: 'completed-rated', score: 10 }]
  ])('types a locale-file wording: %s', (text, action) => {
    expect(parseShikimoriHistory(text)).toEqual(action)
  })

  it('takes a score change with the Latin c Shikimori sends and with a Cyrillic с', () => {
    const action = { kind: 'score-changed', from: 8, to: 9 }
    expect(parseShikimoriHistory('Изменена оценка \u0063 <b>8</b> на <b>9</b>')).toEqual(action)
    expect(parseShikimoriHistory('Изменена оценка \u0441 <b>8</b> на <b>9</b>')).toEqual(action)
  })

  it('reads through nbsp, doubled spaces, a trailing space and decomposed letters', () => {
    expect(parseShikimoriHistory('Просмотрен&nbsp;5-й  эпизод ')).toEqual({
      kind: 'episodes',
      episodes: [5]
    })
    expect(parseShikimoriHistory('Просмотрен 5-й эпизод'.normalize('NFD'))).toEqual({
      kind: 'episodes',
      episodes: [5]
    })
  })

  it('keeps an unknown wording as text, without its markup', () => {
    expect(parseShikimoriHistory('Новое действие <b>5</b><img src=x onerror=alert(1)>')).toEqual({
      kind: 'other',
      text: 'Новое действие 5'
    })
    // A known phrase inside a longer one isn't that phrase.
    expect(parseShikimoriHistory('Добавлено в список друзей').kind).toBe('other')
    expect(parseShikimoriHistory(null)).toEqual({ kind: 'other', text: '' })
  })

  it('leaves no part of a broken or nested tag', () => {
    expect(historyText('Новое <scr<b>ipt>x</script')).toBe('Новое iptx')
    expect(historyText('Новое <script src=x')).toBe('Новое')
  })

  it('decodes an entity once', () => {
    expect(historyText('a &amp;lt; b &quot;c&quot;')).toBe('a &lt; b "c"')
  })

  it.each([
    ['&lt;script&gt;alert(1)&lt;/script&gt;', 'scriptalert(1)/script'],
    ['&lt;img src=x onerror=alert(1)&gt;', 'img src=x onerror=alert(1)'],
    ['a <b>7</b> > 5 < 6', 'a 7 5'],
    ['Оценка &lt; 5 и больше', 'Оценка 5 и больше']
  ])('leaves no angle bracket, decoded ones included: %s', (html, text) => {
    expect(historyText(html)).toBe(text)
    expect(parseShikimoriHistory(html)).toEqual({ kind: 'other', text })
  })
})

describe('anilistHistoryAction', () => {
  it.each<[string | null, string | null, TrackerHistoryAction]>([
    ['watched episode', '5', { kind: 'episodes', episodes: [5] }],
    ['watched episode', '1 - 3', { kind: 'episode-range', from: 1, to: 3 }],
    ['watched episode', '3; DROP', { kind: 'episodes', episodes: [] }],
    ['watched episode', null, { kind: 'episodes', episodes: [] }],
    ['rewatched episode', '2', { kind: 'episodes', episodes: [2], rewatch: true }],
    ['rewatched episode', '2 - 4', { kind: 'episode-range', from: 2, to: 4, rewatch: true }],
    ['completed', null, { kind: 'completed-all' }],
    ['rewatched', null, { kind: 'completed-all', rewatch: true }],
    ['plans to watch', null, { kind: 'status', status: 'planned' }],
    ['dropped', '5', { kind: 'status', status: 'dropped', atEpisode: 5 }],
    ['dropped', null, { kind: 'status', status: 'dropped' }],
    ['paused watching', '7', { kind: 'status', status: 'on_hold', atEpisode: 7 }],
    ['<b>new</b>', '1', { kind: 'other', text: 'Updated the list' }],
    [null, null, { kind: 'other', text: 'Updated the list' }]
  ])('%s, progress %s', (status, progress, action) => {
    expect(anilistHistoryAction(status, progress)).toEqual(action)
  })
})
