// Scroll restoration on Back/Forward (#805), on a page's scroll root.
//
// While the page is mounted it registers a scrollTop getter under its location
// key, which the library store reads when the page is left. When a history move
// lands on the page, the scrollTop parked for it is applied once the content is
// tall enough: the views fill in asynchronously, so a ResizeObserver watches the
// root and its children. It gives up after GIVE_UP_MS (clamping to what exists),
// or at the user's first wheel, key or pointer press, so a late apply never
// yanks a page the user has started scrolling. A fresh navigation parks nothing.
//
// The key is reactive because AnimeDetailView is keyed by its title alone:
// moving between the same title in two views (`search:1` ↔ `library:1`) keeps
// the instance, so arrival is a key change, not a mount.

import { onBeforeUnmount, onMounted, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'
import { useLibraryStore } from '../stores/library'

export const GIVE_UP_MS = 2000

const USER_INPUTS = ['wheel', 'keydown', 'pointerdown'] as const

function applyWhenReady(elRef: Ref<HTMLElement | null>, top: number): () => void {
  let finished = false
  let resize: ResizeObserver | null = null
  let mutations: MutationObserver | null = null

  function finish(): void {
    if (finished) return
    finished = true
    clearTimeout(timer)
    stopWatch()
    resize?.disconnect()
    mutations?.disconnect()
    for (const type of USER_INPUTS) window.removeEventListener(type, finish, true)
  }

  function tryApply(): void {
    const el = elRef.value
    if (finished || !el) return
    if (el.scrollHeight - el.clientHeight >= top) {
      el.scrollTop = top
      finish()
    }
  }

  function attach(el: HTMLElement | null): void {
    resize?.disconnect()
    mutations?.disconnect()
    if (!el || finished) return
    tryApply()
    if (finished) return
    if (typeof ResizeObserver !== 'undefined') {
      resize = new ResizeObserver(tryApply)
      resize.observe(el)
      for (const child of Array.from(el.children)) resize.observe(child)
    }
    if (typeof MutationObserver !== 'undefined') {
      mutations = new MutationObserver((records) => {
        for (const r of records)
          for (const node of Array.from(r.addedNodes))
            if (node instanceof Element) resize?.observe(node)
        tryApply()
      })
      mutations.observe(el, { childList: true })
    }
  }

  const timer = setTimeout(() => {
    const el = elRef.value
    if (el && !finished)
      el.scrollTop = Math.min(top, Math.max(0, el.scrollHeight - el.clientHeight))
    finish()
  }, GIVE_UP_MS)
  for (const type of USER_INPUTS) window.addEventListener(type, finish, true)
  const stopWatch = watch(elRef, attach, { flush: 'post' })
  attach(elRef.value)
  return finish
}

export function useScrollRestoration(
  elRef: Ref<HTMLElement | null>,
  pageKey: MaybeRefOrGetter<string>
): void {
  const library = useLibraryStore()
  let unregister: (() => void) | null = null
  let cancel: (() => void) | null = null

  function bind(key: string): void {
    unregister?.()
    unregister = library.registerScrollRoot(key, () => elRef.value?.scrollTop ?? null)
  }

  function arrive(key: string): void {
    const top = library.takeArrivalScroll(key)
    if (top == null) return
    cancel?.()
    cancel = applyWhenReady(elRef, top)
  }

  onMounted(() => {
    const key = toValue(pageKey)
    bind(key)
    if (key === library.locationKey) arrive(key)
  })

  watch(
    () => [toValue(pageKey), library.locationKey] as const,
    ([key, shown], [prevKey]) => {
      if (key !== prevKey) bind(key)
      if (key === shown) arrive(key)
      else {
        cancel?.()
        cancel = null
      }
    },
    { flush: 'post' }
  )

  onBeforeUnmount(() => {
    unregister?.()
    cancel?.()
  })
}
