// @vitest-environment happy-dom
//
// #790 — a second `openPlayer()` while a player is open used to patch the live
// PlayerView's props instead of mounting a new one. The instance kept playing
// the first title's video while every save it made read the new title's
// `animeId` / `malId`. PlayerView has no mount harness
// (`player-lifecycle-scope.test.ts`), so this pins the mount mechanism at the
// App.vue seam with a recording stub in its place, and the focus half
// (`inert` on the views behind the player) as attributes. happy-dom reflects
// `inert` but does not apply its focus rules; `e2e/player-reopen.spec.ts`
// covers Tab.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { defineComponent, h, onBeforeUnmount } from 'vue'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import App from '../../../src/renderer/src/App.vue'
import { usePlayerStore, type PlayerPayload } from '../../../src/renderer/src/stores/player'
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

function installApi(): void {
  cleanupPrompt = null
  const target: Record<string, unknown> = {
    onCleanupPrompt: (cb: typeof cleanupPrompt) => {
      cleanupPrompt = cb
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

const PlayerViewStub = defineComponent({
  name: 'PlayerView',
  inheritAttrs: false,
  props: { animeId: { type: Number, required: true } },
  setup(props) {
    mounts.push(props.animeId)
    onBeforeUnmount(() => unmounts.push(props.animeId))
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

beforeEach(() => {
  installApi()
  pinia = createPinia()
  setActivePinia(pinia)
  mounts = []
  unmounts = []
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
