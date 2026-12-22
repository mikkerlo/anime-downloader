import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import { join } from 'path'
import {
  TITLE_BYTE_BUDGET,
  filenameAliases,
  filterEpisodeBases,
  legacySanitizeFilename,
  sanitizeFilename
} from '../src/shared/filename'
import { createColdStorageService } from '../src/main/services/cold-storage'
import { createEpisodeFileScanner } from '../src/main/lib/episode-file-scan'
import { episodeVideoCandidates } from '../src/main/lib/episode-video-path'
import { InMemoryStorage } from './helpers/in-memory-storage'

// The title from the Windows report: 231 characters.
const REPORTED =
  'Tsuihou sareta Cheat Fuyo Majutsushi wa Kimama na Second Life wo Ouka suru. Ore wa Buki dake ja Naku, Arayuru Mono ni "Kyouka Point" wo Fuyo Dekiru shi, Ore no Ishi de Itsudemo Kouka wo Kaijo Dekiru kedo, Nokotta Hitotachi Daijoubu'
const bytes = (s: string): number => Buffer.byteLength(s, 'utf8')
const fileOf = (title: string, ep = '01', author = 'Crunchyroll'): string =>
  `${sanitizeFilename(`${title} - ${ep}`)} [${sanitizeFilename(author)}].mp4.part`

describe('sanitizeFilename', () => {
  it('replaces reserved characters and collapses whitespace, as before', () => {
    expect(sanitizeFilename('  a:b   "c"  ')).toBe('a_b _c_')
  })

  it('leaves a title within the budget alone, so its existing downloads keep their names', () => {
    const t = 'x'.repeat(TITLE_BYTE_BUDGET)
    expect(sanitizeFilename(t)).toBe(t)
    expect(sanitizeFilename(`${t} - 01`)).toBe(`${t} - 01`)
  })

  it('keeps the reported title’s file component within 255 on every platform (it was 259)', () => {
    expect(bytes(legacySanitizeFilename(`${REPORTED} - 01`) + ' [Crunchyroll].mp4.part')).toBe(259)
    expect(bytes(fileOf(REPORTED))).toBeLessThanOrEqual(255)
    expect(fileOf(REPORTED).length).toBeLessThanOrEqual(255)
  })

  it('cuts a long title to the byte budget, ending in ~hash', () => {
    const dir = sanitizeFilename(REPORTED)
    expect(bytes(dir)).toBeLessThanOrEqual(TITLE_BYTE_BUDGET)
    expect(dir).toMatch(/~[0-9a-f]{8}$/)
  })

  it('pins the budget arithmetic: the worst-case file component is exactly 255 bytes', () => {
    const worst = `${sanitizeFilename(`${'x'.repeat(400)} - 999.99`)} [${'a'.repeat(40)}].mp4.part`
    expect(bytes(worst)).toBe(255)
  })

  it('shares the cut between the folder and every episode file, keeping the suffix', () => {
    const dir = sanitizeFilename(REPORTED)
    expect(sanitizeFilename(`${REPORTED} - 01`)).toBe(`${dir} - 01`)
    expect(sanitizeFilename(`${REPORTED} - 100`)).toBe(`${dir} - 100`)
    expect(sanitizeFilename(`${REPORTED} - 02`)).not.toBe(sanitizeFilename(`${REPORTED} - 01`))
  })

  it('keeps a fractional episode number in the file name', () => {
    const dir = sanitizeFilename(REPORTED)
    expect(sanitizeFilename(`${REPORTED} - 5.5`)).toBe(`${dir} - 5.5`)
  })

  it('counts bytes, so a Cyrillic title is cut where its file would pass 255 bytes', () => {
    const ru = 'Ж'.repeat(120)
    expect(bytes(ru)).toBe(240)
    expect(bytes(fileOf(ru))).toBeLessThanOrEqual(255)
  })

  it('cuts on a code point, never inside a surrogate pair', () => {
    const astral = '𠮷'.repeat(120)
    const out = sanitizeFilename(astral)
    expect(out).not.toContain('\uFFFD')
    expect(Buffer.from(out, 'utf8').toString('utf8')).toBe(out)
    expect(bytes(out)).toBeLessThanOrEqual(TITLE_BYTE_BUDGET)
  })

  it('tells apart two long titles that share a start', () => {
    expect(sanitizeFilename(REPORTED + ' 2nd Season')).not.toBe(sanitizeFilename(REPORTED))
  })

  it('names a title that itself ends in " - <digits>" the same way on both sides of a lookup', () => {
    const t = `${REPORTED} - 2`
    expect(sanitizeFilename(t)).toBe(sanitizeFilename(t))
    expect(sanitizeFilename(`${t} - 01`)).toMatch(/ - 01$/)
  })
})

