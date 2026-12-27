// Main's side of a player (#825): what may be opened, one mpv process at a time,
// and a close that resolves only when the file is free.
import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  createMpvPlayerService,
  type MpvPage,
  type MpvPlayerDeps
} from '../../../src/main/services/mpv-player'
import { mpvOptions } from '../../../src/main/services/mpv-player/options'
import { shaderFiles } from '../../../src/main/services/mpv-player/shaders'
import type { ShaderLevel } from '../../../src/shared/anime4k'
import type { MpvProcess } from '../../../src/main/mpv-host'
import type { MpvHostReply, MpvHostRequest } from '../../../src/main/mpv-host/protocol'

/** Answers as the real process does, unless `answer` says otherwise. */
class FakeProcess extends EventEmitter {
  readonly got: MpvHostRequest[] = []
  readonly ports: unknown[] = []
  killed = false
  constructor(private readonly answer: (r: MpvHostRequest) => MpvHostReply | null) {
    super()
  }
  postMessage(request: MpvHostRequest, ports: unknown[] = []): void {
    this.got.push(request)
    this.ports.push(...ports)
    const reply = this.answer(request)
    if (reply) setTimeout(() => this.emit('message', reply), 5)
  }
  kill(): boolean {
    if (!this.killed) setTimeout(() => this.emit('exit', 0), 5)
    return (this.killed = true)
  }
  opened(): string[] {
    return this.got.flatMap((r) =>
      r.type === 'open' ? [`${r.open} ${path.basename(r.path)}`] : []
    )
  }
}

class FakePage extends EventEmitter {
  gone = false
  send = vi.fn()
  postMessage = vi.fn()
  constructor(readonly id: number) {
    super()
  }
  getOSProcessId = (): number => 4000 + this.id
  isDestroyed = (): boolean => this.gone
}

const normal = (r: MpvHostRequest): MpvHostReply | null =>
  r.type === 'start' ? { type: 'started' } : r.type === 'close' ? { type: 'closed' } : null

let dir: string
let made: FakeProcess[]
let answer: typeof normal
let page: FakePage
let pressKey: (key: MpvMediaKey) => void
const keepAwake = vi.fn()
const learned = vi.fn()
const startsFor = vi.fn((): Record<string, ShaderLevel> => ({ key: 'fast' }))
const releaseKeys = vi.fn()

const service = (over: Partial<MpvPlayerDeps> = {}): ReturnType<typeof createMpvPlayerService> =>
  createMpvPlayerService({
    files: { addon: path.join(dir, 'a.node'), library: path.join(dir, 'l.dll'), notices: 'n.txt' },
    fork: () => {
      const child = new FakeProcess((r) => answer(r))
      made.push(child)
      return child as unknown as MpvProcess
    },
    getAdapter: async () => ({ vendorId: 1, deviceId: 2 }),
    createChannel: () => ({ port1: 'port1', port2: 'port2' }) as never,
    shaderCacheDir: '/data/cache',
    shaderLevels: { startsFor, result: learned, forget: () => {} },
    keepAwake,
    grabMediaKeys: (onKey) => {
      pressKey = onKey
      return releaseKeys
    },
    mediaKeyChannel: 'key',
    lostChannel: 'lost',
    portChannel: 'port',
    spawnPathFor: (abs) => abs,
    closeTimeoutMs: 40,
    rebuildDelayMs: 1,
    ...over
  })
