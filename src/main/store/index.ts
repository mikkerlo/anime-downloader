import Store from 'electron-store'
import type { StorageService } from './types'
import { migrateWatchProgressV2 } from './migrate'
import { ensureInstallId } from './sync-meta'
import { timeSlowSync, SLOW_STORE_OP_MS } from '../lib/perf'
import { createAsyncConfigWriter } from './async-writer'
import fs from 'node:fs'
import path from 'node:path'
import {
  CONFIG_FILE,
  isSyntaxError,
  parseConfig,
  recoverConfig,
  recoverMissingConfig,
  saveLastGood
} from './config-recovery'

export type { StorageService } from './types'
export { PERSISTED_STORE_KEYS, type PersistedStoreKey } from './keys'

/**
 * Coalescing window for disk persistence: the first buffered write arms a
 * timer, later writes ride along, and the timer starts one asynchronous write.
 * This is also the crash-durability window — a hard crash loses at most this
 * many milliseconds, plus the write itself, of non-write-through writes (see
 * `docs/storage.md`).
 */
export const PERSIST_DEBOUNCE_MS = 500

/**
 * `StorageService` plus the persisted-schema migrations that must run before
 * the rest of the app reads the store. Kept on the service (not free
 * functions) so call sites depend only on the injected instance.
 */
export interface MainStorageService<S extends Record<string, unknown>> extends StorageService<S> {
  migrateWatchProgressV2(): void
  /** Generates and persists `installId` when it is missing; returns it. */
  ensureInstallId(): string
  /** Persists any unwritten changes synchronously. Wire into `before-quit`. */
  flush(): void
  /** Resolves when no asynchronous write is running. */
  settled(): Promise<void>
  /** Set when `config.json` didn't parse and was restored from the backup or reset (#648). */
  readonly startupNotice: StartupNotice | null
}

/**
 * Bind the single `electron-store`-backed implementation. The instance is
 * injected everywhere else (epic decision 7) so no other module imports the
 * `electron-store` singleton.
 *
 * Reads are served from an in-memory snapshot taken once at startup:
 * `electron-store` (via `conf`) re-reads and re-parses the entire config file
 * on EVERY `get` and rewrites it on every `set`, which at a multi-megabyte
 * store means tens of milliseconds of synchronous main-process stall per
 * operation — the root cause of the slow anime-detail page. The main process
 * is the store's only writer, so the snapshot is authoritative:
 * - `get` returns a `structuredClone` of the snapshot value, preserving the
 *   old semantics that every read is an isolated copy (callers may mutate
 *   what they got without corrupting later reads). Dot-notation paths walk
 *   the snapshot and clone only the addressed leaf, so hot readers of a
 *   single sub-entry (e.g. `animeCache.<id>`) don't pay for the whole map.
 * - `set`/`delete` update the snapshot immediately (reads stay consistent)
 *   and schedule one coalesced disk write `PERSIST_DEBOUNCE_MS` later, off the
 *   main thread (`async-writer.ts`), so a write burst costs one write instead
 *   of one per `set`. Dot-notation writes apply to the snapshot directly — delegating
 *   them to `electron-store` would re-read the (stale, mid-window) file and
 *   clobber pending writes on re-sync.
 * - Keys in `writeThroughKeys` skip the window and persist synchronously:
 *   losing their last write to a crash is worse than the ~30ms stall (e.g.
 *   `shikimoriUpdateQueue` — a queued offline edit must survive).
 */
