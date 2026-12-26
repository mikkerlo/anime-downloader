// `player:closed` frees the file for the deferred `.part` rename and the merge,
// so it waits until mpv has let go of it (#825).
import { noSubtitleCache } from '../helpers/no-subtitle-cache'
import { it, expect, vi } from 'vitest'
import { ipcMain } from 'electron'
import { register } from '../../src/main/ipc/player.ipc'
import { CHANNELS } from '../../src/shared/ipc/channels'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import type { AppDeps } from '../../src/main/ipc'

type Handler = (event: unknown, ...args: unknown[]) => unknown

it('releases the player lock only after a close of mpv that is under way', async () => {
  let letGo!: () => void
  const close = vi.fn()
  const handle = vi.mocked(ipcMain.handle)
  handle.mockClear()
  register({
    store: new InMemoryStorage({}),
    streamingService: {},
    smotretApi: {},
    coldStorageService: {},
    mp4StatsService: {},
    getFfmpegPath: () => '',
    getFfprobePath: () => '',
    subtitleCache: noSubtitleCache,
    playerLockService: { close },
    mpvPlayerService: { settled: () => new Promise<void>((resolve) => (letGo = resolve)) }
  } as unknown as AppDeps)
  const closed = handle.mock.calls.find(([name]) => name === CHANNELS.PLAYER_CLOSED)![1] as Handler
  const done = closed({}, '/x/ep.mkv')
  await new Promise((resolve) => setImmediate(resolve))
  expect(close).not.toHaveBeenCalled()
  letGo()
  await done
  expect(close).toHaveBeenCalledExactlyOnceWith('/x/ep.mkv')
})
