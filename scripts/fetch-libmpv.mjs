#!/usr/bin/env node
// Fetches the pinned libmpv for Windows x64: the app's own LGPL build (#841).
// The archive's SHA-256 is checked, and a mismatch is an error with no other
// source to fall back to.
//
// It has its own repository because `electron-updater` reads `/releases/latest`
// of this one: a release here with only a library in it would break updates.
//
// Run: npm run fetch:mpv

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractZip } from '../src/main/lib/unzip.ts'

const REPO = 'https://github.com/mikkerlo/anime-dl-libmpv/releases'
const RELEASE = '0.42.0-1'

export const LIBMPV = {
  version: RELEASE,
  /** The release, with the complete source beside the library. */
  page: `${REPO}/tag/v${RELEASE}`,
  url: `${REPO}/download/v${RELEASE}/libmpv-${RELEASE}-win-x64.zip`,
  sha256: '7e381e634c5a84c98473a0065449c9dfbb076b58e6a0f279119fa47bd755e683',
  /** What the app ships out of the archive. */
  file: 'libmpv-2.dll'
}

/** Throws unless `bytes` are exactly the pinned archive. */
export function verify(bytes, expected = LIBMPV.sha256) {
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) {
    throw new Error(`libmpv archive: expected SHA-256 ${expected}, got ${actual}`)
  }
}

/** The pinned archive, checked. */
export async function download(get = fetch) {
  const res = await get(LIBMPV.url)
  if (!res.ok) throw new Error(`libmpv archive: ${res.status} ${res.statusText} (${LIBMPV.url})`)
  const bytes = Buffer.from(await res.arrayBuffer())
  verify(bytes)
  return bytes
}

export async function fetchLibmpv(dist, get = fetch) {
  // The marker names the archive the library came from.
  const marker = join(dist, 'libmpv.sha256')
  const library = join(dist, LIBMPV.file)
  if (existsSync(library) && existsSync(marker) && readFileSync(marker, 'utf8') === LIBMPV.sha256) {
    return library
  }
  const bytes = await download(get)
  mkdirSync(dist, { recursive: true })
  rmSync(marker, { force: true })
  const work = join(dist, 'unpack')
  try {
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'libmpv.zip'), bytes)
    await extractZip(join(work, 'libmpv.zip'), join(work, 'files'))
    renameSync(join(work, 'files', LIBMPV.file), library)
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
