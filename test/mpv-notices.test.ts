// The notices that ship with mpv (#834). CI's Windows leg generates them again
// and compares; here, what can be checked without a network or cargo.
import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { join } from 'node:path'
// @ts-expect-error -- plain JS script
import * as notices from '../scripts/make-notices.mjs'
// @ts-expect-error -- plain JS script
import { LIBMPV } from '../scripts/fetch-libmpv.mjs'

const ROOT = join(import.meta.dirname, '..')
const text = fs.readFileSync(notices.NOTICES, 'utf8')
const rule = '#'.repeat(80)
const parts = text.split(`${rule}\n`)
// intro, then heads and texts in turn
const sections = parts
  .slice(1)
  .reduce<
    { heads: string; body: string }[]
  >((all, part, i) => (i % 2 ? (all.at(-1)!.body = part) : all.push({ heads: part, body: '' }), all), [])
const section = (name: string) => {
  const found = sections.find((s) => new RegExp(`^${name} `, 'm').test(s.heads))
  expect(found, name).toBeDefined()
  return found!
}

describe('THIRD-PARTY-NOTICES.txt', () => {
  it('names the library’s version and where its source is', () => {
    expect(parts[0]).toContain(`mpv ${LIBMPV.version}`)
    expect(parts[0]).toContain(LIBMPV.page)
  })

  it.each([
    ['mpv', 'GNU LESSER GENERAL PUBLIC LICENSE'],
    ['ffmpeg', 'COPYING.LGPLv3'],
    ['ffmpeg', 'COPYING.GPLv3'],
    ['freetype', 'FreeType'],
    ['libass', 'ISC'],
    ['harfbuzz', 'Permission is hereby granted'],
    ['dav1d', 'VideoLAN'],
    ['spirv-cross', 'Apache License'],
    ['LLVM and MinGW-w64 runtimes', 'LLVM Exceptions'],
    ['Anime4K', 'bloc97'],
    ['Liberation Sans', 'SIL OPEN FONT LICENSE'],
    ['napi', 'LongYinan']
  ])('has %s with its text (%s)', (name, words) => {
    expect(section(name).body).toContain(words)
  })

  it('gives every entry a version, a source and a text', () => {
    for (const { heads, body } of sections) {
      const lines = heads.trimEnd().split('\n')
      expect(lines.length % 2).toBe(0)
      lines.forEach((line, i) => {
        if (i % 2) expect(line).toMatch(/^ {2}https:\/\//)
        else expect(line).toMatch(/ \S*\d\S*$/)
      })
      expect(body.trim().length, heads).toBeGreaterThan(300)
    }
  })

  it('has the versions of Cargo.lock', () => {
    const lock = fs.readFileSync(join(ROOT, 'native', 'mpv', 'Cargo.lock'), 'utf8')
    const locked = new Set(
      [...lock.matchAll(/name = "(.+)"\nversion = "(.+)"/g)].map((m) => `${m[1]}/${m[2]}`)
    )
    const crates = [...text.matchAll(/crates\.io\/crates\/(.+)/g)].map((m) => m[1])
    expect(crates.length).toBeGreaterThan(5)
    for (const crate of crates) expect(locked).toContain(crate)
  })
})

describe('linkedCrates', () => {
  it('leaves out what only runs during the build', () => {
    const pkg = (id: string, kind = 'lib') => ({ id, name: id, targets: [{ kind: [kind] }] })
    const dep = (id: string, kind: string | null = null) => ({ pkg: id, dep_kinds: [{ kind }] })
    const metadata = {
      packages: [
        pkg('root'),
        pkg('b'),
        pkg('a'),
        pkg('macro', 'proc-macro'),
        pkg('syn'),
        pkg('cc')
      ],
      resolve: {
        root: 'root',
        nodes: [
          { id: 'root', deps: [dep('b'), dep('macro'), dep('cc', 'build')] },
          { id: 'b', deps: [dep('a')] },
          { id: 'a', deps: [dep('b')] },
          { id: 'macro', deps: [dep('syn')] }
        ]
      }
    }
    expect(notices.linkedCrates(metadata).map((c: { name: string }) => c.name)).toEqual(['a', 'b'])
  })
})
