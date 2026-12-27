import { spawnSync } from 'child_process'
import { join } from 'path'

// The real-ffmpeg tests use two builds. The one on PATH makes the test files and
// reads the results, and needs every encoder and filter for that. The app's own
// build, in APP_FFMPEG_DIR, runs what the app runs, and has only what the app
// uses. Without APP_FFMPEG_DIR both are the one on PATH.
const dir = process.env.APP_FFMPEG_DIR
const exe = process.platform === 'win32' ? '.exe' : ''

export const APP_FFMPEG = dir ? join(dir, `ffmpeg${exe}`) : 'ffmpeg'
export const APP_FFPROBE = dir ? join(dir, `ffprobe${exe}`) : 'ffprobe'

const works = (ffmpeg: string, ffprobe: string): boolean =>
  (spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf-8' }).stdout ?? '').includes(
    'libx264'
  ) && spawnSync(ffprobe, ['-version']).status === 0

export const hasFfmpeg = works('ffmpeg', 'ffprobe') && works(APP_FFMPEG, APP_FFPROBE)

// A wrong folder must not pass as "no ffmpeg here".
if (dir && !hasFfmpeg) throw new Error(`no working ffmpeg on PATH or in APP_FFMPEG_DIR (${dir})`)
