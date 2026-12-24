// @vitest-environment happy-dom
// #805: the Back/Forward inputs — keys, mouse buttons 4/5 and `nav:command` —
// through one gate, with the player and text fields left alone.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, ref, type Ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { useNavInputs } from '../../../src/renderer/src/composables/use-nav-inputs'
import { createNavInputGate, type NavInputGate } from '../../../src/renderer/src/lib/nav-input-gate'

let emitCommand: ((dir: NavDirection) => void) | null
let unsubscribe: ReturnType<typeof vi.fn>
let clock: number
let onNav: ReturnType<typeof vi.fn>
let suppress: Ref<unknown>
let wrapper: VueWrapper | null

function host(opts: { isMac?: boolean; gate?: NavInputGate } = {}): VueWrapper {
  const Host = defineComponent({
    setup() {
      useNavInputs({
        suppressWhen: suppress,
        onNav: onNav as unknown as (dir: NavDirection) => void,
        gate: opts.gate ?? createNavInputGate({ now: () => clock }),
        isMac: opts.isMac ?? false
      })
      return () => h('div', [h('input', { type: 'text' }), h('button', 'x')])
    }
  })
  wrapper = mount(Host, { attachTo: document.body })
  return wrapper
}

function key(
  k: string,
  mods: { alt?: boolean; meta?: boolean; shift?: boolean; ctrl?: boolean; repeat?: boolean } = {},
  target: EventTarget = document.body
): KeyboardEvent {
  const e = new KeyboardEvent('keydown', {
    key: k,
    altKey: !!mods.alt,
    metaKey: !!mods.meta,
    shiftKey: !!mods.shift,
    ctrlKey: !!mods.ctrl,
    repeat: !!mods.repeat,
    bubbles: true,
    cancelable: true
  })
  target.dispatchEvent(e)
  return e
}

function mouse(button: number): MouseEvent {
  const e = new MouseEvent('mouseup', { button, bubbles: true, cancelable: true })
  document.body.dispatchEvent(e)
  return e
}

beforeEach(() => {
  emitCommand = null
  unsubscribe = vi.fn()
  clock = 1000
  onNav = vi.fn()
  suppress = ref(null)
  wrapper = null
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  ;(window as unknown as { api: unknown }).api = {
    onNavCommand: (cb: (dir: NavDirection) => void) => {
      emitCommand = cb
      return unsubscribe
    }
  }
})

afterEach(() => {
  wrapper?.unmount()
  vi.restoreAllMocks()
})

