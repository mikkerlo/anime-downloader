// The name a title has on disk (#859): one rule, in one place, that no setting
// can reach. It is the key that finds, cancels and deletes downloads.
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileTitleOf } from '../src/shared/anime-title'
import { titleNames } from '../src/main/lib/anime-record'
import { manifestTitle } from '../src/main/services/shared-library-export/plan'
import { titleInfo } from '../src/main/services/shared-library-import/plan'
import { FILE_TITLE_CASES } from './helpers/file-title-cases'

const SRC = path.resolve(__dirname, '..', 'src')
const HELPER = path.join('shared', 'anime-title.ts')
// `anime.titles?.romaji || anime.titles?.ru`, over line breaks too. The two
// lists of every name a folder can have (`titleNames`, cold storage's scan)
// aren't this shape; the literal names below hold their order.
const COPY = /titles\?\.romaji\s*\|\|\s*[\w?.]*titles\?\.ru/g

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return sources(p)
    return /\.(ts|vue)$/.test(e.name) ? [p] : []
  })
}

describe('the name on disk', () => {
  it('has no copy of its rule outside the helper', () => {
    const files = sources(SRC)
    expect(files.length).toBeGreaterThan(200)
    const copies = files.flatMap((p) => {
      const text = fs.readFileSync(p, 'utf8')
      return [...text.matchAll(COPY)].map(
        (m) => `${path.relative(SRC, p)}:${text.slice(0, m.index).split('\n').length}`
      )
    })
    expect(copies.filter((c) => !c.startsWith(`${HELPER}:`))).toEqual([])
    // The pattern still sees the rule where it lives.
    expect(copies.length).toBeGreaterThan(0)
  })

  it('imports nothing, so it cannot read a setting', () => {
    const helper = fs.readFileSync(path.join(SRC, HELPER), 'utf8')
    expect(helper).not.toMatch(/^\s*import\b|\brequire\(|\bimport\(/m)
    expect(fileTitleOf).toHaveLength(1)
  })

  it.each(FILE_TITLE_CASES)('$what', ({ title, titles, folder }) => {
    const anime = { id: 7, title, titles } as AnimeSearchResult
    expect(fileTitleOf(anime)).toBe(folder)
    expect(titleNames(anime)[0]).toBe(folder)
    // The title's name in a drive's manifest.
    expect(manifestTitle(anime, 7)).toBe(folder)
    // The folder a copy from a drive goes into, from this PC's own record.
    const info = titleInfo(
      { localAnime: () => anime } as unknown as Parameters<typeof titleInfo>[0],
      { titles: [{ animeId: 7, name: 'Manifest name' }], items: [] } as unknown as Parameters<
        typeof titleInfo
      >[1],
      new Map(),
      7
    )
    expect(info.name).toBe(folder)
  })
})
