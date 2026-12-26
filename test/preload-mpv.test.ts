// The page's end of the mpv port (#825): every texture is given back exactly
// once, whatever happens to its frame.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ importSharedTexture: vi.fn() }))
vi.mock('electron', () => ({ sharedTexture: { subtle: electron } }))

import { acceptMpvPort, closeMpvPort, leaveMpvPort, mpvPort } from '../src/preload/mpv'

const connect = (): {
  sent: unknown[]
  receive: (data: unknown) => void
  closed: () => boolean
} => {
  const sent: unknown[] = []
  let closed = false
  const port = {
    postMessage: (m: unknown) => sent.push(m),
    close: () => (closed = true),
    onmessage: null as ((e: { data: unknown }) => void) | null
  }
  acceptMpvPort({ ports: [port] } as never)
  return { sent, receive: (data) => port.onmessage!({ data }), closed: () => closed }
}
const frame = (ring: number, slot: number): object => ({
  type: 'frame',
  ring,
  slot,
  handle: 0x1234n,
  width: 800,
  height: 450,
  seq: 1
})

let released: (() => void)[]
let picture: { close: ReturnType<typeof vi.fn> }
beforeEach(() => {
  released = []
  picture = { close: vi.fn() }
  electron.importSharedTexture.mockReset().mockImplementation(() => ({
    getVideoFrame: () => picture,
    release: (done: () => void) => released.push(done)
  }))
})

describe('the mpv port in the preload', () => {
  it('hands a frame to the page, and the texture back once the GPU is done', () => {
    const { sent, receive } = connect()
    sent.length = 0
    const onFrame = vi.fn()
    const off = mpvPort.onMpvFrame(onFrame)
    receive(frame(1, 4))
    expect(onFrame).toHaveBeenCalledWith(picture, 800, 450)
    const { handle } = electron.importSharedTexture.mock.calls[0][0]
    expect(handle.ntHandle.readBigUInt64LE()).toBe(0x1234n)
    expect(sent).toEqual([{ type: 'ring-passed', ring: 1 }])
    released[0]()
    expect(sent.at(-1)).toEqual({ type: 'release', ring: 1, slot: 4 })
    receive(frame(1, 5))
    expect(sent.filter((m) => (m as { type: string }).type === 'ring-passed')).toHaveLength(1)
    off()
    expect(picture.close).not.toHaveBeenCalled()
    receive(frame(1, 6))
    expect(picture.close).toHaveBeenCalledTimes(1)
  })

  it('gives the texture back when it cannot be imported', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    electron.importSharedTexture.mockImplementation(() => {
      throw new Error('no context')
    })
    const { sent, receive } = connect()
    receive(frame(3, 1))
    expect(sent.at(-1)).toEqual({ type: 'release', ring: 3, slot: 1, failed: true })
  })

  it('gives an imported texture back once, when its picture then fails', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { sent, receive } = connect()
    const off = mpvPort.onMpvFrame(() => {
      throw new Error('no canvas')
    })
    receive(frame(3, 1))
    off()
    released[0]()
    const release = { type: 'release', ring: 3, slot: 1 }
    expect(sent.filter((m) => (m as { type: string }).type === 'release')).toEqual([release])
    expect(sent).toContainEqual({ type: 'frame-failed' })
  })

  it('tells a later mpv process the size and that the page is hidden', () => {
    const first = connect()
    mpvPort.mpvSetSize(640, 360)
    mpvPort.mpvSetVisible(false)
    const second = connect()
    expect(first.closed()).toBe(true)
    expect(second.sent).toEqual([
      { type: 'size', width: 640, height: 360 },
      { type: 'visible', visible: false }
    ])
    mpvPort.mpvSetVisible(true)
  })

  it('imports nothing once it has been closed: the handles may be gone', () => {
    const { sent, receive, closed } = connect()
    // The port first: the process closes its handles as soon as it is told.
    expect(closeMpvPort(closed)).toBe(true)
    receive(frame(1, 0))
    expect(electron.importSharedTexture).not.toHaveBeenCalled()
    expect(sent).not.toContainEqual({ type: 'ring-passed', ring: 1 })
    // The next process is a new port.
    connect().receive(frame(1, 0))
    expect(electron.importSharedTexture).toHaveBeenCalledOnce()
  })

  it('imports nothing more once the page goes away', () => {
    const { receive, closed } = connect()
    leaveMpvPort()
    expect(closed()).toBe(true)
    receive(frame(1, 0))
    expect(electron.importSharedTexture).not.toHaveBeenCalled()
    const bridge = readFileSync(join(import.meta.dirname, '../src/preload/index.ts'), 'utf8')
    expect(bridge).toContain("window.addEventListener('pagehide', leaveMpvPort)")
  })

  it('is let go before main hears of the close, in the bridge itself', () => {
    const bridge = readFileSync(join(import.meta.dirname, '../src/preload/index.ts'), 'utf8')
    expect(bridge).toMatch(/mpvClose: \(\) =>\s*closeMpvPort\(\(\) => ipcRenderer\.invoke\(/)
  })

  it('delivers reports until unsubscribed', () => {
    const { receive } = connect()
    const seen = vi.fn()
    const off = mpvPort.onMpvReport(seen)
    receive({ type: 'report', report: { type: 'ended', open: 1, missing: 0 } })
    off()
    receive({ type: 'report', report: { type: 'ended', open: 1, missing: 0 } })
    expect(seen).toHaveBeenCalledExactlyOnceWith({ type: 'ended', open: 1, missing: 0 })
  })
})
