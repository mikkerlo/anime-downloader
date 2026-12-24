import { dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import type { StorageService } from '../store/types'

/**
 * A folder picker that opens where the last one ended, in any of the app's
 * pickers. Since Electron 43 a dialog without a `defaultPath` opens in Downloads
 * every time, where the OS used to remember the folder.
 *
 * Resolves to null when the user cancels.
 */
export async function pickFolder(
  store: StorageService,
  win: BrowserWindow | null,
  opts: { title: string; properties?: OpenDialogOptions['properties'] }
): Promise<string | null> {
  const last = store.get('lastPickedDir')
  const options: OpenDialogOptions = {
    properties: ['openDirectory'],
    ...opts,
    ...(typeof last === 'string' && last ? { defaultPath: last } : {})
  }
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return null
  const dir = result.filePaths[0]
  store.set('lastPickedDir', dir)
  return dir
}
