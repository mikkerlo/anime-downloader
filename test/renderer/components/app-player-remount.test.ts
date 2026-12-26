// @vitest-environment happy-dom
//
// #790 — a second `openPlayer()` while a player is open used to patch the live
// PlayerView's props instead of mounting a new one. The instance kept playing
// the first title's video while every save it made read the new title's
// `animeId` / `malId`. PlayerView has no mount harness
// (`player-lifecycle-scope.test.ts`), so this pins the mount mechanism at the
// App.vue seam with a recording stub in its place, and the focus half
// (`inert` on the views behind the player) as attributes. happy-dom reflects
// `inert` but has no Tab order to take it out of; `e2e/player-reopen.spec.ts`
// covers Tab.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, onBeforeUnmount, onMounted } from 'vue'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import App from '../../../src/renderer/src/App.vue'
import { usePlayerStore, type PlayerPayload } from '../../../src/renderer/src/stores/player'
import { useSettingsStore } from '../../../src/renderer/src/stores/settings'
import { useSyncplayStore } from '../../../src/renderer/src/stores/syncplay'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { playerAuxMouseUp } from '../../../src/renderer/src/lib/player-aux-mouse'
import { trackerAccounts } from '../../helpers/tracker-accounts'

type CallableThenable = {
  (): unknown
  then?: unknown
  catch?: unknown
  finally?: unknown
}

// Callable + thenable stub for any window.api.* method not explicitly mocked
// (the same shape as `anime-detail-load.test.ts`).
function makeThenable(): unknown {
  const fn: CallableThenable = (): unknown => fn
  fn.then = (res?: (v: unknown) => void): unknown => {
    res?.(undefined)
    return fn
  }
  fn.catch = (): unknown => fn
  fn.finally = (f?: () => void): unknown => {
    f?.()
    return fn
  }
  return fn
}

let cleanupPrompt: ((data: { animeId: number; animeName: string; malId: number }) => void) | null
let navCommand: ((dir: NavDirection) => void) | null

