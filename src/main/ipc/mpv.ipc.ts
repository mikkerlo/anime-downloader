import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { defaultSystemOpenDeps, openInSystemApp } from '../lib/system-open'
import type { AppDeps } from './index'

export function register({
  mpvService,
  mpvPlayerService,
  shaderLevels
}: Pick<AppDeps, 'mpvService' | 'mpvPlayerService' | 'shaderLevels'>): void {
  ipcMain.handle(CHANNELS.MPV_GET_STATUS, (_event, load: unknown) =>
    mpvService.getStatus(load === true)
  )
  // The page names no path: there is only this one file to open.
  ipcMain.handle(CHANNELS.MPV_OPEN_NOTICES, async () => {
    const file = mpvService.noticesFile()
    return !!file && (await openInSystemApp(file, defaultSystemOpenDeps())).ok
  })
  ipcMain.handle(CHANNELS.MPV_OPEN, (event, request: unknown) =>
    mpvPlayerService.open(event.sender, request)
  )
  ipcMain.handle(CHANNELS.MPV_FORGET_SHADER_LEVELS, () => shaderLevels.forget())
  ipcMain.handle(CHANNELS.MPV_CLOSE, (event) => mpvPlayerService.close(event.sender.id))
}
