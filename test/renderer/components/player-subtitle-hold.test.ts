// @vitest-environment happy-dom
// When an `.mkv` open waits for its embedded subtitles: the real PlayerView,
// mounted over a stubbed `window.api`, `MediaSource` and libass.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const drawn = vi.hoisted(() => [] as string[])
vi.mock('libass-wasm/dist/js/subtitles-octopus.js', () => ({
  default: class {
    constructor(opts: { subContent: string }) {
      drawn.push(opts.subContent)
    }
    dispose(): void {}
    setTrack(): void {}
    setCurrentTime(): void {}
  }
}))

import PlayerView from '../../../src/renderer/src/components/views/PlayerView.vue'

type Fn = (...args: unknown[]) => unknown
let api: Record<string, Fn>
let sessionsStarted: number
let sendSubtitles: (data: { sessionId: string; content: string | null }) => void
let wrapper: VueWrapper | null

const opened = {
  sessionId: 's1',
  generation: 0,
  duration: 1400,
  mimeType: 'video/mp4; codecs="avc1.640028"',
  hasSubtitlesPending: true,
  contentStart: 0,
  refusedSeek: false
}

beforeEach(() => {
  setActivePinia(createPinia())
  drawn.length = 0
  sessionsStarted = 0
  wrapper = null
  api = {
    syncplayGetStatus: async () => ({ state: 'idle' }),
    syncplayGetRoomUsers: async () => [],
    playerRemuxMkvStream: async () => opened,
    onPlayerStreamSubtitles: (cb) => {
      sendSubtitles = cb as typeof sendSubtitles
      return () => {}
    }
  }
  // Anything a test doesn't set: a subscription, or a call that answers null.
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
        sessionsStarted++
      }
    }
  )
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const episode = (n: number, downloadedTrIds: number[]): Record<string, unknown> => ({
  id: n,
  episodeInt: String(n),
  episodeFull: `Episode ${n}`,
  translations: [
    { id: 11, label: 'A', type: 'subRu', height: 1080 },
    { id: 12, label: 'B', type: 'subRu', height: 720 },
    { id: 13, label: 'C', type: 'voiceRu', height: 1080 }
  ],
  downloadedTrIds
})

async function open(): Promise<VueWrapper> {
  wrapper = mount(PlayerView, {
    props: {
      filePath: '/x/Show - 01.mkv',
      streamUrl: '',
      subtitleContent: '',
      animeName: 'Show',
      episodeLabel: '1',
      availableStreams: [],
      translationId: 12,
      translations: episode(1, []).translations,
      downloadedTrIds: [12],
      allEpisodes: [episode(1, [12]), episode(2, [11, 12, 13])],
      episodeIndex: 0,
      animeId: 1,
      malId: 0
    } as never
  })
  await flushPromises()
  return wrapper
}

const roomIsLive = (): void => {
  api.syncplayGetStatus = async () => ({ state: 'ready' })
}

describe('PlayerView — the start of an .mkv and its embedded subtitles', () => {
  it('outside a room the session starts only when the subtitles are there', async () => {
    const w = await open()
    expect(sessionsStarted).toBe(0)
    await vi.waitFor(() => expect(w.find('[data-testid="subtitle-wait"]').exists()).toBe(true))
    sendSubtitles({ sessionId: 's1', content: 'ass' })
    await flushPromises()
    expect(sessionsStarted).toBe(1)
    expect(drawn).toEqual(['ass'])
  })

  it('in a live room it starts at once, and the subtitles attach when they come', async () => {
    roomIsLive()
    const w = await open()
    expect(sessionsStarted).toBe(1)
    expect(w.find('[data-testid="subtitle-wait"]').exists()).toBe(false)
    sendSubtitles({ sessionId: 's1', content: 'late' })
    await flushPromises()
    expect(drawn).toEqual(['late'])
  })

  it('a transcoded open waits too', async () => {
    api.playerRemuxMkvStream = async () => ({ requiresTranscode: true })
    api.playerRemuxMkvStreamTranscode = async () => opened
    await open()
    expect(sessionsStarted).toBe(0)
    sendSubtitles({ sessionId: 's1', content: 'ass' })
    await flushPromises()
    expect(sessionsStarted).toBe(1)
    expect(drawn).toEqual(['ass'])
  })

  it.each(['copy', 'transcode'])('a cached track in the %s reply is drawn', async (kind) => {
    const reply = { ...opened, hasSubtitlesPending: false, subtitleContent: 'cached' }
    api.playerRemuxMkvStream = async () => (kind === 'copy' ? reply : { requiresTranscode: true })
    api.playerRemuxMkvStreamTranscode = async () => reply
    await open()
    expect(sessionsStarted).toBe(1)
    expect(drawn).toEqual(['cached'])
  })
})

describe('PlayerView — preparing the next episode’s subtitles', () => {
  it('asks only for the translation the next episode would open with', async () => {
    api.playerRemuxMkvStream = async () => ({ ...opened, hasSubtitlesPending: false })
    const prefetched: unknown[] = []
    api.playerFindLocalFile = async (_name, ep, tr) => ({ filePath: `/x/${ep}-${tr}.mkv` })
    api.playerPrefetchSubtitles = async (file) => prefetched.push(file)
    const w = await open()
    const video = w.find('video')
    Object.defineProperty(video.element, 'duration', { value: 100, configurable: true })
    Object.defineProperty(video.element, 'currentTime', { value: 60, configurable: true })
    await video.trigger('durationchange')
    await video.trigger('timeupdate')
    await video.trigger('timeupdate')
    await flushPromises()
    expect(prefetched).toEqual(['/x/2-12.mkv'])
  })
})