function installApi(): void {
  cleanupPrompt = null
  navCommand = null
  const target: Record<string, unknown> = {
    onCleanupPrompt: (cb: typeof cleanupPrompt) => {
      cleanupPrompt = cb
      return () => {}
    },
    onNavCommand: (cb: typeof navCommand) => {
      navCommand = cb
      return () => {}
    },
    cleanupGetSize: vi.fn().mockResolvedValue({ bytes: 0, files: 0 }),
    trackerListAccounts: vi.fn().mockResolvedValue(trackerAccounts())
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(target, {
    get: (t, p, r) => {
      if (p in t) return Reflect.get(t, p, r)
      // Every event subscription hands back an unsubscribe handle.
      if (typeof p === 'string' && /^on[A-Z]/.test(p)) return () => () => {}
      return () => makeThenable()
    }
  })
}

let mounts: number[]
let unmounts: number[]

// The stub carries the player's real mouse-button handler (#805), wired as
// PlayerView wires it: capture phase on the window, close → `emit('close')`.
const PlayerViewStub = defineComponent({
  name: 'PlayerView',
  inheritAttrs: false,
  props: { animeId: { type: Number, required: true } },
  emits: ['close'],
  setup(props, { emit }) {
    mounts.push(props.animeId)
    const onAuxMouseUp = (e: MouseEvent): void =>
      playerAuxMouseUp(e, { close: () => emit('close'), togglePlay: () => {} })
    onMounted(() => window.addEventListener('mouseup', onAuxMouseUp, true))
    onBeforeUnmount(() => {
      window.removeEventListener('mouseup', onAuxMouseUp, true)
      unmounts.push(props.animeId)
    })
    return () => h('div', { class: 'player-stub' })
  }
})

function payload(animeId: number, overrides: Partial<PlayerPayload> = {}): PlayerPayload {
  return {
    filePath: `/tmp/${animeId}.mp4`,
    streamUrl: '',
    subtitleContent: '',
    animeName: `Title ${animeId}`,
    episodeLabel: '3',
    availableStreams: [],
    translationId: 91,
    translations: [{ id: 91, label: 'Sub', type: 'subRu', height: 720 }],
    downloadedTrIds: [91],
    allEpisodes: [],
    episodeIndex: 0,
    animeId,
    malId: animeId + 1000,
    ...overrides
  }
}

let pinia: Pinia

async function mountApp(): Promise<VueWrapper> {
  const wrapper = shallowMount(App, {
    global: { plugins: [pinia], stubs: { PlayerView: PlayerViewStub } }
  })
  await flushPromises()
  return wrapper
}

// The nav gate is a module singleton on `performance.now()`: each test starts
// well past the last one's window.
let clock = 0
beforeEach(() => {
  installApi()
  pinia = createPinia()
  setActivePinia(pinia)
  mounts = []
  unmounts = []
  clock += 10_000
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.spyOn(console, 'debug').mockImplementation(() => {})
})

describe('App.vue — one PlayerView per open request (#790)', () => {
  it('a second open while a player is up unmounts the first instance and mounts a new one', async () => {
    const wrapper = await mountApp()
    const player = usePlayerStore()

    player.openPlayer(payload(7201))
    await flushPromises()
    expect(mounts).toEqual([7201])

    player.openPlayer(payload(7202, { episodeIndex: 2, translationId: 92 }))
    await flushPromises()

    // On a props patch this is mounts [7201], unmounts [] — one instance whose
    // animeId now reads 7202 while it still plays 7201's video.
    expect(mounts).toEqual([7201, 7202])
    expect(unmounts).toEqual([7201])
    expect(wrapper.findAllComponents(PlayerViewStub)).toHaveLength(1)
    expect(wrapper.findComponent(PlayerViewStub).props('animeId')).toBe(7202)
    wrapper.unmount()
  })

  it('an identical payload opened twice still mounts twice', async () => {
    const wrapper = await mountApp()
    const player = usePlayerStore()

    // A key built from the payload (anime id + episode + file) would hold here
    // and drop the second open.
    player.openPlayer(payload(7201))
    await flushPromises()
    player.openPlayer(payload(7201))
    await flushPromises()

    expect(mounts).toEqual([7201, 7201])
    expect(unmounts).toEqual([7201])
    wrapper.unmount()
  })
})

describe('App.vue — a room joined before any player opens (#825)', () => {
  it('knows the room before the first player asks, so that mpv isn’t started in it', async () => {
    ;(window.api as unknown as Record<string, unknown>).syncplayGetStatus = async () => ({
      state: 'ready'
    })
    const wrapper = await mountApp()
    // Read as it is: `useSyncplayStore()` would create it here.
    expect(pinia.state.value.syncplay?.status).toEqual({ state: 'ready' })
    expect(useSyncplayStore().isActive).toBe(true)
    wrapper.unmount()
  })
})

describe('App.vue — the views behind an open player are inert (#790)', () => {
  it('marks exactly the Sidebar and .app-main, leaves the overlays above the player live, and clears on close', async () => {
    const wrapper = await mountApp()
    const player = usePlayerStore()
    expect(wrapper.element.querySelectorAll('[inert]')).toHaveLength(0)

    player.openPlayer(payload(7201))
    await flushPromises()

    // shallowMount stubs Sidebar too, so its fallthrough `inert` lands on the
    // stub's root, not on `aside.sidebar`.
    const sidebar = wrapper.findComponent({ name: 'Sidebar' }).element
    const appMain = wrapper.find('.app-main').element
    expect(Array.from(wrapper.element.querySelectorAll('[inert]'))).toEqual([sidebar, appMain])

    // The cleanup toast and modal paint above the player and must stay usable.
    cleanupPrompt!({ animeId: 7201, animeName: 'Title 7201', malId: 8201 })
    await flushPromises()
    const toast = wrapper.find('.cleanup-toast')
    expect(toast.exists()).toBe(true)
    expect(toast.element.closest('[inert]')).toBeNull()
    await wrapper.find('.cleanup-toast-btn.primary').trigger('click')
    await flushPromises()
    const modal = wrapper.findComponent({ name: 'CleanupModal' })
    expect(modal.exists()).toBe(true)
    expect(modal.element.closest('[inert]')).toBeNull()
    expect(wrapper.findComponent(PlayerViewStub).element.closest('[inert]')).toBeNull()

    player.closePlayer()
    await flushPromises()
    expect(wrapper.element.querySelectorAll('[inert]')).toHaveLength(0)
    wrapper.unmount()
  })
})

describe('App.vue — focus returns to the opener on close (#793 review)', () => {
  // The opener (an episode's Play button) sits in `.app-main`, which goes inert
  // while the player is open; a browser blurs it, so without a restore a
  // keyboard user lands on <body> after closing. happy-dom refuses focus()
  // inside an inert subtree (so a restore before the inert lifts stays on
  // <body>) but does not blur an element whose ancestor turns inert, so the
  // blur is done by hand.
  function opener(wrapper: VueWrapper, label: string): HTMLButtonElement {
    const button = document.createElement('button')
    button.textContent = label
    wrapper.find('.app-main').element.appendChild(button)
    return button
  }

  it('puts focus back on the element that had it when the player opened', async () => {
    const wrapper = shallowMount(App, {
      attachTo: document.body,
      global: { plugins: [pinia], stubs: { PlayerView: PlayerViewStub } }
    })
    await flushPromises()
    const player = usePlayerStore()
    const play = opener(wrapper, 'Play ep 3')
    play.focus()
    expect(document.activeElement).toBe(play)

    player.openPlayer(payload(7201))
    await flushPromises()
    play.blur()
    expect(document.activeElement).toBe(document.body)

    // A second open while the player is up keeps the first opener.
    player.openPlayer(payload(7202))
    await flushPromises()

    player.closePlayer()
    await flushPromises()
    expect(document.activeElement).toBe(play)
    wrapper.unmount()
  })

  it('leaves focus alone when the opener is gone by the time the player closes', async () => {
    const wrapper = shallowMount(App, {
      attachTo: document.body,
      global: { plugins: [pinia], stubs: { PlayerView: PlayerViewStub } }
    })
    await flushPromises()
    const player = usePlayerStore()
    const play = opener(wrapper, 'Play ep 3')
    play.focus()

    player.openPlayer(payload(7201))
    await flushPromises()
    play.remove()

    player.closePlayer()
    await flushPromises()
    expect(play.isConnected).toBe(false)
    expect(document.activeElement).toBe(document.body)
    wrapper.unmount()
  })

  // A dialog painted above the player (here App's own ffmpeg modal) sits
  // outside the inert subtree; if it holds focus when the player closes from
  // elsewhere, the restore must not pull focus behind it to the opener.
  it('leaves focus on a dialog above the player that holds it at close', async () => {
    const wrapper = shallowMount(App, {
      attachTo: document.body,
      global: { plugins: [pinia], stubs: { PlayerView: PlayerViewStub } }
    })
    await flushPromises()
    const player = usePlayerStore()
    const play = opener(wrapper, 'Play ep 3')
    play.focus()

    player.openPlayer(payload(7201))
    await flushPromises()
    play.blur()
    useSettingsStore().ffmpegError = 'install failed'
    await flushPromises()
    const dismiss = wrapper.find('.ffmpeg-dismiss').element as HTMLButtonElement
    expect(dismiss.closest('[inert]')).toBeNull()
    dismiss.focus()
    expect(document.activeElement).toBe(dismiss)

    player.closePlayer()
    await flushPromises()
    expect(document.activeElement).toBe(dismiss)
    wrapper.unmount()
  })
})

// #805: one press of mouse 4 with the player open closes the player and moves
// nothing else, whichever of its two events (renderer `mouseup`, main's
// `app-command`) lands first.
describe('App.vue — Back/Forward inputs and the player (#805)', () => {
  const mouse4 = (): void => {
    window.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true }))
  }

  // A failed assertion skips the test's own unmount; App's window listeners
  // must not leak into the next case.
  let mounted: VueWrapper | null = null
  afterEach(() => {
    mounted?.unmount()
    mounted = null
  })

  async function onTitle(): Promise<{
    wrapper: VueWrapper
    library: ReturnType<typeof useLibraryStore>
  }> {
    const wrapper = await mountApp()
    mounted = wrapper
    const library = useLibraryStore()
    library.navigate('search')
    library.openAnime(7201)
    await flushPromises()
    return { wrapper, library }
  }

  it('mouseup button 3 closes the player; the app-command that trails it within 300 ms is dropped', async () => {
    const { library } = await onTitle()
    const player = usePlayerStore()
    player.openPlayer(payload(7201))
    await flushPromises()

    mouse4()
    await flushPromises()
    expect(player.playerState).toBe(null)
    clock += 50
    navCommand!('back')
    await flushPromises()
    expect(library.currentView).toBe('search')
    expect(library.activeAnimeId).toBe(7201)

    // A later press is a press of its own.
    clock += 1000
    navCommand!('back')
    expect(library.activeAnimeId).toBe(null)
  })

  it('the reverse order: app-command first while the player is open, then mouseup button 3', async () => {
    const { library } = await onTitle()
    const player = usePlayerStore()
    player.openPlayer(payload(7201))
    await flushPromises()

    navCommand!('back')
    await flushPromises()
    expect(player.playerState).not.toBe(null)
    clock += 50
    mouse4()
    await flushPromises()
    expect(player.playerState).toBe(null)
    expect(library.locationKey).toBe('search:7201')
  })

  it('a `back` shortcut rebound to Alt+ArrowLeft moves one step on a title', async () => {
    const { library } = await onTitle()
    library.openAnime(7202)
    await flushPromises()
    useSettingsStore().shortcuts = { back: 'Alt+ArrowLeft' }
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        altKey: true,
        bubbles: true,
        cancelable: true
      })
    )
    await flushPromises()
    expect(library.locationKey).toBe('search:7201')
  })

  it('Alt+ArrowLeft / Alt+ArrowRight move through history', async () => {
    const { library } = await onTitle()
    const key = (k: string): void => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, altKey: true, bubbles: true, cancelable: true })
      )
    }
    key('ArrowLeft')
    expect(library.locationKey).toBe('search:')
    clock += 1000
    key('ArrowRight')
    expect(library.locationKey).toBe('search:7201')
  })
})
