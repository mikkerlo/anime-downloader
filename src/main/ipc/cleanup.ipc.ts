import * as fs from 'fs'
import { filenameAliases } from '@shared/filename'
import * as path from 'path'
import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { sanitizeFilename } from '../download-manager'
import { dropDownloadedEpisodesForAnime } from '../lib/downloaded-episodes'
import { shownTitle } from '../lib/title-names'
import type { AppDeps } from './index'
import type { AnimeSearchResult } from '../smotret-api'

export function register({
  store,
  downloadManager,
  coldStorageService,
  animeCacheService,
  skipAnalysisService,
  sumShowFiles,
  invalidateFileCache
}: AppDeps): void {
  ipcMain.handle(CHANNELS.CLEANUP_GET_SIZE, async (_event, _animeId: number, animeName: string) => {
    return await sumShowFiles(animeName)
  })

  ipcMain.handle(CHANNELS.CLEANUP_GET_ACTIVE_DOWNLOADS, (_event, animeName: string) => {
    const groups = downloadManager.getEpisodeGroups()
    const active = groups.filter((g) => g.animeName === animeName).length
    return { active }
  })

  ipcMain.handle(CHANNELS.CLEANUP_EXECUTE, (_event, animeId: number, animeName: string) => {
    const downloaded = store.get('downloadedAnime') as Record<string, AnimeSearchResult>
    delete downloaded[String(animeId)]
    store.set('downloadedAnime', downloaded)

    const dirNames = filenameAliases(animeName, sanitizeFilename)
    for (const dir of coldStorageService.dirsForScan()) {
      for (const dirName of dirNames) {
        try {
          fs.rmSync(path.join(dir, dirName), { recursive: true })
        } catch {
          /* ignore */
        }
      }
    }

    dropDownloadedEpisodesForAnime(store, animeId)

    invalidateFileCache(animeName)
    // Starred or recently watched titles keep their cache (#570).
    if (!animeCacheService.isCachable(animeId)) animeCacheService.deleteEntry(animeId)
    void skipAnalysisService.pruneCacheForAnime(animeId)
    skipAnalysisService.dropDetectionsForAnime(animeId)
  })

  ipcMain.handle(CHANNELS.CLEANUP_GET_SNOOZED, () => {
    const snoozed = store.get('autoCleanupSnoozedAnimeIds') as Record<string, true>
    const downloaded = store.get('downloadedAnime') as Record<string, AnimeSearchResult>
    const lib = store.get('library') as Record<string, AnimeSearchResult>
    const recent = store.get('recentAnimeMeta') as Record<string, AnimeSearchResult>
    const out: Record<string, { animeName: string }> = {}
    for (const id of Object.keys(snoozed)) {
      const entry = downloaded[id] || lib[id] || recent[id]
      out[id] = { animeName: shownTitle(store, Number(id), entry?.title || `Anime ${id}`) }
    }
    return out
  })

  ipcMain.handle(CHANNELS.CLEANUP_SET_SNOOZED, (_event, animeId: number, snoozed: boolean) => {
    const map = store.get('autoCleanupSnoozedAnimeIds') as Record<string, true>
    const key = String(animeId)
    if (snoozed) {
      map[key] = true
    } else {
      delete map[key]
    }
    store.set('autoCleanupSnoozedAnimeIds', map)
  })
}
