#!/usr/bin/env node
// CI gate for the packaged Windows app (#824): libmpv is in it, needs nothing the
// user's PC might lack, and draws.
//
//  1. Both files are next to the asar, and Linux and macOS packages have none.
//  2. They import only from Windows itself. A Visual C++ runtime that happens to
//     be on the runner would otherwise hide a missing DLL. Read from the import
//     tables, delay-loaded ones included, so no `dumpbin` is needed.
//  3. The app, started as a user starts it, loads the library in the mpv process
//     and draws, through the same call as Settings > Debug > "Load and test".
//
// Run: node scripts/check-packaged-mpv.mjs [dist-dir]
// `MPV_CHECK_SOFTWARE=1` starts the app on the software graphics device.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ADDON = 'anime-dl-mpv.node'
const LIBRARY = 'libmpv-2.dll'
const FONT = 'LiberationSans-Regular.ttf'

/** The DLL names a 64-bit PE file imports, lower-cased. */
export function importedDlls(pe) {
  const header = pe.readUInt32LE(0x3c)
  if (pe.toString('latin1', header, header + 4) !== 'PE\0\0') throw new Error('not a PE file')
  const sectionCount = pe.readUInt16LE(header + 6)
  const optional = header + 24
  if (pe.readUInt16LE(optional) !== 0x20b) throw new Error('not a 64-bit PE file')
  const sections = optional + pe.readUInt16LE(header + 20)
  const offsetOf = (rva) => {
    for (let i = 0; i < sectionCount; i++) {
      const s = sections + i * 40
      const start = pe.readUInt32LE(s + 12)
      const size = Math.max(pe.readUInt32LE(s + 8), pe.readUInt32LE(s + 16))
      if (rva >= start && rva < start + size) return rva - start + pe.readUInt32LE(s + 20)
    }
    throw new Error(`address ${rva} is in no section`)
  }
  const nameAt = (rva) => {
    const at = offsetOf(rva)
    return pe.toString('latin1', at, pe.indexOf(0, at)).toLowerCase()
  }
  const names = []
  // Directory 1 is the import table, 13 the delay-load one.
  for (const [directory, entrySize, nameField] of [
    [1, 20, 12],
    [13, 32, 4]
  ]) {
    const rva = pe.readUInt32LE(optional + 112 + directory * 8)
    if (rva === 0) continue
    for (let at = offsetOf(rva); pe.readUInt32LE(at + nameField) !== 0; at += entrySize) {
      names.push(nameAt(pe.readUInt32LE(at + nameField)))
    }
  }
  return names
}

/** The ones Windows doesn't bring. `api-ms-win-*` names are not files. */
export function foreignDlls(names, inSystem32) {
  return names.filter((n) => !/^(api|ext)-ms-win-/.test(n) && !inSystem32(n))
}

/** Runtimes that sit in System32 only after some installer has put them there. */
export const isRedistributable = (name) => /^(vcruntime|msvcp|msvcr|concrt|vcomp|mfc)\d/.test(name)

const CRATE = join(import.meta.dirname, '..', 'native', 'mpv')

/** What the package has to carry beside the two binaries and doesn't. */
export function missingResources(dir) {
  const wanted = [
    ...readdirSync(join(CRATE, 'shaders')).map((name) => join('shaders', name)),
    'shaders-LICENSE.Anime4K',
    join('fonts', FONT)
  ]
  return wanted.filter((file) => !existsSync(join(dir, file)))
}

async function status(exe, software) {
  const { _electron } = await import('playwright')
  const profile = mkdtempSync(join(tmpdir(), 'anime-dl-mpv-check-'))
  const args = [
    `--user-data-dir=${profile}`,
    '--mute-audio',
    '--host-resolver-rules=MAP * ~NOTFOUND'
  ]
  if (software) args.push('--use-angle=d3d11-warp')
  const app = await _electron.launch({ executablePath: exe, args })
  try {
    const page = await app.firstWindow()
    await page.waitForFunction(() => typeof window.api?.mpvGetStatus === 'function')
    const before = await page.evaluate(() => window.api.mpvGetStatus(false))
    const after = await page.evaluate(() => window.api.mpvGetStatus(true))
    return { before, after }
  } finally {
    await app.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function main(dist) {
  const fail = (message) => {
    console.error(`[check-packaged-mpv] ${message}`)
    process.exitCode = 1
  }
  const unpacked = readdirSync(dist, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^(win|linux|mac)/.test(e.name))
    .map((e) => e.name)
  if (unpacked.length === 0) return fail(`no unpacked app in ${dist}`)
  for (const name of unpacked) {
    if (!name.startsWith('win')) {
      const found = readdirSync(join(dist, name), { recursive: true }).filter((f) =>
        [ADDON, LIBRARY].includes(basename(f))
      )
      if (found.length) fail(`${name} carries ${found[0]}, which is only for Windows`)
      else console.log(`[check-packaged-mpv] ${name}: no libmpv, as it should be`)
      continue
    }
    const dir = join(dist, name, 'resources', 'mpv')
    for (const file of missingResources(dir)) fail(`${join(dir, file)} is missing`)
    for (const file of [ADDON, LIBRARY]) {
      const path = join(dir, file)
      if (!existsSync(path)) {
        fail(`${path} is missing`)
        continue
      }
      const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
      const names = importedDlls(readFileSync(path))
      const foreign = foreignDlls(
        names,
        (n) =>
          !isRedistributable(n) && (process.platform !== 'win32' || existsSync(join(system32, n)))
      )
      if (foreign.length) fail(`${file} needs ${foreign.join(', ')}, which Windows doesn't have`)
      else console.log(`[check-packaged-mpv] ${file}: ${names.length} imports, all from Windows`)
    }
    if (process.exitCode || process.platform !== 'win32') continue
    const software = !!process.env.MPV_CHECK_SOFTWARE
    const { before, after } = await status(join(dist, name, 'Anime DL.exe'), software)
    console.log(`[check-packaged-mpv] ${JSON.stringify(after)}`)
    if (before.state !== 'not-loaded') fail(`before the test: ${JSON.stringify(before)}`)
    if (after.state !== 'available') fail(`the packaged app can't use libmpv`)
    else if (software !== after.software) fail(`drew on the wrong device: ${after.adapter}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2] ?? 'dist')
}
