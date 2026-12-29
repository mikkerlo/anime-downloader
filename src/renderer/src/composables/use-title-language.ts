// The language titles are shown in (#859): one ref for the whole renderer, so
// every screen changes at once when the setting does. `main.ts` loads it before
// the app mounts; Settings > General writes it. What it means is in
// `src/shared/anime-title.ts`.
//
// These are for the screen only. The name that finds a title's files is
// `fileTitleOf`, or the `animeName` a payload brought.

import { readonly, ref, watch } from 'vue'
import {
  DEFAULT_TITLE_LANGUAGE,
  allTitleNames,
  displayTitle,
  titleLanguageOf,
  titleNamesFor,
  type NamedAnime,
  type TitleLanguage
} from '@shared/anime-title'

const language = ref<TitleLanguage>(DEFAULT_TITLE_LANGUAGE)

export const titleLanguage = readonly(language)

export function setTitleLanguage(value: unknown): void {
  language.value = titleLanguageOf(value)
}

export async function loadTitleLanguage(): Promise<void> {
  try {
    setTitleLanguage(await window.api.getSetting('titleLanguage'))
  } catch (err) {
    console.warn('Failed to load the title language:', err)
  }
}

/** A title's name to show. */
export function shownTitle(anime: NamedAnime): string {
  return displayTitle(anime, language.value)
}

/** The same for a payload: its one string, and its `names` when it has them. */
export function shownName(title: string, names?: NamedAnime['titles']): string {
  return shownTitle({ title, titles: names })
}

/** The name after the shown one, while Shift is held; the shown one when it is the only one. */
export function nextName(title: string, names?: NamedAnime['titles']): string {
  const all = titleNamesFor({ title, titles: names }, language.value)
  return all[1] ?? all[0]
}

/** Every different name, one per line, for a tooltip. */
export function nameTooltip(title: string, names?: NamedAnime['titles']): string {
  return titleNamesFor({ title, titles: names }, language.value).join('\n')
}

/** The title page's lines under the heading: every other name, the Japanese one included. */
export function otherNames(anime: NamedAnime): string[] {
  return allTitleNames(anime, language.value).slice(1)
}

/**
 * Names for a screen that holds a title's id and its name on disk only. Reads
 * an id until it has names; until then, and for a title this PC has no record
 * of, `nameOf` gives the name on disk.
 */
export function useStoredNames(ids: () => readonly number[]): {
  nameOf: (animeId: number, fallback: string) => string
  /** The names themselves, for `TitleName`. */
  namesOf: (animeId: number) => TitleNames | undefined
} {
  const names = ref<Record<number, TitleNames>>({})
  const asked = new Set<number>()
  watch(
    () => [...new Set(ids())].filter((id) => id > 0).join(','),
    async (key) => {
      const missing = key
        .split(',')
        .map(Number)
        .filter((id) => id > 0 && !asked.has(id))
      if (missing.length === 0) return
      for (const id of missing) asked.add(id)
      try {
        const found = await window.api.libraryGetNames(missing)
        names.value = { ...names.value, ...found }
        // One without a record yet is asked for again with the next change.
        for (const id of missing) if (!Object.keys(found[id] ?? {}).length) asked.delete(id)
      } catch (err) {
        for (const id of missing) asked.delete(id)
        console.warn('Failed to load title names:', err)
      }
    },
    { immediate: true }
  )
  return {
    nameOf: (animeId, fallback) => shownName(fallback, names.value[animeId]),
    namesOf: (animeId) => names.value[animeId]
  }
}
