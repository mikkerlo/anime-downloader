import fs from 'node:fs'
import path from 'node:path'

const YIELD_ABOVE_BYTES = 256 * 1024

/**
 * Writes the settings snapshot to `config.json` without holding the main
 * thread. The file is the same as `electron-store`'s, but each top-level key
 * keeps its encoded bytes, so a save only encodes the keys that changed, and
 * the write and fsync of the temp file run in libuv's thread pool. Only the
 * final rename is synchronous: it is a metadata operation, and it lets a
 * synchronous save (`supersede`) overrule a write that is still running.
 */
export interface AsyncConfigWriter {
  markDirty(topLevelKey: string): void
  /** Resolves `true` when the file holds the snapshot, `false` when superseded. */
  write(): Promise<boolean>
  /** A synchronous save wrote (or is about to write) newer content. */
  supersede(): void
}

export function createAsyncConfigWriter(
  configPath: string,
  snapshot: Record<string, unknown>
): AsyncConfigWriter {
  const tmpPath = path.join(path.dirname(configPath), `.${path.basename(configPath)}.async.tmp`)
  const encoded = new Map<string, Buffer>()
  const dirty = new Set<string>(Object.keys(snapshot))
  let generation = 0
  // One left behind by a process that ended mid-write.
  fs.rmSync(tmpPath, { force: true })

  // `"key": <value>` as `JSON.stringify(snapshot, null, '\t')` prints it.
  function encodeKey(key: string): number {
    dirty.delete(key)
    const text = JSON.stringify({ [key]: snapshot[key] }, null, '\t')
    if (text === '{}') {
      encoded.delete(key)
      return 0
    }
    const bytes = Buffer.from(text.slice(2, -2), 'utf-8')
    encoded.set(key, bytes)
    return bytes.length
  }

  async function write(): Promise<boolean> {
    const mine = generation
    let sinceYield = 0
    // A key set during a yield is dirty again and is encoded before the loop
    // ends, so the parts collected below are one consistent snapshot.
    for (let next = dirty.values().next(); !next.done; next = dirty.values().next()) {
      sinceYield += encodeKey(next.value)
      if (sinceYield < YIELD_ABOVE_BYTES) continue
      sinceYield = 0
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    const parts = Object.keys(snapshot).flatMap((key) => encoded.get(key) ?? [])
    if (mine !== generation) return false

    // The config can hold tokens: keep the permissions it already has.
    const mode = (await fs.promises.stat(configPath).catch(() => null))?.mode ?? 0o666
    try {
      const file = await fs.promises.open(tmpPath, 'w', mode & 0o777)
      try {
        await file.writeFile('{\n')
        for (const [i, part] of parts.entries()) {
          if (i > 0) await file.writeFile(',\n')
          await file.writeFile(part)
        }
        await file.writeFile('\n}')
        await file.sync()
      } finally {
        await file.close()
      }
      if (mine !== generation) {
        await fs.promises.rm(tmpPath, { force: true })
        return false
      }
      fs.renameSync(tmpPath, configPath)
      return true
    } catch (err) {
      // A partial temp file holds the space the synchronous retry needs.
      await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined)
      throw err
    }
  }

  return {
    markDirty: (key) => {
      dirty.add(key)
      if (!(key in snapshot)) encoded.delete(key)
    },
    write,
    supersede: () => {
      generation++
    }
  }
}
