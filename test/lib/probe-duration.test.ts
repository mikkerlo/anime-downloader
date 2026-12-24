// `ffprobe -show_format` with a timeout (#592's integrity step), against a fake
// ffprobe script.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  countVideoPackets,
  probeDuration,
  probeVideoTrack
} from '../../src/main/lib/probe-duration'

describe.skipIf(process.platform === 'win32')('probeDuration', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function fake(body: string): string {
    const p = path.join(dir, 'ffprobe')
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return p
  }

  it('reads format.duration', async () => {
    const bin = fake('echo \'{"format":{"duration":"12.5"}}\'')
    await expect(probeDuration(bin, '/x.mp4')).resolves.toEqual({ duration: 12.5 })
  })

  it('a rejected file reports ffprobe’s first stderr line', async () => {
    const bin = fake('echo "moov atom not found" >&2; echo more >&2; exit 1')
    await expect(probeDuration(bin, '/x.mp4')).resolves.toEqual({ error: 'moov atom not found' })
  })

  it('no duration, or output that is not JSON, is an error', async () => {
    await expect(probeDuration(fake('echo \'{"format":{}}\''), '/x')).resolves.toEqual({
      error: 'no duration'
    })
    await expect(probeDuration(fake('echo nope'), '/x')).resolves.toEqual({
      error: 'unreadable ffprobe output'
    })
  })

  it('a hung ffprobe is an error at the timeout', async () => {
    const r = await probeDuration(fake('sleep 5'), '/x', undefined, 200)
    expect('error' in r).toBe(true)
  })

  it('an abort stops it', async () => {
    const ac = new AbortController()
    const running = probeDuration(fake('sleep 5'), '/x', ac.signal)
    ac.abort()
    const r = await running
    expect('error' in r).toBe(true)
  })
  const stream = (json: string, pts = '0'): string =>
    fake(`echo '{"packets":[{"pts_time":"${pts}"}],"streams":[${json}]}'`)

  describe('probeVideoTrack (#815)', () => {
    it('reads an MP4’s own stream duration and index', async () => {
      const bin = stream('{"duration":"20.0","nb_frames":"480","avg_frame_rate":"24/1"}', '4.0')
      await expect(probeVideoTrack(bin, '/x.mp4')).resolves.toEqual({
        duration: 20,
        frames: 480,
        frameRate: 24
      })
    })

    it('takes the first packet off Matroska’s DURATION tag, and ignores the duration ffprobe made up', async () => {
      const bin = stream(
        '{"duration":"9999","avg_frame_rate":"24000/1001","tags":{"DURATION":"01:00:34.023000000"}}',
        '4.023'
      )
      const track = await probeVideoTrack(bin, '/x.mkv')
      expect(track).toMatchObject({ frames: null })
      expect((track as { duration: number }).duration).toBeCloseTo(3630)
      expect((track as { frameRate: number }).frameRate).toBeCloseTo(23.976)
    })

    it.each([
      ['no video stream', ''],
      ['no video duration', '{"avg_frame_rate":"0/0","tags":{"DURATION":"nope"}}'],
      ['no video duration', '{"duration":"0"}'],
      // Without the start, a cut shorter than the offset would pass.
      ['no video duration', '{"tags":{"DURATION":"00:00:10.0"}}', 'N/A']
    ])('%s is an error', async (error, json, pts = '0') => {
      await expect(probeVideoTrack(stream(json, pts), '/x')).resolves.toEqual({ error })
    })

    it('a hung ffprobe is an error at the timeout', async () => {
      const r = await probeVideoTrack(fake('sleep 5'), '/x', undefined, 200)
      expect('error' in r).toBe(true)
    })
  })

  it('countVideoPackets reads the packets, or reports an error', async () => {
    await expect(countVideoPackets(stream('{"nb_read_packets":"569"}'), '/x')).resolves.toEqual({
      packets: 569
    })
    await expect(countVideoPackets(stream('{}'), '/x')).resolves.toEqual({
      error: 'no packet count'
    })
  })
  it.each([
    ['probeVideoTrack', probeVideoTrack],
    ['countVideoPackets', countVideoPackets]
  ])('an aborted %s answers once its process is gone', async (_name, probe) => {
    const pid = path.join(dir, 'pid')
    const ac = new AbortController()
    const running = probe(fake(`echo $$ > '${pid}'; exec sleep 5`), '/x', ac.signal)
    await vi.waitFor(() => expect(fs.readFileSync(pid, 'utf8')).toMatch(/\d+\n/))
    ac.abort()
    expect('error' in (await running)).toBe(true)
    expect(() => process.kill(Number(fs.readFileSync(pid, 'utf8')), 0)).toThrow('ESRCH')
  })
})