describe('useNavInputs — keyboard (#805)', () => {
  it('Alt+ArrowLeft is back and Alt+ArrowRight is forward, and the default is prevented', () => {
    host()
    const e = key('ArrowLeft', { alt: true })
    clock += 1000
    key('ArrowRight', { alt: true })
    expect(onNav.mock.calls).toEqual([['back'], ['forward']])
    expect(e.defaultPrevented).toBe(true)
  })

  it('other modifiers and bare arrows are not history keys', () => {
    host()
    key('ArrowLeft')
    key('ArrowLeft', { alt: true, shift: true })
    key('ArrowLeft', { alt: true, ctrl: true })
    key('[', { meta: true })
    expect(onNav).not.toHaveBeenCalled()
  })

  it('macOS: Cmd+[ / Cmd+] and Cmd+arrows; Alt+ArrowLeft (Option, word-jump) does nothing', () => {
    host({ isMac: true })
    key('[', { meta: true })
    clock += 1000
    key(']', { meta: true })
    clock += 1000
    key('ArrowLeft', { meta: true })
    clock += 1000
    key('ArrowRight', { meta: true })
    clock += 1000
    key('ArrowLeft', { alt: true })
    expect(onNav.mock.calls).toEqual([['back'], ['forward'], ['back'], ['forward']])
  })

  it('macOS: Cmd+[ / Cmd+] on a Russian layout, where those keys type х / ъ', () => {
    host({ isMac: true })
    for (const [k, code] of [
      ['х', 'BracketLeft'],
      ['ъ', 'BracketRight']
    ]) {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: k,
          code,
          metaKey: true,
          bubbles: true,
          cancelable: true
        })
      )
      clock += 1000
    }
    expect(onNav.mock.calls).toEqual([['back'], ['forward']])
  })

  it('no hijack in text fields', () => {
    host()
    const targets: HTMLElement[] = []
    for (const type of ['text', 'search']) {
      const input = document.createElement('input')
      input.type = type
      targets.push(input)
    }
    targets.push(document.createElement('textarea'), document.createElement('select'))
    const editable = document.createElement('div')
    editable.contentEditable = 'true'
    // happy-dom does not derive isContentEditable from the attribute.
    Object.defineProperty(editable, 'isContentEditable', { value: true })
    targets.push(editable)
    for (const t of targets) {
      document.body.appendChild(t)
      const e = key('ArrowLeft', { alt: true }, t)
      expect(e.defaultPrevented).toBe(false)
      t.remove()
    }
    expect(onNav).not.toHaveBeenCalled()
    // A focused button is not a text field.
    key('ArrowLeft', { alt: true }, wrapper!.find('button').element)
    expect(onNav).toHaveBeenCalledTimes(1)
  })

  // The player keyboard's rule (`lib/text-entry.ts`, #803): a range slider is
  // not a text field, so it keeps the history keys as in a browser.
  it('a focused range slider is not a text field: Alt+ArrowLeft from it moves', () => {
    host()
    const slider = document.createElement('input')
    slider.type = 'range'
    document.body.appendChild(slider)
    const e = key('ArrowLeft', { alt: true }, slider)
    slider.remove()
    expect(onNav.mock.calls).toEqual([['back']])
    expect(e.defaultPrevented).toBe(true)
  })

  it('a key repeat gives no call', () => {
    host()
    key('ArrowLeft', { alt: true, repeat: true })
    expect(onNav).not.toHaveBeenCalled()
  })

  it('a keydown an earlier listener already handled gives no call', () => {
    const handled = (e: KeyboardEvent): void => e.preventDefault()
    window.addEventListener('keydown', handled, true)
    host()
    key('ArrowLeft', { alt: true })
    window.removeEventListener('keydown', handled, true)
    expect(onNav).not.toHaveBeenCalled()
  })
})

describe('useNavInputs — mouse and app-command (#805)', () => {
  it('mouseup button 3 is back and 4 is forward; 0, 1 and 2 are nothing', () => {
    host()
    for (const b of [0, 1, 2]) mouse(b)
    expect(onNav).not.toHaveBeenCalled()
    const e = mouse(3)
    clock += 1000
    mouse(4)
    expect(onNav.mock.calls).toEqual([['back'], ['forward']])
    expect(e.defaultPrevented).toBe(true)
  })

  it('nav:command forwards to onNav', () => {
    host()
    emitCommand!('forward')
    expect(onNav.mock.calls).toEqual([['forward']])
  })

  it('one press, one move: mouse then app-command 50 ms later, and the reverse', () => {
    host()
    mouse(3)
    clock += 50
    emitCommand!('back')
    expect(onNav).toHaveBeenCalledTimes(1)

    clock += 1000
    emitCommand!('back')
    clock += 50
    mouse(3)
    expect(onNav).toHaveBeenCalledTimes(2)
  })

  it('two mouse presses 50 ms apart move twice', () => {
    host()
    mouse(3)
    clock += 50
    mouse(3)
    expect(onNav).toHaveBeenCalledTimes(2)
  })

  it('unmount disposes the nav:command subscription and the listeners', () => {
    host()
    wrapper!.unmount()
    wrapper = null
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    mouse(3)
    key('ArrowLeft', { alt: true })
    expect(onNav).not.toHaveBeenCalled()
  })
})

describe('useNavInputs — the player (#805)', () => {
  it('while suppressed no key, mouse button or nav:command reaches onNav', () => {
    host()
    suppress.value = { filePath: '/x.mp4' }
    const e = key('ArrowLeft', { alt: true })
    key('ArrowRight', { alt: true })
    mouse(3)
    mouse(4)
    emitCommand!('back')
    emitCommand!('forward')
    expect(onNav).not.toHaveBeenCalled()
    // The player keeps its keys: nothing here prevents their default.
    expect(e.defaultPrevented).toBe(false)
  })

  it('a suppressed app-command is never recorded in the gate', () => {
    const gate = createNavInputGate({ now: () => clock })
    host({ gate })
    suppress.value = { filePath: '/x.mp4' }
    emitCommand!('back')
    clock += 50
    // The player's own mouse-4 close asks the same gate next.
    expect(gate.accept('back', 'mouse')).toBe(true)
  })
})
