// Hold Shift to see a title's next name (#859). App listens once
// (`useTitlePeek`); one ref holds the card whose name is swapped, and each
// `TitleName` compares its own card with it, so only those that change render.
//
// The target is a card (an element with `data-peek`), not a title: one title
// can be on a screen twice.
//
// The name stays until Shift is released, also when the pointer leaves: a name
// of another length can move the card from under the pointer, and it must not
// flicker back. So only `pointermove` counts, which a layout change under a
// still pointer doesn't send (it does send `pointerover`).

import { onBeforeUnmount, onMounted, readonly, shallowRef, watch, type Ref } from 'vue'
import { isTextEntry } from '../lib/text-entry'

/** In a text field Shift may start a capital, whose key comes sooner than this. */
const TYPING_DELAY_MS = 150

const target = shallowRef<Element | null>(null)

/** The card that shows its next name, or null. */
export const peekedCard = readonly(target) as Readonly<Ref<Element | null>>

export function cardOf(el: EventTarget | null): Element | null {
  return el instanceof Element ? el.closest('[data-peek]') : null
}

/** App's listeners. `suppressWhen`: the player is open, where Shift+arrows change the episode. */
export function useTitlePeek({ suppressWhen }: { suppressWhen: Ref<unknown> }): void {
  // Shift is down, and nothing has ended the peek since it was pressed.
  let held = false
  let pointer: { x: number; y: number } | null = null
  // The pointer moved over a card since the last key: in a text field, only
  // then is Shift about the card and not about a capital letter.
  let movedOverCard = false
  // The last input other than Shift: a keyboard user's card is the focused one.
  let byKeyboard = false
  let waiting: ReturnType<typeof setTimeout> | undefined

  function end(): void {
    held = false
    clearTimeout(waiting)
    waiting = undefined
    target.value = null
  }

  // Read at the press, not remembered: a scroll or new results change what is
  // under a pointer that didn't move.
  function hoveredCard(): Element | null {
    return pointer ? cardOf(document.elementFromPoint(pointer.x, pointer.y)) : null
  }

  function onKeydown(e: KeyboardEvent): void {
    if (e.key !== 'Shift') {
      end()
      movedOverCard = false
      byKeyboard = true
      return
    }
    if (e.repeat || suppressWhen.value || e.ctrlKey || e.altKey || e.metaKey) return
    const typing = isTextEntry(document.activeElement)
    held = true
    if (typing) {
      if (!movedOverCard) return
      clearTimeout(waiting)
      waiting = setTimeout(() => {
        waiting = undefined
        target.value = hoveredCard()
      }, TYPING_DELAY_MS)
      return
    }
    const focused = byKeyboard ? cardOf(document.activeElement) : null
    target.value = focused ?? hoveredCard()
  }

  function onKeyup(e: KeyboardEvent): void {
    if (e.key === 'Shift') end()
  }

  function onPointer(e: PointerEvent): void {
    // Also a release the page never saw.
    if (!e.shiftKey) end()
  }

  function onPointermove(e: PointerEvent): void {
    onPointer(e)
    pointer = { x: e.clientX, y: e.clientY }
    byKeyboard = false
    const card = cardOf(e.target)
    if (!card) return
    movedOverCard = true
    if (held && !waiting) target.value = card
  }

  function onPointerleave(): void {
    pointer = null
  }

  function onFocusin(e: FocusEvent): void {
    if (isTextEntry(e.target)) end()
  }

  function onVisibility(): void {
    if (document.hidden) end()
  }

  watch(suppressWhen, (on) => {
    if (on) end()
  })

  // Captured: a view that stops a key's propagation must not leave the peek on.
  onMounted(() => {
    window.addEventListener('keydown', onKeydown, true)
    window.addEventListener('keyup', onKeyup, true)
    window.addEventListener('pointermove', onPointermove, true)
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('focusin', onFocusin, true)
    window.addEventListener('blur', end)
    document.addEventListener('visibilitychange', onVisibility)
    document.documentElement.addEventListener('pointerleave', onPointerleave)
  })
  onBeforeUnmount(() => {
    end()
    window.removeEventListener('keydown', onKeydown, true)
    window.removeEventListener('keyup', onKeyup, true)
    window.removeEventListener('pointermove', onPointermove, true)
    window.removeEventListener('pointerdown', onPointer, true)
    window.removeEventListener('focusin', onFocusin, true)
    window.removeEventListener('blur', end)
    document.removeEventListener('visibilitychange', onVisibility)
    document.documentElement.removeEventListener('pointerleave', onPointerleave)
  })
}
