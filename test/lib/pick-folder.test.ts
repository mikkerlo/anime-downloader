// Since Electron 43 a folder dialog without a `defaultPath` opens in Downloads
// every time, so the app remembers the last folder itself.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dialog, type BrowserWindow } from 'electron'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import { pickFolder } from '../../src/main/lib/pick-folder'

const show = vi.mocked(dialog.showOpenDialog)
const win = {} as BrowserWindow
const answer = (...filePaths: string[]): void => {
  show.mockResolvedValueOnce({ canceled: filePaths.length === 0, filePaths })
}

describe('pickFolder', () => {
  beforeEach(() => show.mockReset())

  it('opens where the previous pick ended', async () => {
    const store = new InMemoryStorage({ lastPickedDir: '' })
    answer('/media/anime')
    expect(await pickFolder(store, win, { title: 'First' })).toBe('/media/anime')
    expect(show.mock.calls[0]).toEqual([win, { title: 'First', properties: ['openDirectory'] }])

    answer('/media/other')
    await pickFolder(store, win, { title: 'Second' })
    expect((show.mock.calls[1] as unknown[])[1]).toMatchObject({ defaultPath: '/media/anime' })
  })

  it('a cancelled dialog answers null and keeps the remembered folder', async () => {
    const store = new InMemoryStorage({ lastPickedDir: '/media/anime' })
    answer()
    expect(await pickFolder(store, win, { title: 'T' })).toBeNull()
    expect(store.get('lastPickedDir')).toBe('/media/anime')
  })

  it('works without a window and passes extra properties on', async () => {
    const store = new InMemoryStorage({ lastPickedDir: '' })
    answer('/x')
    await pickFolder(store, null, { title: 'T', properties: ['openDirectory', 'createDirectory'] })
    expect(show.mock.calls[0]).toEqual([
      { title: 'T', properties: ['openDirectory', 'createDirectory'] }
    ])
  })
})
