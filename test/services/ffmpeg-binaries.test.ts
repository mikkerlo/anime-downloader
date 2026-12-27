import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as zlib from 'zlib'
import { createHash } from 'crypto'

import {
  detectFfmpegPlatform,
  ensureFfmpeg,
  verifyBinary,
  getFfmpegDir,
  getFfmpegPath,
  getFfprobePath,
  clearFfmpegPaths
} from '../../src/main/ffmpeg-binaries'
import { FFMPEG_BUILDS } from '../../src/main/ffmpeg-manifest'
// @ts-expect-error -- plain JS script
import { FULL } from '../../scripts/ci-install-ffmpeg-win.mjs'
import { setOfflineCheck } from '../../src/main/lib/net'

describe('ffmpeg-binaries platform mapping', () => {
  it.each([
    ['win32', 'x64', 'win-64', 'ffmpeg.exe'],
    ['win32', 'ia32', 'win-64', 'ffmpeg.exe'],
    ['darwin', 'x64', 'macos-64', 'ffmpeg'],
    ['darwin', 'arm64', 'macos-64', 'ffmpeg'],
    ['linux', 'x64', 'linux-64', 'ffmpeg'],
    ['linux', 'ia32', 'linux-32', 'ffmpeg'],
    ['linux', 'arm64', 'linux-arm-64', 'ffmpeg'],
    ['linux', 'arm', 'linux-armhf-32', 'ffmpeg']
  ] as const)('maps %s/%s to %s', (plat, arch, expectedSlug, expectedBin) => {
    const info = detectFfmpegPlatform(plat as NodeJS.Platform, arch)
    expect(info).not.toBeNull()
    expect(info!.slug).toBe(expectedSlug)
    expect(info!.binaryName).toBe(expectedBin)
  })

  it('returns null for unsupported platforms', () => {
    expect(detectFfmpegPlatform('freebsd' as NodeJS.Platform, 'x64')).toBeNull()
    expect(detectFfmpegPlatform('linux', 'mips' as string)).toBeNull()
  })
})

describe('the ffmpeg manifest', () => {
  const slugs = ['win-64', 'macos-64', 'linux-64', 'linux-32', 'linux-arm-64', 'linux-armhf-32']

  it('has a build for every platform the app can name, each with its own hashes', () => {
    expect(Object.keys(FFMPEG_BUILDS).sort()).toEqual([...slugs].sort())
    const downloads = Object.values(FFMPEG_BUILDS).flatMap((b) => Object.values(b.downloads))
    const hashes = downloads.flatMap((d) => [d.archive, d.program])
    for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(new Set(hashes).size).toBe(hashes.length)
    expect(new Set(Object.values(FFMPEG_BUILDS).map((b) => b.tag)).size).toBe(slugs.length)
  })

  it('gives Windows our own build, and replaces the 6.1 that the app installed before', () => {
    const { downloads, earlier } = FFMPEG_BUILDS['win-64']
    for (const name of ['ffmpeg', 'ffprobe'] as const) {
      expect(downloads[name].url).toBe(
        `https://github.com/mikkerlo/anime-dl-ffmpeg/releases/download/v9.1-1/${name}-9.1-1-win-x64.zip`
      )
    }
    // Without these, an install from before there were records counts as one that
    // somebody put there by hand, and stays on 6.1 for good.
    expect(earlier).toEqual([{ ffmpeg: FULL.ffmpeg.program, ffprobe: FULL.ffprobe.program }])
  })

  it('points Linux and macOS at ffbinaries 6.1', () => {
    expect(FFMPEG_BUILDS['macos-64'].downloads.ffprobe.url).toBe(
      'https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v6.1/ffprobe-6.1-macos-64.zip'
    )
  })
})

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

/** Makes the fixture archives this platform's pinned ones, until the returned undo. */
function pin(archives: { ffmpeg: [Buffer, Buffer]; ffprobe: [Buffer, Buffer] }): () => void {
  const slug = detectFfmpegPlatform()!.slug
  const real = FFMPEG_BUILDS[slug]
  const entry = (name: 'ffmpeg' | 'ffprobe'): typeof real.downloads.ffmpeg => ({
    url: real.downloads[name].url,
    archive: sha(archives[name][0]),
    program: sha(archives[name][1])
  })
  FFMPEG_BUILDS[slug] = {
    tag: 'fixture',
    downloads: { ffmpeg: entry('ffmpeg'), ffprobe: entry('ffprobe') }
  }
  return () => {
    FFMPEG_BUILDS[slug] = real
  }
}

