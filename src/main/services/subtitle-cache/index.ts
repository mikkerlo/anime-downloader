import { spawn, type ChildProcess } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import * as fsPromises from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { DEMUX_READ_ERROR } from '../../lib/ffmpeg-stderr'

/** Subtitle files kept, by last use. A typical `.ass` is 50 KB to 2 MB. */
const MAX_FILES = 200
/** A temp file this old belongs to a run that was killed, on quit or by a crash. */
const STALE_TMP_MS = 60 * 60 * 1000

/**
 * The first subtitle track of local `.mkv` files, as ASS text in
 * `<userData>/subtitle-cache/`.
 *
 * ffmpeg has to read the whole `.mkv` to extract a track, which takes seconds
 * and used to run on every open, so playback began without subtitles. A file is
 * extracted once: ahead of time by a merge (`seed`) or by the player for the
 * next episode, otherwise on its first open.
 *
 * The key is the file's name and size, not its path or mtime, so a merged
 * episode stays cached when it moves to cold storage.
 */
export interface SubtitleCache {
  /** The cached track, without starting an extraction. */
  peek(mkvPath: string): Promise<string | undefined>
  hasSubtitleTrack(mkvPath: string): Promise<boolean>
  /** Cached or extracted, one run per file; `undefined` when there is none or it fails. */
  ensure(mkvPath: string, opts?: { background?: boolean }): Promise<string | undefined>
  /** Stores the `.ass` that was just merged into `mkvPath`. */
  seed(mkvPath: string, assPath: string): Promise<void>
  /** Kills running extractions, on quit. */
  dispose(): void
}

export function createSubtitleCache(deps: {
  dir: string
  getFfmpegPath: () => string
  getFfprobePath: () => string
}): SubtitleCache {
  const { dir, getFfmpegPath, getFfprobePath } = deps
  const extracting = new Map<string, Promise<string | undefined>>()
  const children = new Set<ChildProcess>()

  async function fileFor(mkvPath: string): Promise<string> {
    const { size } = await fsPromises.stat(mkvPath)
    const id = createHash('sha1')
      .update(`${path.basename(mkvPath)}\n${size}`)
      .digest('hex')
    return path.join(dir, `${id}.ass`)
  }

  /** stdout of a run that exits 0 and read its whole input. */
  function run(binary: string, args: string[], background = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      children.add(child)
      if (background && child.pid !== undefined) {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
        } catch {
          /* best effort */
        }
      }
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => (stdout += chunk))
      child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)))
      child.once('error', (err) => {
        children.delete(child)
        reject(err)
      })
      child.once('close', (code) => {
        children.delete(child)
        // After a read error ffmpeg ends as if the file did, with exit code 0.
        if (code === 0 && !DEMUX_READ_ERROR.test(stderr)) resolve(stdout)
        else reject(new Error(`${path.basename(binary)} exited ${code}: ${stderr.trim()}`))
      })
    })
  }

  async function read(file: string): Promise<string | undefined> {
    try {
      const content = await fsPromises.readFile(file, 'utf-8')
      const now = new Date()
      void fsPromises.utimes(file, now, now).catch(() => {})
      return content || undefined
    } catch {
      return undefined
    }
  }

  async function evict(): Promise<void> {
    const all = await fsPromises.readdir(dir)
    for (const name of all.filter((n) => n.endsWith('.tmp'))) {
      const file = path.join(dir, name)
      const stat = await fsPromises.stat(file).catch(() => null)
      if (stat && Date.now() - stat.mtimeMs > STALE_TMP_MS) {
        await fsPromises.rm(file, { force: true })
      }
    }
    const names = all.filter((n) => n.endsWith('.ass'))
    if (names.length <= MAX_FILES) return
    const files: { file: string; usedAt: number }[] = []
    for (const name of names) {
      const file = path.join(dir, name)
      const stat = await fsPromises.stat(file).catch(() => null)
      if (stat) files.push({ file, usedAt: stat.mtimeMs })
    }
    files.sort((a, b) => b.usedAt - a.usedAt)
    for (const { file } of files.slice(MAX_FILES)) await fsPromises.rm(file, { force: true })
  }

  /** `fill` writes a temp file, which then becomes `file`. */
  async function store(file: string, fill: (tmp: string) => Promise<unknown>): Promise<void> {
    await fsPromises.mkdir(dir, { recursive: true })
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      await fill(tmp)
      await fsPromises.rename(tmp, file)
    } catch (err) {
      await fsPromises.rm(tmp, { force: true })
      throw err
    }
    await evict()
  }

  async function extract(
    mkvPath: string,
    file: string,
    background: boolean
  ): Promise<string | undefined> {
    const ffmpeg = getFfmpegPath()
    if (!ffmpeg) return undefined
    const startedAt = Date.now()
    try {
      await store(file, (tmp) =>
        run(
          ffmpeg,
          // `-f ass`: the temp name's extension doesn't say the format.
          ['-nostdin', '-y', '-v', 'error', '-i', mkvPath, '-map', '0:s:0', '-c:s', 'ass'].concat(
            '-f',
            'ass',
            tmp
          ),
          background
        )
      )
    } catch (err) {
      console.error('[subtitles] extraction failed:', err)
      return undefined
    }
    console.log(`[subtitles] extracted in ${Date.now() - startedAt} ms: ${path.basename(mkvPath)}`)
    return read(file)
  }

  return {
    async peek(mkvPath) {
      try {
        return await read(await fileFor(mkvPath))
      } catch {
        return undefined
      }
    },
    async hasSubtitleTrack(mkvPath) {
      const ffprobe = getFfprobePath()
      if (!ffprobe || !getFfmpegPath()) return false
      try {
        const args = ['-v', 'error', '-select_streams', 's:0', '-show_entries', 'stream=index']
        return (await run(ffprobe, [...args, '-of', 'csv=p=0', mkvPath])).trim() !== ''
      } catch {
        return false
      }
    },
    async ensure(mkvPath, opts) {
      let file: string
      try {
        file = await fileFor(mkvPath)
      } catch {
        return undefined
      }
      const cached = await read(file)
      if (cached) return cached
      let job = extracting.get(file)
      if (!job) {
        job = extract(mkvPath, file, opts?.background ?? false).finally(() =>
          extracting.delete(file)
        )
        extracting.set(file, job)
      }
      return job
    },
    async seed(mkvPath, assPath) {
      const file = await fileFor(mkvPath)
      await store(file, (tmp) => fsPromises.copyFile(assPath, tmp))
    },
    dispose() {
      for (const child of children) child.kill('SIGKILL')
    }
  }
}
