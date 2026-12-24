import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createWorkerSkipMatcher } from '../../src/main/lib/skip-matcher'

const FP = { hashes: Uint32Array.from([1, 2]), durationSec: 1, hashesPerSec: 2 }

// The thread handling, with stand-in workers; the real one is built by
// electron-vite and runs in e2e/skip-analysis-worker.spec.ts.
describe('createWorkerSkipMatcher', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-matcher-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function matcher(body: string): ReturnType<typeof createWorkerSkipMatcher> {
    const file = path.join(dir, 'worker.cjs')
    fs.writeFileSync(file, `const { parentPort, workerData } = require('worker_threads');\n${body}`)
    return createWorkerSkipMatcher(file)
  }

  it('hands the job over, relays progress, and leaves the main thread free meanwhile', async () => {
    const m = matcher(`
      parentPort.postMessage({ type: 'progress', current: 0, total: 3 })
      const end = Date.now() + 400
      while (Date.now() < end) {}
      parentPort.postMessage({ type: 'result', value: { got: workerData.episodes.length } })
    `)
    let ticks = 0
    const timer = setInterval(() => ticks++, 10)
    const seen: number[][] = []
    const result = await m.compareShow([{ episodeInt: '1', fingerprint: FP }], {
      onProgress: (...p) => seen.push(p)
    })
    clearInterval(timer)
    expect(result).toEqual({ got: 1 })
    expect(seen).toEqual([[0, 3]])
    // The worker spins for 400 ms; run on this thread it would allow no tick at all.
    expect(ticks).toBeGreaterThan(5)
  })

  it('a cancel stops a comparison that is running', async () => {
    const m = matcher(
      `parentPort.postMessage({ type: 'progress', current: 0, total: 1 }); for (;;) {}`
    )
    const controller = new AbortController()
    const run = m.compareShow([], {
      signal: controller.signal,
      onProgress: () => controller.abort()
    })
    await expect(run).rejects.toThrow('analysis cancelled')
  })

  it('rejects when the worker throws, exits early or cannot be loaded', async () => {
    await expect(matcher(`throw new Error('boom')`).compareShow([])).rejects.toThrow('boom')
    await expect(matcher(`process.exit(0)`).compareShow([])).rejects.toThrow('exited early')
    const missing = createWorkerSkipMatcher(path.join(dir, 'missing.cjs'))
    await expect(missing.compareShow([])).rejects.toThrow()
  })
})
