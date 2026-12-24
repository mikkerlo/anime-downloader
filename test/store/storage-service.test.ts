// Pins the in-memory snapshot semantics of the main StorageService: reads are
// served from memory (electron-store's per-get full-file re-parse was the main
// source of main-process stalls on the anime detail page), every read is an
// isolated copy, and writes coalesce into one debounced disk write per
// PERSIST_DEBOUNCE_MS window (issue #204 — a synchronous full-file write per
// `set` stalled playback every watch-progress save). Runs against the REAL
// electron-store in a temp dir (via the `cwd` option — with an explicit cwd,
// electron-store never consults `electron.app`).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import fsDefault from 'node:fs'
import Store from 'electron-store'
import { createStorageService, PERSIST_DEBOUNCE_MS } from '../../src/main/store'
import { useTempStoreDir } from '../helpers/temp-store-dir'

/**
 * Counts disk persists. The service writes the file by assigning the `store`
 * accessor on Conf's prototype (electron-store's base class) — `atomically`
 * writes via fd+rename, so spying `fs.writeFileSync` would see nothing.
 */
function persistSpy(): ReturnType<typeof vi.spyOn> {
  let proto: object | null = Store.prototype
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'store')) {
    proto = Object.getPrototypeOf(proto)
  }
  return vi.spyOn(proto as { store: unknown }, 'store', 'set')
}

const DEFAULTS = {
  alpha: 1,
  blob: { nested: true } as Record<string, unknown>
}

