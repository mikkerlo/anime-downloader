// The mpv process's side of a player (#825): the port, the frames, and the end.
import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MpvConfig, MpvEvent, MpvFrame } from '../../native/mpv/index'
import { createPlayerHost, type HostPort } from '../../src/main/mpv-host/player-host'
import type { MpvHostReply, MpvStartRequest } from '../../src/main/mpv-host/protocol'
import type { MpvPortMessage } from '../../src/shared/mpv-protocol'
import { FakeMpv } from '../helpers/fake-mpv'

class Player extends FakeMpv {
  static last: Player
  static refuse = ''
  calls: unknown[][] = []
  constructor(
    readonly config: MpvConfig,
    readonly onFrame: (frame: MpvFrame) => void,
    readonly onEvent: (event: MpvEvent) => void
  ) {
    if (Player.refuse) throw new Error(Player.refuse)
    super({ files: { 'a.mkv': 100 }, onEvent })
    Player.last = this
  }
  attachPage = (pid: number): void => void this.calls.push(['attach', pid])
  release = (...a: number[]): void => void this.calls.push(['release', ...a])
  ringPassed = (ring: number): void => void this.calls.push(['ringPassed', ring])
  resize = (...a: number[]): void => void this.calls.push(['resize', ...a])
  setVisible = (v: boolean): void => void this.calls.push(['visible', v])
  rebuild = (): void => {
    if (Player.refuse) throw new Error(Player.refuse)
    this.calls.push(['rebuild'])
  }
}

class Port extends EventEmitter {
  sent: MpvPortMessage[] = []
  postMessage = (m: MpvPortMessage): void => void this.sent.push(m)
  start = vi.fn()
  close = vi.fn()
}

const START: MpvStartRequest = {
  type: 'start',
  files: { addon: 'a.node', library: 'l.dll', notices: 'n.txt' },
  options: [['config', 'no']],
  shaders: { off: [], 'hq/mode-a/screen': ['a1'], 'fast/mode-a/screen': ['f1'] },
  shaderStarts: {},
  width: 800,
  height: 450,
  pagePid: 77
}

let posted: MpvHostReply[]
let port: Port
let host: ReturnType<typeof createPlayerHost>

beforeEach(() => {
  vi.useFakeTimers()
  Player.refuse = ''
  posted = []
  port = new Port()
  host = createPlayerHost({
    load: () => ({ MpvPlayer: Player }) as never,
    post: (reply) => posted.push(reply)
  })
})
afterEach(() => void vi.useRealTimers())

const start = (): void => host.handle(START, port as unknown as HostPort)