describe('ensureFfmpeg short-circuit', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-bin-test-'))
    clearFfmpegPaths()
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    clearFfmpegPaths()
    vi.restoreAllMocks()
  })

  it('skips download and resolves with existing paths when both binaries are already present', async () => {
    // The electron mock points app.getPath('userData') at /tmp/electron-mock/userData;
    // create the ffmpeg subdir there and seed both expected files so ensureFfmpeg
    // returns the existing-path branch without hitting the network.
    const ffmpegDir = getFfmpegDir()
    fs.mkdirSync(ffmpegDir, { recursive: true })
    const ext = process.platform === 'win32' ? '.exe' : ''
    const ffmpegBin = path.join(ffmpegDir, `ffmpeg${ext}`)
    const ffprobeBin = path.join(ffmpegDir, `ffprobe${ext}`)
    fs.writeFileSync(ffmpegBin, 'fake-ffmpeg')
    fs.writeFileSync(ffprobeBin, 'fake-ffprobe')

    // Stubbed, not a bare spy: an unstubbed `spyOn` passes through to the real
    // `fetch`, so replacing the existence short-circuit with `if (false)` made
    // this case download and extract both real release archives — about 150 MB
    // into the shared mock `userData` — before going red on the call count, and
    // on a slow link it would hit the 5 s `testTimeout` first. Rejecting makes a
    // regressed guard red at the `await` below on the sentinel message, without
    // touching the network; `not.toHaveBeenCalled()` still pins it as a backstop.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network access is not expected in this test'))

    const result = await ensureFfmpeg()

    expect(result).toBe(ffmpegBin)
    expect(getFfmpegPath()).toBe(ffmpegBin)
    expect(getFfprobePath()).toBe(ffprobeBin)
    expect(fetchSpy).not.toHaveBeenCalled()

    fs.unlinkSync(ffmpegBin)
    fs.unlinkSync(ffprobeBin)
  })

  it('propagates fetch failure with a clear message and surfaces "failed" progress to window', async () => {
    const ffmpegDir = getFfmpegDir()
    try {
      fs.rmSync(ffmpegDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 404, statusText: 'Not Found' })
    )

    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    await expect(ensureFfmpeg(win)).rejects.toThrow(/ffmpeg download failed: 404/)
    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed).toBeDefined()
  })
})

/**
 * Single-entry zip, assembled in-process (#469). No committed fixture and no
 * network: the point is that the real on-disk zip format is parsed, so the
 * bytes handed to `fetch` are a genuine archive rather than a stand-in.
 */
