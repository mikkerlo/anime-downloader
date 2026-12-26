#!/usr/bin/env node
// Fetches the pinned libmpv for Windows x64 (#824): mpv's official `-lgpl` build
// of v0.42.0. It is for development only, because it contains GPL code (#841).
// The archive's SHA-256 is checked, and a mismatch is an error with no other
// source to fall back to.
//
// #834 moves the download to a mirror of ours. That mirror must not be a release
// in this repository: `electron-updater` reads `/releases/latest` here.
//
// Run: npm run fetch:mpv

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractZip } from '../src/main/lib/unzip.ts'

export const LIBMPV = {
  version: '0.42.0',
  url: 'https://github.com/mpv-player/mpv/releases/download/v0.42.0/libmpv-v0.42.0-x86_64-w64-mingw32-lgpl.zip',
  sha256: '8e5f77430efc53ef175804ba6618527e3af0448a0dcabf04d3cc72659d1a6fce',
  /** What the app ships out of the archive. The library comes first. */
  files: ['libmpv-2.dll', 'LICENSE.LGPL']
}

/** Throws unless `bytes` are exactly the pinned archive. */
export function verify(bytes, expected = LIBMPV.sha256) {
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) {
    throw new Error(`libmpv archive: expected SHA-256 ${expected}, got ${actual}`)
  }
}

export async function fetchLibmpv(dist, get = fetch) {
  // The marker names the archive the library came from.
  const marker = join(dist, 'libmpv.sha256')
  const library = join(dist, LIBMPV.files[0])
  if (existsSync(library) && existsSync(marker) && readFileSync(marker, 'utf8') === LIBMPV.sha256) {
    return library
  }
  const res = await get(LIBMPV.url)
  if (!res.ok) throw new Error(`libmpv archive: ${res.status} ${res.statusText} (${LIBMPV.url})`)
  const bytes = Buffer.from(await res.arrayBuffer())
  verify(bytes)
  mkdirSync(dist, { recursive: true })
  rmSync(marker, { force: true })
  const work = join(dist, 'unpack')
  try {
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'libmpv.zip'), bytes)
    await extractZip(join(work, 'libmpv.zip'), join(work, 'files'))
    for (const file of LIBMPV.files) renameSync(join(work, 'files', file), join(dist, file))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  writeFileSync(marker, LIBMPV.sha256)
  return library
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dist = join(import.meta.dirname, '..', 'native', 'mpv', 'dist', 'win32-x64')
  console.log(`[fetch-libmpv] ${await fetchLibmpv(dist)}`)
}
