// The parts of scripts/check-packaged-mpv.mjs and scripts/fetch-libmpv.mjs that
// need no Windows (#824).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
// @ts-expect-error -- plain JS script
import * as check from '../scripts/check-packaged-mpv.mjs'
// @ts-expect-error -- plain JS script
import * as fetcher from '../scripts/fetch-libmpv.mjs'

const { foreignDlls, importedDlls, isRedistributable } = check
const { fetchLibmpv, LIBMPV, verify } = fetcher

/** A minimal 64-bit PE with one section at address 0x1000. */
function pe(imports: string[], delayed: string[]): Buffer {
  const b = Buffer.alloc(0x800)
  const header = 0x80
  b.writeUInt32LE(header, 0x3c)
  b.write('PE\0\0', header, 'latin1')
  b.writeUInt16LE(1, header + 6)
  b.writeUInt16LE(240, header + 20)
  const optional = header + 24
  b.writeUInt16LE(0x20b, optional)
  const section = optional + 240
  b.writeUInt32LE(0x600, section + 8)
  b.writeUInt32LE(0x1000, section + 12)
  b.writeUInt32LE(0x600, section + 16)
  b.writeUInt32LE(0x200, section + 20)
  let text = 0x500
  const table = (names: string[], at: number, size: number, field: number, directory: number) => {
    if (names.length) b.writeUInt32LE(0x1000 + at - 0x200, optional + 112 + directory * 8)
    names.forEach((name, i) => {
      b.writeUInt32LE(0x1000 + text - 0x200, at + i * size + field)
      b.write(name + '\0', text, 'latin1')
      text += name.length + 1
    })
  }
  table(imports, 0x200, 20, 12, 1)
  table(delayed, 0x300, 32, 4, 13)
  return b
}

describe('the packaged import check', () => {
  it('reads both import tables', () => {
    expect(importedDlls(pe(['KERNEL32.dll', 'd3d11.dll'], ['VCRUNTIME140.dll']))).toEqual([
      'kernel32.dll',
      'd3d11.dll',
      'vcruntime140.dll'
    ])
    expect(importedDlls(pe([], []))).toEqual([])
    expect(() => importedDlls(Buffer.alloc(0x100))).toThrow('not a PE file')
  })

  it('lets API sets pass and names everything else that Windows doesn’t have', () => {
    const names = ['kernel32.dll', 'api-ms-win-crt-heap-l1-1-0.dll', 'libgcc_s_seh-1.dll']
    expect(foreignDlls(names, (n: string) => n === 'kernel32.dll')).toEqual(['libgcc_s_seh-1.dll'])
  })

  it('doesn’t trust a runtime that an installer left in System32', () => {
    for (const n of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) {
      expect(isRedistributable(n)).toBe(true)
    }
    for (const n of ['msvcrt.dll', 'ucrtbase.dll', 'mfplat.dll']) {
      expect(isRedistributable(n)).toBe(false)
    }
  })
})

describe('the packaged files', () => {
  it('names every shader, licence and font that isn’t there', () => {
    const dir = fs.mkdtempSync(join(os.tmpdir(), 'packaged-mpv-'))
    try {
      const crate = join(import.meta.dirname, '..', 'native', 'mpv')
      fs.cpSync(join(crate, 'shaders'), join(dir, 'shaders'), { recursive: true })
      fs.cpSync(join(crate, 'fonts'), join(dir, 'fonts'), { recursive: true })
      fs.writeFileSync(join(dir, 'THIRD-PARTY-NOTICES.txt'), 'x')
      expect(check.missingResources(dir)).toEqual([])
      const gone = [
        join('shaders', fs.readdirSync(join(crate, 'shaders'))[0]),
        join('fonts', 'LiberationSans-Regular.ttf'),
        'THIRD-PARTY-NOTICES.txt'
      ]
      for (const file of gone) fs.rmSync(join(dir, file))
      expect(check.missingResources(dir)).toEqual(gone)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('fetch-libmpv', () => {
  let dir: string
  beforeEach(() => (dir = fs.mkdtempSync(join(os.tmpdir(), 'fetch-libmpv-'))))
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('never downloads from this app’s own releases', () => {
    // A mirror there could become `/releases/latest`, which the updater reads.
    expect(LIBMPV.url).not.toMatch(/mikkerlo\/anime-downloader/)
    // And mpv's official build, which has GPL code in it, must not come back.
    expect(LIBMPV.url).toMatch(
      /^https:\/\/github\.com\/mikkerlo\/anime-dl-libmpv\/releases\/download\//
    )
    expect(LIBMPV.url).not.toContain('/latest')
    expect(LIBMPV.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses any other bytes and leaves nothing behind', async () => {
    expect(() => verify(Buffer.from('changed'))).toThrow(`expected SHA-256 ${LIBMPV.sha256}`)
    const get = vi.fn(async () => new Response('changed'))
    await expect(fetchLibmpv(dir, get)).rejects.toThrow('expected SHA-256')
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('reports a failed download', async () => {
    const get = async (): Promise<Response> => new Response('', { status: 503 })
    await expect(fetchLibmpv(dir, get)).rejects.toThrow('503')
  })

  it('downloads again when the pin has moved on', async () => {
    fs.writeFileSync(join(dir, LIBMPV.file), 'library')
    fs.writeFileSync(join(dir, 'libmpv.sha256'), LIBMPV.sha256)
    const get = vi.fn(async () => new Response('changed'))
    await expect(fetchLibmpv(dir, get)).resolves.toBe(join(dir, LIBMPV.file))
    expect(get).not.toHaveBeenCalled()
    fs.writeFileSync(join(dir, 'libmpv.sha256'), 'an older pin')
    await expect(fetchLibmpv(dir, get)).rejects.toThrow('expected SHA-256')
    expect(get).toHaveBeenCalledOnce()
  })
})
