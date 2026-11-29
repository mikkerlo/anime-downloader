// The detail hero's ratings row (#772): each source's community score for the
// title, side by side in a fixed order. Each figure is shown the way its own
// site shows it, and no figure is combined with another: the sources rate
// different audiences. A source with no figure is left out.
import { TRACKER_LABELS } from '@shared/trackers/labels'
import { TRACKER_BADGES } from '@shared/trackers/title-links'

export type TitleRatingSource = 'shikimori' | 'anilist' | 'mal' | 'worldart'

export interface TitleRating {
  source: TitleRatingSource
  label: string
  /** On the 0–10 scale, for code; `display` is what the user sees. */
  value: number
  display: string
  tooltip: string
}

const scored = (x: number | null | undefined): x is number =>
  typeof x === 'number' && Number.isFinite(x) && x > 0

const twoPlaces = (x: number): string => x.toFixed(2)

export function buildTitleRatings(input: {
  anime: AnimeDetail | null
  shikiDetails: ShikiAnimeDetails | null
  trackerDetails: Partial<Record<'anilist' | 'mal', TrackerDetails | null>>
}): TitleRating[] {
  const out: TitleRating[] = []
  const shiki = input.shikiDetails ? parseFloat(input.shikiDetails.score) : null
  if (scored(shiki)) {
    out.push({
      source: 'shikimori',
      label: TRACKER_LABELS.shikimori,
      value: shiki,
      display: twoPlaces(shiki),
      tooltip: 'Shikimori score (of 10)'
    })
  }
  const anilist = input.trackerDetails.anilist?.communityScore
  if (scored(anilist)) {
    const percent = Math.round(anilist * 10)
    out.push({
      source: 'anilist',
      label: TRACKER_LABELS.anilist,
      value: anilist,
      display: `${percent}%`,
      tooltip: `AniList average score (${percent} of 100)`
    })
  }
  // MAL's own cache first; smotret-anime's mirror of it only without one.
  const mal = input.trackerDetails.mal?.communityScore
  const mirror = input.anime?.myAnimeListScore
  if (scored(mal)) {
    out.push({
      source: 'mal',
      label: TRACKER_BADGES.mal,
      value: mal,
      display: twoPlaces(mal),
      tooltip: 'MyAnimeList score (of 10)'
    })
  } else if (scored(mirror)) {
    out.push({
      source: 'mal',
      label: TRACKER_BADGES.mal,
      value: mirror,
      display: twoPlaces(mirror),
      tooltip: 'MyAnimeList score (of 10), via smotret-anime'
    })
  }
  const worldArt = input.anime?.worldArtScore
  if (scored(worldArt)) {
    out.push({
      source: 'worldart',
      label: 'World Art',
      value: worldArt,
      display: twoPlaces(worldArt),
      tooltip: 'World Art score (of 10), via smotret-anime'
    })
  }
  return out
}
