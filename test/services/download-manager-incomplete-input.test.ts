// A merge of an `.mp4` that was cut short (#815). ffmpeg exits 0 on one, so the
// merge used to count as done and the sources were deleted. Driven through the
// `setFfmpegDriver` seam with real files; the figures come from
// merge-incomplete-input-real-ffmpeg.test.ts.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  DownloadManager,
  MergeQuitError,
  type DownloadItem,
  type FfmpegDriver
} from '../../src/main/download-manager'
import { fakeFfmpeg, until, type FakeFfmpeg } from '../helpers/fake-ffmpeg'
import { settleDisk } from '../helpers/settle-disk'

const PARTIAL = '[mov,mp4,m4a,3gp,3g2,mj2 @ 0x1] stream 1, offset 0x254e7: partial file'
const READ_ERROR = '[in#0/mov,mp4 @ 0x1] Error during demuxing: Input/output error'

type Internals = {
  queue: DownloadItem[]
  mergeStatuses: Map<number, { status: string; error?: string }>
  startDownload: (item: DownloadItem) => Promise<void>
}

const item = (over: Partial<DownloadItem>): DownloadItem => ({
  id: 'video-1',
  translationId: 1,
  kind: 'video',
  url: 'http://example.invalid/v.mp4',
  filename: path.join('Show', 'ep1.mp4'),
  animeName: 'Show',
  episodeLabel: 'ep1',
  animeId: 100,
  episodeInt: '1',
  quality: 720,
  translationType: 'subRu',
  author: 'Author',
  status: 'completed',
  bytesReceived: 5,
  totalBytes: 5,
  speed: 0,
  ...over
})

