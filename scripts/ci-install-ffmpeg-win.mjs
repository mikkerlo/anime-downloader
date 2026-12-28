// Installs two ffmpeg builds for the real-ffmpeg tests on Windows (#848):
//   <folder>/full  ffbinaries 6.1, which has every encoder: makes the test files
//                  and reads the results. The job puts it on PATH.
//   <folder>/app   the build that the app installs on Windows: runs the app's commands.
//                  The job sets APP_FFMPEG_DIR to it.
//
//   node scripts/ci-install-ffmpeg-win.mjs <folder>
//
// The app's addresses and hashes come from its own manifest, so they can't drift.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FFMPEG_BUILDS } from '../src/main/ffmpeg-manifest.ts'

const FFBINARIES = 'https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v6.1'

export const FULL = {
  ffmpeg: {
    url: `${FFBINARIES}/ffmpeg-6.1-win-64.zip`,
    archive: 'b0fb4bcef9d4b5f7a77d2e4854f80d4ce3e43809bc29fd1f97caa1b467f96993',
    program: 'ba242553f0ff60ad788069d5d376c1b4f7a2f3a3566416e0ed950ca7920da5fa'
  },
  ffprobe: {
    url: `${FFBINARIES}/ffprobe-6.1-win-64.zip`,
    archive: '3c0ea2856cf65edff23a2d4e76b1ceabba65fe8b1bed684ee2eeba24aa9427c3',
    program: 'ae5db42a4b7d7fa719a325082e447adb5df674a69935117eb9dff2292a1f23ec'
  }
}
export const APP = FFMPEG_BUILDS['win-64'].downloads

export function check(file, wanted) {
  const got = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (got !== wanted) throw new Error(`${file}: SHA-256 is ${got}, not ${wanted}`)
}

function install(dir, downloads) {
  mkdirSync(dir, { recursive: true })
  for (const [name, { url, archive, program }] of Object.entries(downloads)) {
    const zip = join(dir, `${name}.zip`)
    // The same limits as ci-install-ffmpeg.sh: a crawl is aborted and retried.
    const limits = ['--retry', '5', '--speed-limit', '100000', '--speed-time', '30']
    execFileSync('curl', ['-fsSL', ...limits, '-o', zip, url], { stdio: 'inherit' })
    check(zip, archive)
    // Windows' own tar reads zip; the one in Git Bash doesn't.
    const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
    execFileSync(tar, ['-xf', zip, '-C', dir, `${name}.exe`], { stdio: 'inherit' })
    rmSync(zip)
    const exe = join(dir, `${name}.exe`)
    check(exe, program)
    const version = execFileSync(exe, ['-hide_banner', '-version'], { encoding: 'utf8' })
    console.log(`${exe}: ${version.split(/\r?\n/)[0]}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const folder = resolve(process.argv[2])
  install(join(folder, 'full'), FULL)
  install(join(folder, 'app'), APP)
}