describe('createPlayerHost', () => {
  it('starts mpv for the page and passes frames, reports and intents over the port', async () => {
    start()
    expect(posted).toEqual([{ type: 'started' }])
    expect(Player.last.config).toMatchObject({ library: 'l.dll', options: [['config', 'no']] })
    expect(Player.last.calls).toEqual([['attach', 77]])
    Player.last.onFrame({ ring: 1, slot: 2, handle: 9n, width: 8, height: 4, seq: 1 })
    expect(port.sent).toEqual([
      { type: 'frame', ring: 1, slot: 2, handle: 9n, width: 8, height: 4, seq: 1 }
    ])
    port.emit('message', { data: { type: 'release', ring: 1, slot: 2 } })
    port.emit('message', { data: { type: 'ring-passed', ring: 2 } })
    port.emit('message', { data: { type: 'size', width: 5, height: 6 } })
    port.emit('message', { data: { type: 'visible', visible: false } })
    expect(Player.last.calls.slice(1)).toEqual([
      ['release', 1, 2],
      ['ringPassed', 2],
      ['resize', 5, 6],
      ['visible', false]
    ])
    host.handle({ type: 'open', open: 3, path: 'a.mkv', subtitles: '' })
    await vi.advanceTimersByTimeAsync(300)
    expect(port.sent.filter((m) => m.type === 'report').map((m) => m.report)).toContainEqual({
      type: 'loaded',
      open: 3,
      duration: 100
    })
    port.emit('message', { data: { type: 'play', open: 3 } })
    await vi.advanceTimersByTimeAsync(100)
    expect(Player.last.paused).toBe(false)
  })

  it('tells main what a level of Anime4K did, by the size the page has now (#853)', async () => {
    start()
    host.handle({ type: 'open', open: 1, path: 'a.mkv', subtitles: '' })
    await vi.advanceTimersByTimeAsync(300)
    port.emit('message', { data: { type: 'size', width: 3840, height: 2160 } })
    const choice = { preset: 'mode-a', quality: 'auto', upscaleTo: 'screen', retry: false }
    port.emit('message', { data: { type: 'shaders', open: 1, ...choice } })
    port.emit('message', { data: { type: 'play', open: 1 } })
    Player.last.drawnFps = 12
    await vi.advanceTimersByTimeAsync(15_000)
    const results = posted.filter((r) => r.type === 'shader-result')
    // 1080p at 4K, and not at the 800x450 of the start.
    const key = 'mode-a|1920x1080|1|to30|screen'
    expect(results).toEqual([{ type: 'shader-result', key, level: 'hq', next: 'fast' }])
  })

  it('takes an error about a shader to the session, and no other error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    start()
    host.handle({ type: 'open', open: 1, path: 'a.mkv', subtitles: '' })
    await vi.advanceTimersByTimeAsync(300)
    const choice = { preset: 'mode-a', quality: 'auto', upscaleTo: 'screen', retry: false }
    port.emit('message', { data: { type: 'shaders', open: 1, ...choice } })
    const error = (text: string, level = 'error'): void =>
      Player.last.onEvent({ type: 'log', level, name: 'libmpv_render', text })
    const off = (): unknown[] =>
      port.sent.filter((m) => m.type === 'report' && m.report.type === 'shaders-off')
    error("Can't StretchRect from NV12 to XRGB surfaces")
    error('shaderc: a warning about a shader that works', 'warn')
    expect(off()).toEqual([])
    error("shaderc compile status 'error' (2 errors, 0 warnings)")
    expect(off()).toHaveLength(1)
    vi.restoreAllMocks()
  })

  it('says that it is alive while it is open', async () => {
    start()
    await vi.advanceTimersByTimeAsync(3000)
    const alive = (): number => posted.filter((r) => r.type === 'alive').length
    expect(alive()).toBe(3)
    host.handle({ type: 'close' })
    await vi.advanceTimersByTimeAsync(3000)
    expect(alive()).toBe(3)
  })

  it.each([{ type: 'release', ring: 1, slot: 0, failed: true }, { type: 'frame-failed' }])(
    'counts a frame that the page could not use ($type)',
    async (message) => {
      start()
      host.handle({ type: 'open', open: 1, path: 'a.mkv', subtitles: '' })
      await vi.advanceTimersByTimeAsync(300)
      port.emit('message', { data: { type: 'play', open: 1 } })
      for (let i = 0; i < 24 * 9; i++) {
        await vi.advanceTimersByTimeAsync(1000 / 24)
        port.emit('message', { data: message })
      }
      expect(port.sent).toContainEqual({
        type: 'report',
        report: { type: 'error', open: 1, message: expect.stringContaining('picture') }
      })
    }
  )

  it('takes a file that lost its picture in a rebuild for an error', async () => {
    start()
    host.handle({ type: 'open', open: 1, path: 'a.mkv', subtitles: '' })
    await vi.advanceTimersByTimeAsync(300)
    const errors = (): unknown[] =>
      port.sent.filter((m) => m.type === 'report' && m.report.type === 'error')
    const get = Player.last.getProperty.bind(Player.last)
    const values: Record<string, unknown> = { vid: 1, 'track-list': [{ type: 'video' }] }
    Player.last.getProperty = (name) => (name in values ? JSON.stringify(values[name]) : get(name))
    host.handle({ type: 'rebuild', shaderStarts: {} })
    expect(errors()).toEqual([])
    values.vid = false
    host.handle({ type: 'rebuild', shaderStarts: {} })
    expect(errors()).toHaveLength(1)
    // A file of sound alone, with a cover, never had one.
    values['track-list'] = [{ type: 'video', albumart: true }, { type: 'audio' }]
    host.handle({ type: 'rebuild', shaderStarts: {} })
    expect(errors()).toHaveLength(1)
  })

  it('reports a start that fails', () => {
    Player.refuse = 'no such library'
    start()
    expect(posted).toEqual([{ type: 'failed', reason: 'no such library' }])
  })

  it('tells main about a lost device, and again when the new one fails', () => {
    start()
    Player.last.onEvent({ type: 'render-failed', error: 'removed' })
    host.handle({ type: 'rebuild', shaderStarts: {} })
    Player.refuse = 'still gone'
    host.handle({ type: 'rebuild', shaderStarts: {} })
    expect(posted.slice(1)).toEqual([
      { type: 'render-failed', reason: 'removed' },
      { type: 'render-failed', reason: 'still gone' }
    ])
  })

  it('closes mpv before it answers, and ignores what the page still sends', () => {
    start()
    host.handle({ type: 'close' })
    expect(Player.last.closed).toBe(true)
    expect(port.close).toHaveBeenCalled()
    expect(posted.at(-1)).toEqual({ type: 'closed' })
    const calls = Player.last.calls.length
    port.emit('message', { data: { type: 'release', ring: 1, slot: 1 } })
    port.emit('message', { data: { type: 'pause', open: 1 } })
    expect(Player.last.calls).toHaveLength(calls)
  })
})
