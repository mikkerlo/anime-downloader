import * as fsPromises from 'fs/promises'
import * as path from 'path'
import type { CachedFingerprint } from '../../skip-detector'
import type { StorageService } from '../../store/types'

/**
 * The Chromaprint fingerprint cache: one JSON file per anime in
 * `<userData>/skip-fingerprints/`, read and written off the main thread.
 *
 * It used to be the `skipFingerprintCache` key of `config.json`. A few dozen
 * episodes made that key several MB, cloned on every read and rewritten with
 * the whole config on every save. `createFingerprintCache` moves an old key's
 * rows into the files once and empties it.
 *
 * Keys are `fingerprintCacheKey`'s `animeId:episodeInt:fileSize:mtime`.
 * Operations run one at a time, in call order.
 */
export interface FingerprintCache {
  get(key: string): Promise<CachedFingerprint | undefined>
  /** Never rejects on a failed write: the row then lasts until the app quits. */
  set(key: string, value: CachedFingerprint): Promise<void>
  /** Drops rows `keep` refuses, over every anime. */
  sweep(
    keep: (animeId: number, rows: ReadonlyMap<string, CachedFingerprint>) => Promise<Set<string>>
  ): Promise<{ kept: number; dropped: number }>
  /** Moves a row to a new key, after the file it describes was rewritten. A failed write is as in `set`. */
  rekey(oldKey: string, newKey: string, stat: { size: number; mtimeMs: number }): Promise<void>
  pruneEpisode(animeId: number, episodeInt: string): Promise<number>
  pruneAnime(animeId: number): Promise<number>
  count(): Promise<number>
}

type Rows = Map<string, CachedFingerprint>
type StoredRow = Omit<CachedFingerprint, 'hashes'> & { hashes: string }

const FILE_RE = /^([1-9]\d*)\.json$/

function encode(rows: Rows): string {
  const out: Record<string, StoredRow> = {}
  for (const [key, row] of rows) {
    const hashes = Uint32Array.from(row.hashes)
    out[key] = { ...row, hashes: Buffer.from(hashes.buffer).toString('base64') }
  }
  return JSON.stringify(out)
}

function decode(text: string): Rows {
  const rows: Rows = new Map()
  for (const [key, row] of Object.entries(JSON.parse(text) as Record<string, StoredRow>)) {
    // Copied: a small Buffer sits in Node's shared pool at any byte offset.
    const bytes = Uint8Array.from(Buffer.from(row.hashes, 'base64'))
    rows.set(key, { ...row, hashes: new Uint32Array(bytes.buffer) })
  }
  return rows
}

const animeIdOf = (key: string): number => Number(key.split(':', 1)[0])

export function createFingerprintCache(deps: {
  dir: string
  store: StorageService
}): FingerprintCache {
  const { dir, store } = deps
  const loaded = new Map<number, Rows>()
  let tail: Promise<unknown> = Promise.resolve()

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn)
    tail = run.catch(() => undefined)
    return run
  }

  const fileOf = (animeId: number): string => path.join(dir, `${animeId}.json`)

  async function load(animeId: number): Promise<Rows> {
    const have = loaded.get(animeId)
    if (have) return have
    let rows: Rows = new Map()
    try {
      rows = decode(await fsPromises.readFile(fileOf(animeId), 'utf-8'))
    } catch (err) {
      // Only a cache: an unreadable file is recomputed.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[skip-detector] fingerprint cache of ${animeId} is unreadable:`, err)
      }
    }
    loaded.set(animeId, rows)
    return rows
  }

  async function save(animeId: number, rows: Rows): Promise<void> {
    if (rows.size === 0) {
      loaded.delete(animeId)
      await fsPromises.rm(fileOf(animeId), { force: true })
      return
    }
    loaded.set(animeId, rows)
    await fsPromises.mkdir(dir, { recursive: true })
    const tmp = `${fileOf(animeId)}.tmp`
    try {
      await fsPromises.writeFile(tmp, encode(rows), 'utf-8')
      await fsPromises.rename(tmp, fileOf(animeId))
    } catch (err) {
      await fsPromises.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  }

  /** For callers whose own work is done: losing the cached copy must not fail it. */
  async function saveBestEffort(animeId: number, rows: Rows): Promise<void> {
    try {
      await save(animeId, rows)
    } catch (err) {
      console.warn(`[skip-detector] saving the fingerprint cache of ${animeId} failed:`, err)
    }
  }

  /** Of the files, and of rows that are only in memory because their save failed. */
  async function animeIds(): Promise<Set<number>> {
    const names = await fsPromises.readdir(dir).catch(() => [] as string[])
    const onDisk = names.flatMap((n) => FILE_RE.exec(n)?.[1] ?? []).map(Number)
    return new Set([...onDisk, ...loaded.keys()])
  }

  async function prune(animeId: number, drop: (key: string) => boolean): Promise<number> {
    const rows = await load(animeId)
    const gone = [...rows.keys()].filter(drop)
    if (gone.length === 0) return 0
    for (const key of gone) rows.delete(key)
    await save(animeId, rows)
    return gone.length
  }

  async function migrate(): Promise<void> {
    const legacy = (store.get('skipFingerprintCache') ?? {}) as Record<string, CachedFingerprint>
    const byAnime = new Map<number, [string, CachedFingerprint][]>()
    for (const [key, row] of Object.entries(legacy)) {
      const animeId = animeIdOf(key)
      if (!Number.isSafeInteger(animeId) || animeId <= 0 || !row?.hashes) continue
      byAnime.set(animeId, [...(byAnime.get(animeId) ?? []), [key, row]])
    }
    for (const [animeId, entries] of byAnime) {
      const rows = await load(animeId)
      for (const [key, row] of entries) if (!rows.has(key)) rows.set(key, row)
      await save(animeId, rows)
    }
    // Emptied only once every file is written, so a failure migrates again.
    if (Object.keys(legacy).length > 0) store.set('skipFingerprintCache', {})
  }

  serial(migrate).catch((err) =>
    console.warn('[skip-detector] moving the fingerprint cache out of the config failed:', err)
  )

  return {
    get: (key) => serial(async () => (await load(animeIdOf(key))).get(key)),
    set: (key, value) =>
      serial(async () => {
        const rows = await load(animeIdOf(key))
        rows.set(key, value)
        await saveBestEffort(animeIdOf(key), rows)
      }),
    rekey: (oldKey, newKey, stat) =>
      serial(async () => {
        const rows = await load(animeIdOf(oldKey))
        const row = rows.get(oldKey)
        if (!row) return
        rows.delete(oldKey)
        rows.set(newKey, { ...row, fileSize: stat.size, fileMtimeMs: stat.mtimeMs })
        await saveBestEffort(animeIdOf(oldKey), rows)
      }),
    sweep: (keep) =>
      serial(async () => {
        let kept = 0
        let dropped = 0
        for (const animeId of await animeIds()) {
          const live = await keep(animeId, await load(animeId))
          const gone = await prune(animeId, (key) => !live.has(key))
          dropped += gone
          kept += live.size
        }
        return { kept, dropped }
      }),
    pruneEpisode: (animeId, episodeInt) =>
      serial(() => prune(animeId, (key) => key.startsWith(`${animeId}:${episodeInt}:`))),
    pruneAnime: (animeId) => serial(() => prune(animeId, () => true)),
    count: () =>
      serial(async () => {
        let total = 0
        for (const animeId of await animeIds()) total += (await load(animeId)).size
        return total
      })
  }
}
