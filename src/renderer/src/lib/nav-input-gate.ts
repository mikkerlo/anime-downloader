// One press, one move (#805). On Windows a mouse's side button can arrive as
// both a renderer `mouseup` and a main-process `app-command`, in either order.
// The gate drops a same-direction intent from a different source inside the
// window; two real presses from one source still move twice.

export type NavInputSource = 'keyboard' | 'mouse' | 'app-command'

export interface NavInputGate {
  accept(dir: NavDirection, source: NavInputSource): boolean
}

export function createNavInputGate({
  windowMs = 300,
  now = () => performance.now()
}: { windowMs?: number; now?: () => number } = {}): NavInputGate {
  let last: { dir: NavDirection; source: NavInputSource; at: number } | null = null
  return {
    accept(dir, source) {
      const at = now()
      if (last && last.dir === dir && last.source !== source && at - last.at < windowMs) {
        return false
      }
      last = { dir, source, at }
      return true
    }
  }
}

/** Shared by App's inputs and the player's mouse-4 close. */
export const navInputGate = createNavInputGate()
