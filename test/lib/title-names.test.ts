// The names main shows by itself (#859): the notifications', by title id.
import { describe, expect, it } from 'vitest'
import { shownTitle, storedNames, storedTitleLanguage } from '../../src/main/lib/title-names'
import { InMemoryStorage } from '../helpers/in-memory-storage'

const record = (titles: AnimeSearchResult['titles']): unknown => ({ id: 1, title: 'T', titles })

describe('names from the store', () => {
  const store = new InMemoryStorage({
    downloadedAnime: { '1': record({ romaji: 'Sousou no Frieren' }) },
    library: { '1': record({ ru: 'Фрирен', romaji: 'Other' }) },
    animeCache: { '1': { animeDetail: record({ en: 'Frieren' }) } }
  })

  it('merges every record of the title', () => {
    expect(storedNames(store, 1)).toEqual({
      romaji: 'Sousou no Frieren',
      ru: 'Фрирен',
      en: 'Frieren'
    })
    expect(storedNames(store, 2)).toEqual({})
  })

  it('shows the stored language’s, and the name on disk without a record', () => {
    expect(storedTitleLanguage(store)).toBe('romaji')
    const shown = (language: string): string => {
      store.set('titleLanguage', language)
      return shownTitle(store, 1, 'Folder')
    }
    expect(['russian', 'english', 'romaji'].map(shown)).toEqual([
      'Фрирен',
      'Frieren',
      'Sousou no Frieren'
    ])
    expect(shownTitle(store, 2, 'Folder')).toBe('Folder')
    const drives = [
      { titles: [{ animeId: 2, anime: record({ romaji: 'On a drive' }) as AnimeSearchResult }] }
    ]
    expect(shownTitle(store, 2, 'Folder', drives)).toBe('On a drive')
  })
})
