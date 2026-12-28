// The name on the screen (#859): which one each language picks, and what it
// falls back to. The name on disk is `test/file-title-guard.test.ts`.
import { describe, expect, it } from 'vitest'
import {
  allTitleNames,
  displayTitle,
  fileTitleOf,
  mergeNames,
  titleLanguageOf,
  titleNamesFor,
  type TitleLanguage
} from '../../src/shared/anime-title'
import { STORE_DEFAULTS } from '../../src/main/store/defaults'
import { FILE_TITLE_CASES } from '../helpers/file-title-cases'

const TITLE = 'Провожающая в последний путь Фрирен / Sousou no Frieren'
const RU = 'Провожающая в последний путь Фрирен'
const ROMAJI = 'Sousou no Frieren'
const EN = "Frieren: Beyond Journey's End"
const JA = '葬送のフリーレン'
const frieren = { title: TITLE, titles: { ru: RU, romaji: ROMAJI, en: EN, ja: JA } }

describe('displayTitle', () => {
  it.each<[TitleLanguage, string[]]>([
    ['russian', [RU, ROMAJI, EN]],
    ['english', [EN, ROMAJI, RU]],
    ['romaji', [ROMAJI, EN, RU]]
  ])('%s: its order', (language, order) => {
    expect(titleNamesFor(frieren, language)).toEqual(order)
    expect(displayTitle(frieren, language)).toBe(order[0])
  })

  it('a missing or empty name gives the next one', () => {
    expect(displayTitle({ title: TITLE, titles: { ru: RU, romaji: ROMAJI } }, 'english')).toBe(
      ROMAJI
    )
    expect(displayTitle({ title: TITLE, titles: { ru: RU, romaji: '', en: '' } }, 'english')).toBe(
      RU
    )
    expect(displayTitle({ title: TITLE, titles: { en: EN } }, 'russian')).toBe(EN)
  })

  it('without a name, the whole combined `title`: never split', () => {
    const fate = 'Судьба / Начало / Fate/Zero'
    for (const language of ['russian', 'english', 'romaji'] as const) {
      expect(displayTitle({ title: fate }, language)).toBe(fate)
      expect(titleNamesFor({ title: fate, titles: {} }, language)).toEqual([fate])
    }
  })

  it('a name two languages share is listed once', () => {
    const anime = { title: 'x', titles: { romaji: 'Bleach', en: 'Bleach', ru: 'Блич' } }
    expect(titleNamesFor(anime, 'romaji')).toEqual(['Bleach', 'Блич'])
  })

  it('the title page adds the Japanese one, last', () => {
    expect(allTitleNames(frieren, 'english')).toEqual([EN, ROMAJI, RU, JA])
    expect(allTitleNames({ title: 'x', titles: { romaji: 'A', ja: 'A' } }, 'romaji')).toEqual(['A'])
  })
})

describe('titleLanguageOf', () => {
  it('the default is Romaji, and what the store starts with', () => {
    expect(STORE_DEFAULTS.titleLanguage).toBe('romaji')
    for (const bad of [undefined, null, '', 'klingon', 'toString', 1, {}]) {
      expect(titleLanguageOf(bad)).toBe('romaji')
    }
    for (const good of ['russian', 'english', 'romaji']) expect(titleLanguageOf(good)).toBe(good)
  })
})

describe('mergeNames', () => {
  it('per field, the first source that has it', () => {
    expect(
      mergeNames({ ru: 'A', romaji: '' }, null, undefined, { ru: 'B', romaji: 'C' }, { en: 'D' })
    ).toEqual({ ru: 'A', romaji: 'C', en: 'D' })
    expect(mergeNames()).toEqual({})
  })
})

describe('the name on disk takes no language', () => {
  it.each(FILE_TITLE_CASES)('$what', ({ title, titles, folder }) => {
    const anime = { title, titles }
    for (const language of ['russian', 'english', 'romaji'] as const) {
      displayTitle(anime, language)
      expect(fileTitleOf(anime)).toBe(folder)
    }
  })
})