describe('createStorageService — in-memory snapshot over electron-store', () => {
  const tmp = useTempStoreDir()

  beforeEach(() => {
    // `setImmediate` stays real: the asynchronous write yields through it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function create(options?: {
    writeThroughKeys?: readonly (keyof typeof DEFAULTS)[]
  }): ReturnType<typeof createStorageService<typeof DEFAULTS>> {
    return createStorageService(DEFAULTS, { cwd: tmp.dir, ...options })
  }

  /** Passes `ms` of the coalescing window, then lets a started write finish. */
  async function advance(svc: ReturnType<typeof create>, ms = PERSIST_DEBOUNCE_MS): Promise<void> {
    vi.advanceTimersByTime(ms)
    await svc.settled()
  }

  function readDisk(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(tmp.cfg, 'utf8'))
  }

  it('serves defaults from the startup snapshot', () => {
    const svc = create()
    expect(svc.get('alpha')).toBe(1)
    expect(svc.get('blob')).toEqual({ nested: true })
  })

  it('set → get round-trips immediately; disk lands after the coalescing window', async () => {
    const svc = create()
    svc.set('alpha', 42)
    expect(svc.get('alpha')).toBe(42) // read-your-writes during the window
    expect(readDisk().alpha).toBe(1) // disk still pre-write
    await advance(svc)
    expect(readDisk().alpha).toBe(42)
  })

  it('a write burst coalesces into one disk write with the final values', async () => {
    // watchProgressSave-shaped regression: N sets in one window must not
    // produce N full-file writes.
    const svc = create()
    const writeSpy = vi.spyOn(fsDefault, 'renameSync')
    for (let i = 0; i < 10; i++) {
      svc.set('alpha', i)
      svc.set('blob', { tick: i })
    }
    expect(writeSpy).not.toHaveBeenCalled()
    await advance(svc)
    expect(writeSpy).toHaveBeenCalledTimes(1)
    expect(readDisk()).toMatchObject({ alpha: 9, blob: { tick: 9 } })
  })

  it('the window does not extend under a continuous writer (bounded staleness)', async () => {
    const svc = create()
    svc.set('alpha', 1)
    await advance(svc, PERSIST_DEBOUNCE_MS - 100)
    svc.set('alpha', 2) // second write inside the window must not re-arm it
    await advance(svc, 100)
    expect(readDisk().alpha).toBe(2)
  })

  it('flush() persists pending writes immediately and disarms the timer', async () => {
    const svc = create()
    const writeSpy = persistSpy()
    svc.set('alpha', 7)
    svc.flush()
    expect(readDisk().alpha).toBe(7)
    await advance(svc, PERSIST_DEBOUNCE_MS * 2)
    expect(writeSpy).toHaveBeenCalledTimes(1) // no second write from a stale timer
  })

  it('a failing asynchronous write is logged, and the next one goes through the synchronous path', async () => {
    // The timer has no caller to throw to, so a disk failure must not become an
    // uncaught exception, and the change must stay unwritten so a retry lands.
    const svc = create()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(fsDefault, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EPERM: operation not permitted')
    })
    svc.set('alpha', 42)
    await advance(svc)
    expect(errorSpy).toHaveBeenCalledWith(
      '[store] debounced persist failed:',
      expect.objectContaining({ message: expect.stringContaining('EPERM') })
    )
    expect(readDisk().alpha).toBe(1) // the failed write left the disk untouched
    expect(fs.readdirSync(tmp.dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    const syncWrite = persistSpy()
    await advance(svc)
    expect(syncWrite).toHaveBeenCalledTimes(1)
    expect(readDisk().alpha).toBe(42)
  })

  it('a debounced write does not run on the main thread: no synchronous full-file save', async () => {
    const svc = create()
    const syncWrite = persistSpy()
    svc.set('alpha', 2)
    await advance(svc)
    expect(readDisk().alpha).toBe(2)
    expect(syncWrite).not.toHaveBeenCalled()
  })

  it('writes the same bytes as electron-store, across changed, added and removed keys', async () => {
    const svc = create()
    svc.set('blob', { list: [1, { a: 'ключ' }], empty: {}, none: null })
    svc.set('extra', 'x')
    await advance(svc)
    svc.delete('extra')
    svc.set('blob.list', ['only this key changed'])
    svc.set('late', [])
    await advance(svc)
    const asynchronous = fs.readFileSync(tmp.cfg, 'utf8')
    svc.set('alpha', 1)
    svc.flush()
    expect(asynchronous).toBe(fs.readFileSync(tmp.cfg, 'utf8'))
  })

  it('a flush during an asynchronous write wins: the older content never lands after it', async () => {
    const svc = create()
    svc.set('alpha', 10)
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS) // started, not finished
    svc.set('alpha', 11)
    svc.flush()
    expect(readDisk().alpha).toBe(11)
    await svc.settled()
    expect(readDisk().alpha).toBe(11)
    expect(fs.readdirSync(tmp.dir).filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  it('a set during an asynchronous write is persisted by the next one', async () => {
    const svc = create()
    svc.set('alpha', 1)
    vi.advanceTimersByTime(PERSIST_DEBOUNCE_MS)
    svc.set('blob', { late: true })
    await svc.settled()
    await advance(svc)
    expect(readDisk().blob).toEqual({ late: true })
  })

  it('flush() with nothing pending writes nothing', () => {
    const svc = create()
    const writeSpy = persistSpy()
    svc.flush()
    expect(writeSpy).not.toHaveBeenCalled()
  })

  it('writeThroughKeys persist synchronously, carrying pending writes along', () => {
    const svc = create({ writeThroughKeys: ['blob'] })
    svc.set('alpha', 5) // debounced
    svc.set('blob', { critical: true }) // write-through
    expect(readDisk()).toMatchObject({ alpha: 5, blob: { critical: true } })
  })

  it('a new service instance sees previously flushed values', () => {
    const first = create()
    first.set('alpha', 9)
    first.flush()
    expect(create().get('alpha')).toBe(9)
  })

  it('get returns an isolated copy — mutating the result cannot corrupt later reads', () => {
    const svc = create()
    svc.set('blob', { arr: [1] })
    const first = svc.get('blob') as { arr: number[] }
    first.arr.push(999)
    expect((svc.get('blob') as { arr: number[] }).arr).toEqual([1])
  })

  it('set stores a copy — mutating the passed object afterwards is not visible', () => {
    const svc = create()
    const value: Record<string, unknown> = { nested: false }
    svc.set('blob', value)
    value.nested = true
    expect((svc.get('blob') as { nested: boolean }).nested).toBe(false)
  })

  it('reads come from memory: an external file edit after startup is not observed', () => {
    // Single-writer semantics by design — the main process owns the file, so
    // the snapshot is authoritative and gets never re-parse the file.
    const svc = create()
    svc.set('alpha', 5)
    fs.writeFileSync(tmp.cfg, JSON.stringify({ alpha: 777 }))
    expect(svc.get('alpha')).toBe(5)
  })

  it('has/delete operate on the snapshot and persist the removal', async () => {
    const svc = create()
    svc.set('extra', 'x')
    expect(svc.has('extra')).toBe(true)
    svc.delete('extra')
    expect(svc.has('extra')).toBe(false)
    await advance(svc)
    expect('extra' in readDisk()).toBe(false)
  })

  it('dot-notation writes apply to the snapshot and persist debounced', async () => {
    const svc = create()
    svc.set('blob.nested', false)
    expect(svc.get('blob.nested')).toBe(false)
    expect((svc.get('blob') as { nested: boolean }).nested).toBe(false)
    expect(svc.has('blob.nested')).toBe(true)
    expect(svc.has('blob.missing')).toBe(false)
    await advance(svc)
    expect((readDisk().blob as { nested: boolean }).nested).toBe(false)
  })

  it('dot-notation writes create missing intermediates (dot-prop semantics)', async () => {
    const svc = create()
    svc.set('blob.deep.leaf', 1)
    expect(svc.get('blob.deep.leaf')).toBe(1)
    svc.set('alpha.forced', 2) // non-object intermediate is replaced
    expect(svc.get('alpha')).toEqual({ forced: 2 })
    await advance(svc)
    expect(readDisk()).toMatchObject({ blob: { deep: { leaf: 1 } }, alpha: { forced: 2 } })
  })

  it('dot-notation set stores a copy — later mutation of the argument is not visible', () => {
    const svc = create()
    const entry: Record<string, unknown> = { height: 720 }
    svc.set('blob.entry', entry)
    entry.height = 1080
    expect((svc.get('blob.entry') as { height: number }).height).toBe(720)
  })

  it('dot-notation delete removes the leaf and persists debounced', async () => {
    const svc = create()
    svc.set('blob.nested', false)
    svc.delete('blob.nested')
    expect(svc.has('blob.nested')).toBe(false)
    svc.delete('blob.missing.path') // no-op, must not throw
    await advance(svc)
    expect(readDisk().blob).toEqual({})
  })

  it('dot-notation sub-key reads clone only the addressed leaf, isolated from later reads', () => {
    const svc = create()
    svc.set('blob', { entry: { arr: [1] } })
    const leaf = svc.get('blob.entry') as { arr: number[] }
    leaf.arr.push(999)
    expect((svc.get('blob.entry') as { arr: number[] }).arr).toEqual([1])
  })

  it('set(key, undefined) throws like electron-store (JSON would drop the key on persist)', () => {
    const svc = create()
    expect(() => svc.set('alpha', undefined)).toThrow(TypeError)
    expect(() => svc.set('alpha', undefined)).toThrow('Use `delete()` to clear values')
    expect(svc.get('alpha')).toBe(1) // untouched
  })
})
