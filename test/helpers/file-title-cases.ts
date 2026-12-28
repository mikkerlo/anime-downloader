// The literal folder names of downloaded titles (#859). Typed out, never taken
// from `fileTitleOf`: a check that calls the function on both sides can't fail.
// The same rows go through the real call sites, because a name that changes
// there leaves the user's episodes in a folder nobody looks in.

export interface FileTitleCase {
  what: string
  title: string
  titles: { romaji?: string; ru?: string; ja?: string; en?: string }
  folder: string
}

export const FILE_TITLE_CASES: readonly FileTitleCase[] = [
  {
    // `test/fixtures/smotret/series-filter-default-order.json`
    what: 'every name',
    title: 'Провожающая в последний путь Фрирен / Sousou no Frieren',
    titles: {
      ru: 'Провожающая в последний путь Фрирен',
      romaji: 'Sousou no Frieren',
      ja: '葬送のフリーレン',
      en: "Frieren: Beyond Journey's End"
    },
    folder: 'Sousou no Frieren'
  },
  {
    what: 'an empty romaji',
    title: 'Врата Штейна / Steins;Gate',
    titles: { romaji: '', ru: 'Врата Штейна' },
    folder: 'Врата Штейна'
  },
  {
    what: 'English but no romaji: Russian, never English',
    title: 'Врата Штейна / Steins;Gate',
    titles: { ru: 'Врата Штейна', en: 'Steins Gate' },
    folder: 'Врата Штейна'
  },
  {
    what: 'English only: `title`, never English',
    title: 'Врата Штейна / Steins;Gate',
    titles: { en: 'Steins Gate' },
    folder: 'Врата Штейна / Steins;Gate'
  },
  { what: 'only `title`', title: 'Steins;Gate', titles: {}, folder: 'Steins;Gate' }
]
