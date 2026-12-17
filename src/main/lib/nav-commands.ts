// A window's `app-command` (Windows, Linux) as a history move (#805): keyboard
// Browser Back/Forward keys, and mice whose side buttons arrive only that way.
export function appCommandToNav(cmd: string): NavDirection | null {
  if (cmd === 'browser-backward') return 'back'
  if (cmd === 'browser-forward') return 'forward'
  return null
}
