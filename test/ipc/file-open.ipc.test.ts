// `file:open-in-system-player` and `shell:open-external-file` (#788): both go
// through `openInSystemApp`. The seam is `vi.mock` of
// `src/main/lib/system-open`: `defaultSystemOpenDeps()` keeps the real `exists`
// and the electron mock's `shell.openPath`, with `platform` and
// `queryDefaultApp` taken from the test.
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ipcMain, shell } from 'electron'
import { CHANNELS } from '../../src/shared/ipc/channels'
import { register as registerFile } from '../../src/main/ipc/file.ipc'
import { register as registerShell } from '../../src/main/ipc/shell.ipc'
import type { AppDeps } from '../../src/main/ipc/index'

const seam = vi.hoisted(() => ({
  platform: 'linux' as NodeJS.Platform,
  queryDefaultApp: (async () => 'app') as (mime: string) => Promise<string>
}))

vi.mock('../../src/main/lib/system-open', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/lib/system-open')>()
  return {
    ...actual,
    defaultSystemOpenDeps: () => ({
      ...actual.defaultSystemOpenDeps(),
      platform: seam.platform,
      queryDefaultApp: (mime: string) => seam.queryDefaultApp(mime)
    })
  }
})

type Handler = (event: unknown, ...args: unknown[]) => unknown

const MAC_NO_APP =
  'No app on this Mac opens .mkv files; switch to the built-in player in Settings → Player'

let dir = ''
let mkv = ''
let invalidate: Mock
let handlers: Map<string, Handler>

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const h = handlers.get(channel)
  if (!h) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(h({}, ...args))
}

/** The reply, or 'unsettled' when it hasn't come by the next macrotask. */
function raced(p: Promise<unknown>): Promise<unknown> {
  return Promise.race([p, new Promise((r) => setTimeout(() => r('unsettled'), 0))])
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-open-ipc-'))
  fs.mkdirSync(path.join(dir, 'Frieren'))
  mkv = path.join(dir, 'Frieren', 'ep01.mkv')
  fs.writeFileSync(mkv, 'x')
  seam.platform = 'linux'
  seam.queryDefaultApp = async () => 'app'
  invalidate = vi.fn()
  ;(ipcMain.handle as Mock).mockClear()
  ;(shell.openPath as Mock).mockReset()
  ;(shell.openPath as Mock).mockImplementation(() => Promise.resolve(''))
  const deps = {
    coldStorageService: {},
    skipAnalysisService: {},
    checkEpisodeFiles: vi.fn(),
    invalidateFileCacheByDirName: invalidate
  } as unknown as AppDeps
  registerFile(deps)
  registerShell(deps)
  handlers = new Map(
    (ipcMain.handle as unknown as { mock: { calls: [string, Handler][] } }).mock.calls
  )
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('shell:open-external-file (the HEVC prompt, Debug → player-diag.log)', () => {
  it('Linux: an openPath that never settles still replies { ok: true }', async () => {
    ;(shell.openPath as Mock).mockImplementation(() => new Promise(() => {}))
    expect(await raced(invoke(CHANNELS.SHELL_OPEN_EXTERNAL_FILE, mkv))).toEqual({ ok: true })
    expect(shell.openPath).toHaveBeenCalledWith(mkv)
  })

  it('macOS: "Failed to open path" is the mapped text, with kind', async () => {
    seam.platform = 'darwin'
    ;(shell.openPath as Mock).mockResolvedValue('Failed to open path')
    expect(await invoke(CHANNELS.SHELL_OPEN_EXTERNAL_FILE, mkv)).toEqual({
      ok: false,
      error: MAC_NO_APP,
      kind: 'no-app'
    })
  })

  it('Linux: a .log (player-diag.log) skips the xdg-mime pre-check and opens', async () => {
    const log = path.join(dir, 'player-diag.log')
    fs.writeFileSync(log, 'line\n')
    const query = vi.fn(async () => 'none')
    seam.queryDefaultApp = query
    ;(shell.openPath as Mock).mockImplementation(() => new Promise(() => {}))
    expect(await raced(invoke(CHANNELS.SHELL_OPEN_EXTERNAL_FILE, log))).toEqual({ ok: true })
    expect(query).not.toHaveBeenCalled()
    expect(shell.openPath).toHaveBeenCalledWith(log)
  })
})

describe('file:open-in-system-player (Play in system mode)', () => {
  it('macOS: no-app', async () => {
    seam.platform = 'darwin'
    ;(shell.openPath as Mock).mockResolvedValue('Failed to open path')
    expect(await invoke(CHANNELS.FILE_OPEN_IN_SYSTEM_PLAYER, mkv)).toEqual({
      ok: false,
      kind: 'no-app',
      message: MAC_NO_APP
    })
  })

  it('Windows: failed', async () => {
    seam.platform = 'win32'
    ;(shell.openPath as Mock).mockResolvedValue('Failed to open path')
    expect(await invoke(CHANNELS.FILE_OPEN_IN_SYSTEM_PLAYER, mkv)).toEqual({
      ok: false,
      kind: 'failed',
      message:
        "Windows didn't open this .mkv file; switch to the built-in player in Settings → Player"
    })
  })

  it('Linux: empty xdg-mime output is no-app, and openPath is never called', async () => {
    seam.queryDefaultApp = async () => 'none'
    expect(await invoke(CHANNELS.FILE_OPEN_IN_SYSTEM_PLAYER, mkv)).toEqual({
      ok: false,
      kind: 'no-app',
      message:
        'No app on this PC opens .mkv files; switch to the built-in player in Settings → Player'
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('Linux: no xdg-utils (ENOENT) is no-app', async () => {
    seam.queryDefaultApp = async () => 'missing'
    expect(await invoke(CHANNELS.FILE_OPEN_IN_SYSTEM_PLAYER, mkv)).toMatchObject({
      ok: false,
      kind: 'no-app'
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('Linux: with a default app it is ok without awaiting the open', async () => {
    ;(shell.openPath as Mock).mockImplementation(() => new Promise(() => {}))
    expect(await raced(invoke(CHANNELS.FILE_OPEN_IN_SYSTEM_PLAYER, mkv))).toEqual({ ok: true })
    expect(shell.openPath).toHaveBeenCalledWith(mkv)
  })

  it('a missing file is not-found, and the file cache for its folder is invalidated', async () => {
    const gone = path.join(dir, 'Frieren', 'ep02.mkv')
    expect(await invoke(CHANNELS.FILE_OPEN_IN_SYSTEM_PLAYER, gone)).toEqual({
      ok: false,
      kind: 'not-found',
      message: 'File not found'
    })
    expect(invalidate).toHaveBeenCalledWith('Frieren')
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('file:open itself is unchanged: the raw openPath string', async () => {
    seam.platform = 'darwin'
    ;(shell.openPath as Mock).mockResolvedValue('Failed to open path')
    expect(await invoke(CHANNELS.FILE_OPEN, mkv)).toBe('Failed to open path')
  })
})
