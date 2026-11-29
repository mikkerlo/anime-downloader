import { describe, it, expect } from 'vitest'
import {
  RECENTLY_VIEWED_MAX,
  normalize,
  pickSnapshot,
  upsert
} from '../../src/main/lib/recently-viewed'

function anime(id: number, extra: Record<string, unknown> = {}): AnimeSearchResult {
  return {
    id,
    title: `Anime ${id}`,
    titles: { romaji: `Anime ${id}` },
    posterUrlSmall: `https://example.invalid/${id}.jpg`,
    numberOfEpisodes: 12,
    type: 'tv',
    typeTitle: 'TV Series',
    year: 2024,
    season: 'spring',
    ...extra
  } as AnimeSearchResult
}

function row(id: number, viewedAt: number, malId: number | null = null): RecentlyViewedEntry {
  return { animeId: id, malId, anime: anime(id), viewedAt }
}

const ids = (list: RecentlyViewedEntry[]): number[] => list.map((e) => e.animeId)

describe('recently-viewed — upsert', () => {
  it('inserts at the head with viewedAt = now', () => {
    const list = upsert([row(1, 10)], { animeId: 2, malId: 20, anime: anime(2) }, 99)
    expect(ids(list)).toEqual([2, 1])
    expect(list[0]).toEqual({ animeId: 2, malId: 20, anime: anime(2), viewedAt: 99 })
  })

  it('re-recording an id moves it to index 0 with the new viewedAt, leaving exactly one row', () => {
    const list = upsert(
      [row(3, 30), row(2, 20), row(1, 10)],
      { animeId: 1, malId: null, anime: anime(1) },
      40
    )
    expect(ids(list)).toEqual([1, 3, 2])
    expect(list).toHaveLength(3)
    expect(list.filter((e) => e.animeId === 1)).toHaveLength(1)
    expect(list[0].viewedAt).toBe(40)
  })

  it('the 51st distinct id drops the oldest', () => {
    let list: RecentlyViewedEntry[] = []
    for (let id = 1; id <= RECENTLY_VIEWED_MAX; id++) {
      list = upsert(list, { animeId: id, malId: null, anime: anime(id) }, id)
    }
    expect(list).toHaveLength(50)
    list = upsert(list, { animeId: 51, malId: null, anime: anime(51) }, 51)
    expect(list).toHaveLength(50)
    expect(list[0].animeId).toBe(51)
    expect(ids(list)).not.toContain(1)
    expect(ids(list)).toContain(2)
  })

  it('re-picks the snapshot, so AnimeDetail fields are not stored', () => {
    const detail = anime(5, {
      descriptions: [{ source: 'x', value: 'long text' }],
      episodes: [{ id: 1 }],
      genres: [],
      posterUrl: 'big.jpg',
      myAnimeListId: 55
    })
    const [head] = upsert([], { animeId: 5, malId: 55, anime: detail }, 1)
    expect(head.anime).toEqual(anime(5))
    expect(Object.keys(head.anime).sort()).toEqual(Object.keys(pickSnapshot(anime(5))).sort())
    expect(head.anime).not.toHaveProperty('descriptions')
    expect(head.anime).not.toHaveProperty('episodes')
  })
})

describe('recently-viewed — normalize', () => {
  it('returns [] for undefined or a non-array', () => {
    expect(normalize(undefined)).toEqual([])
    expect(normalize(null)).toEqual([])
    expect(normalize({ 1: row(1, 1) })).toEqual([])
    expect(normalize('[]')).toEqual([])
  })

  it('drops rows with a non-integer or missing id, rows without anime, and rows whose anime.id differs', () => {
    const list = normalize([
      row(1, 10),
      { ...row(2, 9), animeId: 2.5 },
      { ...row(3, 8), animeId: '3' },
      { anime: anime(4), viewedAt: 7, malId: null },
      { animeId: 5, malId: null, viewedAt: 6 },
      { ...row(6, 5), anime: null },
      null,
      'junk',
      row(7, 4),
      // Home keys, opens and removes a card by `anime.id` (#771 review).
      { ...row(8, 3), anime: {} },
      { ...row(9, 3), anime: anime(10) },
      { ...row(11, 3), anime: 'x' },
      // A dropped row doesn't claim its id: a later good row for 9 stays.
      row(9, 2)
    ])
    expect(ids(list)).toEqual([1, 7, 9])
    expect(list.every((e) => e.anime.id === e.animeId)).toBe(true)
  })

  it('dedupes so the first occurrence wins', () => {
    const list = normalize([
      { ...row(1, 10), anime: anime(1, { title: 'first' }) },
      { ...row(1, 50), anime: anime(1, { title: 'second' }) }
    ])
    expect(list).toHaveLength(1)
    expect(list[0].anime.title).toBe('first')
    expect(list[0].viewedAt).toBe(10)
  })

  it('sorts by viewedAt descending', () => {
    expect(ids(normalize([row(1, 10), row(2, 30), row(3, 20)]))).toEqual([2, 3, 1])
  })

  it('caps the list at 50', () => {
    const list = normalize(Array.from({ length: 60 }, (_, i) => row(i + 1, i + 1)))
    expect(list).toHaveLength(50)
    expect(list[0].animeId).toBe(60)
    expect(list.at(-1)!.animeId).toBe(11)
  })

  it('re-picks each snapshot and coerces a bad malId to null', () => {
    const [e] = normalize([
      { animeId: 1, malId: 'x', anime: anime(1, { descriptions: [] }), viewedAt: 1 }
    ])
    expect(e.malId).toBeNull()
    expect(e.anime).toEqual(anime(1))
  })
})