const request = (open: number, name = 'a.mkv'): MpvOpenRequest => ({
  open,
  path: path.join(dir, name),
  subtitles: '',
  width: 800,
  height: 450
})
const as = (p: FakePage): MpvPage => p as unknown as MpvPage

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpv-player-'))
  for (const f of ['a.node', 'l.dll', 'a.mkv', 'b.mp4', 'list.m3u'])
    fs.writeFileSync(path.join(dir, f), 'x')
  fs.mkdirSync(path.join(dir, 'folder.mkv'))
  made = []
  answer = normal
  page = new FakePage(1)
  keepAwake.mockClear()
  learned.mockClear()
  startsFor.mockClear()
  releaseKeys.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('a process that hangs', () => {
  it('is ended, and the page told, once it has been silent for ten beats', async () => {
    const mpv = service({ heartbeatMs: 10 })
    await mpv.open(as(page), request(1))
    const beat = setInterval(() => made[0].emit('message', { type: 'alive' }), 5)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(page.send).not.toHaveBeenCalled()
    clearInterval(beat)
    await vi.waitFor(() =>
      expect(page.send).toHaveBeenCalledExactlyOnceWith('lost', 'mpv no longer answers')
    )
    expect(made[0].killed).toBe(true)
    expect(releaseKeys).toHaveBeenCalledOnce()
    // Another try is a new process.
    await mpv.open(as(page), request(2))
    expect(made).toHaveLength(2)
    await mpv.close(1)
  })

  it('isn’t looked for after a close', async () => {
    const mpv = service({ heartbeatMs: 5 })
    await mpv.open(as(page), request(1))
    await mpv.close(1)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(page.send).not.toHaveBeenCalled()
  })
})

describe('what may be opened', () => {
  it.each([
    ['a URL', { path: 'https://example.test/a.mkv' }],
    ['a file URL', { path: 'file:///a.mkv' }],
    ['a relative path', { path: 'a.mkv' }],
    ['another kind of file', { path: 'list.m3u' }],
    ['a folder', { path: 'folder.mkv' }],
    ['a missing file', { path: 'no.mkv' }],
    ['no path', { path: undefined }],
    ['an open without a number', { open: 'x' }],
    ['subtitles that are no text', { subtitles: 5 }],
    ['a size of 0', { width: 0 }],
    ['a huge size', { height: 1e6 }]
  ])('refuses %s, and starts nothing', async (_what, wrong: Record<string, unknown>) => {
    const inDir = ['list.m3u', 'folder.mkv', 'no.mkv'].includes(String(wrong.path))
    const bad = {
      ...request(1),
      ...wrong,
      ...(inDir && { path: path.join(dir, String(wrong.path)) })
    }
    expect(await service().open(as(page), bad)).toEqual({ ok: false, reason: expect.any(String) })
    expect(await service().open(as(page), null)).toMatchObject({ ok: false })
    expect(made).toHaveLength(0)
  })

  it('says why when the app has no libmpv, or lost its files', async () => {
    expect(await service({ files: null }).open(as(page), request(1))).toEqual({
      ok: false,
      reason: 'this app has no libmpv',
      noStart: true
    })
    fs.rmSync(path.join(dir, 'l.dll'))
    expect(await service().open(as(page), request(1))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('l.dll is missing'),
      noStart: true
    })
  })
})

