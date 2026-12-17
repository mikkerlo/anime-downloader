// A key target that takes typing: SELECT, TEXTAREA, contentEditable, and any
// INPUT except a range slider (#803: the player's seek bar and volume slider
// keep the arrow keys). One rule for the player's keys and App's Back/Forward
// keys (#805), so the two can't drift.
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
