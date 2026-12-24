// The layout-independent name of a pressed key.
//
// `KeyboardEvent.key` is what the active layout types: on a Russian layout the
// K key reports `л`, so a shortcut compared against `key` alone stops working
// when the user switches language. `code` names the physical key instead, but on
// Dvorak or AZERTY it is not the letter printed on it. So a key the layout maps
// to a Latin letter keeps that letter, and any other falls back to its US name.
// Except punctuation on a letter key: AZERTY types `,` where the US has M, and
// that press is a comma, not a second M.

const US_PUNCTUATION: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/'
}

/** What `key` holds when an IME or a dead key takes the press. */
const NO_CHARACTER = new Set(['Process', 'Dead', 'Unidentified'])

type KeyPress = Pick<KeyboardEvent, 'key'> & Partial<Pick<KeyboardEvent, 'code'>>

/** `K`, `1`, `[`, `ArrowLeft`: letters are upper case, named keys are unchanged. */
export function keyName({ key, code = '' }: KeyPress): string {
  if (key.length !== 1 && !NO_CHARACTER.has(key)) return key
  if (/^[a-z]$/i.test(key)) return key.toUpperCase()
  const physical = /^(?:Key([A-Z])|Digit(\d))$/.exec(code)
  if (physical?.[1] && /^[!-~]$/.test(key)) return key
  if (physical) return physical[1] ?? physical[2]
  return US_PUNCTUATION[code] ?? key.toUpperCase()
}

/** Whether the press is the key a binding names, as typed or by its US name. */
export function isKey(e: KeyPress, name: string): boolean {
  const wanted = name.toLowerCase()
  return (
    e.key.toLowerCase() === wanted ||
    keyName(e).toLowerCase() === wanted ||
    // `Backquote` is the one binding stored by its code (the "Shader: Off" default).
    (wanted === 'backquote' && e.code === 'Backquote')
  )
}