describe('a player', () => {
  it('starts one process, hands over both ends of the port, and keeps it for the next file', async () => {
    const mpv = service({ spawnPathFor: (abs) => `\\\\?\\${abs}` })
    expect(await mpv.open(as(page), request(1))).toEqual({ ok: true })
    expect(await mpv.open(as(page), request(2, 'b.mp4'))).toEqual({ ok: true })
    expect(made).toHaveLength(1)
    expect(made[0].got[0]).toMatchObject({
      type: 'start',
      pagePid: 4001,
      width: 800,
      adapter: { vendorId: 1, deviceId: 2 }
    })
    expect(made[0].ports).toEqual(['port1'])
    expect(page.postMessage).toHaveBeenCalledExactlyOnceWith('port', null, ['port2'])
    expect(made[0].got[1]).toEqual({
      type: 'open',
      open: 1,
      path: `\\\\?\\${path.join(dir, 'a.mkv')}`,
      subtitles: ''
    })
    expect(made[0].opened()).toEqual(['1 a.mkv', '2 b.mp4'])
  })

  it('opens only the newest file when several are asked for during the start', async () => {
    const mpv = service()
    await Promise.all([1, 2, 3].map((n) => mpv.open(as(page), request(n))))
    expect(made).toHaveLength(1)
    expect(made[0].opened()).toEqual(['3 a.mkv'])
  })

  it('opens nothing after a close that came during the start', async () => {
    answer = (r) => (r.type === 'start' ? null : normal(r))
    const mpv = service()
    const opening = mpv.open(as(page), request(1))
    await vi.waitFor(() => expect(made).toHaveLength(1))
    const closing = mpv.close(1)
    made[0].emit('message', { type: 'started' })
    await Promise.all([opening, closing])
    expect(made[0].opened()).toEqual([])
    expect(made[0].killed).toBe(true)
  })

  it('starts nothing for a player that is closed in the same moment', async () => {
    const mpv = service()
    const opening = mpv.open(as(page), request(1))
    await mpv.close(1)
    expect(await opening).toEqual({ ok: true })
    expect(made).toHaveLength(0)
  })

  it('says why when mpv does not start, and tries again the next time', async () => {
    answer = (r) => (r.type === 'start' ? { type: 'failed', reason: 'no device' } : normal(r))
    const mpv = service()
    expect(await mpv.open(as(page), request(1))).toEqual({
      ok: false,
      reason: 'no device',
      noStart: true
    })
    expect(made[0].killed).toBe(true)
    answer = normal
    expect(await mpv.open(as(page), request(2))).toEqual({ ok: true })
    expect(page.send).not.toHaveBeenCalled()
  })

  it('is told once when the process ends by itself, and can open again', async () => {
    const mpv = service()
    await mpv.open(as(page), request(1))
    made[0].emit('exit', 5)
    expect(page.send).toHaveBeenCalledExactlyOnceWith(
      'lost',
      'the mpv process stopped (exit code 5)'
    )
    await mpv.open(as(page), request(2))
    expect(made).toHaveLength(2)
  })
})

describe('close', () => {
  it('resolves after mpv has let go of the file, and reports no loss', async () => {
    const mpv = service()
    await mpv.open(as(page), request(1))
    let free = false
    made[0].on('message', (m: MpvHostReply) => (free ||= m.type === 'closed'))
    await mpv.close(1)
    expect(free).toBe(true)
    await new Promise((r) => setTimeout(r, 20))
    expect(page.send).not.toHaveBeenCalled()
  })

  it('ends a process that does not answer, and waits for its exit', async () => {
    answer = (r) => (r.type === 'close' ? null : normal(r))
    const mpv = service()
    await mpv.open(as(page), request(1))
    let exited = false
    made[0].on('exit', () => (exited = true))
    await mpv.close(1)
    expect(exited).toBe(true)
  })

  it('`settled` waits for a close under way', async () => {
    const mpv = service()
    await mpv.open(as(page), request(1))
    void mpv.close(1)
    await mpv.settled()
    expect(made[0].killed).toBe(true)
  })

  it('of another page changes nothing', async () => {
    const mpv = service()
    await mpv.open(as(page), request(1))
    await mpv.close(2)
    expect(made[0].killed).toBe(false)
  })

  it.each(['destroyed', 'render-process-gone', 'did-navigate'])(
    'follows when the page is gone: %s',
    async (event) => {
      const mpv = service()
      await mpv.open(as(page), request(1))
      page.emit(event)
      await mpv.settled()
      expect(made[0].killed).toBe(true)
      // The reloaded page counts from 1 again.
      await mpv.open(as(page), request(1))
      expect(made).toHaveLength(2)
      expect(made[1].opened()).toEqual(['1 a.mkv'])
    }
  )

  it('another page takes over, and the first one’s mpv is closed', async () => {
    const mpv = service()
    await mpv.open(as(page), request(1))
    await mpv.open(as(new FakePage(2)), request(1))
    expect(made.map((p) => p.killed)).toEqual([true, false])
  })
})

