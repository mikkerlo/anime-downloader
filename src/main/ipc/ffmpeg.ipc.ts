import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import type { AppDeps } from './index'

export function register({ checkFfmpeg, deleteFfmpeg }: AppDeps): void {
  ipcMain.handle(CHANNELS.FFMPEG_CHECK, () => checkFfmpeg())

  ipcMain.handle(CHANNELS.FFMPEG_DELETE, () => deleteFfmpeg())
}
