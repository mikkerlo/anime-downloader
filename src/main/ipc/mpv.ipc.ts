import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import type { AppDeps } from './index'

export function register({ mpvService }: Pick<AppDeps, 'mpvService'>): void {
  ipcMain.handle(CHANNELS.MPV_GET_STATUS, (_event, load: unknown) =>
    mpvService.getStatus(load === true)
  )
}