describe('only while there is a player', () => {
  it('keeps the display on while it plays, and takes the media keys', async () => {
    const mpv = service()
    expect(await mpv.open(as(page), request(1))).toEqual({ ok: true })
    pressKey('next')
    expect(page.send).toHaveBeenCalledExactlyOnceWith('key', 'next')
    made[0].emit('message', { type: 'playing', playing: true })
    made[0].emit('message', { type: 'playing', playing: false })
    expect(keepAwake.mock.calls).toEqual([[true], [false]])
    expect(releaseKeys).not.toHaveBeenCalled()
  })

  it.each([
    ['a close', (mpv: ReturnType<typeof service>) => mpv.close(1)],
    ['a crash of mpv', async () => void made[0].emit('exit', 5)],
    [
      'a reload',
      async (mpv: ReturnType<typeof service>) => (page.emit('did-navigate'), mpv.settled())
    ]
  ])('lets go of both after %s', async (_what, end) => {
    const mpv = service()
    await mpv.open(as(page), request(1))
    made[0].emit('message', { type: 'playing', playing: true })
    await end(mpv)
    // Said late by a process that is ending.
    made[0].emit('message', { type: 'playing', playing: true })
    expect(keepAwake).toHaveBeenLastCalledWith(false)
    expect(releaseKeys).toHaveBeenCalledTimes(1)
  })
})

