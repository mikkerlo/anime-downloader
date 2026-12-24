import * as fs from 'fs'
import { filenameAliases } from '@shared/filename'
import * as path from 'path'
import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { sanitizeFilename } from '../download-manager'
import { addDownloadedAnime } from '../lib/downloaded-anime'
import { titleNames } from '../lib/anime-record'
import { deleteEpisodeFilesUnderOtherNames } from '../lib/other-name-files'
import {
  dropDownloadedEpisodesForAnime,
  type DownloadedEpisodesMap
} from '../lib/downloaded-episodes'
import type { AppDeps } from './index'
import type { AnimeSearchResult } from '../smotret-api'

export function register({
  store,
  coldStorageService,
  animeCacheService,
  skipAnalysisService
}: AppDeps): void {
  ipcMain.handle(CHANNELS.DOWNLOADED_ANIME_ADD, (_event, anime: AnimeSearchResult) =>
    addDownloadedAnime(store, anime)
  )

  ipcMain.handle(CHANNELS.DOWNLOADED_ANIME_DELETE, (_event, animeId: number, animeName: string) => {
    const downloaded = store.get('downloadedAnime') as Record<string, AnimeSearchResult>
    const names = titleNames(downloaded[String(animeId)] ?? null)
    delete downloaded[String(animeId)]
    store.set('downloadedAnime', downloaded)

    const dirNames = filenameAliases(animeName, sanitizeFilename)
    const dirsToCheck = [coldStorageService.getDownloadDir()]
    if (coldStorageService.isAdvanced()) {
      const coldDir = coldStorageService.getColdStorageDir()
      if (coldDir) dirsToCheck.push(coldDir)
    }
    let leftOnDisk = false
    for (const dir of dirsToCheck) {
      for (const dirName of dirNames) {
        try {
          fs.rmSync(path.join(dir, dirName), { recursive: true })
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') leftOnDisk = true
        }
      }
    }
    // Episodes under the title's ru or title folder (#663).
    const leftUnderOtherNames = deleteEpisodeFilesUnderOtherNames({
      animeId,
      names,
      removedName: animeName,
      dirs: dirsToCheck,
      episodes: store.get('downloadedEpisodes') as DownloadedEpisodesMap,
      sanitizeFilename
    })
    if (leftUnderOtherNames) leftOnDisk = true
    // A folder a locked file kept on disk keeps its entries, so the export
    // tree still finds those files by name (#655).
    if (!leftOnDisk) dropDownloadedEpisodesForAnime(store, animeId)

    // Starred or recently watched titles keep their cache (#570).
    if (!animeCacheService.isCachable(animeId)) animeCacheService.deleteEntry(animeId)
    void skipAnalysisService.pruneCacheForAnime(animeId)
    skipAnalysisService.dropDetectionsForAnime(animeId)
  })
}
