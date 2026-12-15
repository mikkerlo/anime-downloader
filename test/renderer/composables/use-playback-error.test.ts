// @vitest-environment happy-dom
//
// The playback-error overlay (#788), over fakes and a real `useDriveDisconnect`:
// a `<video>` error on a local file (MSE `.mkv` included) ends in an overlay
// with the position saved first, the MSE source torn down after, and a stale
// continuation (a source swap during the up-to-12 s wait) doing nothing at all.
import { describe, it, expect, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { useDriveDisconnect } from '../../../src/renderer/src/composables/use-drive-disconnect'
import {
  usePlaybackError,
  PLAYBACK_DECODE_TEXT,
  PLAYBACK_GONE_TEXT,
  PLAYBACK_RETRY_FAILED_TEXT
} from '../../../src/renderer/src/composables/use-playback-error'

const MKV = '/media/usb/Fixture library/Frieren/01.mkv'
const DECODE = { code: 3 } // MEDIA_ERR_DECODE
const ABORTED = { code: 1 }

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

function rig(opts: { libraryId?: string; exists?: boolean } = {}) {
  const calls: string[] = []
  const saved: number[] = []
  const state = {
    filePath: MKV,
    libraryId: opts.libraryId ?? '',
    partial: false,
    swapping: false,
    overlayUp: false,
    unmounted: false,
    token: 'ep1',
    available: true as boolean | null
  }
  // The element's clock: the MSE reset revokes the source and it reads 0.
  const video = { currentTime: 734 }
  const wait = deferred<boolean>()
  const check = deferred<PlayerFileCheck>()
  const savePosition = vi.fn(() => {
    calls.push('save')
    saved.push(video.currentTime)
  })
  const pause = vi.fn(() => void calls.push('pause'))
  const teardownMse = vi.fn(() => {
    calls.push('teardown')
    video.currentTime = 0
    state.token = 'ep1-reset'
  })
  const reopen = vi.fn(async () => true)
  const checkFile = vi.fn((p: string) => {
    void p
    return opts.exists === undefined ? check.promise : Promise.resolve({ exists: opts.exists })
  })
  const waitForUnavailable = vi.fn(() => wait.promise)
  const driveDisconnect = useDriveDisconnect({
    getLibraryId: () => state.libraryId,
    isAvailable: () => state.available,
    waitForUnavailable,
    savePosition,
    pause,
    reopen
  })
  const pe = usePlaybackError({
    getFilePath: () => state.filePath,
    isPartial: () => state.partial,
    isSourceSwapInFlight: () => state.swapping,
    isOverlayUp: () => state.overlayUp,
    isUnmounted: () => state.unmounted,
    getSourceToken: () => state.token,
    driveDisconnect,
    checkFile,
    savePosition,
    pause,
    teardownMse,
    reopen
  })
  return {
    pe,
    driveDisconnect,
    state,
    video,
    wait,
    check,
    calls,
    saved,
    savePosition,
    pause,
    teardownMse,
    reopen,
    checkFile,
    waitForUnavailable
  }
}

describe('usePlaybackError: a file not on an attached drive', () => {
  it('(a) gone: checkFile says it does not exist, so the gone overlay', async () => {
    const r = rig({ exists: false })
    await r.pe.onElementError(DECODE)
    expect(r.checkFile).toHaveBeenCalledWith(MKV)
    expect(r.waitForUnavailable).not.toHaveBeenCalled()
    expect(r.pe.kind.value).toBe('gone')
    expect(r.driveDisconnect.disconnected.value).toBe(false)
    expect(r.calls).toEqual(['save', 'pause', 'teardown'])
  })

  it('(b) still there: the decode overlay', async () => {
    const r = rig({ exists: true })
    await r.pe.onElementError(DECODE)
    expect(r.pe.kind.value).toBe('decode')
    expect(r.calls).toEqual(['save', 'pause', 'teardown'])
  })

  it('a checkFile that throws is treated as still there (decode), not as nothing', async () => {
    const r = rig()
    r.checkFile.mockRejectedValueOnce(new Error('ipc'))
    await r.pe.onElementError(DECODE)
    expect(r.pe.kind.value).toBe('decode')
  })

  it('(g) the position is saved once, from the live clock, before the teardown zeroes it', async () => {
    const r = rig({ exists: false })
    await r.pe.onElementError(DECODE)
    expect(r.savePosition).toHaveBeenCalledTimes(1)
    expect(r.saved).toEqual([734])
    expect(r.calls.indexOf('save')).toBeLessThan(r.calls.indexOf('teardown'))
    expect(r.video.currentTime).toBe(0)
  })

  it('the overlay texts', () => {
    expect(PLAYBACK_GONE_TEXT).toBe(
      'Playback stopped: the file is no longer available (drive disconnected?)'
    )
    // Hedged: a file on an external drive can still stat from cache after an unplug.
    expect(PLAYBACK_DECODE_TEXT).toBe("Playback stopped: this file couldn't be read or decoded.")
  })
})

describe('usePlaybackError: a file on an attached library (#582 first)', () => {
  it('(c) the library goes away within the wait: the #582 overlay, then the MSE teardown', async () => {
    const r = rig({ libraryId: 'lib-1' })
    const run = r.pe.onElementError(DECODE)
    await flushPromises()
    expect(r.savePosition).not.toHaveBeenCalled()
    r.wait.resolve(true)
    await run
    expect(r.driveDisconnect.disconnected.value).toBe(true)
    expect(r.pe.kind.value).toBeNull()
    expect(r.checkFile).not.toHaveBeenCalled()
    expect(r.calls).toEqual(['save', 'pause', 'teardown'])
    expect(r.saved).toEqual([734])
  })

  it("(c) main's drive-disconnected stream error during the wait: one overlay, the saved position unchanged", async () => {
    const r = rig({ libraryId: 'lib-1' })
    const run = r.pe.onElementError(DECODE)
    await flushPromises()
    // `use-mse-player`'s handleStreamError: save, reset (the clock goes), overlay.
    r.savePosition()
    r.video.currentTime = 0
    r.state.token = 'ep1-reset'
    r.driveDisconnect.onMseDisconnected()
    r.wait.resolve(true)
    await run
    expect(r.driveDisconnect.disconnected.value).toBe(true)
    expect(r.pe.kind.value).toBeNull()
    expect(r.pause).toHaveBeenCalledTimes(1)
    expect(r.savePosition).toHaveBeenCalledTimes(1)
    expect(r.saved).toEqual([734])
    expect(r.teardownMse).not.toHaveBeenCalled()
    expect(r.checkFile).not.toHaveBeenCalled()
  })

  it('(d) the library stays available (generic): checkFile, then an overlay', async () => {
    const r = rig({ libraryId: 'lib-1', exists: true })
    const run = r.pe.onElementError(DECODE)
    r.wait.resolve(false)
    await run
    expect(r.checkFile).toHaveBeenCalledWith(MKV)
    expect(r.driveDisconnect.disconnected.value).toBe(false)
    expect(r.pe.kind.value).toBe('decode')
    expect(r.calls).toEqual(['save', 'pause', 'teardown'])
  })
})

describe('usePlaybackError: nothing happens (e)', () => {
  it.each([
    ['MEDIA_ERR_ABORTED', (r: ReturnType<typeof rig>) => void r, ABORTED],
    ['no MediaError', (r: ReturnType<typeof rig>) => void r, null],
    ['a CDN stream', (r: ReturnType<typeof rig>) => void (r.state.filePath = ''), DECODE],
    ['a growing .part', (r: ReturnType<typeof rig>) => void (r.state.partial = true), DECODE],
    [
      'a source swap in flight',
      (r: ReturnType<typeof rig>) => void (r.state.swapping = true),
      DECODE
    ],
    [
      'the MKV error already up',
      (r: ReturnType<typeof rig>) => void (r.state.overlayUp = true),
      DECODE
    ],
    [
      'the #582 overlay already up',
      (r: ReturnType<typeof rig>) => r.driveDisconnect.onMseDisconnected(),
      DECODE
    ],
    ['an unmounted player', (r: ReturnType<typeof rig>) => void (r.state.unmounted = true), DECODE]
  ])('%s', async (_name, setup, err) => {
    const r = rig({ libraryId: 'lib-1', exists: false })
    setup(r)
    r.pause.mockClear()
    r.wait.resolve(true)
    await r.pe.onElementError(err)
    await flushPromises()
    expect(r.savePosition).not.toHaveBeenCalled()
    expect(r.teardownMse).not.toHaveBeenCalled()
    expect(r.checkFile).not.toHaveBeenCalled()
    expect(r.pe.kind.value).toBeNull()
  })

  it('an overlay of its own already up: a second error is ignored', async () => {
    const r = rig({ exists: false })
    await r.pe.onElementError(DECODE)
    await r.pe.onElementError(DECODE)
    expect(r.savePosition).toHaveBeenCalledTimes(1)
    expect(r.checkFile).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a navigation starts', (r: ReturnType<typeof rig>) => void (r.state.swapping = true)],
    ['a navigation starts and lands', (r: ReturnType<typeof rig>) => void (r.state.token = 'ep2')],
    ['the player closes', (r: ReturnType<typeof rig>) => void (r.state.unmounted = true)]
  ])('%s during the #582 wait: no save, no teardown, no overlay', async (_name, during) => {
    const r = rig({ libraryId: 'lib-1' })
    const run = r.pe.onElementError(DECODE)
    await flushPromises()
    during(r)
    r.wait.resolve(true)
    await run
    expect(r.savePosition).not.toHaveBeenCalled()
    expect(r.pause).not.toHaveBeenCalled()
    expect(r.teardownMse).not.toHaveBeenCalled()
    expect(r.driveDisconnect.disconnected.value).toBe(false)
    expect(r.pe.kind.value).toBeNull()
  })

  it('a navigation during the generic wait: checkFile is never asked', async () => {
    const r = rig({ libraryId: 'lib-1', exists: false })
    const run = r.pe.onElementError(DECODE)
    await flushPromises()
    r.state.token = 'ep2'
    r.wait.resolve(false)
    await run
    expect(r.checkFile).not.toHaveBeenCalled()
    expect(r.savePosition).not.toHaveBeenCalled()
    expect(r.pe.kind.value).toBeNull()
  })

  it.each([
    ['a navigation starts', (r: ReturnType<typeof rig>) => void (r.state.swapping = true)],
    ['the MKV error goes up', (r: ReturnType<typeof rig>) => void (r.state.overlayUp = true)],
    ['the player closes', (r: ReturnType<typeof rig>) => void (r.state.unmounted = true)]
  ])('%s while checkFile is out: nothing', async (_name, during) => {
    const r = rig()
    const run = r.pe.onElementError(DECODE)
    await flushPromises()
    expect(r.checkFile).toHaveBeenCalledTimes(1)
    during(r)
    r.check.resolve({ exists: false })
    await run
    expect(r.savePosition).not.toHaveBeenCalled()
    expect(r.teardownMse).not.toHaveBeenCalled()
    expect(r.pe.kind.value).toBeNull()
  })
})

describe("usePlaybackError: a successor's error during a predecessor's wait (#788 review)", () => {
  it('ep1 errors, the user moves to ep2, ep2 errors, the library stays available: ep2 gets its overlay', async () => {
    const r = rig({ libraryId: 'lib-1', exists: true })
    const ep1 = r.pe.onElementError(DECODE)
    await flushPromises()
    r.state.token = 'ep2'
    const ep2 = r.pe.onElementError(DECODE)
    await flushPromises()
    r.wait.resolve(false)
    await Promise.all([ep1, ep2])
    expect(r.pe.kind.value).toBe('decode')
    expect(r.checkFile).toHaveBeenCalledTimes(1)
    expect(r.calls).toEqual(['save', 'pause', 'teardown'])
  })

  it('the same, with the library gone: one #582 overlay, ep2 torn down once', async () => {
    const r = rig({ libraryId: 'lib-1' })
    const ep1 = r.pe.onElementError(DECODE)
    await flushPromises()
    r.state.token = 'ep2'
    const ep2 = r.pe.onElementError(DECODE)
    await flushPromises()
    r.wait.resolve(true)
    await Promise.all([ep1, ep2])
    expect(r.driveDisconnect.disconnected.value).toBe(true)
    expect(r.pe.kind.value).toBeNull()
    expect(r.calls).toEqual(['save', 'pause', 'teardown'])
  })

  it("ep1's check ending first doesn't clear ep2's: a second ep2 error is still the same check", async () => {
    const r = rig({ libraryId: 'lib-1' })
    const ep1 = r.pe.onElementError(DECODE)
    await flushPromises()
    r.state.token = 'ep2'
    const ep2 = r.pe.onElementError(DECODE)
    await flushPromises()
    // ep1 sees itself stale and finishes; ep2 goes on to checkFile, still out.
    r.wait.resolve(false)
    await ep1
    await flushPromises()
    expect(r.checkFile).toHaveBeenCalledTimes(1)
    await r.pe.onElementError(DECODE)
    await flushPromises()
    expect(r.waitForUnavailable).toHaveBeenCalledTimes(1)
    expect(r.checkFile).toHaveBeenCalledTimes(1)
    r.check.resolve({ exists: true })
    await ep2
    expect(r.pe.kind.value).toBe('decode')
    expect(r.savePosition).toHaveBeenCalledTimes(1)
  })

  it('a successor on a file not on an attached drive: its own check while ep1 still waits', async () => {
    const r = rig({ libraryId: 'lib-1', exists: false })
    const ep1 = r.pe.onElementError(DECODE)
    await flushPromises()
    r.state.token = 'ep2'
    r.state.libraryId = ''
    await r.pe.onElementError(DECODE)
    expect(r.pe.kind.value).toBe('gone')
    r.wait.resolve(true)
    await ep1
    expect(r.driveDisconnect.disconnected.value).toBe(false)
    expect(r.savePosition).toHaveBeenCalledTimes(1)
  })

  it('a second error on the same source during the wait is the same check', async () => {
    const r = rig({ libraryId: 'lib-1', exists: true })
    const first = r.pe.onElementError(DECODE)
    await flushPromises()
    const second = r.pe.onElementError(DECODE)
    await flushPromises()
    expect(r.waitForUnavailable).toHaveBeenCalledTimes(1)
    r.wait.resolve(false)
    await Promise.all([first, second])
    expect(r.checkFile).toHaveBeenCalledTimes(1)
    expect(r.savePosition).toHaveBeenCalledTimes(1)
  })
})

describe('usePlaybackError: Retry (f)', () => {
  it('a reopen that plays clears the overlay', async () => {
    const r = rig({ exists: false })
    await r.pe.onElementError(DECODE)
    await r.pe.retry()
    expect(r.reopen).toHaveBeenCalledTimes(1)
    expect(r.pe.kind.value).toBeNull()
    expect(r.pe.retryError.value).toBe('')
  })

  it('a reopen that fails keeps the overlay with its message, and nothing retries by itself', async () => {
    vi.useFakeTimers()
    try {
      const r = rig({ exists: false })
      r.reopen.mockResolvedValue(false)
      await r.pe.onElementError(DECODE)
      await r.pe.retry()
      expect(r.pe.kind.value).toBe('gone')
      expect(r.pe.retryError.value).toBe(PLAYBACK_RETRY_FAILED_TEXT)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(r.reopen).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a reopen that throws keeps the overlay too', async () => {
    const r = rig({ exists: true })
    r.reopen.mockRejectedValue(new Error('x'))
    await r.pe.onElementError(DECODE)
    await r.pe.retry()
    expect(r.pe.kind.value).toBe('decode')
    expect(r.pe.retryError.value).toBe(PLAYBACK_RETRY_FAILED_TEXT)
    expect(r.pe.retrying.value).toBe(false)
  })

  it('Retry without an overlay does nothing', async () => {
    const r = rig()
    await r.pe.retry()
    expect(r.reopen).not.toHaveBeenCalled()
  })
})
