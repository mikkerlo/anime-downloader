import { app, BrowserWindow } from 'electron'
import { EVENT_CHANNELS } from '@shared/ipc/channels'
import * as fs from 'fs'
import * as fsPromises from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import { createHash } from 'crypto'
import { execFile } from 'child_process'
import { pipeline } from 'stream/promises'
import { Readable } from 'stream'
import { extractZip } from './lib/unzip'
import { fetchWithTimeout, OfflineError } from './lib/net'
import { isTransportError } from './lib/errors'
import { FFMPEG_BUILDS, type FfmpegBuild, type FfmpegProgram } from './ffmpeg-manifest'
import { NEEDS_ROSETTA, needsRosetta, spawnErrorMessage } from './lib/spawn-failure'

const PROGRAMS: readonly FfmpegProgram[] = ['ffmpeg', 'ffprobe']

/** Next to the programs, written last: which build they are (#848). */
const RECORD_FILE = 'build.json'

let ffmpegPath = ''
let ffprobePath = ''

export function getFfmpegPath(): string {
  return ffmpegPath
}

export function getFfprobePath(): string {
  return ffprobePath
}

export function clearFfmpegPaths(): void {
  ffmpegPath = ''
  ffprobePath = ''
}

export function getFfmpegDir(): string {
  return path.join(app.getPath('userData'), 'ffmpeg')
}

export interface FfmpegPlatformInfo {
  slug: string
  binaryName: string
}

export function detectFfmpegPlatform(
  plat: NodeJS.Platform = process.platform,
  arch: string = process.arch
): FfmpegPlatformInfo | null {
  if (plat === 'win32') {
    return { slug: 'win-64', binaryName: 'ffmpeg.exe' }
  }
  if (plat === 'darwin') {
    return { slug: 'macos-64', binaryName: 'ffmpeg' }
  }
  if (plat === 'linux') {
    if (arch === 'x64') return { slug: 'linux-64', binaryName: 'ffmpeg' }
    if (arch === 'ia32') return { slug: 'linux-32', binaryName: 'ffmpeg' }
    if (arch === 'arm64') return { slug: 'linux-arm-64', binaryName: 'ffmpeg' }
    if (arch === 'arm') return { slug: 'linux-armhf-32', binaryName: 'ffmpeg' }
  }
  return null
}

async function downloadToFile(
  url: string,
  dest: string,
  onProgress?: (received: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetchWithTimeout(url, { redirect: 'follow', signal })
  if (!res.ok || !res.body)
    throw new Error(`ffmpeg download failed: ${res.status} ${res.statusText} (${url})`)
  const totalHeader = res.headers.get('content-length')
  const total = totalHeader ? Number(totalHeader) : 0
  let received = 0
  const reader = (Readable.fromWeb(res.body as never) as Readable).on('data', (chunk: Buffer) => {
    received += chunk.length
    if (onProgress) onProgress(received, total)
  })
  await pipeline(reader, fs.createWriteStream(dest), { signal })
}

const ISSUES_URL = 'https://github.com/mikkerlo/anime-downloader/issues'

const DISK_ADVICE =
  'Check free disk space and permissions on the temp and app data folders; the install retries on next launch.'

/**
 * Tell a local filesystem failure apart from a transport one (#472).
 *
 * Node puts `syscall` on the error it raises for a failed syscall — `ENOSPC`
 * from the write stream in `downloadToFile` (~29 MB per archive, ~79 MB once
 * inflated), `EACCES`/`EPERM` from `fs.mkdirSync(dest)` or `fs.mkdtempSync`, a
 * failed `rename`. An offline `fetch` rejects with a `TypeError` that keeps its
 * errno detail on `cause` instead, so the property on the error itself is
 * enough to split the two: without this check a full disk is reported as
 * "Check your connection", which sends the user in the wrong direction.
 */
function isFilesystemError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'syscall' in err
}

