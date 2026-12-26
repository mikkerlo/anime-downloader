// The status of libmpv (#824): nothing is loaded until it is asked for, and
// whatever goes wrong in the mpv process ends as a reason, never as a crash.
import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createMpvService, type MpvProcess, type MpvServiceDeps } from '../../src/main/mpv-host'
import type { MpvProbeReply } from '../../src/main/mpv-host/protocol'

const PROBED: MpvProbeReply = {
  type: 'probed',
  mpv: 'mpv v0.42.0',
  ffmpeg: 'N-1',
  adapter: 'Some GPU',
  software: false
}
const AVAILABLE = {
  state: 'available',
  mpv: 'mpv v0.42.0',
  ffmpeg: 'N-1',
  adapter: 'Some GPU',
  software: false
}

class FakeProcess extends EventEmitter {
  postMessage = vi.fn()
  // As Electron does: the exit follows the kill.
  kill = vi.fn(() => (queueMicrotask(() => this.emit('exit', 0)), true))
}

describe('createMpvService', () => {
  let dir: string
  let made: FakeProcess[]
  let files: { addon: string; library: string; notices: string }

  const service = (over: Partial<MpvServiceDeps> = {}) =>
    createMpvService({
      files,
      fork: () => {
        const child = new FakeProcess()
        made.push(child)
        return child as unknown as MpvProcess
      },
      getAdapter: async () => ({ vendorId: 1, deviceId: 2 }),
      ...over
    })
  const started = (n = 1) => vi.waitFor(() => expect(made).toHaveLength(n))

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpv-service-'))
    files = { addon: path.join(dir, 'a.node'), library: path.join(dir, 'l.dll'), notices: 'n.txt' }
    fs.writeFileSync(files.addon, 'x')
    fs.writeFileSync(files.library, 'x')
    made = []
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('starts no process on a platform without libmpv', async () => {
    const mpv = service({ files: null })
    expect(await mpv.getStatus(true)).toEqual({ state: 'unsupported-platform' })
    expect(made).toHaveLength(0)
  })

  it('says so when the build has neither file, and blames no antivirus', async () => {
    fs.rmSync(files.addon)
    fs.rmSync(files.library)
    const mpv = service()
    expect(await mpv.getStatus(false)).toEqual({ state: 'not-included' })
    expect(await mpv.getStatus(true)).toEqual({ state: 'not-included' })
    expect(made).toHaveLength(0)
  })

  it('names the notices only where there is a library', () => {
    expect(service().noticesFile()).toBe('n.txt')
    expect(service({ files: null }).noticesFile()).toBeNull()
  })

  it('starts no process just to answer whether the files are there', async () => {
    const mpv = service()
    expect(await mpv.getStatus(false)).toEqual({ state: 'not-loaded' })
    fs.rmSync(files.library)
    expect(await mpv.getStatus(false)).toMatchObject({ state: 'failed' })
    expect(await mpv.getStatus(true)).toMatchObject({ state: 'failed' })
    expect(made).toHaveLength(0)
  })

  it('probes once on Chromium’s adapter, ends the process and remembers the answer', async () => {
    const mpv = service()
    const both = Promise.all([mpv.getStatus(true), mpv.getStatus(true)])
    await started()
    expect(made[0].postMessage).toHaveBeenCalledWith({
      type: 'probe',
      files,
      adapter: { vendorId: 1, deviceId: 2 }
    })
    made[0].emit('message', PROBED)
    expect(await both).toEqual([AVAILABLE, AVAILABLE])
    // Its exit after the kill must not start another round.
    await new Promise((resolve) => setImmediate(resolve))
    expect(made[0].kill).toHaveBeenCalledOnce()
    expect(await mpv.getStatus(false)).toEqual(AVAILABLE)
    expect(await mpv.getStatus(true)).toEqual(AVAILABLE)
    expect(made).toHaveLength(1)
  })

  it('reports a crash of the mpv process, and tries again when asked again', async () => {
    const mpv = service()
    const first = mpv.getStatus(true)
    await started()
    made[0].emit('exit', -1073741819)
    expect(await first).toEqual({
      state: 'failed',
      reason: 'the mpv process stopped (exit code -1073741819)'
    })
    expect(await mpv.getStatus(false)).toMatchObject({ state: 'failed' })
    const second = mpv.getStatus(true)
    await started(2)
    made[1].emit('message', PROBED)
    expect(await second).toEqual(AVAILABLE)
  })

  it('passes on the reason the process gives', async () => {
    const status = service().getStatus(true)
    await started()
    made[0].emit('message', { type: 'failed', reason: 'libmpv could not be loaded' })
    expect(await status).toEqual({ state: 'failed', reason: 'libmpv could not be loaded' })
  })

  it('gives up on a process that never answers, and ends it', async () => {
    const status = service({ timeoutMs: 20 }).getStatus(true)
    expect(await status).toEqual({ state: 'failed', reason: 'mpv did not answer in time' })
    expect(made[0].kill).toHaveBeenCalledOnce()
  })

  it('still probes when Electron can’t name the adapter', async () => {
    const status = service({ getAdapter: () => Promise.reject(new Error('no GPU')) }).getStatus(
      true
    )
    await started()
    expect(made[0].postMessage).toHaveBeenCalledWith({ type: 'probe', files, adapter: undefined })
    made[0].emit('message', PROBED)
    expect(await status).toEqual(AVAILABLE)
  })

  it('doesn’t wait for ever for the adapter', async () => {
    vi.useFakeTimers()
    try {
      const status = service({ getAdapter: () => new Promise(() => {}) }).getStatus(true)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(made).toHaveLength(1)
      made[0].emit('message', PROBED)
      expect(await status).toEqual(AVAILABLE)
    } finally {
      vi.useRealTimers()
    }
  })
})
