#!/usr/bin/env node
// Builds native/mpv and puts the module where the app and electron-builder look
// for it (#824). Windows x64 with the Rust version from
// native/mpv/rust-toolchain.toml. Everywhere else it does nothing, and the app
// reports libmpv as unavailable.
//
// Run: npm run build:mpv

import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const crate = join(import.meta.dirname, '..', 'native', 'mpv')
const dist = join(crate, 'dist', 'win32-x64')

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.log('[build-mpv] skipped: libmpv is only used on Windows x64')
} else {
  execFileSync('cargo', ['build', '--release', '--locked'], { cwd: crate, stdio: 'inherit' })
  mkdirSync(dist, { recursive: true })
  copyFileSync(
    join(crate, 'target', 'release', 'anime_dl_mpv.dll'),
    join(dist, 'anime-dl-mpv.node')
  )
  console.log(`[build-mpv] ${join(dist, 'anime-dl-mpv.node')}`)
}
