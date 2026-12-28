// A title's names (#859). Two questions with two answers, and mixing them up
// loses downloads:
//
// - `fileTitleOf`: the name its folder and files have on disk. It is also the
//   key that finds, enqueues, cancels and deletes them, and the file name a
//   Watch Together room sees. It must never change for a title that is already
//   downloaded, so it doesn't read `titles.en` and must never follow a setting.
// - `displayTitle`: what the screen shows, in the language the user chose
//   (`titleLanguage`). Never a key.
//
// Payloads carry a title's `names` (`TitleNames`) beside the one string they
// always had, and the screen picks: a changed setting shows at once and no
// cache is rebuilt. A payload cached before `names` existed shows its string.
// `test/file-title-guard.test.ts` fails on a copy of the first rule anywhere else.

export type TitleLanguage = 'russian' | 'english' | 'romaji'

export const DEFAULT_TITLE_LANGUAGE: TitleLanguage = 'romaji'

export interface NamedAnime {
  title: string
  titles?: TitleNames & { ja?: string }
}

type NameField = keyof TitleNames

const ORDER: Readonly<Record<TitleLanguage, readonly NameField[]>> = {
  russian: ['ru', 'romaji', 'en'],
  english: ['en', 'romaji', 'ru'],
  romaji: ['romaji', 'en', 'ru']
}

/** The folder and file name's title: romaji, then Russian, then `title`. */
export function fileTitleOf(anime: NamedAnime): string {
  return anime.titles?.romaji || anime.titles?.ru || anime.title
}

/** The stored `titleLanguage`; `set-setting` stores anything, so an unknown value is the default. */
export function titleLanguageOf(stored: unknown): TitleLanguage {
  return typeof stored === 'string' && Object.hasOwn(ORDER, stored)
    ? (stored as TitleLanguage)
    : DEFAULT_TITLE_LANGUAGE
}

/**
 * Every different name, the one to show first, then the fallbacks in order.
 * `title` only when there is no other: it is smotret's combined string, which
 * is never split (it can have three parts, and a name can contain a slash).
 */
export function titleNamesFor(anime: NamedAnime, language: TitleLanguage): string[] {
  const out: string[] = []
  for (const field of ORDER[language]) {
    const name = anime.titles?.[field]
    if (name && !out.includes(name)) out.push(name)
  }
  return out.length > 0 ? out : [anime.title]
}

/** The name to show. Never a key: see above. */
export function displayTitle(anime: NamedAnime, language: TitleLanguage): string {
  return titleNamesFor(anime, language)[0]
}

/** `titleNamesFor` and the Japanese one: what the title page lists. */
export function allTitleNames(anime: NamedAnime, language: TitleLanguage): string[] {
  const out = titleNamesFor(anime, language)
  const ja = anime.titles?.ja
  return ja && !out.includes(ja) ? [...out, ja] : out
}

/** One title's names from several sources, per field: the first that has it wins. */
export function mergeNames(...sources: readonly (TitleNames | null | undefined)[]): TitleNames {
  const out: TitleNames = {}
  for (const field of ORDER.romaji) {
    const name = sources.find((s) => s?.[field])?.[field]
    if (name) out[field] = name
  }
  return out
}

/** For You's chip for a title a rated one surfaced. */
export function becauseYouLiked(seedTitle: string): string {
  return `Because you liked «${seedTitle}»`
}
