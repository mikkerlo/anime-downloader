import { describe, expect, it } from 'vitest'
import { isKey, keyName } from '../../../src/renderer/src/lib/key-name'

describe('keyName', () => {
  it.each([
    ['Russian K', { key: 'л', code: 'KeyK' }, 'K'],
    ['Russian F, shifted', { key: 'А', code: 'KeyF' }, 'F'],
    ['Russian [', { key: 'х', code: 'BracketLeft' }, '['],
    ['Greek M', { key: 'μ', code: 'KeyM' }, 'M'],
    ['AZERTY 1', { key: '&', code: 'Digit1' }, '1'],
    ['a key taken by an IME', { key: 'Process', code: 'KeyK' }, 'K'],
    ['macOS Option+K', { key: '˚', code: 'KeyK' }, 'K'],
    // Latin layouts keep the letter that is printed on the key.
    ['Dvorak: the key that types t', { key: 't', code: 'KeyK' }, 'T'],
    ['AZERTY: the key that types a', { key: 'a', code: 'KeyQ' }, 'A'],
    ['AZERTY: the comma on the US M key', { key: ',', code: 'KeyM' }, ','],
    ['AZERTY: that key, shifted', { key: '?', code: 'KeyM' }, '?'],
    ['AZERTY: the semicolon on the US comma key', { key: ';', code: 'Comma' }, ';'],
    ['AZERTY: a dead key', { key: 'Dead', code: 'BracketLeft' }, '['],
    ['US [, shifted', { key: '{', code: 'BracketLeft' }, '['],
    ['US 1, shifted', { key: '!', code: 'Digit1' }, '1'],
    ['Dvorak: the period on the US E key', { key: '.', code: 'KeyE' }, '.'],
    ['a named key', { key: 'ArrowLeft', code: 'ArrowLeft' }, 'ArrowLeft'],
    ['Space', { key: ' ', code: 'Space' }, ' ']
  ])('%s', (_name, press, expected) => {
    expect(keyName(press)).toBe(expected)
  })
})

describe('isKey', () => {
  it('matches the default "Shader: Off" binding, stored as Backquote', () => {
    expect(isKey({ key: '`', code: 'Backquote' }, 'Backquote')).toBe(true)
    expect(isKey({ key: 'ё', code: 'Backquote' }, 'Backquote')).toBe(true)
  })
  it('still matches a binding recorded as a non-Latin letter by an older version', () => {
    expect(isKey({ key: 'л', code: 'KeyK' }, 'Л')).toBe(true)
  })
  it('keeps the AZERTY comma and semicolon apart', () => {
    expect(isKey({ key: ';', code: 'Comma' }, ',')).toBe(false)
    expect(isKey({ key: ',', code: 'KeyM' }, ',')).toBe(true)
  })
  it('does not match the physical position on a Latin layout', () => {
    expect(isKey({ key: 't', code: 'KeyK' }, 'K')).toBe(false)
  })
})
