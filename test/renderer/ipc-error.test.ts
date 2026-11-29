import { describe, it, expect } from 'vitest'
import { ipcErrorText } from '../../src/renderer/src/lib/ipc-error'

// #781 review: the error lines read Electron's wrapped message, not the raw one.
describe('ipcErrorText', () => {
  it('drops Electron\'s wrapper and a bare "Error: " after it', () => {
    expect(
      ipcErrorText(new Error("Error invoking remote method 'search-anime': Error: HTTP 502"))
    ).toBe('HTTP 502')
  })

  it('keeps a named error’s name', () => {
    expect(
      ipcErrorText(
        new Error(
          "Error invoking remote method 'get-anime': TypeError: json.data.episodes is not iterable"
        )
      )
    ).toBe('TypeError: json.data.episodes is not iterable')
  })

  it('leaves an unwrapped message, and a non-Error, as they are', () => {
    expect(ipcErrorText(new Error('Error: kept'))).toBe('Error: kept')
    expect(ipcErrorText('plain string')).toBe('plain string')
  })
})