export function createStorageService<S extends Record<string, unknown>>(
  defaults: S,
  options: {
    /** The directory holding `config.json` (`app.getPath('userData')` in the app). */
    cwd: string
    /** Top-level keys persisted synchronously on every write instead of debounced. */
    writeThroughKeys?: readonly (keyof S & string)[]
  }
): MainStorageService<S> {
  const openStore = (): Store<S> =>
    new Store<S>({ defaults, cwd: options.cwd, deserialize: parseConfig as (text: string) => S })
  // A `config.json` that doesn't parse is moved aside, never overwritten, and
  // the store opens from `config.backup.json` or the defaults (#648).
  // A missing one is restored from that backup, never started on defaults
  // that the copy below would then write over the backup.
  let startupNotice: StartupNotice | null = null
  let keepBackup = false
  if (!fs.existsSync(path.join(options.cwd, CONFIG_FILE))) {
    ;({ notice: startupNotice, keepBackup } = recoverMissingConfig(options.cwd))
  }
  let store: Store<S>
  try {
    store = openStore()
  } catch (err) {
    if (!isSyntaxError(err)) throw err
    ;({ notice: startupNotice, keepBackup } = recoverConfig(options.cwd))
    store = openStore()
  }
  if (!keepBackup) saveLastGood(options.cwd)
  const writeThrough = new Set<string>(options.writeThroughKeys ?? [])
  // One full read+parse. The constructor already merged `defaults` into the
  // file, so the snapshot is complete.
  const snapshot: Record<string, unknown> = { ...(store.store as Record<string, unknown>) }

  const asyncWriter = createAsyncConfigWriter(store.path, snapshot)

  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let running: Promise<void> | null = null
  let dirty = false
  // Set after a failed asynchronous write: the next one goes through conf's
  // synchronous path, which retries a locked file and handles EXDEV.
  let fallBackToSync = false

  function persistNow(): void {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    // An asynchronous write that is still running holds older content. Its
    // changes count as unwritten again until this write lands.
    asyncWriter.supersede()
    dirty = true
    timeSlowSync('store.persist', SLOW_STORE_OP_MS, () => {
      ;(store as { store: unknown }).store = snapshot
    })
    // Cleared only after the write lands: a failed write (ENOSPC, EPERM/AV
    // lock) stays dirty so the next write or `flush()` retries it.
    dirty = false
    fallBackToSync = false
  }

  function persistFromTimer(): void {
    if (fallBackToSync) {
      try {
        persistNow()
      } catch (err) {
        // Unlike the synchronous persist (which throws inside the `set()`
        // caller), a timer callback has no caller to reject — an uncaught
        // throw here would take down the main process.
        console.error('[store] debounced persist failed:', err)
      }
      return
    }
    dirty = false
    running = asyncWriter
      .write()
      .then(() => undefined)
      .catch((err) => {
        console.error('[store] debounced persist failed:', err)
        dirty = true
        fallBackToSync = true
      })
      .finally(() => {
        running = null
        if (dirty) armTimer()
      })
  }

  function armTimer(): void {
    // A running write arms the next one when it ends.
    if (persistTimer || running) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      persistFromTimer()
    }, PERSIST_DEBOUNCE_MS)
    persistTimer.unref?.()
  }

  function schedulePersist(key: string): void {
    const topLevelKey = key.split('.', 1)[0]
    asyncWriter.markDirty(topLevelKey)
    dirty = true
    if (writeThrough.has(topLevelKey)) persistNow()
    else armTimer()
  }

  function readPath(key: string): unknown {
    let node: unknown = snapshot
    for (const part of key.split('.')) {
      if (node === null || typeof node !== 'object') return undefined
      node = (node as Record<string, unknown>)[part]
    }
    return node
  }

  // dot-prop `setProperty` semantics (what electron-store used to do for us):
  // missing or non-object intermediate nodes are replaced with fresh objects.
  function writePath(key: string, value: unknown): void {
    const parts = key.split('.')
    let node = snapshot
    for (const part of parts.slice(0, -1)) {
      const next = node[part]
      if (next === null || typeof next !== 'object') {
        node[part] = {}
      }
      node = node[part] as Record<string, unknown>
    }
    node[parts[parts.length - 1]] = value
  }

  function deletePath(key: string): void {
    const parts = key.split('.')
    let node: unknown = snapshot
    for (const part of parts.slice(0, -1)) {
      if (node === null || typeof node !== 'object') return
      node = (node as Record<string, unknown>)[part]
    }
    if (node !== null && typeof node === 'object') {
      delete (node as Record<string, unknown>)[parts[parts.length - 1]]
    }
  }

  const svc: MainStorageService<S> = {
    get: ((key: string) =>
      timeSlowSync(`store.get(${key})`, SLOW_STORE_OP_MS, () =>
        structuredClone(key.includes('.') ? readPath(key) : snapshot[key])
      )) as MainStorageService<S>['get'],
    set: ((key: string, value: unknown) => {
      if (value === undefined) {
        // Match electron-store: JSON drops undefined on persist, so accepting
        // it would create in-session state that vanishes across restarts.
        throw new TypeError('Use `delete()` to clear values')
      }
      if (key.includes('.')) {
        writePath(key, structuredClone(value))
      } else {
        snapshot[key] = structuredClone(value)
      }
      schedulePersist(key)
    }) as MainStorageService<S>['set'],
    has: (key: string) => (key.includes('.') ? readPath(key) !== undefined : key in snapshot),
    delete: (key: string) => {
      if (key.includes('.')) {
        deletePath(key)
      } else {
        delete snapshot[key]
      }
      schedulePersist(key)
    },
    flush: () => {
      if (dirty || running) persistNow()
    },
    settled: async () => {
      while (running) await running
    },
    migrateWatchProgressV2: () => migrateWatchProgressV2(svc),
    ensureInstallId: () => ensureInstallId(svc),
    startupNotice
  }
  return svc
}
