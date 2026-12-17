// The player's mouse buttons, on a capture-phase window `mouseup`: mouse 4
// (`button` 3) closes the player (or leaves fullscreen first), the middle
// button toggles play. Both stop the event before App's history inputs see it.
//
// Mouse 4 goes through the history inputs' gate (#805): on Windows the same
// press can also arrive as an `app-command` just after the player closed, and
// the gate drops that one so the page under the player doesn't move too.

import { navInputGate, type NavInputGate } from './nav-input-gate'

export function playerAuxMouseUp(
  e: MouseEvent,
  actions: { close: () => void; togglePlay: () => void },
  gate: NavInputGate = navInputGate
): void {
  if (e.button === 3) {
    e.stopImmediatePropagation()
    e.preventDefault()
    if (!gate.accept('back', 'mouse')) return
    actions.close()
  } else if (e.button === 1) {
    e.stopImmediatePropagation()
    e.preventDefault()
    actions.togglePlay()
  }
}
