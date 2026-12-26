// @vitest-environment happy-dom
// mpv's canvas (#825): every frame is closed once, drawn or not.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import MpvSurface from '../../../src/renderer/src/components/player/MpvSurface.vue'

type OnFrame = (frame: unknown, width: number, height: number) => void
let deliver: OnFrame
let resize: (width: number, height: number) => void
let nextFrame: (() => void) | null
const api = { mpvSetSize: vi.fn(), mpvSetVisible: vi.fn() }
const drawImage = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  nextFrame = null
  ;(window as unknown as { api: unknown }).api = {
    ...api,
    onMpvFrame: (cb: OnFrame) => {
      deliver = cb
      return () => (deliver = () => {})
    }
  }
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: (entries: unknown[]) => void) {
        resize = (inlineSize, blockSize) =>
          cb([{ devicePixelContentBoxSize: [{ inlineSize, blockSize }] }])
      }
      observe(): void {}
      disconnect(): void {}
    }
  )
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => ((nextFrame = cb), 1))
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as never)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('draws the newest frame once per refresh, and closes each one once', () => {
  const wrapper = mount(MpvSurface)
  const frames = [0, 1, 2].map(() => ({ close: vi.fn() }))
  deliver(frames[0], 800, 450)
  deliver(frames[1], 800, 450)
  nextFrame!()
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(frames[1], 0, 0)
  const canvas = wrapper.element as HTMLCanvasElement
  expect([canvas.width, canvas.height]).toEqual([800, 450])
  deliver(frames[2], 640, 360)
  // Setting the size would clear the picture before the new one is drawn.
  expect(canvas.width).toBe(800)
  wrapper.unmount()
  for (const frame of frames) expect(frame.close).toHaveBeenCalledTimes(1)
})

it('sends its size in physical pixels: at once at first, then a few times a second', () => {
  const wrapper = mount(MpvSurface)
  resize(0, 0)
  resize(800, 450)
  expect(api.mpvSetSize).toHaveBeenCalledExactlyOnceWith(800, 450)
  for (let i = 1; i <= 20; i++) resize(800 + i, 450)
  expect(api.mpvSetSize).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(100)
  expect(api.mpvSetSize).toHaveBeenLastCalledWith(820, 450)
  expect(api.mpvSetSize).toHaveBeenCalledTimes(2)
  wrapper.unmount()
})

it('closes the frame it still holds when the page goes away without unmounting', () => {
  const wrapper = mount(MpvSurface)
  const frame = { close: vi.fn() }
  deliver(frame, 800, 450)
  window.dispatchEvent(new Event('pagehide'))
  expect(frame.close).toHaveBeenCalledTimes(1)
  wrapper.unmount()
  expect(frame.close).toHaveBeenCalledTimes(1)
})
