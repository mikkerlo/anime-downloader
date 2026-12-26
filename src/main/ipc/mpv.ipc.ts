import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import type { AppDeps } from './index'

export function register({
  mpvService,
  mpvPlayerService
}: Pick<AppDeps, 'mpvService' | 'mpvPlayerService'>): void {
  ipcMain.handle(CHANNELS.MPV_GET_STATUS, (_event, load: unknown) =>
    mpvService.getStatus(load === true)
  )
  ipcMain.handle(CHANNELS.MPV_OPEN, (event, request: unknown) =>
    mpvPlayerService.open(event.sender, request)
  )
  ipcMain.handle(CHANNELS.MPV_CLOSE, (event) => mpvPlayerService.close(event.sender.id))
}
