// @vitest-environment happy-dom
// The mpv engine in the real PlayerView (#825): which files it takes, and the
// change of engine in both directions. Behind `window.api` stands the mpv
// process's real session over a fake mpv.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMpvSession, type MpvSession } from '../../../src/main/mpv-host/session'
import type { ShaderLevel } from '../../../src/shared/anime4k'
import { fakeShaderLists } from '../../helpers/shader-lists'
import type { MpvIntent, MpvReport } from '../../../src/shared/mpv-protocol'
import { usePlayerEngineStore } from '../../../src/renderer/src/stores/player-engine'
import { FakeMpv } from '../../helpers/fake-mpv'

const drawn = vi.hoisted(() => ({ live: 0 }))
vi.mock('libass-wasm/dist/js/subtitles-octopus.js', () => ({
  default: class {
    constructor() {
      drawn.live++
    }
    dispose(): void {
      drawn.live--
    }
    setTrack(): void {}
    setCurrentTime(): void {}
  }
}))

import PlayerView from '../../../src/renderer/src/components/views/PlayerView.vue'

type Fn = (...args: never[]) => unknown
const FILES: Record<string, number> = {
  '/x/Show - 01.mkv': 1400,
  '/x/Show - 01 B.mp4': 1400,
  '/x/Show - 02.mkv': 1300
}

let api: Record<string, Fn>
let calls: string[]
let mpv: FakeMpv
let session: MpvSession
let report: (r: MpvReport) => void
let lost: (reason: string) => void
let mediaKey: (key: MpvMediaKey) => void
let sendStatus: (status: { state: string }) => void
let wrapper: VueWrapper | null
let mseSessions: number
let starts: Record<string, ShaderLevel>

function startMpv(): void {
  mpv = new FakeMpv({ files: FILES, onEvent: (event) => session.event(event) })
  session = createMpvSession({
    player: mpv,
    shaders: fakeShaderLists(),
    shaderStarts: starts,
    output: { width: 3840, height: 2160 },
    report: (r) => setTimeout(() => report(r), 1)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  drawn.live = 0
  mseSessions = 0
  starts = {}
  calls = []
  wrapper = null
  startMpv()
  api = {
    syncplayGetStatus: async () => ({ state: 'idle' }),
    syncplayGetRoomUsers: async () => [],
    onSyncplayConnectionStatus: ((cb: typeof sendStatus) => {
      sendStatus = cb
      return () => {}
    }) as Fn,
    getSetting: (async (key: string) =>
      key === 'playerMode' ? 'mpv' : key === 'prefetchNextEpisode' ? 'off' : null) as Fn,
    mpvGetStatus: async () => ({ state: 'not-loaded' }),
    mpvOpen: (async (r: MpvOpenRequest) => {
      calls.push(`open ${r.path}`)
      if (mpv.closed) startMpv()
      session.open(r.open, r.path, r.subtitles)
      return { ok: true }
    }) as Fn,
    mpvClose: async () => {
      calls.push('close')
      session.close()
    },
    mpvSend: ((intent: MpvIntent) => session.intent(intent)) as Fn,
    mpvSetSize: () => {},
    mpvSetVisible: () => {},
    onMpvReport: ((cb: typeof report) => {
      report = cb
      return () => {}
    }) as Fn,
    onMpvMediaKey: ((cb: typeof mediaKey) => {
      mediaKey = cb
      return () => {}
    }) as Fn,
    onMpvLost: ((cb: typeof lost) => {
      lost = cb
      return () => {}
    }) as Fn,
    playerClosed: (async (path: string) => void calls.push(`released ${path}`)) as Fn,
    playerRemuxMkvStream: async () => ({
      sessionId: 's1',
      generation: 0,
      duration: 1400,
      mimeType: 'video/mp4; codecs="avc1.640028"',
      hasSubtitlesPending: false,
      contentStart: 0,
      refusedSeek: false
    }),
    playerGetStreamUrl: async () => ({
      streamUrl: 'https://cdn.test/2.mp4',
      subtitleContent: '[Script Info]',
      availableStreams: []
    }),
    playerCheckFile: async () => ({ exists: true })
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (target, name: string) =>
      target[name] ?? (name.startsWith('on') ? () => () => {} : async () => null)
  })
  vi.stubGlobal(
    'MediaSource',
    class extends EventTarget {
      static isTypeSupported = (): boolean => true
      constructor() {
        super()
        mseSessions++
      }
    }
  )
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  wrapper?.unmount()
  session.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRANSLATIONS = [
  { id: 11, label: 'A', type: 'subRu', height: 1080 },
  { id: 12, label: 'B', type: 'subRu', height: 720 }
]
const episode = (n: number, downloadedTrIds: number[]): Record<string, unknown> => ({
  id: n,
  episodeInt: String(n),
  episodeFull: `Episode ${n}`,
  translations: TRANSLATIONS,
  downloadedTrIds
})

async function wait(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await flushPromises()
}

async function open(
  second: number[] = [],
  props: Record<string, unknown> = {}
): Promise<VueWrapper> {
  await usePlayerEngineStore().load()
  wrapper = mount(PlayerView, {
    attachTo: document.body,
    props: {
      filePath: '/x/Show - 01.mkv',
      streamUrl: '',
      subtitleContent: '',
      animeName: 'Show',
      episodeLabel: '1',
      availableStreams: [],
      translationId: 11,
      translations: TRANSLATIONS,
      downloadedTrIds: [11, 12],
      allEpisodes: [episode(1, [11, 12]), episode(2, second)],
      episodeIndex: 0,
      animeId: 1,
      malId: 0,
      ...props
    } as never
  })
  await wait(1000)
  return wrapper
}

const video = (): HTMLVideoElement => wrapper!.find('video').element
const surface = (): boolean => wrapper!.find('[data-testid="mpv-surface"]').exists()
const position = (): number => Number(JSON.parse(mpv.getProperty('time-pos')))
const press = (key: string, shiftKey = false): boolean =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, shiftKey, bubbles: true }))
async function switchTranslation(): Promise<void> {
  const { setupState } = wrapper!.vm.$ as unknown as {
    setupState: { selectTranslation: (tr: unknown) => Promise<void> }
  }
  await setupState.selectTranslation(TRANSLATIONS[1])
  await wait(1000)
}
const next = async (): Promise<void> => {
  press('ArrowRight', true)
  await wait(1500)
}

