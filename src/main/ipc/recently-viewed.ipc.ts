import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import type { AppDeps } from './index'
import { normalize, upsert } from '../lib/recently-viewed'

/**
 * The local Recently viewed list (#771). Main owns `recentlyViewed`; every
 * channel returns the normalized list, so the renderer store needs no
 * broadcast. Nothing here reaches the network, a tracker or a Shared Library.
 */
export function register({
  store,
  now = Date.now
}: Pick<AppDeps, 'store'> & { now?: () => number }): void {
  const read = (): RecentlyViewedEntry[] => normalize(store.get('recentlyViewed'))
  const write = (list: RecentlyViewedEntry[]): RecentlyViewedEntry[] => {
    store.set('recentlyViewed', list)
    return list
  }

  ipcMain.handle(CHANNELS.RECENTLY_VIEWED_LIST, () => read())

  ipcMain.handle(
    CHANNELS.RECENTLY_VIEWED_RECORD,
    (_event, anime: AnimeSearchResult, malId: number | null) => {
      const id = (anime as { id?: unknown } | null)?.id
      if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
        throw new Error(
          `recently-viewed:record needs a positive integer anime id, got ${JSON.stringify(id)}`
        )
      }
      return write(upsert(read(), { animeId: id, malId, anime }, now()))
    }
  )

  ipcMain.handle(CHANNELS.RECENTLY_VIEWED_REMOVE, (_event, animeId: number) =>
    write(read().filter((e) => e.animeId !== animeId))
  )

  ipcMain.handle(CHANNELS.RECENTLY_VIEWED_CLEAR, () => write([]))
}
