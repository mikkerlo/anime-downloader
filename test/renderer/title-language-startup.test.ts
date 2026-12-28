// @vitest-environment happy-dom
// The app mounts with the title language already read (#859), so the first
// screen doesn't draw romaji and then switch.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

let answer: { resolve: (v: unknown) => void; reject: (e: Error) => void }
beforeEach(async () => {
  vi.resetModules()
  vi.doMock('../../src/renderer/src/App.vue', async () => {
    const { h } = await import('vue')
    const { shownName } = await import('../../src/renderer/src/composables/use-title-language')
    return { default: { setup: () => () => h('p', shownName('x', { ru: 'Имя', romaji: 'Name' })) } }
  })
  document.body.innerHTML = '<div id="app"></div>'
  const read = new Promise((resolve, reject) => (answer = { resolve, reject }))
  ;(window as unknown as { api: unknown }).api = { getSetting: () => read }
  await import('../../src/renderer/src/main')
  await flushPromises()
})
afterEach(() => vi.restoreAllMocks())

const app = (): string => document.querySelector('#app')!.textContent!

it('draws nothing until the setting is read, then the chosen name', async () => {
  expect(app()).toBe('')
  answer.resolve('russian')
  await flushPromises()
  expect(app()).toBe('Имя')
})

it('a failed read still mounts, in romaji', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  answer.reject(new Error('no'))
  await flushPromises()
  expect(app()).toBe('Name')
})
