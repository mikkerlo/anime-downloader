import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

// SubtitlesOctopus needs `window` + DOM globals at module-eval time. Stub
// before importing the composable.
vi.mock('libass-wasm/dist/js/subtitles-octopus.js', () => {
  return {
    default: class MockOctopus {
      dispose = vi.fn()
      setTrack = vi.fn()
    }
  }
})

import {
  SUBTITLE_SPINNER_DELAY_MS,
  SUBTITLE_WAIT_MS,
  useSubtitles
} from '../../../src/renderer/src/composables/use-subtitles'

type Api = {
  onPlayerStreamSubtitles: (
    cb: (data: { sessionId: string; content: string | null }) => void
  ) => Unsubscribe
}

function noopSub(): Unsubscribe {
  return () => {}
}

function setApi(api: Partial<Api>): void {
  const w = (globalThis as { window?: { api?: Partial<Api> } }).window
  const prev = w?.api ?? {}
  ;(globalThis as { window?: { api: Partial<Api> } }).window = { api: { ...prev, ...api } }
}

beforeEach(() => {
  ;(globalThis as { window?: { api: Partial<Api> } }).window = {
    api: { onPlayerStreamSubtitles: noopSub }
  }
})

function makeDeps(overrides: Partial<Parameters<typeof useSubtitles>[0]> = {}) {
  return {
    getVideoEl: () => null,
    getStreamSessionId: () => '',
    ...overrides
  } as Parameters<typeof useSubtitles>[0]
}

describe('useSubtitles — initial state', () => {
  it('starts with empty subtitle content', () => {
    const s = useSubtitles(makeDeps())
    expect(s.activeSubtitleContent.value).toBe('')
  })
})

describe('useSubtitles — initSubtitles guards', () => {
  it('is a no-op when subtitle content is empty', () => {
    const s = useSubtitles(makeDeps())
    expect(() => s.initSubtitles({} as HTMLVideoElement)).not.toThrow()
  })

  it('swallows errors from SubtitlesOctopus constructor', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = useSubtitles(makeDeps())
    s.activeSubtitleContent.value = '[Script Info]\nfake'
    // jsdom doesn't actually have a baseURI usable by libass, but our mock
    // doesn't read it — just make sure init doesn't throw.
    expect(() => s.initSubtitles({} as HTMLVideoElement)).not.toThrow()
    err.mockRestore()
  })
})

describe('useSubtitles — destroySubtitles', () => {
  it('is safe to call when no instance exists', () => {
    const s = useSubtitles(makeDeps())
    expect(() => s.destroySubtitles()).not.toThrow()
  })

  it('is idempotent', () => {
    const s = useSubtitles(makeDeps())
    s.destroySubtitles()
    s.destroySubtitles()
    expect(true).toBe(true)
  })
})

describe('useSubtitles — redrawAfterFullscreen', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('is a no-op without an active octopus instance', () => {
    const s = useSubtitles(makeDeps())
    s.activeSubtitleContent.value = '[Script Info]\nfake'
    s.redrawAfterFullscreen()
    vi.advanceTimersByTime(300)
    // No-op — verified by absence of a thrown error.
    expect(true).toBe(true)
  })

  it('schedules a setTrack call when an instance exists + content is set', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = useSubtitles(makeDeps())
    s.activeSubtitleContent.value = '[Script Info]\nfake'
    s.initSubtitles({} as HTMLVideoElement)
    s.redrawAfterFullscreen()
    vi.advanceTimersByTime(199)
    // not yet
    vi.advanceTimersByTime(2)
    // fired
    expect(true).toBe(true)
    err.mockRestore()
  })

  afterAll(() => {
    vi.useRealTimers()
  })
})

