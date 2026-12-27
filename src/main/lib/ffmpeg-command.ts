// The two ways the app runs ffmpeg to completion: a file-to-file command with
// progress, and an `ffprobe` read. Everything else (the MSE pipe, the seek
// probes, skip detection) spawns on its own.
//
// Replaces fluent-ffmpeg, which is archived. That library also started
// `ffmpeg -encoders`, `-formats` and an ffprobe before a merge; this doesn't.

import { execFile, spawn, type ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { INPUT_DAMAGE_LINE, INPUT_READ_ERROR } from './ffmpeg-stderr'

/** How much of stderr an error message can draw on. */
const STDERR_LINES = 100
const INPUT_WARNINGS = 10

/**
 * What ffmpeg 6.1 used for these encoders when nothing was given (#848). 9.1
 * leaves it to the graphics card's driver: AMD's makes files nine times as large.
 * Intel's is from the source of both versions, not measured.
 */
const ENCODER_OPTIONS: Partial<Record<string, readonly string[]>> = {
  hevc_amf: ['-usage', 'transcoding', '-quality', 'speed', '-b:v', '2M'],
  hevc_qsv: ['-b:v', '1M']
}

export interface FfmpegProgress {
  /** `HH:MM:SS.ss` of the output written so far. */
  timemark: string
}

interface Events {
  start: []
  progress: [FfmpegProgress]
  end: []
  error: [Error]
}

/**
 * One ffmpeg run, built up with chained calls. Emits `start` once the process
 * exists, then `progress`, then exactly one of `end` and `error`. A killed run
 * is an `error`.
 */
export class FfmpegCommand extends EventEmitter<Events> {
  ffmpegProc?: ChildProcess
  /**
   * The stderr lines that say the input was short, damaged or unreadable (#815).
   * ffmpeg still exits 0 then, so `end` doesn't mean the output is complete.
   */
  readonly inputWarnings: string[] = []
  private readonly inputs: string[]
  private readonly codecs: string[] = []
  private readonly options: string[] = []
  private target = ''

  constructor(
    input: string,
    private readonly ffmpegPath: string
  ) {
    super()
    this.inputs = [input]
  }

  input(file: string): this {
    this.inputs.push(file)
    return this
  }

  videoCodec(codec: string): this {
    this.codecs.push('-c:v', codec, ...(ENCODER_OPTIONS[codec] ?? []))
    return this
  }

  audioCodec(codec: string): this {
    this.codecs.push('-c:a', codec)
    return this
  }

  /** Arguments as ffmpeg gets them, one string each: nothing is split on spaces. */
  outputOptions(...options: string[]): this {
    this.options.push(...options)
    return this
  }

  output(file: string): this {
    this.target = file
    return this
  }

  /** The output is always overwritten. */
  args(): string[] {
    return [
      ...this.inputs.flatMap((file) => ['-i', file]),
      '-y',
      ...this.codecs,
      ...this.options,
      this.target
    ]
  }

  /** Capped, but a read error is always kept: it changes what the others mean. */
  private noteInputWarning(line: string): void {
    const readError = INPUT_READ_ERROR.test(line)
    if (!readError && !INPUT_DAMAGE_LINE.test(line)) return
    if (
      this.inputWarnings.length < INPUT_WARNINGS ||
      (readError && !this.inputWarnings.some((l) => INPUT_READ_ERROR.test(l)))
    ) {
      this.inputWarnings.push(line)
    }
  }

  run(): void {
    let settled = false
    const settle = (err?: Error): void => {
      if (settled) return
      settled = true
      if (err) this.emit('error', err)
      else this.emit('end')
    }
    let proc: ChildProcess
    try {
      // No stdin, or ffmpeg would read it for its interactive keys.
      proc = spawn(this.ffmpegPath, this.args(), {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true
      })
    } catch (err) {
      // Some spawn errors are thrown, not emitted (#652).
      process.nextTick(settle, err as Error)
      return
    }
    this.ffmpegProc = proc

    const lines: string[] = []
    let rest = ''
    proc.stderr!.setEncoding('utf8')
    proc.stderr!.on('data', (chunk: string) => {
      // The status line is redrawn with a bare \r.
      const parts = (rest + chunk).split(/\r\n|\r|\n/)
      rest = parts.pop() ?? ''
      for (const line of parts) {
        const timemark = /\btime=\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(line)?.[1]
        if (timemark) {
          if (!settled) this.emit('progress', { timemark })
        } else if (line) {
          this.noteInputWarning(line)
          lines.push(line)
          if (lines.length > STDERR_LINES) lines.shift()
        }
      }
    })
    proc.on('error', settle)
    // `close`, not `exit`: by then stderr is complete and the output is closed.
    proc.on('close', (code, signal) => {
      if (rest) this.noteInputWarning(rest)
      if (signal) settle(new Error(`ffmpeg was killed with signal ${signal}`))
      else if (code) {
        if (rest) lines.push(rest)
        settle(new Error(`ffmpeg exited with code ${code}: ${errorLines(lines)}`))
      } else settle()
    })
    if (proc.pid !== undefined) this.emit('start')
  }

  /** Does nothing before `start`. */
  kill(signal: NodeJS.Signals): this {
    this.ffmpegProc?.kill(signal)
    return this
  }
}

/** What follows the last indented or `[component]` line: ffmpeg's own summary of the failure. */
function errorLines(lines: string[]): string {
  const last = lines.findLastIndex((line) => line.startsWith(' ') || line.startsWith('['))
  return (last === lines.length - 1 ? lines.slice(-1) : lines.slice(last + 1)).join('\n')
}

export interface MediaStream {
  codec_type?: string
  codec_name?: string
  profile?: string
  level?: number
}

export interface MediaInfo {
  streams: MediaStream[]
  /** Seconds, or null when the container doesn't say. */
  duration: number | null
}

/** `ffprobe`'s view of a file. Rejects when it can't run or can't read the file. */
export async function probeMedia(ffprobePath: string, file: string): Promise<MediaInfo> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      ffprobePath,
      ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
      { maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, out, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(out))
    )
  })
  const json = JSON.parse(stdout) as {
    streams?: MediaStream[]
    format?: { duration?: string }
  }
  const duration = Number(json.format?.duration)
  return {
    streams: json.streams ?? [],
    duration: Number.isFinite(duration) && duration > 0 ? duration : null
  }
}
