// libmpv runs in a process of its own (#824): a crash in it must not end the app,
// and a user who never chooses mpv never loads it. So exactly one file loads the
// native module, and nothing but the utility process runs that file.
import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(import.meta.dirname, '..')

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sources(path)
    return /\.(ts|vue)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : []
  })

const files = sources(join(ROOT, 'src')).map((path) => ({
  name: relative(ROOT, path).replaceAll('\\', '/'),
  text: fs.readFileSync(path, 'utf8')
}))
const names = (pattern: RegExp): string[] =>
  files.filter((f) => pattern.test(f.text)).map((f) => f.name)

describe('the mpv process', () => {
  it('is the only place that can load a native module', () => {
    const loads = /createRequire|process\.dlopen|\brequire\(|\bimport\((?!['"])/
    expect(names(loads)).toEqual(['src/main/mpv-host/host.ts'])
  })

  it('is started from its file and never imported into main', () => {
    const imports =
      /(from |import )'[^']*mpv-host\/host'|(from |import )'\.\/host'|import\('[^']*host'\)/
    expect(names(imports)).toEqual([])
    expect(names(/mpv-host\/host\?modulePath/)).toEqual(['src/main/index.ts'])
  })

  it('is the only one that takes more than types from the module', () => {
    const importers = files.filter((f) => /native\/mpv\/index/.test(f.text))
    expect(importers.length).toBeGreaterThan(0)
    for (const f of importers) {
      for (const line of f.text.split('\n').filter((l) => l.includes('native/mpv/index'))) {
        expect(line, f.name).toMatch(/^import type /)
      }
    }
  })
})
