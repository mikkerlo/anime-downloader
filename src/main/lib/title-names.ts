// The names main shows by itself (#859): notifications, the sync history and
// the conflict review, whose sentences are built here, and `library-get-names`
// for the screens that only hold a title's id and its name on disk.

import { displayTitle, mergeNames, titleLanguageOf, type TitleLanguage } from '@shared/anime-title'
import { animeRecordsFrom } from './anime-record'

type Store = { get(key: string): unknown }

export function storedTitleLanguage(store: Store): TitleLanguage {
  return titleLanguageOf(store.get('titleLanguage'))
}

/** What an attached drive's snapshots name (`attachedLibraryService.list()`). */
type DriveTitles = readonly { titles: readonly { animeId: number; anime: AnimeSearchResult }[] }[]

/**
 * A title's names from every record this PC has of it, then from the drives'
 * snapshots (a title only a drive has), per field; `{}` with none.
 */
export function storedNames(store: Store, animeId: number, drives: DriveTitles = []): TitleNames {
  return mergeNames(
    ...animeRecordsFrom(store, animeId).map((r) => r.titles),
    ...drives
      .flatMap((d) => d.titles.filter((t) => t.animeId === animeId))
      .map((t) => t.anime.titles)
  )
}

/** The name to show for a title known by its id; `fallback` (its name on disk) without a record. */
export function shownTitle(
  store: Store,
  animeId: number,
  fallback: string,
  drives: DriveTitles = []
): string {
  return displayTitle(
    { title: fallback, titles: storedNames(store, animeId, drives) },
    storedTitleLanguage(store)
  )
}
