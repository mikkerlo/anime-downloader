// @vitest-environment happy-dom
// The mpv engine in the real PlayerView (#825): which files it takes, and the
// change of engine in both directions. Behind `window.api` stands the mpv
// process's real session over a fake mpv.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMpvSession, type MpvSession } from '../../../src/main/mpv-host/session'
import type { MpvIntent, MpvReport } from '../../../src/shared/mpv-protocol'
import { useSettingsStore } from '../../../src/renderer/src/stores/settings'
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

function startMpv(): void {
  mpv = new FakeMpv({ files: FILES, onEvent: (event) => session.event(event) })
  session = createMpvSession({
    player: mpv,
    shaders: { off: [], 'mode-a': ['a1', 'a2'], 'mode-b': ['b1'], 'mode-c': ['c1'] },
    report: (r) => setTimeout(() => report(r), 1)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  drawn.live = 0
  mseSessions = 0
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
      key === 'playerMpvPreview' ? true : key === 'prefetchNextEpisode' ? 'off' : null) as Fn,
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
  await useSettingsStore().loadMpvPreview()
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

  it('stays with Built-in while the setting is off, and where the app has no mpv', async () => {
    api.getSetting = async () => null
    await open()
    expect(surface()).toBe(false)
    expect(mseSessions).toBe(1)
    wrapper!.unmount()
    api.getSetting = (async (key: string) => (key === 'playerMpvPreview' ? true : null)) as Fn
    api.mpvGetStatus = async () => ({ state: 'unsupported-platform' })
    await open()
    expect(mseSessions).toBe(2)
    expect(calls.filter((c) => c.startsWith('open'))).toEqual([])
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

  it('a switch at 700 s goes on there with exactly one `seeked`', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    api.playerFindLocalFile = async () => ({
      filePath: '/x/Show - 01 B.mp4',
      subtitleContent: 'OUTSIDE'
    })
    await open()
    mpv.log.length = 0
    await switchTranslation()
    expect(mpv.log.filter((l) => l.startsWith('seek'))).toHaveLength(1)
    expect(position()).toBeGreaterThanOrEqual(700)
    expect(wrapper!.find('[data-testid="subtitle-wait"]').exists()).toBe(false)
  })

  it('Next to a downloaded episode starts it at 0 in mpv', async () => {
    api.watchProgressGet = (async (_id: number, ep: string) =>
      ep === '1' ? { position: 700, duration: 1400, updatedAt: 1 } : null) as Fn
    api.playerFindLocalFile = async () => ({ filePath: '/x/Show - 02.mkv', subtitleContent: null })
    const saved: [string, number][] = []
    api.watchProgressSave = (async (_id: number, ep: string, entry: { position: number }) =>
      void saved.push([ep, entry.position])) as Fn
    await open([11])
    await next()
    expect(calls).toContain('open /x/Show - 02.mkv')
    expect(calls).not.toContain('close')
    expect(position()).toBeLessThan(2)
    expect(mpv.paused).toBe(false)
    // No clock of episode 1 under episode 2 (#371).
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

  it('a <video> event after the change to mpv reaches nobody', async () => {
    const saved = vi.fn(async () => null)
    await open()
    api.watchProgressSave = saved
    video().dispatchEvent(new Event('pause'))
    video().dispatchEvent(new Event('error'))
    await flushPromises()
    expect(saved).not.toHaveBeenCalled()
  })

  it('joining a room goes on in Built-in', async () => {
    api.watchProgressGet = async () => ({ position: 700, duration: 1400, updatedAt: 1 })
    await open([], { filePath: '/x/Show - 01 B.mp4' })
    expect(surface()).toBe(true)
    sendStatus({ state: 'connecting' })
    await wait(500)
    expect(calls).toContain('close')
    expect(surface()).toBe(false)
    expect(video().getAttribute('src')).toMatch(/^anime-video:/)
    expect(video().currentTime).toBeGreaterThanOrEqual(700)
  })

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

    // Too slow: off here, and the setting stays as the user left it.
    saved.length = 0
    mpv.drawnFps = 12
    await wait(15_000)
    expect(shaders().slice(3)).toEqual(['change-list glsl-shaders clr '])
    expect(menu.text()).toBe('A4K Off')
    expect(wrapper!.text()).toContain('Anime4K is off for now')
    expect(saved.filter(([key]) => key === 'anime4kPreset')).toEqual([])
    // Picking the same one again is another try.
    await menu.trigger('click')
    await wrapper!
      .findAll('button')
      .find((b) => b.text().startsWith('Mode A'))!
      .trigger('click')
    await wait(200)
    expect(shaders()).toHaveLength(7)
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
    expect(button('playback-builtin').attributes('title')).toContain('needs ffmpeg')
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
    const saved: { watched?: boolean }[] = []
    api.watchProgressSave = (async (_a: number, _e: string, entry: { watched?: boolean }) =>
      void saved.push(entry)) as Fn
    mpv.cutOff = 499
    await open([11], { malId: 5 })
    await wait(8000)
    expect(button('playback-error').exists()).toBe(true)
    expect(wrapper!.text()).not.toContain('Next episode in')
    expect(marked).not.toHaveBeenCalled()
    expect(saved.some((entry) => entry.watched)).toBe(false)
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