describe('legacy names', () => {
  it('filenameAliases lists the current name and, only when it differs, the pre-7.11.1 one', () => {
    expect(filenameAliases('Show', sanitizeFilename)).toEqual(['Show'])
    const aliases = filenameAliases(REPORTED, sanitizeFilename)
    expect(aliases).toEqual([sanitizeFilename(REPORTED), legacySanitizeFilename(REPORTED)])
  })
})

// A title long enough to be cut, but whose 7.11.0 file (with a short author)
// was still writable: its download must stay findable after the upgrade.
const MID = 'M'.repeat(210)

describe('a download written by 7.11.0 under the uncut name', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(join(os.tmpdir(), 'filename-upgrade-'))
    const dir = join(root, legacySanitizeFilename(MID))
    fs.mkdirSync(dir)
    fs.writeFileSync(join(dir, `${legacySanitizeFilename(`${MID} - 01`)} [Crunchy].mkv`), 'x')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('precondition: the current name differs from the legacy one', () => {
    expect(sanitizeFilename(MID)).not.toBe(legacySanitizeFilename(MID))
  })

  it('is found by the episode-file scan', () => {
    const scanner = createEpisodeFileScanner({
      getDirsToScan: () => [root],
      sanitizeFilename,
      onEpisodesChanged: () => {}
    })
    expect(Object.keys(scanner.scanEpisodeFiles(MID))).toEqual([
      legacySanitizeFilename(`${MID} - 01`)
    ])
    return scanner.checkEpisodeFiles(MID, ['01']).then((r) => {
      expect(Object.keys(r)).toEqual(['01'])
    })
  })

  it('is among the player’s candidates', () => {
    const c = episodeVideoCandidates({
      dirs: [root],
      animeName: MID,
      episodeInt: '1',
      author: 'Crunchy',
      sanitizeFilename
    })
    expect(c.some((p) => fs.existsSync(p))).toBe(true)
  })

  it('survives reconcileDownloadedEpisodes (its metadata is not dropped)', () => {
    const store = new InMemoryStorage({
      storageMode: 'simple',
      downloadDir: root,
      downloadedAnime: { '1': { id: 1, title: MID, titles: {} } },
      downloadedEpisodes: {
        '1:1:7': { translationType: 'subRu', author: 'Crunchy', quality: 720, translationId: 7 }
      }
    })
    const svc = createColdStorageService({
      store,
      downloadsFallbackDir: root,
      sanitizeFilename,
      parseEpisodeFromFilename: () => null,
      scanEpisodeFiles: () => ({}),
      invalidateFileCache: () => {},
      broadcast: () => {},
      usageProgressChannel: 'u',
      cleanupPendingChannel: 'c',
      cleanupFinishedChannel: 'cf',
      fileEpisodesChangedChannel: 'f'
    })
    expect(svc.reconcileDownloadedEpisodes(new Set())).toEqual({ kept: 1, dropped: 0 })
  })

  it('is removed by deleteEpisodeFiles, with its metadata', () => {
    const store = new InMemoryStorage({
      storageMode: 'simple',
      downloadDir: root,
      downloadedEpisodes: {
        '1:1:7': { translationType: 'subRu', author: 'Crunchy', quality: 720, translationId: 7 }
      }
    })
    const svc = createColdStorageService({
      store,
      downloadsFallbackDir: root,
      sanitizeFilename,
      parseEpisodeFromFilename: () => null,
      scanEpisodeFiles: () => ({}),
      invalidateFileCache: () => {},
      broadcast: () => {},
      usageProgressChannel: 'u',
      cleanupPendingChannel: 'c',
      cleanupFinishedChannel: 'cf',
      fileEpisodesChangedChannel: 'f'
    })
    const file = join(
      root,
      legacySanitizeFilename(MID),
      `${legacySanitizeFilename(`${MID} - 01`)} [Crunchy].mkv`
    )
    expect(fs.existsSync(file)).toBe(true)
    expect(svc.deleteEpisodeFiles(MID, '1', 1, 7).bytesDeleted).toBe(1)
    expect(fs.existsSync(file)).toBe(false)
    expect(store.get('downloadedEpisodes')).toEqual({})
  })
})

describe('filterEpisodeBases (the rescan broadcast and check-episodes share it)', () => {
  const entry = (author: string): { author: string } => ({ author })

  it('keeps an episode stored under its legacy base', () => {
    const legacyBase = legacySanitizeFilename(`${MID} - 01`)
    const out = filterEpisodeBases({ [legacyBase]: [entry('A')] }, MID, ['01'], sanitizeFilename)
    expect(Object.keys(out)).toEqual(['01'])
  })

  it('keeps both translations of an episode that has files under both bases', () => {
    const out = filterEpisodeBases(
      {
        [legacySanitizeFilename(`${MID} - 01`)]: [entry('Old')],
        [sanitizeFilename(`${MID} - 01`)]: [entry('New')]
      },
      MID,
      ['01'],
      sanitizeFilename
    )
    expect(out['01'].map((e) => e.author).sort()).toEqual(['New', 'Old'])
  })
})