function buildSingleEntryZip(name: string, content: Buffer, mode = 0o755): Buffer {
  const payload = zlib.deflateRawSync(content)
  const nameBytes = Buffer.from(name, 'utf8')
  const crc = zlib.crc32(content) >>> 0

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(payload.length, 18)
  local.writeUInt32LE(content.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)

  const body = Buffer.concat([local, nameBytes, payload])

  const header = Buffer.alloc(46)
  header.writeUInt32LE(0x02014b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(20, 6)
  header.writeUInt16LE(8, 10)
  header.writeUInt32LE(crc, 16)
  header.writeUInt32LE(payload.length, 20)
  header.writeUInt32LE(content.length, 24)
  header.writeUInt16LE(nameBytes.length, 28)
  header.writeUInt32LE(mode << 16, 38)
  header.writeUInt32LE(0, 42)

  const directory = Buffer.concat([header, nameBytes])

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(body.length, 16)

  return Buffer.concat([body, directory, eocd])
}

describe('ensureFfmpeg zip install', () => {
  const ext = process.platform === 'win32' ? '.exe' : ''
  const ffmpegEntry = `ffmpeg${ext}`
  const ffprobeEntry = `ffprobe${ext}`
  const ffmpegBytes = Buffer.from(`fake-ffmpeg-binary\n`.repeat(200), 'utf8')
  const ffprobeBytes = Buffer.from(`fake-ffprobe-binary\n`.repeat(150), 'utf8')
  let unpin = (): void => {}

  beforeEach(() => {
    unpin = pin({
      ffmpeg: [buildSingleEntryZip(ffmpegEntry, ffmpegBytes), ffmpegBytes],
      ffprobe: [buildSingleEntryZip(ffprobeEntry, ffprobeBytes), ffprobeBytes]
    })
    clearFfmpegPaths()
    fs.rmSync(getFfmpegDir(), { recursive: true, force: true })
  })

  afterEach(() => {
    unpin()
    fs.rmSync(getFfmpegDir(), { recursive: true, force: true })
    clearFfmpegPaths()
    vi.restoreAllMocks()
  })

  it('installs ffmpeg from a real zip archive without an external extractor', async () => {
    // Reds on main: `runTar(['-xf', …])` hands a zip to GNU tar, which exits 2
    // with "This does not look like a tar archive". CI runs on Linux with GNU
    // tar, so the red is the bug, not an environment accident.
    const archives: Record<string, Buffer> = {
      [`ffmpeg-6.1-`]: buildSingleEntryZip(ffmpegEntry, ffmpegBytes),
      [`ffprobe-6.1-`]: buildSingleEntryZip(ffprobeEntry, ffprobeBytes)
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      const key = Object.keys(archives).find((prefix) => url.includes(prefix))
      if (!key) throw new Error(`unexpected fetch ${url}`)
      return new Response(new Uint8Array(archives[key]), {
        status: 200,
        headers: { 'content-length': String(archives[key].length) }
      })
    })

    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    const ffmpegBin = path.join(getFfmpegDir(), ffmpegEntry)
    const ffprobeBin = path.join(getFfmpegDir(), ffprobeEntry)

    await expect(ensureFfmpeg(win)).resolves.toBe(ffmpegBin)

    expect(getFfmpegPath()).toBe(ffmpegBin)
    expect(getFfprobePath()).toBe(ffprobeBin)
    // Exact bytes + the directory listing, so a stub that writes an empty file
    // (or leaves a `.partial` behind) cannot pass.
    expect(fs.readFileSync(ffmpegBin)).toEqual(ffmpegBytes)
    expect(fs.readFileSync(ffprobeBin)).toEqual(ffprobeBytes)
    expect(fs.readdirSync(getFfmpegDir()).sort()).toEqual(
      [ffmpegEntry, ffprobeEntry, 'build.json'].sort()
    )
    if (process.platform !== 'win32') {
      expect(fs.statSync(ffmpegBin).mode & 0o777).toBe(0o755)
      expect(fs.statSync(ffprobeBin).mode & 0o777).toBe(0o755)
    }
    expect(send.mock.calls.some((c) => c[1]?.status === 'done')).toBe(true)
  })

  // #567: offline only refuses *new* requests, so the app can go offline after
  // the ffmpeg archive and before the ffprobe one. That is a skip, not a
  // failure: no 'failed' modal, and the online kick-off retries the install.
  it('defers, without the failed modal, when the app goes offline between the two archives', async () => {
    const ffmpegZip = buildSingleEntryZip(ffmpegEntry, ffmpegBytes)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      setOfflineCheck(() => true)
      return new Response(new Uint8Array(ffmpegZip), {
        status: 200,
        headers: { 'content-length': String(ffmpegZip.length) }
      })
    })
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]
    try {
      await expect(ensureFfmpeg(win)).resolves.toBe('')
    } finally {
      setOfflineCheck(null)
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const statuses = send.mock.calls.map((c) => c[1]?.status)
    expect(statuses).not.toContain('failed')
    expect(statuses.at(-1)).toBe('deferred')
    expect(getFfmpegPath()).toBe('')
  })

  // The other arm of the deferral: the switch flipped while a request was in
  // flight, so the error is the transport's, not a refusal. Only a
  // network-coded error defers; a bare TypeError is a bug and still fails.
  it.each([
    [
      'a network-coded error defers',
      () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENETUNREACH' } }),
      'deferred'
    ],
    [
      'a bare TypeError (a bug) still fails',
      () => new TypeError("reading 'x' of undefined"),
      'failed'
    ]
  ])('offline mid-request: %s', async (_name, makeErr, expected) => {
    let offline = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      offline = true
      throw makeErr()
    })
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]
    const outcome = await ensureFfmpeg(win, () => offline).then(
      (v) => v,
      () => 'rejected'
    )
    const statuses = send.mock.calls.map((c) => c[1]?.status)
    expect(statuses.at(-1)).toBe(expected)
    expect(outcome).toBe(expected === 'deferred' ? '' : 'rejected')
  })

  // Before #848 any intact zip was installed, whatever was in it.
  it('refuses an archive with another checksum, and never extracts it', async () => {
    const other = buildSingleEntryZip(ffmpegEntry, Buffer.from('somebody else built this'))
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(new Uint8Array(other), { status: 200 })
    })
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    await expect(ensureFfmpeg(win)).rejects.toThrow(/is not the expected file/)

    expect(fs.readdirSync(getFfmpegDir())).toEqual([])
    expect(getFfmpegPath()).toBe('')
    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed![1].message).toContain('its checksum differs')
  })

  it('wraps an extractZip failure with the ffmpeg prefix and the recovery step', async () => {
    const notAZip = Buffer.from('definitely not a zip archive', 'utf8')
    unpin()
    unpin = pin({ ffmpeg: [notAZip, notAZip], ffprobe: [notAZip, notAZip] })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(new Uint8Array(notAZip), {
        status: 200,
        headers: { 'content-length': String(notAZip.length) }
      })
    })

    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    const slug = detectFfmpegPlatform()!.slug
    await expect(ensureFfmpeg(win)).rejects.toThrow(
      `ffmpeg: ffmpeg-6.1-${slug}.zip is not a valid zip archive ` +
        '(no end-of-central-directory record found) — the download was probably truncated. ' +
        'Delete the ffmpeg binaries in Settings → Debug and relaunch to retry.'
    )

    // The same text has to reach the renderer, or the failure stays invisible.
    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed).toBeDefined()
    expect(failed![1].message).toContain('is not a valid zip archive')
    expect(failed![1].message).toContain('Settings → Debug')
  })

  it('prefixes a bare transport error so the modal is readable', async () => {
    // An offline launch rejects `fetch` with the two words `fetch failed`, and
    // that string used to be the entire contents of the new error modal. The
    // rethrown error is deliberately left alone — only the broadcast is dressed.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch failed'))

    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    await expect(ensureFfmpeg(win)).rejects.toThrow('fetch failed')

    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed).toBeDefined()
    expect(failed![1].message).toBe(
      'ffmpeg: download failed (fetch failed). Check your connection; the install retries on next launch.'
    )
    // Explicit: the fs branch added for #472 must not swallow this one.
    expect(failed![1].message).not.toContain('free disk space')
  })

  it('blames the disk, not the connection, for a local filesystem failure', async () => {
    // `downloadToFile`'s write stream (~29 MB per archive), `fs.mkdirSync(dest)`,
    // `fs.mkdtempSync` and the final `rename` all land in the same catch as an
    // offline `fetch`, so a full disk used to be reported as "Check your
    // connection" — which sends the user somewhere that cannot help (#472).
    // Node puts `syscall` on the error it raises for a failed syscall, which is
    // what splits the two cases.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new Error('ENOSPC: no space left on device, write'), {
        code: 'ENOSPC',
        syscall: 'write'
      })
    )

    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    await expect(ensureFfmpeg(win)).rejects.toThrow('ENOSPC: no space left on device, write')

    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed).toBeDefined()
    // Both halves asserted: the advice the user needs, and the absence of the
    // advice that would waste their time. A prefix match would pass on either.
    expect(failed![1].message).toBe(
      'ffmpeg: install failed (ENOSPC: no space left on device, write). ' +
        'Check free disk space and permissions on the temp and app data folders; the install retries on next launch.'
    )
    expect(failed![1].message).not.toContain('Check your connection')
  })

  it('still blames the connection for an offline fetch, whose errno hides on `cause`', async () => {
    // The real offline shape, and the reason the check looks at the error itself
    // rather than walking the chain: `fetch` rejects with a `TypeError` that
    // carries no `syscall` of its own and keeps the errno detail on `cause`. If
    // the #472 split consulted `cause`, this would be misfiled as a disk fault.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), {
          code: 'ENOTFOUND',
          syscall: 'getaddrinfo'
        })
      })
    )

    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    await expect(ensureFfmpeg(win)).rejects.toThrow('fetch failed')

    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed).toBeDefined()
    expect(failed![1].message).toBe(
      'ffmpeg: download failed (fetch failed). Check your connection; the install retries on next launch.'
    )
    expect(failed![1].message).not.toContain('free disk space')
  })

  it.skipIf(process.platform === 'win32')(
    'blames the disk for a filesystem failure while extracting, not a truncated download',
    async () => {
      // `extractEntry` rethrows the raw fs error, so an `ENOSPC` while inflating
      // the ~79 MB of binaries used to arrive as "the download was probably
      // truncated" — and the recovery step it offers, deleting the binaries,
      // does nothing about a full disk (#472). A directory sitting where the
      // `.partial` wants to go is the same class of failure (`EISDIR`, with
      // `syscall: 'open'`) and needs no stubbing of `fs`, which ESM forbids.
      const partialDir = path.join(getFfmpegDir(), `${ffmpegEntry}.partial`)
      fs.mkdirSync(partialDir, { recursive: true })

      const archive = buildSingleEntryZip(ffmpegEntry, ffmpegBytes)
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        return new Response(new Uint8Array(archive), {
          status: 200,
          headers: { 'content-length': String(archive.length) }
        })
      })

      const send = vi.fn()
      const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
        typeof ensureFfmpeg
      >[0]

      await expect(ensureFfmpeg(win)).rejects.toThrow(/EISDIR/)

      const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
      expect(failed).toBeDefined()
      expect(failed![1].message).toBe(
        `ffmpeg: install failed while extracting (EISDIR: illegal operation on a directory, open '${partialDir}'). ` +
          'Check free disk space and permissions on the temp and app data folders; the install retries on next launch.'
      )
      expect(failed![1].message).not.toContain('probably truncated')
      expect(failed![1].message).not.toContain('Check your connection')
    }
  )

  it('leaves a message that already names ffmpeg alone', async () => {
    // `downloadToFile`'s `!res.ok` text reads well on its own; double-prefixing
    // it would produce "ffmpeg: download failed (ffmpeg download failed: 404…)".
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 404, statusText: 'Not Found' })
    )

    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    await expect(ensureFfmpeg(win)).rejects.toThrow(/ffmpeg download failed: 404/)

    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed![1].message).toMatch(/^ffmpeg download failed: 404 Not Found /)
    expect(failed![1].message).not.toContain('Check your connection')
  })

  it('reports an unsupported platform as "failed" instead of throwing silently', async () => {
    // The throw used to run above both the `try` and `sendProgress`, so this was
    // the one install failure the renderer never heard about (#469). Stub the
    // arch rather than the platform so the userData layout is untouched.
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const realArch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'mips', configurable: true })

    // Stubbed, not a bare spy: an unstubbed `spyOn` passes through to the real
    // `fetch`, so giving `detectFfmpegPlatform` a fallback descriptor instead of
    // `null` made this case install real binaries and *resolve*, reporting a
    // resolved promise rather than the missing platform error. Rejecting makes a
    // regressed guard red at `rejects.toThrow` below on the sentinel message,
    // without touching the network; `not.toHaveBeenCalled()` still pins it too.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network access is not expected in this test'))
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as Parameters<
      typeof ensureFfmpeg
    >[0]

    try {
      await expect(ensureFfmpeg(win)).rejects.toThrow('ffmpeg: unsupported platform linux/mips')
    } finally {
      Object.defineProperty(process, 'platform', realPlatform)
      Object.defineProperty(process, 'arch', realArch)
    }

    expect(fetchSpy).not.toHaveBeenCalled()
    const failed = send.mock.calls.find((c) => c[1]?.status === 'failed')
    expect(failed).toBeDefined()
    expect(failed![1].message).toBe('ffmpeg: unsupported platform linux/mips')
    // And nothing claimed the download had started.
    expect(send.mock.calls.some((c) => c[1]?.status === 'downloading')).toBe(false)
  })
})