/**
 * Wrap `extractZip`'s structural message (#469) with the `ffmpeg:` prefix and
 * the recovery step the user can actually take. The extractor is shared with
 * fpcalc, so it deliberately knows nothing about either product; the split is
 * asserted on both sides in the tests.
 */
function describeExtractFailure(err: unknown): string {
  const inner = err instanceof Error ? err.message : String(err)
  // An unsupported method is a zip-feature gap on our side — nothing the user
  // can do but tell us. Everything else (no EOCD, truncated directory, a short
  // entry) means the bytes on disk are bad, and deleting them is the fix.
  if (/unsupported zip compression method/.test(inner)) {
    return `ffmpeg: ${inner}. Please report this at ${ISSUES_URL}.`
  }
  // `extractEntry` rethrows the raw fs error, so an `ENOSPC` while inflating
  // the ~79 MB of binaries arrives here too — and "probably truncated" is just
  // as wrong an answer as blaming the network (#472).
  if (isFilesystemError(err)) {
    return `ffmpeg: install failed while extracting (${inner}). ${DISK_ADVICE}`
  }
  return (
    `ffmpeg: ${inner} — the download was probably truncated. ` +
    'Delete the ffmpeg binaries in Settings → Debug and relaunch to retry.'
  )
}

/**
 * Last stop before the text reaches the user (#469). Everything this module
 * raises itself already names ffmpeg and carries its own next step — the
 * extractor wrap above, the `!res.ok` text in `downloadToFile`, the
 * binary-not-found throw, the unsupported-platform throw. Anything else came
 * from under us, and an offline `fetch` rejects with the bare two words
 * `fetch failed`, which is the single most likely thing the new error modal
 * will ever display. Give those a prefix and a next step — but only after
 * `isFilesystemError` has taken the local failures out, because a full disk or
 * an unwritable app data folder has nothing to do with the connection.
 *
 * Only the broadcast text is rewritten; `ensureFfmpeg` still rethrows the
 * original error so `cause` chains and existing callers are untouched.
 */
function describeInstallFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (/^ffmpeg[: ]/.test(message)) return message
  if (isFilesystemError(err)) {
    return `ffmpeg: install failed (${message}). ${DISK_ADVICE}`
  }
  return (
    `ffmpeg: download failed (${message}). ` +
    'Check your connection; the install retries on next launch.'
  )
}

async function findBinaryRecursively(dir: string, name: string): Promise<string | null> {
  let entries: fs.Dirent[]
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name === name) return full
    if (entry.isDirectory()) {
      const found = await findBinaryRecursively(full, name)
      if (found) return found
    }
  }
  return null
}

async function sha256(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(fs.createReadStream(file), hash, { signal })
  return hash.digest('hex')
}

function programPaths(dir: string): Record<FfmpegProgram, string> {
  const ext = process.platform === 'win32' ? '.exe' : ''
  return { ffmpeg: path.join(dir, `ffmpeg${ext}`), ffprobe: path.join(dir, `ffprobe${ext}`) }
}

function hasPrograms(dir: string): boolean {
  return Object.values(programPaths(dir)).every((p) => fs.existsSync(p))
}

