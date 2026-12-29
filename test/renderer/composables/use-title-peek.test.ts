// @vitest-environment happy-dom
//
// Hold Shift to see a title's next name (#859): real `AnimeCard`s in a grid
// with a search box, and the listeners App installs. happy-dom has no layout,
// so a test says what is under the pointer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick, ref } from 'vue'
import AnimeCard from '../../../src/renderer/src/components/shared/AnimeCard.vue'
import { setTitleLanguage } from '../../../src/renderer/src/composables/use-title-language'
import { useTitlePeek } from '../../../src/renderer/src/composables/use-title-peek'

enableAutoUnmount(afterEach)

const anime = (id: number, titles: AnimeSearchResult['titles']): AnimeSearchResult => ({
  id,
  title: `Title ${id}`,
  titles,
  posterUrlSmall: 'p.jpg',
  numberOfEpisodes: 1,
  type: 'tv',
  typeTitle: 'TV',
  year: 2020,
  season: 'fall'
})

const FRIEREN = anime(1, { romaji: 'Sousou no Frieren', en: 'Frieren', ru: 'Фрирен' })
// `series-filter-chips-genre-and-exclude.json`: the same name twice.
const AVATAR = anime(2, {
  romaji: 'Avatar: The Last Airbender',
  en: 'Avatar: The Last Airbender',
  ru: 'Аватар: Легенда об Аанге'
})
const ONE_NAME = anime(3, { romaji: 'Only' })
// Frieren twice: a target is a card, not a title.
const CARDS = [FRIEREN, AVATAR, ONE_NAME, FRIEREN]
const SHOWN = ['Sousou no Frieren', 'Avatar: The Last Airbender', 'Only', 'Sousou no Frieren']

const player = ref<unknown>(null)
let w: VueWrapper
let under: Element | null

beforeEach(async () => {
  setActivePinia(createPinia())
  setTitleLanguage(undefined)
  player.value = null
  under = null
  ;(window as unknown as { api: unknown }).api = new Proxy({}, { get: () => () => () => {} })
  document.elementFromPoint = () => under
  w = mount(
    defineComponent(() => {
      useTitlePeek({ suppressWhen: player })
      return () =>
        h('div', [
          h('input', { class: 'search' }),
          h('button', { class: 'blank' }),
          ...CARDS.map((a, key) => h(AnimeCard, { key, anime: a, starred: false }))
        ])
    }),
    { attachTo: document.body }
  )
  await nextTick()
})
afterEach(() => {
  setTitleLanguage(undefined)
  vi.restoreAllMocks()
})

const names = (): string[] => w.findAll('.acard-title').map((n) => n.text())
const card = (i: number): Element => w.findAll('.acard')[i].element
const blank = (): Element => w.find('.blank').element
const search = (): HTMLInputElement => w.find<HTMLInputElement>('.search').element

async function key(type: 'keydown' | 'keyup', name: string, init: KeyboardEventInit = {}) {
  const on = document.activeElement ?? document.body
  on.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, ...init }))
  await nextTick()
}
async function pointer(type: string, el: Element, shiftKey: boolean) {
  under = el
  el.dispatchEvent(
    new PointerEvent(type, { bubbles: true, shiftKey, clientX: 5, clientY: 5 } as PointerEventInit)
  )
  await nextTick()
}
const move = (el: Element, shiftKey = false) => pointer('pointermove', el, shiftKey)
const shift = (init?: KeyboardEventInit) => key('keydown', 'Shift', init)

/** `SHOWN`, with card `i` peeked. */
const peeked = (i: number, name: string): string[] => SHOWN.map((s, k) => (k === i ? name : s))

describe('holding Shift', () => {
  it('shows the next name of the card under the pointer, and only that card’s', async () => {
    await move(card(0))
    expect(names()).toEqual(SHOWN)
    await shift()
    expect(names()).toEqual(peeked(0, 'Frieren'))
    await key('keyup', 'Shift')
    expect(names()).toEqual(SHOWN)
  })

  it('follows the order of the chosen language', async () => {
    setTitleLanguage('english')
    await move(card(0))
    await shift()
    expect(names()[0]).toBe('Sousou no Frieren')
  })

  it('skips an equal name, and leaves a title with one name alone', async () => {
    await move(card(1))
    await shift()
    expect(names()).toEqual(peeked(1, 'Аватар: Легенда об Аанге'))
    await move(card(2), true)
    expect(names()).toEqual(SHOWN)
  })

  it('stays when the pointer leaves, and when a layout change puts another card under it', async () => {
    await move(card(0))
    await shift()
    await move(blank(), true)
    expect(names()).toEqual(peeked(0, 'Frieren'))
    await pointer('pointerover', card(1), true)
    expect(names()).toEqual(peeked(0, 'Frieren'))
  })

  it('moves to another card with Shift still held', async () => {
    await move(blank())
    await shift()
    expect(names()).toEqual(SHOWN)
    await move(card(0), true)
    expect(names()).toEqual(peeked(0, 'Frieren'))
    await move(card(1), true)
    expect(names()).toEqual(peeked(1, 'Аватар: Легенда об Аанге'))
  })

  it('takes what is under the pointer now, not where it last moved', async () => {
    await move(card(0))
    under = card(3) // scrolled
    await shift()
    expect(names()).toEqual(peeked(3, 'Frieren'))
  })

  it('one press is one step: key repeat does nothing, a second press shows the same name', async () => {
    await move(card(0))
    await shift()
    await shift({ repeat: true })
    expect(names()[0]).toBe('Frieren')
    await key('keyup', 'Shift')
    await shift({ repeat: true })
    expect(names()).toEqual(SHOWN)
    await shift()
    expect(names()[0]).toBe('Frieren')
  })

  it.each(['ctrlKey', 'altKey', 'metaKey'])('nothing with %s down', async (mod) => {
    await move(card(0))
    await shift({ [mod]: true })
    expect(names()).toEqual(SHOWN)
  })
})

