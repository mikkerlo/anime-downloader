// Global keyboard-shortcut composable (Phase 4 slice 4e, #111).
//
// Subscribes a window-level keydown listener that matches `settingsStore.shortcuts`
// (resolved bindings from the user's preferences) and dispatches a small set of
// app-wide actions: "back" (Back in history from a title page, #805), "focusSearch"
// (navigate to search + focus its input), "goDownloads".
//
// Lives outside App.vue so the routing root can stay short. The caller passes
// the actions object so the composable doesn't have to reach into stores
// directly — keeping the composable independently testable.

import { onBeforeUnmount, onMounted } from 'vue'
import type { Ref } from 'vue'
import { isKey, typesText } from '../lib/key-name'
import { isTextEntry } from '../lib/text-entry'

// Module is imported transitively by composable tests under
// `environment: 'node'`, where `navigator` may be undefined — guard the
// platform probe rather than crashing at import time.
export const isMac =
  typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC')

export function matchesBinding(e: KeyboardEvent, binding: string): boolean {
  const parts = binding.split('+')
  const key = parts[parts.length - 1]
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase())

  const needCtrl = mods.includes('ctrl')
  const needMeta = mods.includes('meta')
  const needCmdOrCtrl = mods.includes('cmdorctrl')
  const needShift = mods.includes('shift')
  const needAlt = mods.includes('alt')

  const wantCtrl = needCtrl || (needCmdOrCtrl && !isMac)
  const wantMeta = needMeta || (needCmdOrCtrl && isMac)

  if (e.ctrlKey !== wantCtrl) return false
  if (e.metaKey !== wantMeta) return false
  if (e.shiftKey !== needShift) return false
  if (e.altKey !== needAlt) return false

  return isKey(e, key)
}

export type ShortcutAction = 'back' | 'focusSearch' | 'goDownloads'

export type ShortcutContext = {
  /** Resolved binding map from settings (action name → "Ctrl+Shift+K" form). */
  bindings: Ref<Record<string, string>>
  /** When non-null, the keyboard handler is bypassed entirely (e.g. player overlay). */
  suppressWhen: Ref<unknown>
  /** Action dispatcher — in a text field, `back` and any key that would type are left alone. */
  onAction: (action: ShortcutAction) => void
}

export function useKeyboardShortcuts({ bindings, suppressWhen, onAction }: ShortcutContext): void {
  function handleKeydown(e: KeyboardEvent): void {
    if (suppressWhen.value) return

    const inField = isTextEntry(e.target)
    const typing = inField && typesText(e) && !(e.ctrlKey || e.metaKey || e.altKey)
    if (typing) return

    for (const [action, binding] of Object.entries(bindings.value)) {
      if (!binding) continue
      if (!matchesBinding(e, binding)) continue
      if (action === 'back' && inField) continue
      e.preventDefault()
      onAction(action as ShortcutAction)
      return
    }
  }

  onMounted(() => {
    window.addEventListener('keydown', handleKeydown)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('keydown', handleKeydown)
  })
}
