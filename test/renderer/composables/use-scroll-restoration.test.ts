// @vitest-environment happy-dom
// #805: a page's scroll position is saved when it is left and restored on a
// history move back to it. happy-dom has no layout, so scrollHeight and
// clientHeight are stubbed and ResizeObserver is a recording fake; the real
// check is `e2e/history-navigation.spec.ts`.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  GIVE_UP_MS,
  useScrollRestoration
} from '../../../src/renderer/src/composables/use-scroll-restoration'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'

let observers: { cb: () => void; targets: Element[] }[]
let wrappers: VueWrapper[]

class FakeResizeObserver {
  private entry: { cb: () => void; targets: Element[] }
  constructor(cb: () => void) {
    this.entry = { cb, targets: [] }
    observers.push(this.entry)
  }
  observe(el: Element): void {
    this.entry.targets.push(el)
  }
  disconnect(): void {
    observers.splice(observers.indexOf(this.entry), 1)
  }
}

function resize(): void {
  for (const o of [...observers]) o.cb()
}

/** A scroll root whose layout the test sets. */
function sized(el: HTMLElement, scrollHeight: number, clientHeight = 500): void {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight })
}

function page(key: string | (() => string)): { wrapper: VueWrapper; el: () => HTMLElement } {
  const root = ref<HTMLElement | null>(null)
  const Page = defineComponent({
    setup() {
      useScrollRestoration(root, key)
      return () => h('div', { ref: root, class: 'body' }, [h('div', { class: 'content' })])
    }
  })
  const wrapper = mount(Page, { attachTo: document.body })
  wrappers.push(wrapper)
  return { wrapper, el: () => root.value! }
}

beforeEach(() => {
  setActivePinia(createPinia())
  observers = []
  wrappers = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
})

afterEach(() => {
  for (const w of wrappers) w.unmount()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useScrollRestoration (#805)', () => {
  it("reports the root's scrollTop while the page is shown", async () => {
    const library = useLibraryStore()
    library.navigate('search')
    const { el } = page('search:')
    sized(el(), 3000)
    el().scrollTop = 900
    library.openAnime(1)
    library.goBack()
    expect(library.takeArrivalScroll('search:')).toBe(900)
  })

  it('applies a parked value only once the content is tall enough', async () => {
    const library = useLibraryStore()
    library.navigate('library')
    const first = page('library:')
    sized(first.el(), 3000)
    first.el().scrollTop = 1200
    library.openAnime(1)
    first.wrapper.unmount()
    wrappers.splice(wrappers.indexOf(first.wrapper), 1)

    library.goBack()
    const { el } = page('library:')
    sized(el(), 900)
    await flushPromises()
    resize()
    expect(el().scrollTop).toBe(0)
    expect(observers[0].targets).toContain(el())

    sized(el(), 2000)
    resize()
    expect(el().scrollTop).toBe(1200)
    expect(observers).toHaveLength(0)
  })

  it('a wheel before the content grows cancels it', async () => {
    const library = useLibraryStore()
    library.navigate('library')
    const first = page('library:')
    sized(first.el(), 3000)
    first.el().scrollTop = 1200
    library.openAnime(1)
    first.wrapper.unmount()
    wrappers.splice(wrappers.indexOf(first.wrapper), 1)

    library.goBack()
    const { el } = page('library:')
    sized(el(), 900)
    await flushPromises()
    window.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }))
    sized(el(), 2000)
    resize()
    expect(el().scrollTop).toBe(0)
  })

  it('gives up after 2 s and clamps to the maximum', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const library = useLibraryStore()
    library.navigate('library')
    const first = page('library:')
    sized(first.el(), 3000)
    first.el().scrollTop = 1200
    library.openAnime(1)
    first.wrapper.unmount()
    wrappers.splice(wrappers.indexOf(first.wrapper), 1)

    library.goBack()
    const { el } = page('library:')
    sized(el(), 1300)
    await nextTick()
    resize()
    vi.advanceTimersByTime(GIVE_UP_MS - 1)
    expect(el().scrollTop).toBe(0)
    vi.advanceTimersByTime(1)
    expect(el().scrollTop).toBe(800)
  })

  it('a v-show page restores when it is shown again, without a remount', async () => {
    const library = useLibraryStore()
    library.navigate('search')
    const { el } = page('search:')
    sized(el(), 3000)
    el().scrollTop = 700
    library.openAnime(1)
    await flushPromises()
    el().scrollTop = 0
    library.goBack()
    await flushPromises()
    expect(el().scrollTop).toBe(700)
  })

  it('a fresh navigation back to the page restores nothing', async () => {
    const library = useLibraryStore()
    library.navigate('search')
    const { el } = page('search:')
    sized(el(), 3000)
    el().scrollTop = 700
    library.navigate('library')
    el().scrollTop = 0
    library.navigate('search')
    await flushPromises()
    expect(el().scrollTop).toBe(0)
  })

  it('the same title in two views: a key change without a remount re-registers and restores', async () => {
    const library = useLibraryStore()
    library.navigate('search')
    library.openAnime(1)
    // AnimeDetailView's key: the view it is shown in, and its title.
    const { el, wrapper } = page(() => `${library.currentView}:1`)
    sized(el(), 4000)
    el().scrollTop = 1500
    library.openAnimeIn('library', 1)
    await flushPromises()
    expect(library.locationKey).toBe('library:1')
    el().scrollTop = 300

    library.goBack()
    await flushPromises()
    expect(wrappers).toEqual([wrapper])
    expect(el().scrollTop).toBe(1500)

    // Forward restores what Library's entry saved when it was left.
    library.goForward()
    await flushPromises()
    expect(el().scrollTop).toBe(300)
  })
})
