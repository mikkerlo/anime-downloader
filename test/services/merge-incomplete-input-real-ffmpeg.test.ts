// Merges with the real ffmpeg and the default driver (#815): what a cut-short
// `.mp4` really looks like after a merge, and that files which only look odd (a
// delayed video track, an edit list) still merge. CI installs the app's own
// pinned 6.1; without an ffmpeg that has libx264 this is skipped locally.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { DownloadManager, type DownloadItem } from '../../src/main/download-manager'

const hasFfmpeg =
  (spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf-8' }).stdout ?? '').includes(
    'libx264'
  ) && spawnSync('ffprobe', ['-version']).status === 0

if (process.env.CI && !hasFfmpeg) throw new Error('CI must have ffmpeg with libx264')

const ASS = `[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,20

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:29.80,Default,,0,0,0,,to the end
`

function ffmpeg(...args: string[]): void {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(r.stderr)
}

const probe = (file: string, ...args: string[]): string =>
  spawnSync('ffprobe', ['-v', 'error', ...args, '-of', 'csv=p=0', file], {
    encoding: 'utf-8'
  }).stdout.trim()

describe.skipIf(!hasFfmpeg)('merging a cut-short .mp4 with the real ffmpeg (#815)', () => {
  let fixtures: string
  let userDataDir: string
  let downloadDir: string
  let dm: DownloadManager

  const fixture = (name: string): string => path.join(fixtures, `${name}.mp4`)

  function cut(name: string, share: number): void {
    const bytes = fs.readFileSync(fixture(name))
    fs.writeFileSync(fixture(`${name}-cut`), bytes.subarray(0, Math.floor(bytes.length * share)))
  }

  beforeAll(() => {
    fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-real-fx-'))
    const fast = ['-movflags', '+faststart']
    // `moov` first, as the CDN serves them: one cut with it last already fails.
    ffmpeg(
      ...['-f', 'lavfi', '-i', 'testsrc=s=160x120:r=24:d=30', '-f', 'lavfi', '-i', 'sine=d=30'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '240', '-pix_fmt', 'yuv420p'],
      ...['-c:a', 'aac', ...fast, fixture('full')]
    )
    ffmpeg(
      ...['-itsoffset', '4', '-i', fixture('full'), '-i', fixture('full')],
      ...['-map', '0:v', '-map', '1:a', '-c', 'copy', ...fast, fixture('delayed')]
    )
    // Past ffprobe's analysis window: it then reports the subtitle's length.
    ffmpeg(
      ...['-itsoffset', '6', '-i', fixture('full'), '-i', fixture('full')],
      ...['-map', '0:v', '-map', '1:a', '-c', 'copy', ...fast, fixture('late')]
    )
    // Not on a keyframe, so an edit list hides the 7 s before it.
    ffmpeg('-ss', '7', '-i', fixture('full'), '-c', 'copy', ...fast, fixture('trimmed'))
    cut('full', 0.5)
    // Its last picture is past 29 s, so only the start offset shows the cut.
    cut('delayed', 0.93)
    cut('late', 0.6)
    cut('trimmed', 0.8)
  })

  afterAll(() => fs.rmSync(fixtures, { recursive: true, force: true }))

  beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-real-ud-'))
    downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-real-dl-'))
    dm = new DownloadManager(downloadDir, {} as never, userDataDir)
  })

  afterEach(() => {
    dm.destroy()
    fs.rmSync(userDataDir, { recursive: true, force: true })
    fs.rmSync(downloadDir, { recursive: true, force: true })
  })

  const at = (ext: string): string => path.join(downloadDir, `Серия 1.${ext}`)

  async function merge(name: string, codec: string): Promise<DownloadItem> {
    fs.copyFileSync(fixture(name), at('mp4'))
    fs.writeFileSync(at('ass'), ASS)
    const base = {
      translationId: 1,
      url: '',
      animeName: 'Show',
      episodeLabel: 'ep1',
      animeId: 1,
      episodeInt: '1',
      quality: 720,
      translationType: 'subRu',
      author: 'Some Team [Субтитры]',
      status: 'completed',
      bytesReceived: 0,
      totalBytes: 0,
      speed: 0
    } as const
    const video: DownloadItem = { ...base, id: 'v', kind: 'video', filename: 'Серия 1.mp4' }
    const sub: DownloadItem = { ...base, id: 's', kind: 'subtitle', filename: 'Серия 1.ass' }
    ;(dm as unknown as { queue: DownloadItem[] }).queue = [video, sub]
    await dm.mergeCompleted('ffmpeg', 'ffprobe', codec)
    return video
  }

  const kept = (): boolean[] => ['mp4', 'ass', 'mkv'].map((ext) => fs.existsSync(at(ext)))

  it.each([
    ['full-cut', 'copy', /s of 30\.0 s\)/],
    ['full-cut', 'libx264', /s of 30\.0 s\)/],
    ['delayed-cut', 'copy', /s of 30\.0 s\)/],
    ['delayed-cut', 'libx264', /s of 30\.0 s\)/],
    ['late-cut', 'copy', /s of 30\.0 s\)/],
    ['late-cut', 'libx264', /s of 30\.0 s\)/],
    // Its length passes against the declared 23 s, so the 30 is from the packets.
    ['trimmed-cut', 'copy', /s of 30\.0 s\)/],
    ['trimmed-cut', 'libx264', /s of 23\.0 s\)/]
  ])('%s, %s: the download fails and the sources stay', async (name, codec, message) => {
    const video = await merge(name, codec)
    expect(video.error).toMatch(message)
    expect(video).toMatchObject({ status: 'failed', incompleteFile: true })
    expect(kept()).toEqual([true, true, false])
  })

  it.each([
    ['full', 'copy'],
    ['full', 'libx264'],
    ['delayed', 'copy'],
    ['delayed', 'libx264'],
    ['late', 'copy'],
    ['late', 'libx264'],
    ['trimmed', 'copy'],
    ['trimmed', 'libx264']
  ])('%s, %s: merges (control)', async (name, codec) => {
    const video = await merge(name, codec)
    expect(video).toMatchObject({ status: 'completed' })
    expect(kept()).toEqual([false, false, true])
  })

  it('the merged file has video, audio and the named, default subtitle', async () => {
    await merge('full', 'copy')
    expect(probe(at('mkv'), '-show_entries', 'stream=codec_name').split('\n')).toEqual([
      'h264',
      'aac',
      'ass'
    ])
    const subtitle = ['-select_streams', 's:0', '-show_entries']
    expect(
      probe(at('mkv'), ...subtitle, 'stream_disposition=default:stream_tags=language,title')
    ).toBe('1,rus,Some Team [Субтитры]')
  })
})
