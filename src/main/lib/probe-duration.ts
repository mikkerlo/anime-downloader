// `ffprobe` reads: a file's duration (#592's integrity step) and its video track
// (#815's check of a merged file), with a timeout and a caller's abort. They
// never reject, also when `execFile` throws (#652); `needsRosetta` marks an
// ffprobe that can't run on this Mac without Rosetta 2.

import { execFile } from 'child_process'
import { NEEDS_ROSETTA, needsRosetta, spawnErrorMessage } from './spawn-failure'

export const PROBE_TIMEOUT_MS = 15_000

export type ProbeDurationResult = { duration: number } | { error: string; needsRosetta?: true }

type ProbeError = { error: string; needsRosetta?: true }

/** How long an aborted probe's process may take to go away, a stalled share aside. */
const ABORT_EXIT_MS = 1_000

/** Runs ffprobe and parses its JSON. Never rejects. */
function ffprobeJson(
  ffprobePath: string,
  args: string[],
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<{ json: unknown } | ProbeError> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        ffprobePath,
        ['-v', 'error', ...args],
        {
          timeout: timeoutMs,
          signal,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024,
          windowsHide: true
        },
        (error, stdout, stderr) => {
          if (error?.name === 'AbortError') {
            // This runs before the process is gone, and Windows refuses to delete
            // a file that it still has open.
            const done = (): void => {
              clearTimeout(timer)
              resolve({ error: error.message })
            }
            const timer = setTimeout(done, ABORT_EXIT_MS)
            if (child.exitCode !== null || child.signalCode !== null || !child.pid) done()
            else child.once('exit', done)
            return
          }
          if (error) {
            const detail = String(stderr ?? '')
              .trim()
              .split('\n')[0]
            resolve({ error: detail || error.message })
            return
          }
          try {
            resolve({ json: JSON.parse(String(stdout)) })
          } catch {
            resolve({ error: 'unreadable ffprobe output' })
          }
        }
      )
    } catch (err) {
      resolve(
        needsRosetta(err)
          ? { error: NEEDS_ROSETTA, needsRosetta: true }
          : { error: spawnErrorMessage(err) }
      )
    }
  })
}

export async function probeDuration(
  ffprobePath: string,
  filePath: string,
  signal?: AbortSignal,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<ProbeDurationResult> {
  const out = await ffprobeJson(
    ffprobePath,
    ['-show_format', '-of', 'json', filePath],
    signal,
    timeoutMs
  )
  if ('error' in out) return out
  const json = out.json as { format?: { duration?: string } } | null
  const duration = Number(json?.format?.duration)
  return Number.isFinite(duration) ? { duration } : { error: 'no duration' }
}

/** A file's first video stream, as the container describes it. */
export interface VideoTrack {
  /** Seconds from the first picture to the last, without the start offset. */
  duration: number
  /** What the container's index declares (MP4), read or not. */
  frames: number | null
  frameRate: number | null
}

interface StreamJson {
  duration?: string
  nb_frames?: string
  avg_frame_rate?: string
  nb_read_packets?: string
  tags?: { DURATION?: string }
}

const firstStream = (json: unknown): StreamJson | undefined =>
  (json as { streams?: StreamJson[] } | null)?.streams?.[0]

const positive = (n: number): number | null => (Number.isFinite(n) && n > 0 ? n : null)

/**
 * The first video stream's length (#815). Not the format's: a subtitle that
 * runs to the end of the episode hides a video track cut in half.
 *
 * An MP4 gives the stream's own duration. In Matroska it is the `DURATION` tag,
 * an end timestamp, less the first packet's. ffprobe's own `start_time` and
 * `duration` can't be used there: when the video starts more than about 5 s in,
 * it fills them in from the format.
 */
export async function probeVideoTrack(
  ffprobePath: string,
  filePath: string,
  signal?: AbortSignal,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<VideoTrack | ProbeError> {
  const entries = 'packet=pts_time:stream=duration,nb_frames,avg_frame_rate:stream_tags=DURATION'
  const out = await ffprobeJson(
    ffprobePath,
    [
      ...['-select_streams', 'v:0', '-read_intervals', '%+#1'],
      ...['-show_entries', entries, '-of', 'json', filePath]
    ],
    signal,
    timeoutMs
  )
  if ('error' in out) return out
  const stream = firstStream(out.json)
  if (!stream) return { error: 'no video stream' }
  const tag = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(stream.tags?.DURATION ?? '')
  const end = tag ? Number(tag[1]) * 3600 + Number(tag[2]) * 60 + Number(tag[3]) : NaN
  const packets = (out.json as { packets?: { pts_time?: string }[] }).packets
  const start = Number(packets?.[0]?.pts_time ?? NaN)
  const duration = positive(tag ? end - start : Number(stream.duration))
  if (duration === null) return { error: 'no video duration' }
  const [num, den] = (stream.avg_frame_rate ?? '').split('/').map(Number)
  return { duration, frames: positive(Number(stream.nb_frames)), frameRate: positive(num / den) }
}

/** Reads the whole file, so it gets longer than a header probe. */
export const COUNT_PACKETS_TIMEOUT_MS = 120_000

/** How many packets the first video stream really holds (#815). */
export async function countVideoPackets(
  ffprobePath: string,
  filePath: string,
  signal?: AbortSignal,
  timeoutMs = COUNT_PACKETS_TIMEOUT_MS
): Promise<{ packets: number } | ProbeError> {
  const out = await ffprobeJson(
    ffprobePath,
    [
      ...['-count_packets', '-select_streams', 'v:0'],
      ...['-show_entries', 'stream=nb_read_packets', '-of', 'json', filePath]
    ],
    signal,
    timeoutMs
  )
  if ('error' in out) return out
  const packets = Number(firstStream(out.json)?.nb_read_packets ?? NaN)
  return Number.isInteger(packets) ? { packets } : { error: 'no packet count' }
}
