// The replacement for fluent-ffmpeg, against scripts that stand in for the
// binaries: argument order, progress, and how a failure and a kill are reported.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { FfmpegCommand, probeMedia } from '../../src/main/lib/ffmpeg-command'

describe.skipIf(process.platform === 'win32')('ffmpeg-command', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-command-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  const script = (body: string): string => {
    const file = path.join(dir, 'fake')
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return file
  }

  function run(cmd: FfmpegCommand): Promise<{ events: string[]; error: string | null }> {
    const events: string[] = []
    return new Promise((resolve) => {
      cmd
        .on('start', () => events.push('start'))
        .on('progress', (p) => events.push(p.timemark))
        .on('end', () => (events.push('end'), setTimeout(resolve, 20, { events, error: null })))
        .on(
          'error',
          (err) => (events.push('error'), setTimeout(resolve, 20, { events, error: err.message }))
        )
        .run()
    })
  }

  it('collects what says the input was short, though it exits 0 (#815)', async () => {
    const partial = '[mov,mp4 @ 0x1] stream 1, offset 0x254e7: partial file'
    const bin = script(
      `printf '%s\\n' '${partial}' 'Stream mapping:' >&2
printf 'frame=1 time=00:00:01.00\\r' >&2
printf '[in#0 @ 0x2] corrupt input packet in stream 0' >&2`
    )
    const cmd = new FfmpegCommand('/x.mp4', bin).output('/x.mkv')
    expect((await run(cmd)).events.at(-1)).toBe('end')
    expect(cmd.inputWarnings).toEqual([partial, '[in#0 @ 0x2] corrupt input packet in stream 0'])
  })

  it('a flood of corrupt packets is capped, and doesn’t hide a read error after it', async () => {
    const readError = 'Error during demuxing: Input/output error'
    const bin = script(
      `i=0; while [ $i -lt 150 ]; do echo "corrupt input packet in stream $i" >&2; i=$((i+1)); done
echo '${readError}' >&2`
    )
    const cmd = new FfmpegCommand('/x.mp4', bin).output('/x.mkv')
    await run(cmd)
    expect(cmd.inputWarnings).toHaveLength(11)
    expect(cmd.inputWarnings[0]).toBe('corrupt input packet in stream 0')
    expect(cmd.inputWarnings.at(-1)).toBe(readError)
  })

  it('passes inputs, codecs, options and the output in order, spaces and Cyrillic intact', async () => {
    const seen = path.join(dir, 'args')
    const bin = script(`printf '%s\\n' "$@" > '${seen}'`)
    const cmd = new FfmpegCommand('/v/Серия 1.mp4', bin)
      .videoCodec('hevc_nvenc')
      .audioCodec('copy')
      .input('/v/Серия 1.ass')
      .outputOptions('-map', '0:v')
      .outputOptions('-metadata:s:s:0', 'title=Some Team')
      .output('/v/Серия 1.mkv')
    expect((await run(cmd)).events).toEqual(['start', 'end'])
    expect(fs.readFileSync(seen, 'utf8').trim().split('\n')).toEqual([
      ...['-i', '/v/Серия 1.mp4', '-i', '/v/Серия 1.ass', '-y'],
      ...['-c:v', 'hevc_nvenc', '-c:a', 'copy', '-map', '0:v'],
      ...['-metadata:s:s:0', 'title=Some Team', '/v/Серия 1.mkv']
    ])
  })

  // 9.1 has no bitrate of its own for them, and the driver's is far higher (#848).
  it.each([
    ['hevc_amf', ['-usage', 'transcoding', '-quality', 'speed', '-b:v', '2M']],
    ['hevc_qsv', ['-b:v', '1M']],
    ['hevc_nvenc', []],
    ['libx265', []],
    ['copy', []]
  ])("%s gets ffmpeg 6.1's defaults where 9.1 dropped them", (codec, options) => {
    const cmd = new FfmpegCommand('i', 'ffmpeg').videoCodec(codec).audioCodec('copy').output('o')
    expect(cmd.args()).toEqual(['-i', 'i', '-y', '-c:v', codec, ...options, '-c:a', 'copy', 'o'])
  })

  it('reports progress from the \\r status line, also when it arrives in pieces', async () => {
    const bin = script(
      `printf 'size=1 time=00:00:0' >&2; sleep 0.05; printf '1.50 bitrate=1\\rsize=2 time=N/A bitrate=1\\rsize=3 time=01:02:03.04 x\\n' >&2`
    )
    expect((await run(new FfmpegCommand('i', bin).output('o'))).events).toEqual([
      'start',
      '00:00:01.50',
      '01:02:03.04',
      'end'
    ])
  })

  it("a failure carries the exit code and ffmpeg's closing lines, not the banner", async () => {
    const bin = script(
      `printf 'ffmpeg version 6.1\\n  built with gcc\\n[mkv @ 0x1] detail\\nout.mkv: No space left on device\\n' >&2; exit 228`
    )
    expect(await run(new FfmpegCommand('i', bin).output('o'))).toEqual({
      events: ['start', 'error'],
      error: 'ffmpeg exited with code 228: out.mkv: No space left on device'
    })
  })

  it('a kill is one error; a kill before start does nothing', async () => {
    const cmd = new FfmpegCommand('i', script('exec sleep 5')).output('o')
    cmd.kill('SIGKILL')
    cmd.on('start', () => setTimeout(() => cmd.kill('SIGKILL'), 20))
    expect(await run(cmd)).toEqual({
      events: ['start', 'error'],
      error: 'ffmpeg was killed with signal SIGKILL'
    })
  })

  it('a missing binary is an error, without a start', async () => {
    const { events, error } = await run(new FfmpegCommand('i', path.join(dir, 'no')).output('o'))
    expect(events).toEqual(['error'])
    expect(error).toMatch(/ENOENT/)
  })

  it('probeMedia reads streams and duration, and null for a duration ffprobe lacks', async () => {
    const json = (format: object): string =>
      script(
        `echo '${JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'hevc', profile: 'Main', level: 120 }], format })}'`
      )
    expect(await probeMedia(json({ duration: '1430.07' }), 'x')).toEqual({
      streams: [{ codec_type: 'video', codec_name: 'hevc', profile: 'Main', level: 120 }],
      duration: 1430.07
    })
    expect((await probeMedia(json({}), 'x')).duration).toBeNull()
    await expect(probeMedia(script('echo "x: Invalid data" >&2; exit 1'), 'x')).rejects.toThrow(
      'x: Invalid data'
    )
  })
})