describe('it ends', () => {
  it.each<[string, () => unknown]>([
    ['another key', () => key('keydown', 'Tab', { shiftKey: true })],
    ['the window losing focus', () => window.dispatchEvent(new Event('blur'))],
    [
      'the page hidden',
      () => {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
        document.dispatchEvent(new Event('visibilitychange'))
      }
    ],
    ['the focus moving into a text field', () => search().focus()],
    ['a pointer event without Shift', () => move(blank())],
    ['a click without Shift', () => pointer('pointerdown', blank(), false)],
    ['the player opening', () => (player.value = {})]
  ])('on %s, and not to come back while Shift is down', async (_what, how) => {
    await move(card(0))
    await shift()
    expect(names()[0]).toBe('Frieren')
    await how()
    await nextTick()
    expect(names()).toEqual(SHOWN)
    await move(card(1), true)
    expect(names()).toEqual(SHOWN)
  })
})

describe('with the search box focused', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    search().focus()
  })
  afterEach(() => vi.useRealTimers())

  it('typing a capital changes nothing, wherever the pointer rests', async () => {
    await move(card(0))
    await key('keydown', 'f')
    await shift()
    await vi.advanceTimersByTimeAsync(1000)
    expect(names()).toEqual(SHOWN)
    await key('keydown', 'F', { shiftKey: true })
    await key('keyup', 'Shift')
    expect(names()).toEqual(SHOWN)
  })

  it('works over a result once the pointer has moved over it', async () => {
    await key('keydown', 'f')
    await move(card(0))
    await shift()
    expect(document.activeElement).toBe(search())
    await vi.advanceTimersByTimeAsync(150)
    expect(names()).toEqual(peeked(0, 'Frieren'))
  })

  it('a capital typed after looking at a result doesn’t flash its name', async () => {
    await key('keydown', 'i')
    await move(card(0))
    await shift()
    await move(card(1), true)
    await vi.advanceTimersByTimeAsync(149)
    expect(names()).toEqual(SHOWN)
    await key('keydown', 'E', { shiftKey: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(names()).toEqual(SHOWN)
  })

  it('a Shift released early shows nothing later', async () => {
    await move(card(0))
    await shift()
    await key('keyup', 'Shift')
    await vi.advanceTimersByTimeAsync(1000)
    expect(names()).toEqual(SHOWN)
  })
})

describe('the keyboard', () => {
  it('takes the card that has the focus, not the one under a resting pointer', async () => {
    await move(card(1))
    await key('keydown', 'Tab')
    card(0).querySelector('button')!.focus()
    await shift()
    expect(names()).toEqual(peeked(0, 'Frieren'))
  })

  it('a card clicked earlier is not the target once the pointer has moved on', async () => {
    await key('keydown', 'Tab')
    card(0).querySelector('button')!.focus()
    await move(blank())
    await shift()
    expect(names()).toEqual(SHOWN)
  })
})

it('off while the player is open', async () => {
  await move(card(0))
  player.value = {}
  await nextTick()
  await shift()
  expect(names()).toEqual(SHOWN)
  await move(card(1), true)
  expect(names()).toEqual(SHOWN)
})

it('renders only the names that change', async () => {
  w.unmount()
  const updated: string[] = []
  const g = mount(
    defineComponent(() => {
      useTitlePeek({ suppressWhen: player })
      return () =>
        h(
          'div',
          CARDS.map((a, key) => h(AnimeCard, { key, anime: a, starred: false }))
        )
    }),
    {
      attachTo: document.body,
      global: {
        mixins: [
          {
            updated() {
              updated.push(`${this.$options.name ?? 'other'}: ${this.$el.textContent.trim()}`)
            }
          }
        ]
      }
    }
  )
  await nextTick()
  updated.length = 0
  const at = (i: number): Element => g.findAll('.acard')[i].element
  await move(at(0))
  await shift()
  expect(updated).toEqual(['TitleName: Frieren'])
  updated.length = 0
  await move(at(1), true)
  expect(updated.sort()).toEqual([
    'TitleName: Sousou no Frieren',
    'TitleName: Аватар: Легенда об Аанге'
  ])
})
