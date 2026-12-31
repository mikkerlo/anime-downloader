// A history action in words (#864): the only place the History page's and the
// Friends feed's (#868) action wording lives.
import { listLabel } from './list-status'

const verb = (rewatch: boolean | undefined): string => (rewatch ? 'Rewatched' : 'Watched')

function listed(numbers: readonly number[]): string {
  return numbers.length < 2
    ? numbers.join('')
    : `${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`
}

export function historyActionText(action: TrackerHistoryAction): string {
  switch (action.kind) {
    case 'added':
      return 'Added to list'
    case 'removed':
      return 'Removed from list'
    case 'status': {
      const at = action.atEpisode === undefined ? '' : ` at episode ${action.atEpisode}`
      return `Status: ${listLabel(action.status)}${at}`
    }
    case 'episodes': {
      const { episodes, rewatch } = action
      if (episodes.length === 0) return `${verb(rewatch)} an episode`
      return `${verb(rewatch)} ${episodes.length === 1 ? 'episode' : 'episodes'} ${listed(episodes)}`
    }
    case 'episode-range':
      return `${verb(action.rewatch)} episodes ${action.from}–${action.to}`
    case 'episode-count':
      return `Watched ${action.count} ${action.count === 1 ? 'episode' : 'episodes'}`
    case 'completed-all':
      return `${verb(action.rewatch)} all episodes`
    case 'episodes-reset':
      return 'Reset episode count'
    case 'rated':
      return `Rated ${action.score}`
    case 'score-changed':
      return `Score ${action.from} → ${action.to}`
    case 'score-removed':
      return 'Score removed'
    case 'completed-rated':
      return `Completed and rated ${action.score}`
    case 'other':
      return action.text
  }
}
