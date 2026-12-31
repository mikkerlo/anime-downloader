// A tracker's history rows as typed actions (#864). Pure: no I/O and no log.
// `docs/shikimori.md` § Own history and `docs/trackers.md` § Activity history.
//
// Shikimori sends each row's `description` as a localized HTML string, built by
// its `UserHistoryDecorator` from `config/locales/decorators.{ru,en}.yml`, and
// the status names from `activerecord.attributes.user_rate.statuses.anime` in
// `config/locales/{ru,en}.yml`. Every pattern below is one of those templates.
// Anything else is `other`: its text with the markup dropped, so a new wording
// costs a row its typing and nothing more.

// `ListActivity.progress` is a string, and can be a range ("1 - 3"). Only
// these shapes are used; anything else is left out.
export const PROGRESS_RE = /^\d+(?: - \d+)?$/

const ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  lt: '<',
  gt: '>',
  quot: '"',
  amp: '&'
}

/** The text outside the tags; an unclosed one goes with the text up to the next `<`. */
function withoutTags(html: string): string {
  const [first, ...rest] = html.split('<')
  return first + rest.map((part) => part.split('>').slice(1).join('>')).join('')
}

/**
 * Tags dropped, the five entities decoded once, NFC, single spaces, trimmed.
 * No `<` or `>` is left: an encoded tag would come out of the decoding as one.
 */
export function historyText(description: string | null | undefined): string {
  return withoutTags(String(description ?? ''))
    .replace(/&(nbsp|lt|gt|quot|amp);/g, (_m, name: string) => ENTITIES[name])
    .replace(/[<>]/g, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
}

const STATUS_NAMES: ReadonlyMap<string, ShikiUserRateStatus> = new Map([
  ['запланировано', 'planned'],
  ['смотрю', 'watching'],
  ['пересматриваю', 'rewatching'],
  ['просмотрено', 'completed'],
  ['отложено', 'on_hold'],
  ['брошено', 'dropped'],
  ['planned to watch', 'planned'],
  ['watching', 'watching'],
  ['rewatching', 'rewatching'],
  ['completed', 'completed'],
  ['on hold', 'on_hold'],
  ['dropped', 'dropped']
])

type Build = (n: number[]) => TrackerHistoryAction

const episodes: Build = (n) => ({ kind: 'episodes', episodes: n })
const range: Build = ([from, to]) => ({ kind: 'episode-range', from, to })
const count: Build = ([n]) => ({ kind: 'episode-count', count: n })
const rated: Build = ([score]) => ({ kind: 'rated', score })
const scoreChanged: Build = ([from, to]) => ({ kind: 'score-changed', from, to })
const completedRated: Build = ([score]) => ({ kind: 'completed-rated', score })
const plain =
  (action: TrackerHistoryAction): Build =>
  () => ({ ...action })

// Matched against the whole text; the captured groups are all numbers.
const PATTERNS: readonly (readonly [RegExp, Build])[] = [
  [/^(?:добавлено в список|added to list)$/i, plain({ kind: 'added' })],
  [/^(?:удалено из списка|removed from list)$/i, plain({ kind: 'removed' })],

  [/^просмотрен (\d+)-й эпизод$/i, episodes],
  [/^watched episode (\d+)$/i, episodes],
  [/^просмотрены (\d+)-й и (\d+)-й эпизоды$/i, episodes],
  [/^watched (\d+) and (\d+) episodes?$/i, episodes],
  [/^просмотрены (\d+)-й, (\d+)-й и (\d+)-й эпизоды$/i, episodes],
  [/^watched (\d+), (\d+) and (\d+) episodes?$/i, episodes],
  [/^просмотрены с (\d+)-го по (\d+)-й эпизоды$/i, range],
  [/^watched episodes? (\d+)-(\d+)$/i, range],
  // "Episodes 1 to N" and "the count lowered to N" both read like this.
  [/^просмотрен[оы]? (\d+) эпизод(?:а|ов)?$/i, count],
  [/^watched (\d+) episodes?$/i, count],
  // The English template's word order when the count was lowered.
  [/^watched episodes (\d+)$/i, count],
  [
    /^(?:просмотрены все эпизоды|просмотрен фильм|watched all episodes|watched movie)$/i,
    plain({ kind: 'completed-all' })
  ],
  [/^(?:сброшено число эпизодов|reset episodes count)$/i, plain({ kind: 'episodes-reset' })],

  [/^(?:оценено на|rated) (\d+)$/i, rated],
  // Shikimori's locale file has a Latin "c" here; the Cyrillic one is a fix away.
  [/^изменена оценка [cс] (\d+) на (\d+)$/i, scoreChanged],
  [/^score changed from (\d+) to (\d+)$/i, scoreChanged],
  [/^(?:отменена оценка|score removed)$/i, plain({ kind: 'score-removed' })],
  [/^(?:просмотрено и оценено на|completed and rated) (\d+)$/i, completedRated]
]

export function parseShikimoriHistory(
  description: string | null | undefined
): TrackerHistoryAction {
  const text = historyText(description)
  const status = STATUS_NAMES.get(text.toLowerCase())
  if (status) return { kind: 'status', status }
  for (const [pattern, build] of PATTERNS) {
    const match = pattern.exec(text)
    if (match) return build(match.slice(1).map(Number))
  }
  return { kind: 'other', text }
}

/**
 * An AniList `ListActivity` as an action, from its `status` and `progress`
 * alone: the History page's and the Friends feed's (#868). An unknown status
 * gets the app's own words, never AniList's text.
 */
export function anilistHistoryAction(
  status: string | null | undefined,
  progress: string | null | undefined
): TrackerHistoryAction {
  const numbers =
    typeof progress === 'string' && PROGRESS_RE.test(progress)
      ? progress.split(' - ').map(Number)
      : []
  const watched = (rewatch: boolean): TrackerHistoryAction => {
    const flag = rewatch ? { rewatch } : {}
    return numbers.length === 2
      ? { kind: 'episode-range', from: numbers[0], to: numbers[1], ...flag }
      : { kind: 'episodes', episodes: numbers, ...flag }
  }
  const at = numbers.length === 1 ? { atEpisode: numbers[0] } : {}
  switch (status) {
    case 'watched episode':
      return watched(false)
    case 'rewatched episode':
      return watched(true)
    case 'completed':
      return { kind: 'completed-all' }
    case 'rewatched':
      return { kind: 'completed-all', rewatch: true }
    case 'plans to watch':
      return { kind: 'status', status: 'planned' }
    case 'dropped':
      return { kind: 'status', status: 'dropped', ...at }
    case 'paused watching':
      return { kind: 'status', status: 'on_hold', ...at }
    default:
      return { kind: 'other', text: 'Updated the list' }
  }
}