// #592: Prepare for offline can start while the boot install still downloads.
// Two installs into one directory would each extract to the same
// `<name>.partial` and race on the rename.
describe('ensureFfmpeg single flight', () => {
  const ext = process.platform === 'win32' ? '.exe' : ''
  const ffmpegEntry = `ffmpeg${ext}`
  const ffprobeEntry = `ffprobe${ext}`
  let unpin = (): void => {}

  beforeEach(() => {
    const [a, b] = [Buffer.from('ffmpeg-bytes'), Buffer.from('ffprobe-bytes')]
    unpin = pin({
      ffmpeg: [buildSingleEntryZip(ffmpegEntry, a), a],
      ffprobe: [buildSingleEntryZip(ffprobeEntry, b), b]
    })
    clearFfmpegPaths()
    fs.rmSync(getFfmpegDir(), { recursive: true, force: true })
  })

  afterEach(() => {
    unpin()
    fs.rmSync(getFfmpegDir(), { recursive: true, force: true })
    clearFfmpegPaths()
    vi.restoreAllMocks()
  })

  it('a call while the first is still downloading joins it: one download, one result', async () => {
    const archives: Record<string, Buffer> = {
      [`ffmpeg-6.1-`]: buildSingleEntryZip(ffmpegEntry, Buffer.from('ffmpeg-bytes')),
      [`ffprobe-6.1-`]: buildSingleEntryZip(ffprobeEntry, Buffer.from('ffprobe-bytes'))
    }
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const fetched: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      fetched.push(url)
      // The first archive is held, so the second caller arrives mid-download.
      if (fetched.length === 1) await held
      const key = Object.keys(archives).find((prefix) => url.includes(prefix))!
      return new Response(new Uint8Array(archives[key]), { status: 200 })
    })

    const boot = ensureFfmpeg()
    await vi.waitFor(() => expect(fetched).toHaveLength(1))
    const second = ensureFfmpeg()
    release()
    const [a, b] = await Promise.all([boot, second])

    expect(a).toBe(path.join(getFfmpegDir(), ffmpegEntry))
    expect(b).toBe(a)
    // One download of each archive. On main the second call starts its own.
    expect(fetched.filter((u) => u.includes('ffmpeg-6.1-'))).toHaveLength(1)
    expect(fetched.filter((u) => u.includes('ffprobe-6.1-'))).toHaveLength(1)

    // Settled: the next call starts afresh (here, the files exist).
    const fetchCount = fetched.length
    await expect(ensureFfmpeg()).resolves.toBe(a)
    expect(fetched).toHaveLength(fetchCount)
  })
})

