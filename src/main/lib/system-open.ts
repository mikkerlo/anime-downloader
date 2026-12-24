// Play in the system's default app (#788): what `shell.openPath` can and can't
// say about a file no app opens, per OS (Electron 45.8.2).
//
// - macOS resolves `"Failed to open path"` with no detail, which on a file that
//   exists means no app takes the type.
// - Windows runs the default verb, so an unassociated type gets Windows' own
//   picker and `openPath` blocks while it is up. `"Failed to open path"` comes
//   back only when the picker is cancelled or the shell call fails.
// - Linux: `openPath` runs `xdg-open` and resolves `''` even when that fails (on
//   Electron 41 it never settled). So `xdg-mime query default` is asked first,
//   and the open is never awaited.

import { execFile } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { shell } from 'electron'

/** What `xdg-mime query default` said: an app, nothing, no xdg-utils, or no answer. */
export type DefaultAppAnswer = 'app' | 'none' | 'missing' | 'unknown'

export interface SystemOpenDeps {
  platform: NodeJS.Platform
  exists: (filePath: string) => boolean
  openPath: (filePath: string) => Promise<string>
  queryDefaultApp: (mime: string) => Promise<DefaultAppAnswer>
}

export const XDG_MIME_TIMEOUT_MS = 2000

/** `shell.openPath`'s own string on macOS and Windows. */
export const OPEN_PATH_FAILED = 'Failed to open path'

export const SETTINGS_HINT = 'switch to the built-in player in Settings → Player'

/** The Linux pre-check's types. Any other extension opens without it. */
const LINUX_MIME: Record<string, string> = {
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4'
}

function filesOf(ext: string): string {
  return ext ? `${ext} files` : 'files of this type'
}

export function noAppMessage(platform: NodeJS.Platform, ext: string): string {
  const where = platform === 'darwin' ? 'this Mac' : 'this PC'
  return `No app on ${where} opens ${filesOf(ext)}; ${SETTINGS_HINT}`
}

export function windowsFailedMessage(ext: string): string {
  return `Windows didn't open this ${ext ? `${ext} ` : ''}file; ${SETTINGS_HINT}`
}

export async function openInSystemApp(
  filePath: string,
  deps: SystemOpenDeps
): Promise<SystemOpenResult> {
  if (!deps.exists(filePath)) return { ok: false, kind: 'not-found', message: 'File not found' }
  const ext = path.extname(filePath).toLowerCase()
  if (deps.platform === 'linux') {
    const mime = LINUX_MIME[ext]
    if (mime) {
      const answer = await deps.queryDefaultApp(mime)
      if (answer === 'none' || answer === 'missing') {
        return { ok: false, kind: 'no-app', message: noAppMessage('linux', ext) }
      }
    }
    // Never awaited: on Linux the answer is `''` whether or not it opened.
    void deps.openPath(filePath).catch(() => {})
    return { ok: true }
  }
  let err: string
  try {
    err = await deps.openPath(filePath)
  } catch (e) {
    err = (e as Error)?.message || String(e)
  }
  if (!err) return { ok: true }
  if (err === OPEN_PATH_FAILED && deps.platform === 'darwin') {
    return { ok: false, kind: 'no-app', message: noAppMessage('darwin', ext) }
  }
  if (err === OPEN_PATH_FAILED && deps.platform === 'win32') {
    return { ok: false, kind: 'failed', message: windowsFailedMessage(ext) }
  }
  return { ok: false, kind: 'failed', message: `Couldn't open the file: ${err}` }
}

/** `xdg-mime query default <mime>`, with a timeout; `ENOENT` is told apart from empty output. */
export function xdgMimeQueryDefault(
  mime: string,
  timeoutMs = XDG_MIME_TIMEOUT_MS
): Promise<DefaultAppAnswer> {
  return new Promise((resolve) => {
    try {
      execFile(
        'xdg-mime',
        ['query', 'default', mime],
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown')
            return
          }
          resolve(String(stdout).trim() ? 'app' : 'none')
        }
      )
    } catch {
      resolve('unknown')
    }
  })
}

export function defaultSystemOpenDeps(): SystemOpenDeps {
  return {
    platform: process.platform,
    exists: (p) => fs.existsSync(p),
    openPath: (p) => shell.openPath(p),
    queryDefaultApp: (mime) => xdgMimeQueryDefault(mime)
  }
}