describe('PlayerView with mpv', () => {
  it('plays an .mkv as it is: no ffmpeg session, no subtitle renderer', async () => {
    await open([], { subtitleContent: '[Script Info]' })
    expect(calls).toEqual(['open /x/Show - 01.mkv'])
    expect(surface()).toBe(true)
    expect(video().hasAttribute('src')).toBe(false)
    expect(mseSessions).toBe(0)
    expect(drawn.live).toBe(0)
    expect(mpv.paused).toBe(false)
  })

  it('stays with Built-in while it is the chosen player, and where the app has no mpv', async () => {
    api.getSetting = (async (key: string) => (key === 'playerMode' ? 'builtin' : null)) as Fn
    await open()
    expect(surface()).toBe(false)
    expect(mseSessions).toBe(1)
    wrapper!.unmount()
    api.getSetting = (async (key: string) => (key === 'playerMode' ? 'mpv' : null)) as Fn
    api.mpvGetStatus = async () => ({ state: 'unsupported-platform' })
    await open()
    expect(mseSessions).toBe(2)
    expect(calls.filter((c) => c.startsWith('open'))).toEqual([])
  })

  it('says once per app start that the chosen mpv can’t play here', async () => {
    api.mpvGetStatus = async () => ({ state: 'failed', reason: 'libmpv-2.dll is missing' })
    await open()
    expect(surface()).toBe(false)
    expect(mseSessions).toBe(1)
    expect(wrapper!.text()).toContain("mpv can't play here: libmpv-2.dll is missing")
    wrapper!.unmount()
    await open()
    expect(wrapper!.text()).not.toContain("mpv can't play here")
  })

  it('an mpv that doesn’t start is not tried again, one bad file changes nothing', async () => {
    const mpvOpen = api.mpvOpen
    api.mpvOpen = (async () => ({ ok: false, reason: 'the file is not there' })) as Fn
    await open()
    expect(usePlayerEngineStore().usesMpv).toBe(true)
    wrapper!.unmount()

    api.mpvOpen = (async () => ({ ok: false, reason: 'blocked', noStart: true })) as Fn
    await open()
    expect(wrapper!.get('[data-testid="playback-error"]').text()).toContain('blocked')
    wrapper!.unmount()

    api.mpvOpen = mpvOpen
    await open()
    expect(surface()).toBe(false)
    expect(calls.filter((c) => c.startsWith('open'))).toEqual([])
    expect(wrapper!.text()).toContain("mpv can't play here: blocked")
  })

  it('a growing .part stays with Built-in', async () => {
    await open([], { filePath: '/x/Show - 01.mp4.part' })
    expect(surface()).toBe(false)
    expect(video().getAttribute('src')).toMatch(/^anime-video:/)
  })

  it('resumes at the saved position', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    await open()
    expect(position()).toBeGreaterThanOrEqual(700)
    expect(position()).toBeLessThan(702)
  })

  it('goes on at the same position in another translation', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    api.playerFindLocalFile = async () => ({
      filePath: '/x/Show - 01 B.mp4',
      subtitleContent: '[Script Info]'
    })
    await open()
    await switchTranslation()
    expect(calls).toContain('open /x/Show - 01 B.mp4')
    expect(position()).toBeGreaterThanOrEqual(700)
    expect(mpv.paused).toBe(false)
    expect(drawn.live).toBe(0)
  })

  it('takes the subtitles of each open, not those of the one before', async () => {
    const files = [
      { filePath: '/x/Show - 01 B.mp4', subtitleContent: 'OUTSIDE' },
      { filePath: '/x/Show - 02.mkv', subtitleContent: null }
    ]
    api.playerFindLocalFile = async () => files.shift()
    await open([11])
    await switchTranslation()
    await next()
    const kept = mpv.log.filter((l) => /^(loadfile|sub-|sid=)/.test(l))
    expect(kept).toEqual([
      'loadfile /x/Show - 01.mkv replace',
      'sid=1',
      'loadfile /x/Show - 01 B.mp4 replace',
      'sub-add memory://OUTSIDE select',
      'loadfile /x/Show - 02.mkv replace',
      'sid=1'
    ])
    expect(mpv.getProperty('sid')).toBe('"1"')
  })

  it('replaces the subtitles while the file plays, and goes back to its own', async () => {
    await open([], { subtitleContent: 'A' })
    mpv.log.length = 0
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: { activeSubtitleContent: string }
    }
    setupState.activeSubtitleContent = 'B'
    await wait(200)
    setupState.activeSubtitleContent = ''
    await wait(200)
    expect(mpv.log.filter((l) => /^(loadfile|sub-|sid=)/.test(l)).map((l) => l.trim())).toEqual([
      expect.stringMatching(/^sub-remove/),
      'sub-add memory://B select',
      expect.stringMatching(/^sub-remove/),
      'sid=1'
    ])
  })

  it('subtitles that change before mpv has the file are not lost', async () => {
    const mpvOpen = api.mpvOpen as unknown as (r: MpvOpenRequest) => Promise<unknown>
    let arrive!: () => void
    api.mpvOpen = (async (r: MpvOpenRequest) => {
      await new Promise<void>((resolve) => (arrive = resolve))
      return mpvOpen(r)
    }) as Fn
    await open([], { subtitleContent: 'A' })
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: { activeSubtitleContent: string }
    }
    setupState.activeSubtitleContent = 'B'
    await wait(200)
    arrive()
    await wait(1000)
    expect(mpv.log.filter((l) => l.startsWith('sub-add')).at(-1)).toBe('sub-add memory://B select')
  })

  it('subtitles that change just before the next file go with its open, once', async () => {
    await open([], { subtitleContent: 'A' })
    const sent: string[] = []
    const send = api.mpvSend as unknown as (intent: MpvIntent) => void
    api.mpvSend = ((intent: MpvIntent) => (sent.push(intent.type), send(intent))) as Fn
    mpv.log.length = 0
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: { activeSubtitleContent: string; activeFilePath: string }
    }
    setupState.activeSubtitleContent = 'B'
    setupState.activeFilePath = '/x/Show - 01 B.mp4'
    await wait(1000)
    expect(mpv.log.filter((l) => /^(loadfile|sub-)/.test(l))).toEqual([
      'loadfile /x/Show - 01 B.mp4 replace',
      'sub-add memory://B select'
    ])
    expect(sent).not.toContain('subtitles')
  })

  it('a source that is replaced or closed in the same task never reaches main', async () => {
    await open()
    calls = []
    const { setupState } = wrapper!.vm.$ as unknown as { setupState: { activeFilePath: string } }
    setupState.activeFilePath = '/x/Show - 01 B.mp4'
    setupState.activeFilePath = '/x/Show - 02.mkv'
    await wait(1000)
    const kept = (): string[] => calls.filter((c) => !c.startsWith('released'))
    expect(kept()).toEqual(['open /x/Show - 02.mkv'])
    calls = []
    setupState.activeFilePath = '/x/Show - 01.mkv'
    setupState.activeFilePath = ''
    await wait(1000)
    // An open that came after its close would hold the file with no player for it.
    expect(kept()).toEqual(['close'])
  })

  it('a switch at 700 s goes on there with exactly one `seeked`', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    api.playerFindLocalFile = async () => ({
      filePath: '/x/Show - 01 B.mp4',
      subtitleContent: 'OUTSIDE'
    })
    await open()
    mpv.log.length = 0
    // Counted on the page: two seeks at once reach mpv as one.
    const seeks: string[] = []
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: { mpv: { media: EventTarget } }
    }
    for (const type of ['seeking', 'seeked'])
      setupState.mpv.media.addEventListener(type, () => seeks.push(type))
    await switchTranslation()
    expect(seeks).toEqual(['seeking', 'seeked'])
    expect(mpv.log.filter((l) => l.startsWith('seek'))).toHaveLength(1)
    expect(position()).toBeGreaterThanOrEqual(700)
    expect(wrapper!.find('[data-testid="subtitle-wait"]').exists()).toBe(false)
  })

  it('Next to a downloaded episode starts it at 0 in mpv', async () => {
    api.watchProgressGet = (async (_id: number, ep: string) =>
      ep === '1' ? { position: 700, duration: 1400, updatedAt: 1 } : null) as Fn
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 02.mkv', subtitleContent: null })
    const saved: [string, number][] = []
    api.watchProgressSave = (async (_id: number, ep: string, position: number) =>
      void saved.push([ep, position])) as Fn
    await open([11])
    await next()
    expect(calls).toContain('open /x/Show - 02.mkv')
    expect(calls).not.toContain('close')
    expect(position()).toBeLessThan(2)
    expect(mpv.paused).toBe(false)
    // No clock of episode 1 under episode 2 (#371).
    expect(saved.some(([ep, at]) => ep === '1' && at >= 700)).toBe(true)
    expect(saved.filter(([ep, at]) => ep === '2' && at > 5)).toEqual([])
  })

  it('Next to a streamed episode closes mpv and plays in the <video>, and Prev comes back', async () => {
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 01.mkv', subtitleContent: null })
    await open()
    await next()
    expect(mpv.closed).toBe(true)
    expect(surface()).toBe(false)
    expect(video().getAttribute('src')).toBe('https://cdn.test/2.mp4')
    expect(drawn.live).toBe(1)

    // An empty `:src` alone would leave the stream playing under mpv, and so would
    // a `load()` while the attribute is still there.
    let emptied = false
    vi.spyOn(video(), 'load').mockImplementation(function (this: HTMLVideoElement) {
      emptied = !this.hasAttribute('src')
    })
    press('ArrowLeft', true)
    await wait(1500)
    expect(calls.filter((c) => c === 'open /x/Show - 01.mkv')).toHaveLength(2)
    expect(surface()).toBe(true)
    expect(emptied).toBe(true)
    expect(video().hasAttribute('src')).toBe(false)
    expect(drawn.live).toBe(0)
    expect(mpv.paused).toBe(false)
  })

  it('keeps Anime4K through Built-in and back: in its pipeline, and in the next mpv', async () => {
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 01.mkv', subtitleContent: null })
    api.getSetting = (async (key: string) =>
      ({ playerMode: 'mpv', prefetchNextEpisode: 'off', anime4kPreset: 'mode-a' })[key] ??
      null) as Fn
    await open()
    const shaders = (): string[] => mpv.log.filter((l) => l.startsWith('change-list'))
    expect(shaders()).toHaveLength(3)
    await next()
    expect(surface()).toBe(false)
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: { a4k: { startPipeline: () => Promise<void> } }
    }
    const pipeline = vi.spyOn(setupState.a4k, 'startPipeline').mockResolvedValue()
    video().dispatchEvent(new Event('loadedmetadata'))
    expect(pipeline).toHaveBeenCalledOnce()

    const before = mpv
    press('ArrowLeft', true)
    await wait(1500)
    expect(mpv).not.toBe(before)
    expect(shaders()).toHaveLength(3)
  })

  it('a <video> event after the change to mpv reaches nobody', async () => {
    const saved = vi.fn(async () => null)
    await open()
    api.watchProgressSave = saved
    video().dispatchEvent(new Event('pause'))
    video().dispatchEvent(new Event('error'))
    await flushPromises()
    expect(saved).not.toHaveBeenCalled()
  })

  it('joining a room changes nothing in the player (#830)', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    await open([], { filePath: '/x/Show - 01 B.mp4' })
    sendStatus({ state: 'connecting' })
    sendStatus({ state: 'ready' })
    await wait(500)
    expect(calls).toEqual(['open /x/Show - 01 B.mp4'])
    expect(surface()).toBe(true)
    expect(mpv.paused).toBe(false)
    expect(position()).toBeGreaterThan(700)
  })

  it('opens in mpv in a room that was joined before', async () => {
    api.syncplayGetStatus = async () => ({ state: 'ready' })
    await open()
    expect(calls).toEqual(['open /x/Show - 01.mkv'])
    expect(surface()).toBe(true)
  })

  it.each(['playback-retry', 'playback-builtin'])(
    'is a new player for the room after mpv failed (%s), and not after Built-in did',
    async (choice) => {
      api.ffmpegCheck = async () => ({ available: true })
      api.playerFindLocalFile = async () => ({
        filePath: '/x/Show - 01.mkv',
        subtitleContent: null
      })
      await open()
      const { setupState } = wrapper!.vm.$ as unknown as {
        setupState: {
          syncplay: { announceNewPlayer: () => void }
          reopenAfterDisconnect: () => Promise<boolean>
        }
      }
      const announced = vi.spyOn(setupState.syncplay, 'announceNewPlayer')
      session.close()
      lost('gone')
      await wait(4000)
      await wrapper!.get(`[data-testid="${choice}"]`).trigger('click')
      await wait(1500)
      expect(announced).toHaveBeenCalledOnce()
      expect(surface()).toBe(choice === 'playback-retry')
      if (choice === 'playback-retry') return
      await setupState.reopenAfterDisconnect()
      expect(announced).toHaveBeenCalledOnce()
    }
  )

  it('pauses with Space, and the arrows seek', async () => {
    await open()
    press(' ')
    await wait(200)
    expect(mpv.paused).toBe(true)
    const before = position()
    press('ArrowRight')
    await wait(500)
    expect(position()).toBeCloseTo(before + 5, 0)
  })

  it('runs Anime4K in mpv, with no WebGPU needed, and keeps it for the next file', async () => {
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 02.mkv', subtitleContent: null })
    const saved: unknown[][] = []
    api.setSetting = (async (...a: unknown[]) => void saved.push(a)) as Fn
    await open([11])
    const shaders = (): string[] => mpv.log.filter((l) => l.startsWith('change-list'))
    const menu = wrapper!.get('[title="Anime4K shaders"]')
    expect(menu.text()).toBe('A4K Off')
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: '1', code: 'Digit1', ctrlKey: true, bubbles: true })
    )
    await wait(200)
    expect(menu.text()).toBe('A4K: A')
    expect(shaders()).toEqual([
      'change-list glsl-shaders clr ',
      'change-list glsl-shaders append a1',
      'change-list glsl-shaders append a2'
    ])
    await next()
    expect(shaders()).toHaveLength(3)

    // Too slow at every level: off here, and the setting stays as the user left it.
    saved.length = 0
    mpv.drawnFps = 12
    await wait(15_000)
    expect(shaders().at(-1)).toContain('fast-a')
    expect(menu.text()).toBe('A4K: A')
    expect(wrapper!.text()).toContain('switched to Fast')
    await wait(30_000)
    expect(shaders().at(-1)).toBe('change-list glsl-shaders clr ')
    expect(menu.text()).toBe('A4K Off')
    expect(wrapper!.text()).toContain('Anime4K is off for now')
    expect(saved.filter(([key]) => key === 'anime4kPreset')).toEqual([])
    // Picking the same one again is another try, with the lightest.
    await menu.trigger('click')
    await wrapper!
      .findAll('button')
      .find((b) => b.text().startsWith('Mode A'))!
      .trigger('click')
    await wait(200)
    expect(shaders().at(-1)).toContain('light-a')
    expect(menu.text()).toBe('A4K: A')
  })

  it('offers the quality in the menu, shows what Auto runs, and saves the choice (#853)', async () => {
    const saved: unknown[][] = []
    api.setSetting = (async (...a: unknown[]) => void saved.push(a)) as Fn
    api.getSetting = (async (key: string) =>
      ({ playerMode: 'mpv', prefetchNextEpisode: 'off', anime4kPreset: 'mode-a' })[key] ??
      null) as Fn
    starts['mode-a|1920x1080|1|to30|screen'] = 'light'
    await open()
    saved.length = 0
    const menu = wrapper!.get('[title="Anime4K shaders"]')
    await menu.trigger('click')
    const quality = (): string[] =>
      wrapper!.findAll('[data-testid="a4k-quality"] button').map((b) => b.text())
    expect(quality()).toEqual(['Auto: Light', 'High quality', 'Fast'])
    await wrapper!.findAll('[data-testid="a4k-quality"] button')[2].trigger('click')
    await wait(200)
    expect(mpv.log.at(-1)).toContain('fast-a')
    expect(saved).toEqual([['anime4kQuality', 'fast']])
    await menu.trigger('click')
    expect(quality()).toEqual(['Auto', 'High quality', 'Fast'])
  })

  it('starts with the saved quality and size, in one go', async () => {
    api.getSetting = (async (key: string) =>
      ({
        playerMode: 'mpv',
        prefetchNextEpisode: 'off',
        anime4kPreset: 'mode-a',
        anime4kQuality: 'fast',
        anime4kUpscaleTo: '2x'
      })[key] ?? null) as Fn
    const sent = vi.fn(api.mpvSend)
    api.mpvSend = sent as Fn
    await open()
    const choices = sent.mock.calls.map(([i]) => i as MpvIntent).filter((i) => i.type === 'shaders')
    expect(choices.at(-1)).toMatchObject({ preset: 'mode-a', quality: 'fast', upscaleTo: '2x' })
    expect(mpv.log.filter((l) => l.includes('append'))).toEqual([
      'change-list glsl-shaders append fast-a'
    ])
  })

  it.each([
    ['ran light', 'light', false],
    ['ran hq', 'hq', true],
    ['was too slow for any', 'off', false],
    ['could not compile them', 'hq', true]
  ] as const)('Built-in after an mpv that %s', async (what, level, runs) => {
    const saved: unknown[][] = []
    api.setSetting = (async (...a: unknown[]) => void saved.push(a)) as Fn
    api.ffmpegCheck = async () => ({ available: true })
    api.getSetting = (async (key: string) =>
      ({ playerMode: 'mpv', prefetchNextEpisode: 'off', anime4kPreset: 'mode-a' })[key] ??
      null) as Fn
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 01.mkv', subtitleContent: null })
    starts['mode-a|1920x1080|1|to30|screen'] = level
    await open()
    saved.length = 0
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: { webgpuAvailable: boolean; anime4kActive: boolean }
    }
    setupState.webgpuAvailable = true
    if (what === 'could not compile them') session.shaderError()
    await wait(10_000)
    session.close()
    lost('gone')
    await wait(4000)
    await wrapper!.get('[data-testid="playback-builtin"]').trigger('click')
    await wait(1500)
    expect(surface()).toBe(false)
    expect(setupState.anime4kActive).toBe(runs)
    const menu = wrapper!.get('[title="Anime4K shaders"]')
    expect(menu.text()).toBe(runs ? 'A4K: A' : 'A4K Off')
    expect(wrapper!.text().includes('Anime4K is off for now')).toBe(!runs)
    expect(saved.filter(([key]) => String(key).startsWith('anime4k'))).toEqual([])
    // Built-in has one quality only.
    await menu.trigger('click')
    expect(wrapper!.find('[data-testid="a4k-quality"]').exists()).toBe(false)
    await wrapper!
      .findAll('button')
      .find((b) => b.text().startsWith('Mode A'))!
      .trigger('click')
    expect(setupState.anime4kActive).toBe(true)
  })

  it('a lost mpv process shows the playback error, and Retry opens the file again', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 01.mkv', subtitleContent: null })
    await open()
    session.close()
    lost('the mpv process stopped (exit code 5)')
    await wait(4000)
    const retry = wrapper!.findAll('button').find((b) => b.text() === 'Retry')
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await wait(1500)
    expect(calls.filter((c) => c === 'open /x/Show - 01.mkv')).toHaveLength(2)
    expect(position()).toBeGreaterThanOrEqual(700)
    expect(mpv.paused).toBe(false)
  })

  // An operation still waiting for the old source must not take an event of the new
  // one. What a bump does with it is in `use-syncplay-client.test.ts`.
  it('every change of engine or file starts a new source for the Watch Together client', async () => {
    await open()
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: {
        activeFilePath: string
        syncplay: { bumpPlaybackSourceGeneration: () => void }
        reopenAfterDisconnect: () => Promise<boolean>
      }
    }
    const bump = vi.spyOn(setupState.syncplay, 'bumpPlaybackSourceGeneration')
    const bumpsFor = (filePath: string): number => {
      bump.mockClear()
      setupState.activeFilePath = filePath
      // In the same task, before anything can register for the new source.
      return bump.mock.calls.length
    }
    expect(surface()).toBe(true)
    expect(bumpsFor('/x/Show - 01 B.mp4'), 'mpv to mpv').toBe(1)
    expect(bumpsFor('/x/Show - 01.mp4.part'), 'mpv to Built-in').toBe(1)
    expect(bumpsFor('/x/Show - 01.mkv'), 'Built-in to mpv').toBe(1)

    // Retry on a drive that is back: usually the same path, in Built-in too.
    setupState.activeFilePath = '/x/Show - 01.mp4.part'
    await wait(100)
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 01.mp4.part' })
    bump.mockClear()
    await setupState.reopenAfterDisconnect()
    expect(bump).toHaveBeenCalled()
  })

  it('a new player numbers its opens on from the last one: they share a port', async () => {
    const numbers: number[] = []
    const mpvOpen = api.mpvOpen as unknown as (r: MpvOpenRequest) => Promise<unknown>
    api.mpvOpen = ((r: MpvOpenRequest) => (numbers.push(r.open), mpvOpen(r))) as Fn
    await open()
    wrapper!.unmount()
    await open()
    expect(numbers[1]).toBeGreaterThan(numbers[0])
  })

  const button = (name: string) => wrapper!.find(`[data-testid="${name}"]`)

  it('“Play in built-in player” goes on there, and Next stays there', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    api.ffmpegCheck = async () => ({ available: true })
    api.playerFindLocalFile = (async (_name: string, ep: string) => ({
      filePath: `/x/Show - 0${ep}.mkv`,
      subtitleContent: null
    })) as Fn
    await open([11])
    session.close()
    lost('the mpv process stopped (exit code 5)')
    await wait(4000)
    expect(button('playback-error').text()).toContain('mpv couldn’t go on')
    expect(button('playback-error').text()).toContain('exit code 5')
    await button('playback-builtin').trigger('click')
    await wait(1500)
    expect(button('playback-error').exists()).toBe(false)
    expect(surface()).toBe(false)
    expect(mseSessions).toBe(1)
    calls = []
    await next()
    expect(calls.filter((c) => c.startsWith('open'))).toEqual([])
    expect(mseSessions).toBe(2)
  })

  it('offers no Built-in for an .mkv without ffmpeg, and says why', async () => {
    api.ffmpegCheck = async () => ({ available: false })
    await open()
    lost('gone')
    await wait(4000)
    expect(button('playback-builtin').attributes('disabled')).toBeDefined()
    expect(button('playback-error').text()).toContain('needs ffmpeg for MKV')
    expect(button('playback-retry').attributes('disabled')).toBeUndefined()
  })

  it('a clock that stops is an error', async () => {
    await open()
    mpv.frozen = true
    // The mpv process asks once a second.
    for (let i = 0; i < 8; i++) {
      session.checkStall()
      await wait(1000)
    }
    await wait(4000)
    expect(button('playback-error').text()).toContain('mpv stopped playing')
    expect(mpv.paused).toBe(true)
  })

  it('a file that was cut off is an error: not watched, and no next episode', async () => {
    const marked = vi.fn(async () => null)
    api.trackerMarkEpisodeWatched = marked
    api.watchProgressGet = async () => ({ position: 900, duration: 1400, updatedAt: 1 })
    const completed: boolean[] = []
    api.watchProgressSave = (async (...a: unknown[]) => void completed.push(a[4] as boolean)) as Fn
    mpv.cutOff = 499
    await open([11], { malId: 5 })
    await wait(8000)
    expect(button('playback-error').exists()).toBe(true)
    expect(wrapper!.text()).not.toContain('Next episode in')
    expect(marked).not.toHaveBeenCalled()
    expect(completed.length).toBeGreaterThan(0)
    expect(completed).not.toContain(true)
  })

  it.each([
    ['gone', { exists: false }, false],
    ['on a drive that went away', { exists: false, reason: 'drive-disconnected' }, false],
    ['still there', { exists: true }, true]
  ])('a file that ends a minute early and is %s', async (_what, answer, isEnd) => {
    const marked = vi.fn(async () => null)
    api.trackerMarkEpisodeWatched = marked
    api.playerCheckFile = async () => answer
    api.watchProgressGet = async () => ({ position: 1300, duration: 1400, updatedAt: 1 })
    mpv.cutOff = 60
    await open([11], { malId: 5 })
    const bar = wrapper!.get('.seek-container input[type=range]')
    await bar.setValue('1338')
    await bar.trigger('change')
    marked.mockClear()
    await wait(6000)
    expect(wrapper!.text().includes('Next episode in')).toBe(isEnd)
    expect(button('playback-error').exists() || wrapper!.text().includes('drive')).toBe(!isEnd)
    if (!isEnd) expect(marked).not.toHaveBeenCalled()
  })

  it('goes on in Built-in where mpv was lost, not where the player began', async () => {
    let entry: { position: number; duration: number } = { position: 700, duration: 1400 }
    api.watchProgressGet = async () => ({ ...entry, updatedAt: 1 })
    api.watchProgressSave = (async (_a: number, _e: string, position: number, duration: number) =>
      void (entry = { position, duration })) as Fn
    api.ffmpegCheck = async () => ({ available: true })
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 01.mkv', subtitleContent: null })
    const starts: number[] = []
    const remux = api.playerRemuxMkvStream as unknown as () => Promise<unknown>
    api.playerRemuxMkvStream = ((_path: string, at: number) => (starts.push(at), remux())) as Fn
    await open()
    const bar = wrapper!.get('.seek-container input[type=range]')
    await bar.setValue('1000')
    await bar.trigger('change')
    await wait(2000)
    lost('gone')
    await wait(4000)
    await button('playback-builtin').trigger('click')
    await wait(1500)
    expect(starts).toHaveLength(1)
    expect(starts[0]).toBeGreaterThan(990)
    expect(starts[0]).toBeLessThan(1005)
  })

  it('a media key does nothing once Built-in plays', async () => {
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 01.mkv', subtitleContent: null })
    api.ffmpegCheck = async () => ({ available: true })
    await open()
    lost('gone')
    await wait(4000)
    await button('playback-builtin').trigger('click')
    await wait(1500)
    expect(surface()).toBe(false)
    calls = []
    const pause = vi.spyOn(video(), 'pause')
    const play = vi.mocked(HTMLMediaElement.prototype.play)
    play.mockClear()
    mediaKey('play-pause')
    mediaKey('stop')
    await wait(200)
    expect(pause).not.toHaveBeenCalled()
    expect(play).not.toHaveBeenCalled()
  })

  it('a wait for data in an .mkv asks whether the drive is still there', async () => {
    const check = vi.fn(async () => ({ exists: false, reason: 'drive-disconnected' }))
    api.playerCheckFile = check
    api.sharedLibraryList = async () => []
    await open([], { attachedLibraryId: 'lib-1' })
    const { setupState } = wrapper!.vm.$ as unknown as {
      setupState: { driveDisconnect: { onVideoError: () => Promise<unknown> } }
    }
    const asked = vi.spyOn(setupState.driveDisconnect, 'onVideoError').mockResolvedValue('ignored')
    mpv.stalled = true
    session.event({ type: 'property', name: 'paused-for-cache', json: 'true' })
    await wait(300)
    expect(asked).toHaveBeenCalled()
  })

  it('a file that ends 3 s before the length it claims goes on to the next episode', async () => {
    api.watchProgressGet = async () => ({ position: 1300, duration: 1400, updatedAt: 1 })
    mpv.cutOff = 3
    await open([11])
    const bar = wrapper!.get('.seek-container input[type=range]')
    await bar.setValue('1396')
    await bar.trigger('change')
    await wait(3000)
    expect(button('playback-error').exists()).toBe(false)
    expect(wrapper!.text()).toContain('Next episode in')
  })

  it('takes the media keys', async () => {
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 02.mkv', subtitleContent: null })
    await open([11])
    mediaKey('play-pause')
    await wait(200)
    expect(mpv.paused).toBe(true)
    mediaKey('play-pause')
    await wait(200)
    expect(mpv.paused).toBe(false)
    mediaKey('stop')
    await wait(200)
    expect(mpv.paused).toBe(true)
    mediaKey('next')
    await wait(1500)
    expect(calls).toContain('open /x/Show - 02.mkv')
  })

  it('closing the player closes mpv before the file is released', async () => {
    await open()
    wrapper!.unmount()
    wrapper = null
    expect(mpv.closed).toBe(true)
    expect(calls.slice(-2)).toEqual(['close', 'released /x/Show - 01.mkv'])
  })
})
