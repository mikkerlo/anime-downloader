import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createFingerprintCache } from '../../src/main/services/skip-analysis/fingerprint-cache'
import { InMemoryStorage } from '../helpers/in-memory-storage'

const row = (hashes: number[]) => ({
  hashes,
  durationSec: 10,
  hashesPerSec: 8,
  fileSize: 100,
  fileMtimeMs: 5,
  cachedAt: 1
})

describe('fingerprint cache files', () => {
  let dir: string
  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-cache-')), 'fp')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(path.dirname(dir), { recursive: true, force: true })
  })

  it('moves the old config key into one file per anime and empties the key', async () => {
    const store = new InMemoryStorage({
      skipFingerprintCache: {
        '1:1:100:5': row([1, 0xffffffff]),
        '1:6.5:100:5': row([3]),
        '2:1:100:5': row([4])
      }
    })
    const cache = createFingerprintCache({ dir, store })
    expect(await cache.count()).toBe(3)
    expect(store.get('skipFingerprintCache')).toEqual({})
    expect(fs.readdirSync(dir).sort()).toEqual(['1.json', '2.json'])

    // A new instance reads them back from disk, bit for bit.
    const reopened = createFingerprintCache({ dir, store })
    expect(Array.from((await reopened.get('1:1:100:5'))!.hashes)).toEqual([1, 0xffffffff])
    expect(await reopened.get('1:6.5:100:5')).toMatchObject({ durationSec: 10, fileSize: 100 })
  })

  it('keeps the config key when a file cannot be written', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.writeFileSync(dir, 'a file where the folder should be')
    const legacy = { '1:1:100:5': row([1]) }
    const store = new InMemoryStorage({ skipFingerprintCache: legacy })
    await createFingerprintCache({ dir, store }).count()
    expect(store.get('skipFingerprintCache')).toEqual(legacy)
  })

  it('never writes fingerprints to the config', async () => {
    const store = new InMemoryStorage({ skipFingerprintCache: {} })
    const set = vi.spyOn(store, 'set')
    const cache = createFingerprintCache({ dir, store })
    await cache.set('7:1:100:5', row([1, 2]))
    await cache.rekey('7:1:100:5', '7:1:200:9', { size: 200, mtimeMs: 9 })
    expect(await cache.get('7:1:100:5')).toBeUndefined()
    expect(await cache.get('7:1:200:9')).toMatchObject({ fileSize: 200, fileMtimeMs: 9 })
    expect(await cache.pruneAnime(7)).toBe(1)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(set).not.toHaveBeenCalled()
  })

  it('a failed save leaves no temp file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // A folder in the file's place: the temp file is written, the rename fails.
    fs.mkdirSync(path.join(dir, '7.json'), { recursive: true })
    const cache = createFingerprintCache({ dir, store: new InMemoryStorage({}) })
    await cache.set('7:1:100:5', row([1]))
    expect(fs.readdirSync(dir)).toEqual(['7.json'])
  })

  it('treats a damaged file as empty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, '3.json'), '{oops')
    const cache = createFingerprintCache({ dir, store: new InMemoryStorage({}) })
    expect(await cache.get('3:1:1:1')).toBeUndefined()
    await cache.set('3:1:1:1', row([9]))
    expect(await cache.count()).toBe(1)
  })

  it('a failed write keeps the row for this run and does not reject', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.writeFileSync(dir, 'a file where the folder should be')
    const cache = createFingerprintCache({ dir, store: new InMemoryStorage({}) })
    await cache.set('7:1:100:5', row([1, 2]))
    expect(await cache.get('7:1:100:5')).toMatchObject({ fileSize: 100 })
    await cache.rekey('7:1:100:5', '7:1:200:9', { size: 200, mtimeMs: 9 })
    expect(await cache.get('7:1:200:9')).toMatchObject({ fileSize: 200 })
    // The count and the sweep see it too, though it has no file.
    expect(await cache.count()).toBe(1)
    const swept: number[] = []
    const keepAll = async (id: number, rows: ReadonlyMap<string, unknown>) => {
      swept.push(id)
      return new Set(rows.keys())
    }
    expect(await cache.sweep(keepAll)).toEqual({ kept: 1, dropped: 0 })
    expect(swept).toEqual([7])
    const saves = warn.mock.calls.filter(([msg]) =>
      /saving the fingerprint cache/.test(String(msg))
    )
    expect(saves).toHaveLength(2)
  })
})