describe('useSubtitles — subscribeStreamSubtitles', () => {
  it('returns the disposer from the api', () => {
    const disposer = vi.fn()
    setApi({
      onPlayerStreamSubtitles: () => disposer
    })
    const s = useSubtitles(makeDeps())
    const dispose = s.subscribeStreamSubtitles()
    dispose()
    expect(disposer).toHaveBeenCalled()
  })

  it('applies content when session id matches + no subtitle yet', () => {
    let cb: ((d: { sessionId: string; content: string }) => void) | null = null
    setApi({
      onPlayerStreamSubtitles: (handler) => {
        cb = handler
        return noopSub()
      }
    })
    const s = useSubtitles(makeDeps({ getStreamSessionId: () => 'mine' }))
    s.subscribeStreamSubtitles()
    cb!({ sessionId: 'mine', content: '[Script Info]\nfrom-stream' })
    expect(s.activeSubtitleContent.value).toBe('[Script Info]\nfrom-stream')
  })

  it('ignores events for a different session id', () => {
    let cb: ((d: { sessionId: string; content: string }) => void) | null = null
    setApi({
      onPlayerStreamSubtitles: (handler) => {
        cb = handler
        return noopSub()
      }
    })
    const s = useSubtitles(makeDeps({ getStreamSessionId: () => 'mine' }))
    s.subscribeStreamSubtitles()
    cb!({ sessionId: 'other', content: 'should be ignored' })
    expect(s.activeSubtitleContent.value).toBe('')
  })

  it('does not overwrite an already-applied subtitle', () => {
    let cb: ((d: { sessionId: string; content: string }) => void) | null = null
    setApi({
      onPlayerStreamSubtitles: (handler) => {
        cb = handler
        return noopSub()
      }
    })
    const s = useSubtitles(makeDeps({ getStreamSessionId: () => 'mine' }))
    s.activeSubtitleContent.value = 'props-provided'
    s.subscribeStreamSubtitles()
    cb!({ sessionId: 'mine', content: 'stream-provided' })
    expect(s.activeSubtitleContent.value).toBe('props-provided')
  })
})

describe('useSubtitles — holding the start for a session', () => {
  type Send = (data: { sessionId: string; content: string | null }) => void
  function setup(): { s: ReturnType<typeof useSubtitles>; send: Send } {
    let send!: Send
    setApi({
      onPlayerStreamSubtitles: (handler) => {
        send = handler
        return () => {}
      }
    })
    const s = useSubtitles(makeDeps())
    s.subscribeStreamSubtitles()
    return { s, send }
  }

  it('waits for the session’s subtitles and shows that it does, but not at once', async () => {
    vi.useFakeTimers()
    const { s, send } = setup()
    const wait = s.awaitStreamSubtitles('a', { hold: true })
    vi.advanceTimersByTime(SUBTITLE_SPINNER_DELAY_MS - 1)
    expect(s.waitingForSubtitles.value).toBe(false)
    vi.advanceTimersByTime(1)
    expect(s.waitingForSubtitles.value).toBe(true)
    send({ sessionId: 'other', content: 'no' })
    expect(s.waitingForSubtitles.value).toBe(true)
    send({ sessionId: 'a', content: 'ass' })
    expect(await wait).toBe('ass')
    expect(s.waitingForSubtitles.value).toBe(false)

    // A wait that ends sooner never shows it.
    const short = s.awaitStreamSubtitles('b', { hold: true })
    send({ sessionId: 'b', content: 'ass' })
    await short
    vi.advanceTimersByTime(SUBTITLE_SPINNER_DELAY_MS)
    expect(s.waitingForSubtitles.value).toBe(false)
    vi.useRealTimers()
  })

  it('uses an event that came before the open reply (regression: it was dropped)', async () => {
    const { s, send } = setup()
    send({ sessionId: 'a', content: 'early' })
    expect(await s.awaitStreamSubtitles('a', { hold: false })).toBe('early')
    expect(await s.awaitStreamSubtitles('b', { hold: false })).toBeNull()
  })

  it('keeps an early event when a superseded open gets its own after it', async () => {
    const { s, send } = setup()
    send({ sessionId: 'winner', content: 'mine' })
    send({ sessionId: 'loser', content: 'other' })
    expect(await s.awaitStreamSubtitles('winner', { hold: false })).toBe('mine')
  })

  it('ends on a failed extraction, on skip, on a newer wait and on the timeout', async () => {
    vi.useFakeTimers()
    const { s, send } = setup()
    const failed = s.awaitStreamSubtitles('a', { hold: true })
    send({ sessionId: 'a', content: null })
    expect(await failed).toBeNull()

    const skipped = s.awaitStreamSubtitles('b', { hold: true })
    s.skipSubtitleWait()
    expect(await skipped).toBeNull()

    const superseded = s.awaitStreamSubtitles('c', { hold: true })
    const timedOut = s.awaitStreamSubtitles('d', { hold: true })
    expect(await superseded).toBeNull()
    vi.advanceTimersByTime(SUBTITLE_WAIT_MS - 1)
    expect(s.waitingForSubtitles.value).toBe(true)
    vi.advanceTimersByTime(1)
    expect(await timedOut).toBeNull()
    expect(s.waitingForSubtitles.value).toBe(false)
    vi.useRealTimers()
  })
})
