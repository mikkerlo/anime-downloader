// `player:check-file` (#788): after a `<video>` error the renderer asks
// whether the playing file is still there. An attached library that went away
// answers with main's drive reason; otherwise a `stat` decides.
import { noSubtitleCache } from '../helpers/no-subtitle-cache'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ipcMain } from 'electron'
import { register } from '../../src/main/ipc/player.ipc'
import { CHANNELS } from '../../src/shared/ipc/channels'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import type { AppDeps } from '../../src/main/ipc'

type Handler = (event: unknown, ...args: unknown[]) => unknown

describe('player.ipc — player:check-file', () => {
  let dir = ''
  let classifyMissing: ReturnType<typeof vi.fn>
  let check: (p: unknown) => Promise<unknown>

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-check-file-'))
    classifyMissing = vi.fn(async () => null)
    const deps = {
      store: new InMemoryStorage({}),
      streamingService: {},
      smotretApi: {},
      coldStorageService: {},
      mp4StatsService: {},
      getFfmpegPath: () => '',
      subtitleCache: noSubtitleCache,
      getFfprobePath: () => '',
      attachedLibraryService: { classifyMissing }
    } as unknown as AppDeps
    ;(ipcMain.handle as unknown as ReturnType<typeof vi.fn>).mockClear()
    register(deps)
    const handlers = new Map(
      (ipcMain.handle as unknown as { mock: { calls: [string, Handler][] } }).mock.calls
    )
    check = async (p) => handlers.get(CHANNELS.PLAYER_CHECK_FILE)!({}, p)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('a file that is there exists', async () => {
    const p = path.join(dir, 'ep.mkv')
    fs.writeFileSync(p, 'x')
    expect(await check(p)).toEqual({ exists: true })
    expect(classifyMissing).toHaveBeenCalledWith(p)
  })

  it('a file that is gone does not', async () => {
    expect(await check(path.join(dir, 'gone.mkv'))).toEqual({ exists: false })
  })

  it("an attached library's drive gone gives main's reason, before any stat", async () => {
    const p = path.join(dir, 'ep.mkv')
    fs.writeFileSync(p, 'x')
    classifyMissing.mockResolvedValue('drive-disconnected')
    expect(await check(p)).toEqual({ exists: false, reason: 'drive-disconnected' })
  })

  it('a throwing classifier falls through to the stat', async () => {
    const p = path.join(dir, 'ep.mp4')
    fs.writeFileSync(p, 'x')
    classifyMissing.mockRejectedValue(new Error('boom'))
    expect(await check(p)).toEqual({ exists: true })
  })

  it('a non-string payload is not a file', async () => {
    for (const payload of [undefined, null, 42, '']) {
      expect(await check(payload)).toEqual({ exists: false })
    }
    expect(classifyMissing).not.toHaveBeenCalled()
  })
})
