import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createStreamingService, type MseSession } from '../../src/main/streaming'

// The first picture of a run opened at 0 must not be labelled below 0 (#857).
// Media Source drops a frame there, and every video frame after it up to the
// next keyframe, so the picture stands still while the sound plays.
//
// The files were merged from an .mp4 by ffmpeg 9.1, which keeps the 21 ms that AAC
// starts before the picture; 6.1 moves the picture instead. b0 has no B-frames, and
// then nothing else puts the first picture above that. To make one again:
//   ffmpeg -f lavfi -i testsrc2=size=96x54:rate=24000/1001:duration=3 \
//     -f lavfi -i sine=frequency=440:sample_rate=48000:duration=3 \
//     -c:v libx264 -preset veryfast -crf 35 -bf 0 -c:a aac -b:a 32k b0.mp4
//   ffmpeg -i b0.mp4 -c copy b0.mkv     (this one with 9.1)

const hasFfmpeg =
  (spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf-8' }).stdout ?? '').includes(
    'libx264'
  ) && spawnSync('ffprobe', ['-version']).status === 0

if (process.env.CI && !hasFfmpeg) throw new Error('CI must have ffmpeg with libx264')

const channels = { streamChunk: 'sc', streamEnd: 'se', streamError: 'sx', streamProgress: 'sp' }

function firstPts(file: string, stream: 'v' | 'a'): number {
  const { stdout } = spawnSync(
    'ffprobe',
    [
      ...['-v', 'error', '-select_streams', `${stream}:0`, '-show_entries', 'packet=pts_time'],
      ...['-of', 'csv=p=0', file]
    ],
    { encoding: 'utf-8' }
  )
  return Math.min(...stdout.trim().split(/\s+/).map(parseFloat))
}

describe.skipIf(!hasFfmpeg)('the first picture of a run opened at 0 (#857)', () => {
  let dir: string
  const svc = createStreamingService({
    getFfmpegPath: () => 'ffmpeg',
    getFfprobePath: () => 'ffprobe',
    channels
  })
  const file = (bFrames: number): string =>
    path.join(__dirname, '..', 'fixtures', 'merged-by-9.1', `b${bFrames}.mkv`)

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-picture-'))
  })

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  async function run(
    mkvPath: string,
    transcode: boolean
  ): Promise<{ offset: number; label: number }> {
    const session: MseSession = {
      proc: null as unknown as MseSession['proc'],
      pendingBytes: 0,
      stderrTail: [],
      done: false,
      error: null,
      senderId: 1,
      ready: false,
      prelude: [],
      endPending: false,
      mkvPath,
      generation: 1,
      videoCodec: 'h264',
      transcode,
      audioStrategy: 'copy',
      h264Encoder: transcode ? 'libx264' : null
    }
    const event = { sender: { isDestroyed: () => false, send: (): void => {} } }
    session.proc = svc.spawnFfmpegForSession(session, event, 'sid', 0)
    const offset = await svc.probeSeekAnchor(session, 0)
    while (!session.done) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(session.error).toBeNull()
    const out = path.join(dir, `out-${path.basename(mkvPath)}-${transcode}.mp4`)
    fs.writeFileSync(out, Buffer.concat(session.prelude))
    return { offset, label: firstPts(out, 'v') + offset }
  }

  it('the test file has its sound before the picture', () => {
    expect(firstPts(file(0), 'v')).toBe(0)
    expect(firstPts(file(0), 'a')).toBeLessThan(-0.015)
  })

  for (const transcode of [false, true]) {
    for (const bFrames of [0, 2]) {
      const mode = transcode ? 'converted' : 'copied'
      it(`${mode}, ${bFrames} B-frames: is at 0 or up to a frame after it`, async () => {
        const { label } = await run(file(bFrames), transcode)
        // ffprobe prints whole microseconds.
        expect(label).toBeGreaterThan(-2e-6)
        expect(label).toBeLessThan(1001 / 24000)
      }, 30_000)
    }
  }

  it('a copy with B-frames keeps its negative offset (#560)', async () => {
    expect((await run(file(2), false)).offset).toBeLessThan(-0.015)
  }, 30_000)
})