describe('merging a cut-short .mp4 (#815)', () => {
  let userDataDir: string
  let downloadDir: string
  let dm: DownloadManager
  let ff: FakeFfmpeg
  let internals: Internals
  let mergeCompletes: string[]
  let mp4: string
  let ass: string
  let mkv: string

  beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-inc-ud-'))
    downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-inc-dl-'))
    fs.mkdirSync(path.join(downloadDir, 'Show'))
    mp4 = path.join(downloadDir, 'Show', 'ep1.mp4')
    ass = path.join(downloadDir, 'Show', 'ep1.ass')
    mkv = path.join(downloadDir, 'Show', 'ep1.mkv')
    fs.writeFileSync(mp4, 'video')
    fs.writeFileSync(ass, 'subs')
    dm = new DownloadManager(
      downloadDir,
      { getEmbed: async () => ({ stream: [] }) } as never,
      userDataDir
    )
    ff = fakeFfmpeg()
    dm.setFfmpegDriver(ff.driver)
    internals = dm as unknown as Internals
    internals.queue = [
      item({}),
      item({ id: 'sub-1', kind: 'subtitle', filename: path.join('Show', 'ep1.ass') })
    ]
    mergeCompletes = []
    dm.onMergeComplete((info) => {
      mergeCompletes.push(info.mkvFilename)
    })
  })

  afterEach(() => {
    dm.destroy()
    fs.rmSync(userDataDir, { recursive: true, force: true })
    fs.rmSync(downloadDir, { recursive: true, force: true })
  })

  const video = (): DownloadItem => internals.queue.find((i) => i.kind === 'video')!

  /** `null` is a probe that failed. Frames default to a complete 24 fps index. */
  function lengths(input: number | null, output: number | null, frames = (input ?? 0) * 24): void {
    ff.setTrack(async (file) => {
      const duration = file.endsWith('.mkv') ? output : input
      if (duration === null) return null
      return file.endsWith('.mkv')
        ? { duration, frames: null, frameRate: 24 }
        : { duration, frames, frameRate: 24 }
    })
  }

  async function finishWith(warnings: string[]): Promise<void> {
    await until(() => ff.commands.length === 1 && ff.commands[0].ran, 'the merge to start')
    ff.commands[0].inputWarnings.push(...warnings)
    ff.commands[0].finish()
  }

  async function merge(warnings: string[] = [], codec = 'copy'): Promise<void> {
    const cycle = dm.mergeCompleted('/ff', '/fp', codec)
    await finishWith(warnings)
    await cycle
    await settleDisk()
  }

  function expectIncomplete(message: string): void {
    expect(fs.existsSync(mp4)).toBe(true)
    expect(fs.existsSync(ass)).toBe(true)
    expect(fs.existsSync(mkv)).toBe(false)
    expect(video()).toMatchObject({
      status: 'failed',
      incompleteFile: true,
      bytesReceived: 0,
      totalBytes: 0
    })
    expect(video().error).toContain(message)
    expect(internals.queue.find((i) => i.kind === 'subtitle')!.status).toBe('completed')
    expect(internals.mergeStatuses.has(1)).toBe(false)
    expect(mergeCompletes).toEqual([])
  }

  function expectMerged(): void {
    expect(fs.existsSync(mkv)).toBe(true)
    expect(fs.existsSync(mp4)).toBe(false)
    expect(fs.existsSync(ass)).toBe(false)
    expect(video().status).toBe('completed')
    expect(internals.mergeStatuses.get(1)?.status).toBe('completed')
    expect(mergeCompletes).toEqual([path.join('Show', 'ep1.mkv')])
  }

  it('a full-length merge deletes the sources (control)', async () => {
    lengths(20, 20.02)
    await merge()
    expectMerged()
  })

  it('a video track cut in half fails the download and keeps both sources', async () => {
    lengths(20, 10.06)
    await merge()
    expectIncomplete('looks incomplete (10.1 s of 20.0 s)')
    const saved = JSON.parse(fs.readFileSync(path.join(userDataDir, 'queue.json'), 'utf-8'))
    expect(saved.queue[0]).toMatchObject({ status: 'failed', incompleteFile: true })
  })

  it.each([
    ['0.9 s short merges', 19.1, true],
    ['exactly 1 s short merges', 19, true],
    ['1.1 s short is incomplete', 18.9, false]
  ])('the tolerance: %s', async (_name, output, merges) => {
    lengths(20, output)
    await merge()
    if (merges) expectMerged()
    else expectIncomplete('looks incomplete')
  })

  it.each([
    ['the input', null, 20],
    ['the output', 20, null]
  ])('with no length for %s, ffmpeg’s complaint decides', async (_name, input, output) => {
    lengths(input, output)
    await merge([PARTIAL])
    expectIncomplete('looks incomplete (ffmpeg: partial file)')
  })

  it('with no length and no complaint, the merge counts', async () => {
    lengths(null, null)
    await merge()
    expectMerged()
  })

  // An edit list hides 7 s of a trimmed file, which a stream copy keeps.
  it('a cut the hidden pictures make up for is found by counting packets', async () => {
    lengths(23, 23.7, 720)
    ff.setPackets(async () => 569)
    await merge([PARTIAL])
    expectIncomplete('looks incomplete (16.7 s of 23.0 s)')
  })

  it.each([
    ['one frame', 479],
    ['exactly 1 s', 456]
  ])('a file short by %s merges in spite of the complaint', async (_name, packets) => {
    lengths(20, 20)
    ff.setPackets(async () => packets)
    await merge([PARTIAL])
    expectMerged()
  })

  it('a failed packet count leaves ffmpeg’s complaint to decide', async () => {
    lengths(20, 20)
    ff.setPackets(async () => null)
    await merge([PARTIAL])
    expectIncomplete('looks incomplete (ffmpeg: partial file)')
  })

  // A re-encode applies the edit list, so its length is enough, and its frame
  // count is not the input's.
  it('a full-length re-encode merges without counting packets', async () => {
    lengths(23, 23, 720)
    const count = vi.fn(async () => 552)
    ff.setPackets(count)
    await merge([PARTIAL], 'libx265')
    expectMerged()
    expect(count).not.toHaveBeenCalled()
  })

  it('a read error is a failed merge, not a bad download', async () => {
    lengths(20, 10)
    await merge([PARTIAL, READ_ERROR])
    expect(video()).toMatchObject({ status: 'completed', bytesReceived: 5 })
    expect(video().incompleteFile).toBeUndefined()
    expect(internals.mergeStatuses.get(1)).toMatchObject({ status: 'failed' })
    expect(internals.mergeStatuses.get(1)?.error).toBe(
      'Reading the video failed: Error during demuxing: Input/output error'
    )
    expect(fs.existsSync(mp4) && fs.existsSync(ass)).toBe(true)
    expect(fs.existsSync(mkv)).toBe(false)
  })

  describe('downloading it again', () => {
    let realFetch: typeof globalThis.fetch
    let answer: (r: Response | Error) => void

    beforeEach(async () => {
      realFetch = globalThis.fetch
      globalThis.fetch = (() =>
        new Promise<Response>((resolve, reject) => {
          answer = (r) => (r instanceof Error ? reject(r) : resolve(r))
        })) as typeof fetch
      lengths(20, 10)
      await merge()
      expect(dm.isIncompleteFile(mp4)).toBe(true)
      expect(dm.isIncompleteFile(ass)).toBe(false)
    })
    afterEach(() => {
      globalThis.fetch = realFetch
    })

    const whole = (): Response => new Response('whole', { headers: { 'content-length': '5' } })

    // Until then the cut file is still the one on disk, for the skip analysis too.
    it.each([
      ['Retry', () => dm.resume('video-1')],
      ['Restart', () => dm.restart('video-1')]
    ])('%s keeps the mark until the new file is there', async (_name, act) => {
      await act()
      await until(() => answer !== undefined, 'the request')
      expect(video()).toMatchObject({ status: 'downloading', error: undefined })
      expect(dm.isIncompleteFile(mp4)).toBe(true)
      answer(whole())
      await until(() => video().status === 'completed', 'the download')
      expect(fs.readFileSync(mp4, 'utf8')).toBe('whole')
      expect(dm.isIncompleteFile(mp4)).toBe(false)
    })

    it('a player holding the cut file keeps the mark until it lets go', async () => {
      let locked = true
      dm.setFileLockCheck(() => locked)
      dm.resume('video-1')
      await until(() => answer !== undefined, 'the request')
      answer(whole())
      await until(() => video().status === 'completed', 'the download')
      expect(dm.isIncompleteFile(mp4)).toBe(true)
      locked = false
      expect(dm.finalizeDeferred()).toEqual([1])
      expect(fs.readFileSync(mp4, 'utf8')).toBe('whole')
      expect(dm.isIncompleteFile(mp4)).toBe(false)
    })
  })

  it('a later pass leaves the failed download alone', async () => {
    lengths(20, 10)
    await merge()
    await dm.mergeCompleted('/ff', '/fp')
    expect(ff.commands).toHaveLength(1)
  })

  it('a download cancelled while its merge is checked stays cancelled', async () => {
    let answer!: () => void
    ff.setTrack((file) =>
      file.endsWith('.mkv')
        ? new Promise((r) => (answer = () => r({ duration: 10, frames: null, frameRate: 24 })))
        : Promise.resolve({ duration: 20, frames: 480, frameRate: 24 })
    )
    const cycle = dm.mergeCompleted('/ff', '/fp')
    await finishWith([])
    await until(() => answer !== undefined, 'the check')
    dm.cancel('video-1')
    answer()
    await cycle
    expect(video().status).toBe('cancelled')
    expect(internals.mergeStatuses.has(1)).toBe(false)
  })

  describe.each(['length', 'packet count'])('while the output’s %s is being checked', (hung) => {
    let checking: boolean

    /** The output's probe hangs, as on a stalled share, until it is aborted. */
    beforeEach(() => {
      checking = false
      const hang = (signal?: AbortSignal): Promise<null> =>
        new Promise((resolve) => {
          checking = true
          signal!.addEventListener('abort', () => resolve(null))
        })
      const whole = { duration: 20, frames: 480, frameRate: 24 }
      ff.setTrack(async (file, signal) =>
        hung === 'length' && file.includes('.mkv') ? hang(signal) : whole
      )
      ff.setPackets((_file, signal) => hang(signal))
    })

    it('quit removes the output and leaves the group for the next launch', async () => {
      const cycle = dm.mergeCompleted('/ff', '/fp')
      await finishWith([PARTIAL])
      await until(() => checking, 'the check')
      dm.destroy()
      expect(fs.existsSync(mkv)).toBe(false)
      await cycle
      expect(fs.existsSync(mp4) && fs.existsSync(ass)).toBe(true)
      expect(internals.mergeStatuses.get(1)?.status).toBe('merging')
    })

    it('quit removes a scan’s output too', async () => {
      internals.queue = []
      const scan = dm.scanAndMerge('/ff', '/fp')
      await finishWith([PARTIAL])
      await until(() => checking, 'the check')
      dm.destroy()
      expect(fs.existsSync(mkv)).toBe(false)
      await scan
      expect(fs.existsSync(mp4) && fs.existsSync(ass)).toBe(true)
    })

    it.each([
      ['Cancel', undefined],
      ['cancelling the episode', 1]
    ])('%s stops it at once and keeps the sources', async (_name, id) => {
      const cycle = dm.mergeCompleted('/ff', '/fp')
      await finishWith([PARTIAL])
      await until(() => checking, 'the check')
      dm.cancelMerge(id)
      await cycle
      await settleDisk()
      expect(fs.existsSync(mp4) && fs.existsSync(ass)).toBe(true)
      expect(fs.existsSync(mkv)).toBe(false)
      expect(video().status).toBe('completed')
      expect(internals.mergeStatuses.has(1)).toBe(false)
    })

    const exportMerge = (): Promise<unknown> =>
      dm.mergeForExport({
        jobId: 'j',
        ffmpegPath: '/ff',
        ffprobePath: '/fp',
        videoPath: mp4,
        subtitlePath: ass,
        outputPath: `${mkv}.anime-dl-tmp.mkv`,
        codec: 'copy'
      })

    it('an export’s Pause stops it at once; the global Cancel doesn’t', async () => {
      const done = exportMerge().then(
        () => 'done',
        (err: Error) => err.name
      )
      await finishWith([PARTIAL])
      await until(() => checking, 'the check')
      dm.cancelMerge()
      expect(await Promise.race([done, settleDisk().then(() => 'running')])).toBe('running')
      dm.cancelExportMerge('j')
      expect(await done).toBe('AbortError')
    })

    it('quit rejects an export as a quit', async () => {
      const done = exportMerge()
      const rejected = expect(done).rejects.toBeInstanceOf(MergeQuitError)
      await finishWith([PARTIAL])
      await until(() => checking, 'the check')
      dm.destroy()
      await rejected
    })
  })

  // The flag is up, but the killed ffmpeg had already exited 0.
  it('an export paused just before ffmpeg ends is stopped, not done', async () => {
    const probed: string[] = []
    ff.setTrack(async (file) => {
      probed.push(file)
      return { duration: 20, frames: 480, frameRate: 24 }
    })
    const done = dm.mergeForExport({
      jobId: 'j',
      ffmpegPath: '/ff',
      ffprobePath: '/fp',
      videoPath: mp4,
      subtitlePath: ass,
      outputPath: mkv,
      codec: 'copy'
    })
    const rejected = expect(done).rejects.toMatchObject({ name: 'AbortError' })
    await until(() => ff.commands[0]?.ran === true, 'the merge to start')
    dm.cancelExportMerge('j')
    ff.commands[0].finish()
    await rejected
    expect(probed).toEqual([mp4])
  })

  it.skipIf(process.platform === 'win32').each(['probeVideoTrack', 'countVideoPackets'] as const)(
    'the default driver’s %s stops on an abort',
    async (name) => {
      const ffprobe = path.join(userDataDir, 'ffprobe')
      fs.writeFileSync(ffprobe, '#!/bin/sh\nexec sleep 4\n', { mode: 0o755 })
      const fresh = new DownloadManager(downloadDir, {} as never, userDataDir)
      const { ffmpegDriver } = fresh as unknown as { ffmpegDriver: FfmpegDriver }
      const started = Date.now()
      expect(await ffmpegDriver[name](ffprobe, mp4, AbortSignal.timeout(50))).toBeNull()
      expect(Date.now() - started).toBeLessThan(3000)
    }
  )

  describe('Scan & merge', () => {
    beforeEach(() => {
      internals.queue = []
    })

    it.each([
      ['a cut-short file', [], 'looks incomplete (10.0 s of 20.0 s)'],
      ['a read error', [READ_ERROR], 'Reading the video failed']
    ])('%s is reported, keeps the sources and leaves no .mkv', async (_name, warnings, message) => {
      lengths(20, 10)
      const scan = dm.scanAndMerge('/ff', '/fp')
      await finishWith(warnings)
      const result = await scan
      expect(result.merged).toBe(0)
      expect(result.failed).toHaveLength(1)
      expect(result.failed[0]).toContain(message)
      expect(fs.existsSync(mp4) && fs.existsSync(ass)).toBe(true)
      expect(fs.existsSync(mkv)).toBe(false)
    })

    // Its partial .mkv made the next scan skip the episode as already merged.
    it('a failed or cancelled merge leaves no .mkv either', async () => {
      const scan = dm.scanAndMerge('/ff', '/fp')
      await until(() => ff.commands[0]?.ran === true, 'the merge to start')
      ff.commands[0].fail('ffmpeg was killed with signal SIGKILL', 'partial')
      expect((await scan).failed).toHaveLength(1)
      expect(fs.existsSync(mkv)).toBe(false)
    })
  })
})
