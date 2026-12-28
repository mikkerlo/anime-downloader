// A title's names (#859). Two questions with two answers, and mixing them up
// loses downloads:
//
// - `fileTitleOf`: the name its folder and files have on disk. It is also the
//   key that finds, enqueues, cancels and deletes them, and the file name a
//   Watch Together room sees. It must never change for a title that is already
//   downloaded, so it doesn't know `titles.en` and must never read a setting.
// - `displayTitle`: what the screen shows.
//
// Both give the same name today. A caller still has to pick the one it means:
// the display name is about to follow a setting.
// `test/file-title-guard.test.ts` fails on a copy of the rule anywhere else.

export interface NamedAnime {
  title: string
  titles?: { ru?: string; romaji?: string }
}

/** The folder and file name's title: romaji, then Russian, then `title`. */
export function fileTitleOf(anime: NamedAnime): string {
  return anime.titles?.romaji || anime.titles?.ru || anime.title
}

/** The name to show. Never a key: see above. */
export function displayTitle(anime: NamedAnime): string {
  return anime.titles?.romaji || anime.titles?.ru || anime.title
}
