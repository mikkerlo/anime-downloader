// A spawn that fails before the child exists (#652).
//
// Node reports only `EACCES`, `EAGAIN`, `EMFILE`, `ENFILE` and `ENOENT` through
// the callback or the `'error'` event. `execFile` and `spawn` throw any other
// spawn errno synchronously, so a call inside a `new Promise` body that only
// ever resolves rejects that promise instead. Every such call site wraps the
// spawn in `try`/`catch`.
//
// On macOS an x86_64 binary on Apple Silicon without Rosetta 2 fails with errno
// -86 (`EBADARCH`, "Bad CPU type in executable"). The ffmpeg, ffprobe and fpcalc
// the app downloads for macOS are all x86_64, and downloading them again gets
// the same build, so that case gets its own text and no repair.

import { ROSETTA_INSTALL_COMMAND } from '@shared/rosetta'

export const NEEDS_ROSETTA = `needs Rosetta 2 (${ROSETTA_INSTALL_COMMAND})`

const EBADARCH = -86

/** Whether a spawn failed because the binary needs Rosetta 2. Only on macOS. */
export function needsRosetta(err: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin' || !err || typeof err !== 'object') return false
  const e = err as NodeJS.ErrnoException
  return e.errno === EBADARCH || e.code === 'EBADARCH'
}

export function spawnErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
