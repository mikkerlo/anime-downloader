// Play in the system's default app (#788): the per-OS mapping of what
// `shell.openPath` says, the Linux `xdg-mime` pre-check, and that the Linux
// open is never awaited (its promise never settles there).
import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  openInSystemApp,
  xdgMimeQueryDefault,
  type DefaultAppAnswer,
  type SystemOpenDeps
} from '../../src/main/lib/system-open'

function deps(over: Partial<SystemOpenDeps> = {}): SystemOpenDeps & {
  openPath: ReturnType<typeof vi.fn>
  queryDefaultApp: ReturnType<typeof vi.fn>
} {
  return {
    platform: 'linux',
    exists: () => true,
    openPath: vi.fn(async () => ''),
    queryDefaultApp: vi.fn(async (): Promise<DefaultAppAnswer> => 'app'),
    ...over
  } as never
}

const never = (): Promise<string> => new Promise<string>(() => {})

describe('openInSystemApp', () => {
  it('macOS: "Failed to open path" on a file that exists is no-app, with the extension', async () => {
    const d = deps({ platform: 'darwin', openPath: vi.fn(async () => 'Failed to open path') })
    expect(await openInSystemApp('/Volumes/Stick/a/ep.mkv', d)).toEqual({
      ok: false,
      kind: 'no-app',
      message:
        'No app on this Mac opens .mkv files; switch to the built-in player in Settings → Player'
    })
    expect(d.queryDefaultApp).not.toHaveBeenCalled()
  })

  it('macOS: .mp4 names its own extension', async () => {
    const d = deps({ platform: 'darwin', openPath: vi.fn(async () => 'Failed to open path') })
    const res = await openInSystemApp('/x/EP.MP4', d)
    expect(res).toMatchObject({ kind: 'no-app' })
    expect(!res.ok && res.message).toBe(
      'No app on this Mac opens .mp4 files; switch to the built-in player in Settings → Player'
    )
  })

  it('Windows: "Failed to open path" is failed (the OS picker covers no association)', async () => {
    const d = deps({ platform: 'win32', openPath: vi.fn(async () => 'Failed to open path') })
    expect(await openInSystemApp('C:\\anime\\ep.mkv', d)).toEqual({
      ok: false,
      kind: 'failed',
      message:
        "Windows didn't open this .mkv file; switch to the built-in player in Settings → Player"
    })
  })

  it('any other non-empty string is failed, with the string', async () => {
    const d = deps({ platform: 'darwin', openPath: vi.fn(async () => 'Invalid path') })
    expect(await openInSystemApp('/x/ep.mkv', d)).toEqual({
      ok: false,
      kind: 'failed',
      message: "Couldn't open the file: Invalid path"
    })
  })

  it('an empty string is ok on macOS and Windows', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      expect(await openInSystemApp('/x/ep.mkv', deps({ platform }))).toEqual({ ok: true })
    }
  })

  it('a missing file is not-found on every OS, before anything is opened or asked', async () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const d = deps({ platform, exists: () => false })
      expect(await openInSystemApp('/x/ep.mkv', d)).toEqual({
        ok: false,
        kind: 'not-found',
        message: 'File not found'
      })
      expect(d.openPath).not.toHaveBeenCalled()
      expect(d.queryDefaultApp).not.toHaveBeenCalled()
    }
  })

  it('Linux: .mkv asks for video/x-matroska and .mp4 for video/mp4', async () => {
    const d = deps()
    await openInSystemApp('/x/ep.mkv', d)
    await openInSystemApp('/x/ep.mp4', d)
    expect(d.queryDefaultApp.mock.calls).toEqual([['video/x-matroska'], ['video/mp4']])
  })

  it('Linux: no default app (empty xdg-mime output) is no-app, and xdg-open never runs', async () => {
    const d = deps({ queryDefaultApp: vi.fn(async () => 'none' as const) })
    expect(await openInSystemApp('/x/ep.mkv', d)).toEqual({
      ok: false,
      kind: 'no-app',
      message:
        'No app on this PC opens .mkv files; switch to the built-in player in Settings → Player'
    })
    expect(d.openPath).not.toHaveBeenCalled()
  })

  it('Linux: no xdg-utils at all (ENOENT) is no-app too', async () => {
    const d = deps({ queryDefaultApp: vi.fn(async () => 'missing' as const) })
    expect(await openInSystemApp('/x/ep.mp4', d)).toMatchObject({ ok: false, kind: 'no-app' })
    expect(d.openPath).not.toHaveBeenCalled()
  })

  it('Linux: with a default app it opens without awaiting the never-settling promise', async () => {
    const d = deps({ openPath: vi.fn(never) })
    const res = await Promise.race([
      openInSystemApp('/x/ep.mkv', d),
      new Promise((r) => setTimeout(() => r('unsettled'), 50))
    ])
    expect(res).toEqual({ ok: true })
    expect(d.openPath).toHaveBeenCalledWith('/x/ep.mkv')
  })

  it('Linux: a timed-out or failed query still opens (only a clear "none" blocks)', async () => {
    const d = deps({ queryDefaultApp: vi.fn(async () => 'unknown' as const) })
    expect(await openInSystemApp('/x/ep.mkv', d)).toEqual({ ok: true })
    expect(d.openPath).toHaveBeenCalledTimes(1)
  })

  it('Linux: any other extension (Debug → player-diag.log) skips the pre-check', async () => {
    const d = deps({ openPath: vi.fn(never), queryDefaultApp: vi.fn(async () => 'none' as const) })
    expect(await openInSystemApp('/home/u/.config/anime-dl-app/player-diag.log', d)).toEqual({
      ok: true
    })
    expect(d.queryDefaultApp).not.toHaveBeenCalled()
    expect(d.openPath).toHaveBeenCalledTimes(1)
  })

  it('Linux: a rejecting openPath is swallowed, not an unhandled rejection', async () => {
    const d = deps({ openPath: vi.fn(() => Promise.reject(new Error('boom'))) })
    expect(await openInSystemApp('/x/ep.mkv', d)).toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 0))
  })
})

describe('xdgMimeQueryDefault', () => {
  const realPath = process.env.PATH
  let dir = ''

  afterEach(() => {
    process.env.PATH = realPath
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  function stub(script: string): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdg-mime-stub-'))
    const p = path.join(dir, 'xdg-mime')
    fs.writeFileSync(p, `#!/bin/sh\n${script}\n`)
    fs.chmodSync(p, 0o755)
    process.env.PATH = dir
  }

  it.runIf(process.platform !== 'win32')('a name on stdout is an app', async () => {
    stub('echo "mpv.desktop"')
    expect(await xdgMimeQueryDefault('video/x-matroska')).toBe('app')
  })

  it.runIf(process.platform !== 'win32')('empty stdout is none', async () => {
    stub('exit 0')
    expect(await xdgMimeQueryDefault('video/x-matroska')).toBe('none')
  })

  it.runIf(process.platform !== 'win32')('a non-zero exit is unknown', async () => {
    stub('exit 4')
    expect(await xdgMimeQueryDefault('video/x-matroska')).toBe('unknown')
  })

  it.runIf(process.platform !== 'win32')('a query past the timeout is unknown', async () => {
    stub('exec /bin/sleep 5')
    expect(await xdgMimeQueryDefault('video/x-matroska', 100)).toBe('unknown')
  })

  it('no xdg-mime on PATH (ENOENT) is missing', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdg-mime-none-'))
    process.env.PATH = dir
    expect(await xdgMimeQueryDefault('video/x-matroska')).toBe('missing')
  })
})
