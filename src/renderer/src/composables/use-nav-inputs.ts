// Back/Forward inputs (#805): fixed, browser-style bindings, not rebindable.
//
// - Keyboard: Alt+ArrowLeft / Alt+ArrowRight on Windows and Linux; Cmd+[ / Cmd+]
//   and Cmd+ArrowLeft / Cmd+ArrowRight on macOS (Option+arrow is word-jump there).
//   Skipped in a text entry (a focused field owns its keys), on a key repeat
//   (every step can remount a view and fire a request), and on a keydown a
//   listener before this one already handled: App calls this after
//   `useKeyboardShortcuts`, so a `back` rebound to Alt+ArrowLeft moves once.
// - Mouse buttons 4 and 5: a window `mouseup` with `button` 3 / 4.
// - `nav:command`: main's `app-command` (Browser Back/Forward keys, and mice
//   whose side buttons arrive only that way).
//
// While `suppressWhen` is truthy (the player is open) every input is a no-op,
// and that check runs before the gate: a suppressed `app-command` recorded in
// the gate would drop the player's own mouse-4 close that follows it.

import { onBeforeUnmount, onMounted, type Ref } from 'vue'
import { isMac as IS_MAC } from './keyboard-shortcuts'
import { navInputGate, type NavInputGate, type NavInputSource } from '../lib/nav-input-gate'

export type NavInputsContext = {
  suppressWhen: Ref<unknown>
  onNav: (dir: NavDirection) => void
  gate?: NavInputGate
  isMac?: boolean
}

/** The player keyboard's predicate (`use-player-keyboard.ts`): a field that takes typing. */
export function isTextEntry(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  const tag = el?.tagName
  return (
    tag === 'SELECT' ||
    tag === 'TEXTAREA' ||
    !!el?.isContentEditable ||
    (tag === 'INPUT' && (el as HTMLInputElement).type !== 'range')
  )
}

export function keyToNav(e: KeyboardEvent, mac: boolean): NavDirection | null {
  if (e.shiftKey || e.ctrlKey) return null
  if (mac) {
    if (!e.metaKey || e.altKey) return null
    if (e.key === '[' || e.key === 'ArrowLeft') return 'back'
    if (e.key === ']' || e.key === 'ArrowRight') return 'forward'
    return null
  }
  if (!e.altKey || e.metaKey) return null
  if (e.key === 'ArrowLeft') return 'back'
  if (e.key === 'ArrowRight') return 'forward'
  return null
}

/** The shortcut a Back/Forward tooltip names. */
export function navShortcutLabel(dir: NavDirection, mac = IS_MAC): string {
  if (mac) return dir === 'back' ? '⌘[' : '⌘]'
  return dir === 'back' ? 'Alt+←' : 'Alt+→'
}

export function useNavInputs({
  suppressWhen,
  onNav,
  gate = navInputGate,
  isMac = IS_MAC
}: NavInputsContext): void {
  function dispatch(dir: NavDirection, source: NavInputSource): void {
    const accepted = gate.accept(dir, source)
    console.debug(`[nav] ${source} ${dir}${accepted ? '' : ' (dropped)'}`)
    if (accepted) onNav(dir)
  }

  function onKeydown(e: KeyboardEvent): void {
    if (suppressWhen.value) return
    if (e.defaultPrevented || e.repeat || isTextEntry(e.target)) return
    const dir = keyToNav(e, isMac)
    if (!dir) return
    e.preventDefault()
    dispatch(dir, 'keyboard')
  }

  function onMouseUp(e: MouseEvent): void {
    if (suppressWhen.value) return
    const dir = e.button === 3 ? 'back' : e.button === 4 ? 'forward' : null
    if (!dir) return
    e.preventDefault()
    dispatch(dir, 'mouse')
  }

  function onCommand(dir: NavDirection): void {
    if (suppressWhen.value) return
    dispatch(dir, 'app-command')
  }

  let unsubscribe: Unsubscribe | null = null

  onMounted(() => {
    window.addEventListener('keydown', onKeydown)
    window.addEventListener('mouseup', onMouseUp)
    unsubscribe = window.api.onNavCommand(onCommand)
  })

  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown)
    window.removeEventListener('mouseup', onMouseUp)
    unsubscribe?.()
    unsubscribe = null
  })
}
