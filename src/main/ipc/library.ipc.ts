import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { storedNames } from '../lib/title-names'
import type { AppDeps } from './index'
import type { AnimeSearchResult } from '../smotret-api'
import { localClock, stampMembership, stampPriorityOrder, updateSyncMeta } from '../store/sync-meta'

export function register({ store, animeCacheService, attachedLibraryService }: AppDeps): void {
  const readLib = (): Record<string, AnimeSearchResult> =>
    store.get('library') as Record<string, AnimeSearchResult>
  const readDownloaded = (): Record<string, AnimeSearchResult> =>
    store.get('downloadedAnime') as Record<string, AnimeSearchResult>
  const readPriority = (): string[] => (store.get('priorityAnimeIds') as string[]) ?? []

  ipcMain.handle(CHANNELS.LIBRARY_GET, () => {
    const lib = readLib()
    const downloaded = readDownloaded()
    const merged = new Map<string, AnimeSearchResult>()
    for (const [k, v] of Object.entries(lib)) merged.set(k, v)
    for (const [k, v] of Object.entries(downloaded)) {
      if (!merged.has(k)) merged.set(k, v)
    }
    return [...merged.values()]
  })

  ipcMain.handle(CHANNELS.LIBRARY_IS_DOWNLOADED, (_event, id: number) => {
    return !!readDownloaded()[String(id)]
  })

  ipcMain.handle(CHANNELS.LIBRARY_TOGGLE, (_event, anime: AnimeSearchResult) => {
    const lib = readLib()
    const key = String(anime.id)
    const clock = localClock(store)
    if (lib[key]) {
      delete lib[key]
      store.set('library', lib)
      // Priority stores ids only and renders from the `library` snapshot, so an
      // un-starred entry must leave the priority list too — otherwise the id
      // dangles with nothing left to render from.
      const priority = readPriority()
      const demoted = priority.includes(key)
      if (demoted) {
        store.set(
          'priorityAnimeIds',
          priority.filter((id) => id !== key)
        )
      }
      updateSyncMeta(store, (meta) => {
        stampMembership(meta, key, 'starred', false, clock)
        if (demoted) {
          stampMembership(meta, key, 'priority', false, clock)
          stampPriorityOrder(meta, clock)
        }
      })
      // `library` no longer has the key, so this keeps downloaded and recently
      // watched titles (#570).
      if (!animeCacheService.isCachable(anime.id)) animeCacheService.deleteEntry(anime.id)
      return false
    } else {
      lib[key] = anime
      store.set('library', lib)
      updateSyncMeta(store, (meta) => stampMembership(meta, key, 'starred', true, clock))
      return true
    }
  })

  ipcMain.handle(CHANNELS.LIBRARY_HAS, (_event, id: number) => {
    return !!readLib()[String(id)]
  })

  ipcMain.handle(CHANNELS.LIBRARY_GET_STATUS, (_event, ids: number[]) => {
    const lib = readLib()
    const downloaded = readDownloaded()
    const result: Record<number, { starred: boolean; downloaded: boolean }> = {}
    for (const id of ids) {
      const key = String(id)
      result[id] = { starred: !!lib[key], downloaded: !!downloaded[key] }
    }
    return result
  })

  // For a screen that holds a title's id and its name on disk only: Downloads,
  // the Storage tab, the auto-download list (#859). A title only a drive has
  // (Copy to this PC) is named by the drive's snapshot.
  ipcMain.handle(CHANNELS.LIBRARY_GET_NAMES, (_event, ids: number[]) => {
    const result: Record<number, TitleNames> = {}
    const drives = attachedLibraryService.list()
    for (const id of ids) result[id] = storedNames(store, id, drives)
    return result
  })

  // A priority id is renderable only while some metadata home still holds it.
  // Both priority handlers judge that the same way and prune their *response*
  // without writing back: a handler that repaired the store would destroy data
  // if `library` were ever transiently empty. Callers assign `priorityIds` from
  // the read *and* the write return, so a raw write return would resurrect a
  // dangling id the load had already hidden — and in `LibraryView` it would
  // consume a rank slot, making the badges read `1, 3, 4` until the next reload.
  const resolvable = (): ((key: string) => boolean) => {
    const lib = readLib()
    const downloaded = readDownloaded()
    return (key) => !!lib[key] || !!downloaded[key]
  }

  // Locally prioritized titles, in promote order. Priority persists ids only —
  // the metadata home stays `library` / `downloadedAnime`.
  ipcMain.handle(CHANNELS.LIBRARY_GET_PRIORITY, () => readPriority().filter(resolvable()))

  // Promote/demote in one round-trip, returning the resulting ordered list so
  // the caller refreshes membership *and* ordering without a second call.
  //
  // Promoting stars the title whenever `library` lacks it — deliberately
  // stricter than the read's `library ∪ downloadedAnime` test. `downloadedAnime`
  // is file-derived and volatile ("Remove files", the cleanup sweep), so
  // anchoring only there would let a file deletion silently evaporate a
  // prioritization; `library` is the durable record of user intent, and the flag
  // is user intent. The read is a non-writing display backstop and so stays as
  // permissive as possible; the write is where the anchor gets established.
  ipcMain.handle(
    CHANNELS.LIBRARY_SET_PRIORITY,
    (_event, anime: AnimeSearchResult, priority: boolean) => {
      const key = String(anime.id)
      const current = readPriority()
      const clock = localClock(store)
      if (priority) {
        const lib = readLib()
        const starring = !lib[key]
        if (starring) {
          lib[key] = anime
          store.set('library', lib)
        }
        const promoting = !current.includes(key)
        if (starring || promoting) {
          updateSyncMeta(store, (meta) => {
            if (starring) stampMembership(meta, key, 'starred', true, clock)
            if (promoting) {
              stampMembership(meta, key, 'priority', true, clock)
              stampPriorityOrder(meta, clock)
            }
          })
        }
        if (!promoting) return current.filter(resolvable())
        const next = [...current, key]
        store.set('priorityAnimeIds', next)
        return next.filter(resolvable())
      }
      if (!current.includes(key)) return current.filter(resolvable())
      const next = current.filter((id) => id !== key)
      store.set('priorityAnimeIds', next)
      updateSyncMeta(store, (meta) => {
        stampMembership(meta, key, 'priority', false, clock)
        stampPriorityOrder(meta, clock)
      })
      return next.filter(resolvable())
    }
  )
}
