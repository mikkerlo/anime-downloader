// Replacing an installed ffmpeg with the build this app wants (#848): prepared
// in the background, swapped in at the next start only, and undone when it is
// cut short. The programs are shell scripts, so that the real `-version` check runs.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { app } from 'electron'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import { createHash } from 'crypto'
import { syncBuiltinESMExports } from 'module'

type Module = typeof import('../../src/main/ffmpeg-binaries')

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
const program = (name: string, build: string, body = ''): Buffer =>
  Buffer.from(`#!/bin/sh\n${body}\necho "${name} version ${build}"\n`)

/** A zip with one stored entry. */
function zip(name: string, content: Buffer): Buffer {
  const nameBytes = Buffer.from(name)
  const crc = zlib.crc32(content) >>> 0
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(content.length, 18)
  local.writeUInt32LE(content.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  const header = Buffer.alloc(46)
  header.writeUInt32LE(0x02014b50, 0)
  header.writeUInt32LE(crc, 16)
  header.writeUInt32LE(content.length, 20)
  header.writeUInt32LE(content.length, 24)
  header.writeUInt16LE(nameBytes.length, 28)
  const body = Buffer.concat([local, nameBytes, content])
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(header.length + nameBytes.length, 12)
  eocd.writeUInt32LE(body.length, 16)
  return Buffer.concat([body, header, nameBytes, eocd])
}

interface Build {
  tag: string
  ffmpeg: Buffer
  ffprobe: Buffer
}
const build = (tag: string, body = ''): Build => ({
  tag,
  ffmpeg: program('ffmpeg', tag, body),
  ffprobe: program('ffprobe', tag)
})
const OLD = build('old')
const NEW = build('new')

describe.skipIf(process.platform === 'win32')('ffmpeg update', () => {
  let userData: string
  let mod: Module
  let fetched: string[]
  let hold: Promise<void> | null
  let served: Build

  const dir = (suffix = ''): string => path.join(userData, `ffmpeg${suffix}`)
  const has = (suffix = ''): string | null => {
    try {
      return /version (\w+)/.exec(fs.readFileSync(path.join(dir(suffix), 'ffmpeg'), 'utf8'))![1]
    } catch {
      return null
    }
  }
  const record = (b: Build): string =>
    JSON.stringify({ tag: b.tag, ffmpeg: sha(b.ffmpeg), ffprobe: sha(b.ffprobe) })
  function put(suffix: string, b: Build, withRecord: boolean): void {
    fs.mkdirSync(dir(suffix), { recursive: true })
    fs.writeFileSync(path.join(dir(suffix), 'ffmpeg'), b.ffmpeg, { mode: 0o755 })
    fs.writeFileSync(path.join(dir(suffix), 'ffprobe'), b.ffprobe, { mode: 0o755 })
    if (withRecord) fs.writeFileSync(path.join(dir(suffix), 'build.json'), record(b))
  }

  /** A new process of an app that wants `wanted`. */
  async function start(wanted: Build, earlier: Build[] = [OLD]): Promise<void> {
    vi.resetModules()
    mod = await import('../../src/main/ffmpeg-binaries')
    const { FFMPEG_BUILDS } = await import('../../src/main/ffmpeg-manifest')
    const download = (name: 'ffmpeg' | 'ffprobe') => ({
      url: `https://example.test/${name}-${wanted.tag}.zip`,
      archive: sha(zip(name, wanted[name])),
      program: sha(wanted[name])
    })
    FFMPEG_BUILDS[mod.detectFfmpegPlatform()!.slug] = {
      tag: wanted.tag,
      downloads: { ffmpeg: download('ffmpeg'), ffprobe: download('ffprobe') },
      earlier: earlier.map((b) => ({ ffmpeg: sha(b.ffmpeg), ffprobe: sha(b.ffprobe) }))
    }
  }

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-update-'))
    vi.mocked(app.getPath).mockReturnValue(userData)
    fetched = []
    hold = null
    served = NEW
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const name = String(input).includes('ffprobe') ? 'ffprobe' : 'ffmpeg'
      fetched.push(name)
      if (hold) {
        await Promise.race([
          hold,
          new Promise((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          )
        ])
      }
      return new Response(new Uint8Array(zip(name, served[name])), { status: 200 })
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(userData, { recursive: true, force: true })
  })

  it('replaces another build at the next start, and never during the session', async () => {
    put('', OLD, true)
    await start(NEW)
    const bin = await mod.ensureFfmpeg()
    await mod.updateFfmpeg()
    expect(has('.new')).toBe('new')

    // A reconnect and Prepare for offline both end up here.
    expect(await mod.ensureFfmpeg()).toBe(bin)
    await mod.finishFfmpegUpdateAtStart()
    await mod.updateFfmpeg()
    expect(has()).toBe('old')
    expect(fetched).toEqual(['ffmpeg', 'ffprobe'])

    await start(NEW)
    expect(await mod.ensureFfmpeg()).toBe(bin)
    expect(has()).toBe('new')
    expect(mod.getFfprobePath()).toBe(path.join(dir(), 'ffprobe'))
    expect(fs.readdirSync(userData)).toEqual(['ffmpeg'])
    await mod.updateFfmpeg()
    expect(fetched).toHaveLength(2)
  })

  it('replaces an install from before there were records', async () => {
    put('', OLD, false)
    await start(NEW)
    await mod.updateFfmpeg()
    expect(has('.new')).toBe('new')
  })

  // On Linux the app's build has no graphics card encoders, and people put in one that has.
  it.each([
    ['without a record', (): void => put('', build('mine'), false)],
    [
      'over a recorded one',
      (): void => {
        put('', build('mine'), false)
        fs.writeFileSync(path.join(dir(), 'build.json'), record(OLD))
      }
    ],
    [
      'for only one of the two',
      (): void => {
        put('', OLD, false)
        fs.writeFileSync(path.join(dir(), 'ffmpeg'), build('mine').ffmpeg, { mode: 0o755 })
      }
    ]
  ])('leaves programs alone that somebody put there by hand, %s', async (_name, replace) => {
    replace()
    await start(NEW)
    await mod.updateFfmpeg()
    expect(fetched).toEqual([])
    await start(NEW)
    await mod.ensureFfmpeg()
    expect(has()).toBe('mine')
  })

  it('keeps such an install, without a download, when it already is the wanted build', async () => {
    put('', NEW, false)
    await start(NEW)
    await mod.updateFfmpeg()
    expect(fetched).toEqual([])
    expect(fs.existsSync(dir('.new'))).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(dir(), 'build.json'), 'utf8'))).toEqual(
      JSON.parse(record(NEW))
    )
  })

  it('goes back when the app wants an older build', async () => {
    put('', NEW, true)
    served = OLD
    await start(OLD)
    await mod.updateFfmpeg()
    await start(OLD)
    await mod.ensureFfmpeg()
    expect(has()).toBe('old')
  })

  it('does not wait for the update when the programs are there', async () => {
    put('', OLD, true)
    hold = new Promise(() => {})
    await start(NEW)
    void mod.updateFfmpeg()
    await vi.waitFor(() => expect(fetched).toHaveLength(1))
    await expect(mod.ensureFfmpeg()).resolves.toBe(path.join(dir(), 'ffmpeg'))
    expect((await mod.checkFfmpegAt(mod.getFfmpegPath())).available).toBe(true)
    await mod.cancelFfmpegUpdate()
  })

  it.each([
    ['a failed download', () => vi.mocked(fetch).mockRejectedValue(new TypeError('fetch failed'))],
    ['an archive with another checksum', () => (served = OLD)],
    ['a program that does not start', () => (served = build('new', 'exit 3'))]
  ])('%s leaves the installed pair, and no rest', async (name, breakIt) => {
    put('', OLD, true)
    await start(name.startsWith('a program') ? build('new', 'exit 3') : NEW)
    breakIt()
    await expect(mod.updateFfmpeg()).resolves.toBeUndefined()
    expect(fs.existsSync(dir('.new'))).toBe(false)
    await start(NEW)
    await mod.ensureFfmpeg()
    expect(has()).toBe('old')
  })

  it('offline: tries again once the app is online', async () => {
    put('', OLD, true)
    await start(NEW)
    await mod.updateFfmpeg(() => true)
    expect(fetched).toEqual([])
    await mod.updateFfmpeg(() => false)
    expect(has('.new')).toBe('new')
  })

  it('sends no progress, so a failed update brings up no overlay', async () => {
    put('', OLD, true)
    await start(NEW)
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } }
    await mod.ensureFfmpeg(win as never)
    vi.mocked(fetch).mockRejectedValue(new TypeError('fetch failed'))
    await mod.updateFfmpeg()
    expect(send).not.toHaveBeenCalled()
  })

  describe('a repair', () => {
    it('cancels a stalled update and installs the wanted build itself', async () => {
      put('', OLD, true)
      let release = (): void => {}
      hold = new Promise((r) => (release = r))
      await start(NEW)
      const update = mod.updateFfmpeg()
      await vi.waitFor(() => expect(fetched).toHaveLength(1))

      fs.rmSync(path.join(dir(), 'ffmpeg'))
      const repair = mod.ensureFfmpeg()
      await update
      release()
      await repair
      expect(has()).toBe('new')
      expect(fs.existsSync(dir('.new'))).toBe(false)
      expect(fs.readFileSync(path.join(dir(), 'build.json'), 'utf8')).toContain('"tag": "new"')
    })

    it("waits for an update's program check, since Windows can't delete a running program", async () => {
      put('', OLD, true)
      const marks = path.join(userData, 'marks')
      fs.mkdirSync(marks)
      const slow = build('slow', `touch "${marks}/started"; sleep 0.4; touch "${marks}/ended"`)
      served = slow
      await start(slow)
      void mod.updateFfmpeg()
      await vi.waitFor(() => expect(fs.existsSync(`${marks}/started`)).toBe(true), 3000)
      await mod.cancelFfmpegUpdate()
      expect(fs.existsSync(`${marks}/ended`)).toBe(true)
      expect(fs.existsSync(dir('.new'))).toBe(false)
    })

    it('tells the app after every completed install, also one after a delete', async () => {
      put('', OLD, true)
      await start(NEW)
      const installed = vi.fn()
      mod.onFfmpegInstalled(installed)
      await mod.ensureFfmpeg()
      expect(installed).not.toHaveBeenCalled()
      await mod.deleteFfmpeg()
      await mod.ensureFfmpeg()
      expect(installed).toHaveBeenCalledTimes(1)
    })
  })

  it('a delete stops a running update, which then leaves nothing for the next start', async () => {
    put('', OLD, true)
    let release = (): void => {}
    hold = new Promise((r) => (release = r))
    await start(NEW)
    const running = mod.updateFfmpeg()
    await vi.waitFor(() => expect(fetched).toHaveLength(1))
    await mod.deleteFfmpeg()
    expect(mod.getFfmpegPath()).toBe('')
    release()
    await running
    expect(fetched).toHaveLength(1)
    expect(fs.existsSync(dir('.new'))).toBe(false)
    await start(NEW)
    await mod.finishFfmpegUpdateAtStart()
    expect(has()).toBeNull()
  })

  // Before #848 the kick-off's install refreshed nothing: merging stayed off until a restart.
  it('a reconnect install after a delete brings the new status and encoders', async () => {
    const { createBinaryInstalls } = await import('../../src/main/lib/binary-installs')
    const { createFfmpegStatus } = await import('../../src/main/lib/ffmpeg-status')
    await start(NEW)
    let offline = true
    const status = createFfmpegStatus(() => mod.checkFfmpegAt(mod.getFfmpegPath()))
    const resetH264Encoder = vi.fn()
    const installs = createBinaryInstalls({
      ensureFfmpeg: () => mod.ensureFfmpeg(undefined, () => offline),
      ensureFpcalc: async () => '',
      updateFfmpeg: () => mod.updateFfmpeg(() => offline),
      onFfmpegInstalled: mod.onFfmpegInstalled,
      resetH264Encoder,
      refreshFfmpegStatus: () => status.refresh()
    })
    await installs.ffmpeg()
    await status.refresh()
    expect((await status.get()).available).toBe(false)

    offline = false
    await installs.retry()
    expect(await status.get()).toMatchObject({ available: true, version: 'new' })
    expect(resetH264Encoder).toHaveBeenCalledTimes(1)
  })

  it('refuses the right archive with another program in it than the manifest says', async () => {
    put('', OLD, true)
    await start(NEW)
    const { FFMPEG_BUILDS } = await import('../../src/main/ffmpeg-manifest')
    const { downloads } = FFMPEG_BUILDS[mod.detectFfmpegPlatform()!.slug]
    downloads.ffmpeg.program = sha(OLD.ffprobe)
    await mod.updateFfmpeg()
    expect(fs.existsSync(dir('.new'))).toBe(false)
    await mod.deleteFfmpeg()
    await expect(mod.ensureFfmpeg()).rejects.toThrow(/is not the expected program/)
    expect(has()).toBeNull()
  })

  describe('the next start', () => {
    it('deletes a prepared build that this version of the app does not want', async () => {
      put('', OLD, true)
      put('.new', NEW, true)
      await start(build('newer'))
      await mod.ensureFfmpeg()
      expect(has()).toBe('old')
      expect(fs.existsSync(dir('.new'))).toBe(false)
    })

    it.each([
      ['no record', (): void => fs.rmSync(path.join(dir('.new'), 'build.json'))],
      [
        'half a record',
        (): void => fs.writeFileSync(path.join(dir('.new'), 'build.json'), record(NEW).slice(0, 40))
      ],
      ['one program', (): void => fs.rmSync(path.join(dir('.new'), 'ffprobe'))]
    ])('does not use a build with %s', async (_name, damage) => {
      put('', OLD, true)
      put('.new', NEW, true)
      damage()
      await start(NEW)
      await mod.ensureFfmpeg()
      expect(has()).toBe('old')
      expect(fs.existsSync(dir('.new'))).toBe(false)
    })

    it('finishes a swap that stopped between the two renames', async () => {
      put('.old', OLD, true)
      put('.new', NEW, true)
      await start(NEW)
      await mod.ensureFfmpeg()
      expect(has()).toBe('new')
      expect(fs.readdirSync(userData)).toEqual(['ffmpeg'])
      expect(fetched).toEqual([])
    })

    it('puts the old pair back when there is nothing to finish the swap with', async () => {
      put('.old', OLD, true)
      await start(NEW)
      await mod.ensureFfmpeg()
      expect(has()).toBe('old')
      expect(fs.readdirSync(userData)).toEqual(['ffmpeg'])
      expect(fetched).toEqual([])
    })

    it('keeps the pair in use when a folder cannot be renamed, and tries again later', async () => {
      put('', OLD, true)
      put('.new', NEW, true)
      await start(NEW)
      // No new names in a read-only folder: what an open file does on Windows.
      fs.chmodSync(userData, 0o555)
      try {
        await mod.ensureFfmpeg()
        expect(has()).toBe('old')
      } finally {
        fs.chmodSync(userData, 0o755)
      }
      expect(has('.new')).toBe('new')
      await start(NEW)
      await mod.ensureFfmpeg()
      expect(has()).toBe('new')
    })

    it('undoes the first rename when the second fails', async () => {
      put('', OLD, true)
      put('.new', NEW, true)
      await start(NEW)
      const real = fs.promises.rename
      const renamed: string[] = []
      const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        renamed.push(path.basename(String(from)))
        if (String(from).endsWith('.new')) throw Object.assign(new Error('busy'), { code: 'EPERM' })
        return real(from, to)
      })
      // The app imports `fs/promises` by name; this passes the spy on to it.
      syncBuiltinESMExports()
      try {
        await mod.ensureFfmpeg()
      } finally {
        rename.mockRestore()
        syncBuiltinESMExports()
      }
      expect(renamed).toEqual(['ffmpeg', 'ffmpeg.new', 'ffmpeg.old'])
      expect(has()).toBe('old')
      expect(has('.new')).toBe('new')
      expect(fs.existsSync(dir('.old'))).toBe(false)
    })
  })
})