describe('verifyBinary', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-bin-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function script(name: string, body: string): string {
    const p = path.join(dir, name)
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return p
  }

  it.skipIf(process.platform === 'win32')('ok with the first line of -version', async () => {
    const bin = script('good', 'echo "ffmpeg version 6.1 Copyright"; echo second')
    await expect(verifyBinary(bin)).resolves.toEqual({
      ok: true,
      version: 'ffmpeg version 6.1 Copyright'
    })
  })

  it.skipIf(process.platform === 'win32')('a binary that exits non-zero fails', async () => {
    const bin = script('bad', 'exit 3')
    const r = await verifyBinary(bin)
    expect(r.ok).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('a file that is not a program fails', async () => {
    const p = path.join(dir, 'garbage')
    fs.writeFileSync(p, Buffer.from([0, 1, 2, 3]), { mode: 0o755 })
    expect((await verifyBinary(p)).ok).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('a hung binary fails at the timeout', async () => {
    const bin = script('hang', 'sleep 5')
    const r = await verifyBinary(bin, 200)
    expect(r.ok).toBe(false)
  })

  it('a missing path fails without spawning', async () => {
    expect(await verifyBinary(path.join(dir, 'nope'))).toEqual({
      ok: false,
      error: `not found: ${path.join(dir, 'nope')}`
    })
    expect((await verifyBinary('')).ok).toBe(false)
  })
})
