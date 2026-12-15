// @vitest-environment happy-dom
//
// #652: `ffmpeg:check` carries `needsRosetta` for an x86_64 ffmpeg on an Apple
// Silicon Mac without Rosetta 2. The store's reason follows every check, so
// once Rosetta is installed the next check (window focus, or a `.mkv` Play)
// clears it, and a later plain miss goes back to "isn't installed".
import { it, expect, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  FFMPEG_MISSING_REASON,
  FFMPEG_NEEDS_ROSETTA_REASON,
  useSharedLibrariesStore
} from '../../src/renderer/src/stores/shared-libraries'

it('the missing-ffmpeg reason follows needsRosetta on each check', async () => {
  setActivePinia(createPinia())
  const ffmpegCheck = vi.fn()
  ;(window as unknown as { api: unknown }).api = {
    sharedLibraryList: vi.fn().mockResolvedValue([]),
    ffmpegCheck,
    onSharedLibrariesChanged: () => () => {},
    onSharedLibraryFound: () => () => {},
    syncGetStatus: async () => ({ running: [], libraries: {} }),
    onSyncRunFinished: () => () => {}
  }
  const store = useSharedLibrariesStore()
  const info = (over: Record<string, unknown>) => ({
    available: false,
    version: '',
    path: '/u/ffmpeg/ffmpeg',
    encoders: [],
    ...over
  })

  ffmpegCheck.mockResolvedValueOnce(info({ needsRosetta: true }))
  expect(await store.checkFfmpeg()).toBe(false)
  expect(store.ffmpegNeedsRosetta).toBe(true)
  expect(store.ffmpegMissingReason).toBe(FFMPEG_NEEDS_ROSETTA_REASON)
  expect(FFMPEG_NEEDS_ROSETTA_REASON).toContain('softwareupdate --install-rosetta')

  ffmpegCheck.mockResolvedValueOnce(info({ available: true, version: '6.1' }))
  expect(await store.checkFfmpeg()).toBe(true)
  expect(store.ffmpegNeedsRosetta).toBe(false)

  ffmpegCheck.mockResolvedValueOnce(info({}))
  expect(await store.checkFfmpeg()).toBe(false)
  expect(store.ffmpegNeedsRosetta).toBe(false)
  expect(store.ffmpegMissingReason).toBe(FFMPEG_MISSING_REASON)

  ffmpegCheck.mockResolvedValueOnce(info({ needsRosetta: true }))
  await store.checkFfmpeg()
  ffmpegCheck.mockRejectedValueOnce(new Error('ipc gone'))
  expect(await store.checkFfmpeg()).toBe(false)
  expect(store.ffmpegMissingReason).toBe(FFMPEG_MISSING_REASON)
})