/** Downloads one program into `destDir`. Neither a wrong archive nor a wrong program stays there. */
async function fetchComponent(
  component: FfmpegProgram,
  build: FfmpegBuild,
  destDir: string,
  onProgress?: (received: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const { url, archive, program } = build.downloads[component]
  const finalPath = programPaths(destDir)[component]
  const binaryName = path.basename(finalPath)
  const asset = path.basename(url)
  // The randomness lives in the directory, not the filename, so the archive on
  // disk keeps its real asset name — `extractZip` labels its errors with the
  // basename and the user-facing message has to name the asset, not a token.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anime-dl-ffmpeg-'))
  const tmpArchive = path.join(tmpDir, asset)
  try {
    await downloadToFile(url, tmpArchive, onProgress, signal)
    if ((await sha256(tmpArchive, signal)) !== archive) {
      throw new Error(
        `ffmpeg: ${asset} is not the expected file (its checksum differs), so it was not installed. ` +
          'The download was probably damaged; the install retries on next launch.'
      )
    }
    try {
      await extractZip(tmpArchive, destDir)
    } catch (err) {
      throw new Error(describeExtractFailure(err), { cause: err })
    }
    const extracted = await findBinaryRecursively(destDir, binaryName)
    if (!extracted) throw new Error(`ffmpeg: ${binaryName} not found after extracting ${asset}`)
    if (extracted !== finalPath) {
      await fsPromises.rename(extracted, finalPath)
    }
    if ((await sha256(finalPath, signal)) !== program) {
      await fsPromises.rm(finalPath, { force: true })
      throw new Error(`ffmpeg: ${binaryName} from ${asset} is not the expected program`)
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(finalPath, 0o755)
      } catch {
        /* ignore */
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

interface BuildRecord extends Record<FfmpegProgram, string> {
  tag: string
}

const recordOf = (build: FfmpegBuild): BuildRecord => ({
  tag: build.tag,
  ffmpeg: build.downloads.ffmpeg.program,
  ffprobe: build.downloads.ffprobe.program
})

/** Written under another name and renamed, so that a crash can't leave half a record. */
async function writeRecord(dir: string, build: FfmpegBuild): Promise<void> {
  const file = path.join(dir, RECORD_FILE)
  await fsPromises.writeFile(`${file}.tmp`, JSON.stringify(recordOf(build), null, 2))
  await fsPromises.rename(`${file}.tmp`, file)
}

async function readRecord(dir: string): Promise<Partial<BuildRecord> | null> {
  try {
    return JSON.parse(await fsPromises.readFile(path.join(dir, RECORD_FILE), 'utf8'))
  } catch {
    return null
  }
}

const samePrograms = (
  a: Partial<Record<FfmpegProgram, string>>,
  b: Partial<Record<FfmpegProgram, string>>
): boolean => PROGRAMS.every((name) => a[name] !== undefined && a[name] === b[name])

/** Whether the record in `dir` names exactly this build. */
async function recordMatches(dir: string, build: FfmpegBuild): Promise<boolean> {
  const found = await readRecord(dir)
  return found !== null && found.tag === build.tag && samePrograms(found, recordOf(build))
}

function wantedBuild(): FfmpegBuild | null {
  const slug = detectFfmpegPlatform()?.slug
  return (slug && FFMPEG_BUILDS[slug]) || null
}

export type BinaryCheck =
  | { ok: true; version: string }
  | { ok: false; error: string; needsRosetta?: true }

function spawnFailed(err: unknown): BinaryCheck {
  return needsRosetta(err)
    ? { ok: false, error: NEEDS_ROSETTA, needsRosetta: true }
    : { ok: false, error: spawnErrorMessage(err) }
}

/**
 * Runs `<bin> -version` (#592): `ensureFfmpeg` only checks that the files
 * exist, so a truncated or wrong-arch binary passes it. Never rejects, also
 * when `execFile` throws (#652); `needsRosetta` marks an x86_64 binary on an
 * Apple Silicon Mac without Rosetta 2.
 */
export function verifyBinary(binPath: string, timeoutMs = 5000): Promise<BinaryCheck> {
  if (!binPath || !fs.existsSync(binPath)) {
    return Promise.resolve({ ok: false, error: `not found: ${binPath || '(no path)'}` })
  }
  return new Promise((resolve) => {
    try {
      execFile(binPath, ['-version'], { timeout: timeoutMs }, (error, stdout) => {
        if (error) {
          resolve(spawnFailed(error))
          return
        }
        resolve({ ok: true, version: String(stdout).split('\n')[0] ?? '' })
      })
    } catch (err) {
      resolve(spawnFailed(err))
    }
  })
}

export interface FfmpegInfo {
  available: boolean
  version: string
  path: string
  encoders: string[]
  /** Installed but can't run without Rosetta 2 (#652); only on macOS, only when unavailable. */
  needsRosetta?: true
}

/** What `ffmpeg:check` answers (`checkFfmpeg` in `index.ts`): `-version`, then the HEVC encoders. */
export function checkFfmpegAt(ffmpegPath: string): Promise<FfmpegInfo> {
  const result: FfmpegInfo = { available: false, version: '', path: ffmpegPath, encoders: [] }
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) return Promise.resolve(result)

  return verifyBinary(ffmpegPath).then((check) => {
    if (!check.ok) {
      console.error(`[ffmpeg] Not available at ${ffmpegPath}:`, check.error)
      if (check.needsRosetta) result.needsRosetta = true
      return result
    }

    const firstLine = check.version
    const versionMatch = firstLine.match(/ffmpeg version (\S+)/)
    result.available = true
    result.version = versionMatch ? versionMatch[1] : firstLine
    console.log(`[ffmpeg] Found: ${result.version} at ${ffmpegPath}`)

    // Detect available HEVC encoders
    return new Promise<FfmpegInfo>((resolve) => {
      try {
        execFile(ffmpegPath, ['-encoders'], { timeout: 5000 }, (err2, stdout2) => {
          if (!err2) {
            const candidates = [
              'libx265',
              'hevc_nvenc',
              'hevc_amf',
              'hevc_qsv',
              'hevc_videotoolbox'
            ]
            for (const enc of candidates) {
              if (stdout2.includes(enc)) {
                result.encoders.push(enc)
              }
            }
            console.log(`[ffmpeg] Available HEVC encoders: ${result.encoders.join(', ') || 'none'}`)
          }
          resolve(result)
        })
      } catch {
        resolve(result)
      }
    })
  })
}

// Replacing an installed ffmpeg with another build (#848).
//
// The update is downloaded and checked into `ffmpeg.new` while the app runs, and
// swapped in at the next start only: a session keeps the encoder it tested
// (`cachedH264Encoder`) and the encoder list in `ffmpegStatus`. `ffmpeg.old` is
// the pair that was in use, kept until the new one is in place.

const stagedDir = (): string => `${getFfmpegDir()}.new`
const previousDir = (): string => `${getFfmpegDir()}.old`
const removeDir = (dir: string): Promise<void> =>
  fsPromises.rm(dir, { recursive: true, force: true })

async function swapInStagedBuild(): Promise<void> {
  const dir = getFfmpegDir()
  const staged = stagedDir()
  const previous = previousDir()
  if (!fs.existsSync(staged) && !fs.existsSync(previous)) return
  try {
    const build = wantedBuild()
    if (fs.existsSync(staged)) {
      if (build && hasPrograms(staged) && (await recordMatches(staged, build))) {
        // With a working pair in `dir`, an `ffmpeg.old` is left over. Without
        // one it is the only working pair, and what is in `dir` is a rest.
        if (hasPrograms(dir) || !hasPrograms(previous)) {
          await removeDir(previous)
          if (fs.existsSync(dir)) await fsPromises.rename(dir, previous)
        } else {
          await removeDir(dir)
        }
        await fsPromises.rename(staged, dir)
        console.log(`[ffmpeg] Updated to ${build.tag}`)
      } else {
        await removeDir(staged)
      }
    }
  } catch (err) {
    // Windows refuses while a file in the folder is open, for example while
    // Defender scans it. The next start tries again.
    console.warn('[ffmpeg] The update could not be swapped in yet:', err)
  }
  try {
    if (!hasPrograms(dir) && hasPrograms(previous)) {
      await removeDir(dir)
      await fsPromises.rename(previous, dir)
    }
    if (hasPrograms(dir)) await removeDir(previous)
  } catch (err) {
    console.warn('[ffmpeg] Cleaning up after an update failed:', err)
  }
}

let startStep: Promise<void> | null = null

/**
 * Finishes an update that an earlier session prepared, or undoes one that was
 * cut short. It runs once per process, and every `ensureFfmpeg` waits for it, so
 * a reconnect or Prepare for offline later in the session can't swap.
 */
export function finishFfmpegUpdateAtStart(): Promise<void> {
  startStep ??= swapInStagedBuild()
  return startStep
}

let update: { done: Promise<void>; abort: AbortController } | null = null

/** Never rejects. The pair in use stays as it is, whatever happens here. */
async function prepareUpdate(signal: AbortSignal, isOffline: () => boolean): Promise<void> {
  const dir = getFfmpegDir()
  const staged = stagedDir()
  try {
    const build = wantedBuild()
    if (!build || !hasPrograms(dir)) return
    if (await recordMatches(dir, build)) return
    const paths = programPaths(dir)
    const installed = {
      ffmpeg: await sha256(paths.ffmpeg, signal),
      ffprobe: await sha256(paths.ffprobe, signal)
    }
    signal.throwIfAborted()
    if (samePrograms(installed, recordOf(build))) {
      // From before there were records, or the same programs under another tag.
      await writeRecord(dir, build)
      return
    }
    const record = await readRecord(dir)
    const ours = record ? [record] : (build.earlier ?? [])
    if (!ours.some((programs) => samePrograms(installed, programs))) {
      console.log('[ffmpeg] Not one that the app installed, so it is left alone')
      return
    }
    if (hasPrograms(staged) && (await recordMatches(staged, build))) return
    if (isOffline()) return
    await removeDir(staged)
    await fsPromises.mkdir(staged, { recursive: true })
    console.log(`[ffmpeg] Downloading an update, ${build.tag} ...`)
    for (const name of PROGRAMS) await fetchComponent(name, build, staged, undefined, signal)
    for (const program of Object.values(programPaths(staged))) {
      // Not killed by `signal`: whoever cancels waits for it, since Windows can't
      // delete a program that is running.
      const check = await verifyBinary(program)
      if (!check.ok) throw new Error(`${path.basename(program)}: ${check.error}`)
      signal.throwIfAborted()
    }
    await writeRecord(staged, build)
    console.log(`[ffmpeg] ${build.tag} is ready and will be used from the next start`)
  } catch (err) {
    if (!signal.aborted) console.warn('[ffmpeg] No update this time:', err)
    await removeDir(staged).catch(() => {})
  }
}

/**
 * Prepares an update in the background when the installed pair isn't this app's
 * build, and records what an older install is. It sends no progress events: a
 * `failed` there would bring up the first-start overlay.
 */
export function updateFfmpeg(isOffline: () => boolean = () => false): Promise<void> {
  // An install in progress already gets this app's build.
  if (ffmpegInFlight) return Promise.resolve()
  if (!update) {
    const abort = new AbortController()
    const current = { abort, done: Promise.resolve() }
    current.done = prepareUpdate(abort.signal, isOffline).finally(() => {
      if (update === current) update = null
    })
    update = current
  }
  return update.done
}

/** Stops a running update, waits until it has let go of its files, and deletes them. */
export async function cancelFfmpegUpdate(): Promise<void> {
  update?.abort.abort()
  await update?.done
  await removeDir(stagedDir())
}

/** Settings > Debug: the programs, their record, and anything an update left. */
export async function deleteFfmpeg(): Promise<void> {
  await cancelFfmpegUpdate().catch(() => {})
  const dir = getFfmpegDir()
  const files = [...Object.values(programPaths(dir)), path.join(dir, RECORD_FILE)]
  await Promise.all(files.map((file) => fsPromises.rm(file, { force: true }).catch(() => {})))
  await removeDir(previousDir()).catch(() => {})
  clearFfmpegPaths()
}

let ffmpegInFlight: Promise<string> | null = null
let installedListener: (() => void | Promise<void>) | null = null

/** Called after every completed install: the new programs may have other encoders. */
export function onFfmpegInstalled(listener: (() => void | Promise<void>) | null): void {
  installedListener = listener
}

/**
 * Resolves `''` without downloading while `isOffline()` is true (#567): the
 * install is skipped, not failed, so no error modal, and the caller retries it
 * when the app is online again.
 *
 * With both programs installed it resolves at once, whatever build they are:
 * replacing them is `updateFfmpeg`'s, which nobody waits for.
 *
 * Single-flight (#592): a call while an install runs gets that same promise,
 * so the boot install and Prepare for offline never extract into the same
 * directory at once.
 */
export function ensureFfmpeg(
  win?: BrowserWindow,
  isOffline: () => boolean = () => false
): Promise<string> {
  ffmpegInFlight ??= finishFfmpegUpdateAtStart()
    .then(() => installFfmpeg(win, isOffline))
    .finally(() => {
      ffmpegInFlight = null
    })
  return ffmpegInFlight
}

/** Where `ensureFfmpeg` installs the two binaries. */
export function ffmpegInstallPaths(): { ffmpeg: string; ffprobe: string } {
  return programPaths(getFfmpegDir())
}

async function installFfmpeg(
  win: BrowserWindow | undefined,
  isOffline: () => boolean
): Promise<string> {
  const dest = getFfmpegDir()
  const { ffmpeg: ffmpegBin, ffprobe: ffprobeBin } = ffmpegInstallPaths()

  if (fs.existsSync(ffmpegBin) && fs.existsSync(ffprobeBin)) {
    ffmpegPath = ffmpegBin
    ffprobePath = ffprobeBin
    return ffmpegBin
  }

  if (isOffline()) {
    console.log('[ffmpeg] Offline: install deferred until the app is online')
    return ''
  }

  const sendProgress = (status: string, progress?: number, message?: string): void => {
    if (win && !win.isDestroyed()) {
      win.webContents.send(EVENT_CHANNELS.FFMPEG_DOWNLOAD_PROGRESS, { status, progress, message })
    }
  }

  try {
    // Inside the `try`, and below `sendProgress`, on purpose (#469). This throw
    // used to sit above both, so an unsupported platform was the one install
    // failure that never emitted `'failed'` at all — not a renderer-subscription
    // race, just a report that was never sent. It now reports like every other
    // failure.
    const build = wantedBuild()
    if (!build) {
      throw new Error(`ffmpeg: unsupported platform ${process.platform}/${process.arch}`)
    }

    // This installs the build an update would, so a stalled one isn't waited for.
    await cancelFfmpegUpdate()
    fs.mkdirSync(dest, { recursive: true })
    // Until both programs are there, no record: the old one is about other files.
    await fsPromises.rm(path.join(dest, RECORD_FILE), { force: true })

    console.log(`[ffmpeg] Downloading ffmpeg + ffprobe, ${build.tag} ...`)
    sendProgress('downloading', 0)

    for (const [i, name] of PROGRAMS.entries()) {
      await fetchComponent(name, build, dest, (received, total) => {
        if (total > 0) {
          sendProgress('downloading', Math.round(((i + received / total) / PROGRAMS.length) * 100))
        }
      })
    }
    await writeRecord(dest, build)

    ffmpegPath = ffmpegBin
    ffprobePath = ffprobeBin
    sendProgress('done', 100)
    console.log(`[ffmpeg] Installed ffmpeg + ffprobe at ${dest}`)
    try {
      await installedListener?.()
    } catch (err) {
      console.warn('[ffmpeg] After the install:', err)
    }
    return ffmpegBin
  } catch (err) {
    // The app went offline mid-install (#567), e.g. between the ffmpeg and
    // ffprobe archives: skipped, not failed, so no error modal; the online
    // kick-off retries it.
    if (err instanceof OfflineError || (isOffline() && isTransportError(err))) {
      sendProgress('deferred')
      console.log('[ffmpeg] Offline: install deferred until the app is online', err)
      return ''
    }
    // The renderer renders this verbatim (#469) — it is the only place a user
    // ever learns why merging is unavailable.
    sendProgress('failed', undefined, describeInstallFailure(err))
    console.error('[ffmpeg] Failed to install:', err)
    throw err
  }
}
