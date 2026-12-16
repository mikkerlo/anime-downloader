// smotret-anime's genres (#798), the ones an anonymous caller ever sees: there
// is no genre endpoint, so the list was harvested from every `/api/series` row
// (test/fixtures/smotret/series-filter-genres-harvested.json). The ids are
// MyAnimeList's genre ids. `ru` is smotret-anime's own title; `en` is MAL's
// name for the genre that title translates, so a few are MAL's older names
// (Cars, Dementia, Demons, Game, Magic, Police, Thriller). The search panel and
// its active-filter chips label a genre with `en` and show `ru` as the tooltip;
// the server's genre titles on result rows are never used as labels.

export interface SmotretGenre {
  id: number
  en: string
  ru: string
}

export const SMOTRET_GENRES: readonly SmotretGenre[] = [
  { id: 1, en: 'Action', ru: 'Экшен' },
  { id: 2, en: 'Adventure', ru: 'Приключения' },
  { id: 3, en: 'Cars', ru: 'Машины' },
  { id: 4, en: 'Comedy', ru: 'Комедия' },
  { id: 5, en: 'Dementia', ru: 'Безумие' },
  { id: 6, en: 'Demons', ru: 'Демоны' },
  { id: 7, en: 'Mystery', ru: 'Детектив' },
  { id: 8, en: 'Drama', ru: 'Драма' },
  { id: 9, en: 'Ecchi', ru: 'Этти' },
  { id: 10, en: 'Fantasy', ru: 'Фэнтези' },
  { id: 11, en: 'Game', ru: 'Игры' },
  { id: 13, en: 'Historical', ru: 'Исторический' },
  { id: 14, en: 'Horror', ru: 'Ужасы' },
  { id: 15, en: 'Kids', ru: 'Детское' },
  { id: 16, en: 'Magic', ru: 'Магия' },
  { id: 17, en: 'Martial Arts', ru: 'Боевые искусства' },
  { id: 18, en: 'Mecha', ru: 'Меха' },
  { id: 19, en: 'Music', ru: 'Музыка' },
  { id: 20, en: 'Parody', ru: 'Пародия' },
  { id: 21, en: 'Samurai', ru: 'Самураи' },
  { id: 22, en: 'Romance', ru: 'Романтика' },
  { id: 23, en: 'School', ru: 'Школа' },
  { id: 24, en: 'Sci-Fi', ru: 'Фантастика' },
  { id: 25, en: 'Shoujo', ru: 'Сёдзе' },
  { id: 27, en: 'Shounen', ru: 'Сёнен' },
  { id: 29, en: 'Space', ru: 'Космос' },
  { id: 30, en: 'Sports', ru: 'Спорт' },
  { id: 31, en: 'Super Power', ru: 'Супер сила' },
  { id: 32, en: 'Vampire', ru: 'Вампиры' },
  { id: 35, en: 'Harem', ru: 'Гарем' },
  { id: 36, en: 'Slice of Life', ru: 'Повседневность' },
  { id: 37, en: 'Supernatural', ru: 'Сверхъестественное' },
  { id: 38, en: 'Military', ru: 'Военное' },
  { id: 39, en: 'Police', ru: 'Полиция' },
  { id: 40, en: 'Psychological', ru: 'Психологическое' },
  { id: 41, en: 'Thriller', ru: 'Триллер' },
  { id: 42, en: 'Seinen', ru: 'Сейнен' },
  { id: 43, en: 'Josei', ru: 'Дзёсей' },
  { id: 46, en: 'Award Winning', ru: 'Удостоено наград' },
  { id: 47, en: 'Gourmet', ru: 'Гурман' },
  { id: 48, en: 'Workplace', ru: 'Работа' },
  { id: 49, en: 'Erotica', ru: 'Эротика' },
  { id: 50, en: 'Adult Cast', ru: 'Взрослые персонажи' },
  { id: 51, en: 'Anthropomorphic', ru: 'Антропоморфизм' },
  { id: 52, en: 'CGDCT', ru: 'CGDCT' },
  { id: 53, en: 'Childcare', ru: 'Уход за детьми' },
  { id: 54, en: 'Combat Sports', ru: 'Спортивные единоборства' },
  { id: 55, en: 'Delinquents', ru: 'Правонарушители' },
  { id: 56, en: 'Educational', ru: 'Образовательное' },
  { id: 57, en: 'Gag Humor', ru: 'Гэг юмор' },
  { id: 58, en: 'Gore', ru: 'Кровь' },
  { id: 59, en: 'High Stakes Game', ru: 'Игра с высокими ставками' },
  { id: 60, en: 'Idols (Female)', ru: 'Идолы (девушки)' },
  { id: 61, en: 'Idols (Male)', ru: 'Идолы (парни)' },
  { id: 62, en: 'Isekai', ru: 'Исекай' },
  { id: 63, en: 'Iyashikei', ru: 'Ияшикей' },
  { id: 64, en: 'Love Polygon', ru: 'Любовный многоугольник' },
  { id: 66, en: 'Mahou Shoujo', ru: 'Махо-сёдзё' },
  { id: 67, en: 'Medical', ru: 'Медицина' },
  { id: 68, en: 'Organized Crime', ru: 'Организованная преступность' },
  { id: 69, en: 'Otaku Culture', ru: 'Культура отаку' },
  { id: 70, en: 'Performing Arts', ru: 'Исполнительское искусство' },
  { id: 71, en: 'Pets', ru: 'Питомцы' },
  { id: 72, en: 'Reincarnation', ru: 'Реинкарнация' },
  { id: 73, en: 'Reverse Harem', ru: 'Обратный гарем' },
  { id: 74, en: 'Love Status Quo', ru: 'Романтический подтекст' },
  { id: 75, en: 'Showbiz', ru: 'Шоу-бизнес' },
  { id: 76, en: 'Survival', ru: 'Выживание' },
  { id: 77, en: 'Team Sports', ru: 'Командный спорт' },
  { id: 78, en: 'Time Travel', ru: 'Путешествие во времени' },
  { id: 79, en: 'Video Game', ru: 'Видеоигры' },
  { id: 80, en: 'Visual Arts', ru: 'Изобразительное искусство' },
  { id: 82, en: 'Urban Fantasy', ru: 'Городское фэнтези' },
  { id: 83, en: 'Villainess', ru: 'Злодейки' }
]

export const SMOTRET_GENRE_BY_ID: ReadonlyMap<number, SmotretGenre> = new Map(
  SMOTRET_GENRES.map((g) => [g.id, g])
)

/** The types the search panel offers, in its order, with their labels. */
export const SEARCH_TYPE_OPTIONS: readonly { id: SmotretSeriesType; label: string }[] = [
  { id: 'tv', label: 'TV' },
  { id: 'movie', label: 'Movie' },
  { id: 'ova', label: 'OVA' },
  { id: 'ona', label: 'ONA' },
  { id: 'special', label: 'Special' },
  { id: 'tv_special', label: 'TV special' },
  { id: 'music', label: 'Music' }
]

/** Every `type` smotret-anime's `/api/series` accepts; main validates against it. */
export const SMOTRET_SERIES_TYPES: readonly SmotretSeriesType[] = [
  'tv',
  'movie',
  'ova',
  'ona',
  'special',
  'tv_special',
  'music',
  'cm',
  'pv'
]

export const SEASON_NAMES: readonly SmotretSeasonName[] = ['winter', 'spring', 'summer', 'autumn']

/** The oldest year the year filters accept; the newest is the current year + 2. */
export const SEARCH_MIN_YEAR = 1917

export function searchMaxYear(now: Date = new Date()): number {
  return now.getFullYear() + 2
}
