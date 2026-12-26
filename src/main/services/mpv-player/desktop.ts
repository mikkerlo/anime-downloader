// What Chromium does for a `<video>` without being asked, and has to be done by
// hand for mpv (#836): keeping the display on, and the media keys. Chromium's
// own `mediaSession` needs an element that plays, and there is none.

import type { GlobalShortcut, PowerSaveBlocker } from 'electron'

export function createDisplayAwake(
  blocker: Pick<PowerSaveBlocker, 'start' | 'stop'>
): (on: boolean) => void {
  let id: number | null = null
  return (on) => {
    if (on === (id !== null)) return
    if (id === null) id = blocker.start('prevent-display-sleep')
    else {
      blocker.stop(id)
      id = null
    }
  }
}

const KEYS: Record<string, MpvMediaKey> = {
  MediaPlayPause: 'play-pause',
  MediaStop: 'stop',
  MediaNextTrack: 'next',
  MediaPreviousTrack: 'previous'
}

/** The keys go to no other app until the returned function is called. One that
 *  another app holds already is left with it. */
export function grabMediaKeys(
  shortcuts: Pick<GlobalShortcut, 'register' | 'unregister'>,
  onKey: (key: MpvMediaKey) => void
): () => void {
  const held = Object.keys(KEYS).filter((name) => shortcuts.register(name, () => onKey(KEYS[name])))
  return () => held.splice(0).forEach((name) => shortcuts.unregister(name))
}
