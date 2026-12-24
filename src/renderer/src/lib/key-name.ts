// The layout-independent name of a pressed key.
//
// `KeyboardEvent.key` is what the active layout types: on a Russian layout the
// K key reports `л`, so a shortcut compared against `key` alone stops working
// when the user switches language. `code` names the physical key instead, but on
// Dvorak or AZERTY it is not the letter printed on it. So a key the layout maps
// to a Latin letter keeps that letter, and any other falls back to its US name.
// The same goes for ASCII punctuation off the digit row: AZERTY types `,` where
// the US has M and `;` where it has the comma, and those are two keys. Only the
// shifted half of a US pair is folded, so Shift+[ is `[` and not `{`. A digit-row
// key is always its digit, which is what makes Ctrl+1 work on AZERTY.

/** Each US punctuation key: unshifted, then shifted. */
const US_PUNCTUATION: Record<string, string> = {
  Backquote: '`~',
  Minus: '-_',
  Equal: '=+',
  BracketLeft: '[{',
  BracketRight: ']}',
  Backslash: '\\|',
  Semicolon: ';:',
  Quote: '\'"',
  Comma: ',<',
  Period: '.>',
  Slash: '/?'
}

/** What `key` holds when an IME or a dead key takes the press. */
const NO_CHARACTER = new Set(['Process', 'Dead', 'Unidentified'])

type KeyPress = Pick<KeyboardEvent, 'key'> & Partial<Pick<KeyboardEvent, 'code'>>

/** `K`, `1`, `[`, `ArrowLeft`: letters are upper case, named keys are unchanged. */
export function keyName({ key, code = '' }: KeyPress): string {
  if (key.length !== 1 && !NO_CHARACTER.has(key)) return key
  if (/^[a-z]$/i.test(key)) return key.toUpperCase()
  const digit = /^Digit(\d)$/.exec(code)?.[1]
  if (digit) return digit
  const pair = US_PUNCTUATION[code]
  if (/^[!-~]$/.test(key) && !pair?.includes(key)) return key
  return pair?.[0] ?? /^Key([A-Z])$/.exec(code)?.[1] ?? key.toUpperCase()
}

/** Whether the press can put text in a field, by itself or through an IME. */
export function typesText({ key }: KeyPress): boolean {
  return key.length === 1 || NO_CHARACTER.has(key)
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
