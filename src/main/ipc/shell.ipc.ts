import { ipcMain, shell } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { defaultSystemOpenDeps, openInSystemApp } from '../lib/system-open'
import type { AppDeps } from './index'

export function register(_deps: AppDeps): void {
  ipcMain.handle(CHANNELS.SHELL_OPEN_EXTERNAL, async (_event, url: string) => {
    try {
      await shell.openExternal(url)
      return true
    } catch {
      return false
    }
  })

  // The mapped result of `openInSystemApp` (#788); on Linux the open is never
  // awaited, since `shell.openPath` doesn't settle there.
  ipcMain.handle(CHANNELS.SHELL_OPEN_EXTERNAL_FILE, async (_event, filePath: string) => {
    try {
      const result = await openInSystemApp(filePath, defaultSystemOpenDeps())
      return result.ok ? { ok: true } : { ok: false, error: result.message, kind: result.kind }
    } catch (e) {
      return { ok: false, error: (e as Error).message, kind: 'failed' as const }
    }
  })
}
