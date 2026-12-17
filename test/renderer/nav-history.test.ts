// #805: the browser-style history model, without Pinia.
import { describe, it, expect } from 'vitest'
import {
  createNavHistory,
  locationKey,
  NAV_HISTORY_CAP,
  type NavLocation
} from '../../src/renderer/src/lib/nav-history'

const A: NavLocation = { view: 'search', animeId: 1 }
const B: NavLocation = { view: 'search', animeId: 2 }
const C: NavLocation = { view: 'library', animeId: null }
const D: NavLocation = { view: 'home', animeId: 3 }
const HOME: NavLocation = { view: 'home', animeId: null }

const at = (h: ReturnType<typeof createNavHistory>): NavLocation => {
  const { view, animeId } = h.current()
  return { view, animeId }
}

describe('createNavHistory (#805)', () => {
  it('starts on its initial location with nowhere to go', () => {
    const h = createNavHistory(HOME)
    expect(at(h)).toEqual(HOME)
    expect(h.canGoBack).toBe(false)
    expect(h.canGoForward).toBe(false)
    expect(h.back()).toBeNull()
    expect(h.forward()).toBeNull()
  })

  it('push A, B, C; back twice gives A; forward gives B', () => {
    const h = createNavHistory(A)
    h.push({ ...B })
    h.push({ ...C })
    expect(h.canGoBack).toBe(true)
    expect(h.canGoForward).toBe(false)

    expect(h.back()).toMatchObject(B)
    expect(h.canGoBack).toBe(true)
    expect(h.canGoForward).toBe(true)
    expect(h.back()).toMatchObject(A)
    expect(h.canGoBack).toBe(false)
    expect(h.canGoForward).toBe(true)
    expect(h.back()).toBeNull()

    expect(h.forward()).toMatchObject(B)
    expect(at(h)).toEqual(B)
    expect(h.canGoBack).toBe(true)
    expect(h.canGoForward).toBe(true)
  })

  it('a new push after back() drops the forward entries', () => {
    const h = createNavHistory(A)
    h.push({ ...B })
    h.push({ ...C })
    h.back()
    expect(h.push({ ...D })).toBe(true)
    expect(h.entries.map((e) => locationKey(e))).toEqual(['search:1', 'search:2', 'home:3'])
    expect(h.index).toBe(2)
    expect(h.canGoForward).toBe(false)
  })

  it('pushing the current location is a no-op and keeps forward', () => {
    const h = createNavHistory(A)
    h.push({ ...B })
    h.push({ ...C })
    h.back()
    expect(h.push({ ...B })).toBe(false)
    expect(h.entries).toHaveLength(3)
    expect(h.index).toBe(1)
    expect(h.canGoForward).toBe(true)
    expect(h.forward()).toMatchObject(C)
  })

  it(`caps at ${NAV_HISTORY_CAP}, dropping the oldest`, () => {
    expect(NAV_HISTORY_CAP).toBe(50)
    const h = createNavHistory(HOME)
    for (let i = 1; i <= 60; i++) h.push({ view: 'search', animeId: i })
    expect(h.entries).toHaveLength(50)
    expect(h.index).toBe(49)
    expect(at(h)).toEqual({ view: 'search', animeId: 60 })
    for (let i = 0; i < 49; i++) expect(h.back()).not.toBeNull()
    expect(at(h)).toEqual({ view: 'search', animeId: 11 })
    expect(h.back()).toBeNull()
  })

  it('latest(loc) is the newest entry at a location, forward ones included', () => {
    const h = createNavHistory(HOME)
    h.push({ ...A, scrollTop: 1 })
    h.push({ ...C })
    h.push({ ...A, scrollTop: 2 })
    h.push({ ...D })
    h.back()
    h.back()
    expect(h.latest(A)?.scrollTop).toBe(2)
    expect(h.latest(B)).toBeNull()
  })

  it('patchCurrent writes restore data onto the current entry only', () => {
    const h = createNavHistory(A)
    h.push({ ...B })
    h.patchCurrent({ scrollTop: 800, armed: true })
    expect(h.current()).toEqual({ ...B, scrollTop: 800, armed: true })
    expect(h.back()).toEqual(A)
  })
})