describe('the graphics device goes away', () => {
  it('and Chromium’s graphics process with it: mpv draws on the new one', async () => {
    const mpv = service()
    mpv.graphicsLost()
    await mpv.open(as(page), request(1))
    mpv.graphicsLost()
    await vi.waitFor(() => expect(made[0].got.at(-1)?.type).toBe('rebuild'))
  })

  it('moves mpv to a new one, and gives up after a few that fail as well', async () => {
    const adapters = [{ vendorId: 1 }, { software: true }]
    const mpv = service({ getAdapter: async () => adapters.shift() })
    await mpv.open(as(page), request(1))
    made[0].emit('message', { type: 'render-failed', reason: 'device removed' })
    await vi.waitFor(() =>
      expect(made[0].got.at(-1)).toEqual({
        type: 'rebuild',
        adapter: { software: true },
        shaderStarts: { key: 'fast' }
      })
    )
    for (let i = 0; i < 5; i++)
      made[0].emit('message', { type: 'render-failed', reason: 'device removed' })
    expect(page.send).toHaveBeenCalledExactlyOnceWith('lost', 'device removed')
    expect(made[0].killed).toBe(true)
  })

  it('moves mpv on even when Chromium never names its adapter', async () => {
    let answer: Promise<object> = Promise.resolve({ vendorId: 1 })
    const mpv = service({ getAdapter: () => answer })
    await mpv.open(as(page), request(1))
    vi.useFakeTimers()
    try {
      answer = new Promise(() => {})
      made[0].emit('message', { type: 'render-failed', reason: 'device removed' })
      await vi.advanceTimersByTimeAsync(6000)
      expect(made[0].got.at(-1)).toEqual({
        type: 'rebuild',
        adapter: undefined,
        shaderStarts: { key: 'fast' }
      })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the options', () => {
  const list = mpvOptions(path.join('/app', 'mpv'), '/data/cache')
  const options = new Map(list)
  it('are the whole list of #825, so that dropping one is noticed', () => {
    expect(options.size).toBe(list.length)
    const off = [
      ...['config', 'use-filedir-conf', 'input-default-bindings', 'input-vo-keyboard'],
      ...['input-media-keys', 'terminal', 'access-references', 'autoload-files'],
      ...['ordered-chapters', 'resume-playback', 'save-position-on-quit', 'force-window'],
      ...['load-scripts', 'load-stats-overlay', 'load-console', 'load-auto-profiles'],
      ...['load-select', 'load-positioning', 'load-commands', 'load-context-menu', 'ytdl', 'osc'],
      'media-controls'
    ]
    for (const name of off) expect(options.get(name) ?? options.get(`?${name}`), name).toBe('no')
    expect(options.get('?input-ipc-server')).toBe('')
    expect(options.get('demuxer-lavf-o')).toBe('protocol_whitelist=file')
    expect(options.get('pause')).toBe('yes')
    expect(options.get('keep-open')).toBe('yes')
    expect(options.get('vo')).toBe('libmpv')
    expect(options.get('sub-ass-override')).toBe('no')
    expect(options.get('gpu-shader-cache-dir')).toBe('/data/cache')
    // Text would be sharpened with the picture.
    expect([...options.keys()].join()).not.toContain('blend-subtitles')
    expect(options.get('sub-font')).toBe('Liberation Sans')
    expect(options.get('sub-fonts-dir')).toBe(path.join('/app', 'mpv', 'fonts'))
  })
})

describe('what Anime4K’s auto has learned', () => {
  const slow = { type: 'shader-result', key: 'k', level: 'hq', next: 'fast' } as const

  it('goes to the mpv process with the start, for this adapter', async () => {
    await service().open(as(page), request(1))
    expect(startsFor).toHaveBeenCalledWith({ vendorId: 1, deviceId: 2 })
    expect(made[0].got[0]).toMatchObject({ type: 'start', shaderStarts: { key: 'fast' } })
  })

  it('counts a level once for each player, however often it fails there', async () => {
    const mpv = service()
    await mpv.open(as(page), request(1))
    made[0].emit('message', slow)
    made[0].emit('message', slow)
    made[0].emit('message', { ...slow, level: 'fast', next: null })
    expect(learned.mock.calls.map((c) => c.slice(1))).toEqual([
      ['k', 'hq', 'fast'],
      ['k', 'fast', null]
    ])
    await mpv.close(1)
    await mpv.open(as(page), request(2))
    made[1].emit('message', slow)
    expect(learned).toHaveBeenCalledTimes(3)
  })
})

describe('the shaders', () => {
  const shipped = path.resolve(import.meta.dirname, '../../../native/mpv')
  const names = Object.fromEntries(
    Object.entries(shaderFiles(shipped)).map(([preset, files]) => [
      preset,
      files.map((f) => path.basename(f, '.glsl').replace('Anime4K_', ''))
    ])
  )

  const x2 = 'AutoDownscalePre_x2'
  const x4 = 'AutoDownscalePre_x4'
  it.each<[string, string[], string[]]>([
    ['hq/mode-a', ['Restore_CNN_VL', 'Upscale_CNN_x2_VL', x2], [x4, 'Upscale_CNN_x2_M']],
    ['hq/mode-b', ['Restore_CNN_Soft_VL', 'Upscale_CNN_x2_VL', x2], [x4, 'Upscale_CNN_x2_M']],
    ['hq/mode-c', ['Upscale_Denoise_CNN_x2_VL', x2], [x4, 'Upscale_CNN_x2_M']],
    ['fast/mode-a', ['Restore_CNN_M', 'Upscale_CNN_x2_M', x2], [x4, 'Upscale_CNN_x2_S']],
    ['fast/mode-b', ['Restore_CNN_Soft_M', 'Upscale_CNN_x2_M', x2], [x4, 'Upscale_CNN_x2_S']],
    ['fast/mode-c', ['Upscale_Denoise_CNN_x2_M', x2], [x4, 'Upscale_CNN_x2_S']],
    ['light/mode-a', ['Restore_CNN_S', 'Upscale_CNN_x2_S', x2], []],
    ['light/mode-b', ['Restore_CNN_Soft_S', 'Upscale_CNN_x2_S', x2], []],
    ['light/mode-c', ['Upscale_Denoise_CNN_x2_M', x2], []]
  ])('%s has its first step, and the second only up to the screen', (name, first, second) => {
    expect(names[`${name}/screen`]).toEqual(['Clamp_Highlights', ...first, ...second])
    expect(names[`${name}/2x`]).toEqual(['Clamp_Highlights', ...first])
  })

  it('are 19 lists, and each to 2x enlarges once', () => {
    expect(Object.keys(names)).toHaveLength(19)
    expect(names.off).toEqual([])
    for (const [name, files] of Object.entries(names))
      if (name.endsWith('/2x'))
        expect(
          files.filter((f) => /^Upscale_.*x2/.test(f)),
          name
        ).toHaveLength(1)
  })

  it('are all in the repository, and no others', () => {
    const used = new Set(Object.values(shaderFiles(shipped)).flat())
    const there = fs.readdirSync(path.join(shipped, 'shaders'))
    expect(there.map((f) => path.join(shipped, 'shaders', f)).sort()).toEqual([...used].sort())
  })
})
