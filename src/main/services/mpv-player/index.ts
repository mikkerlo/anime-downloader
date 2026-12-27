// Plays a file through mpv for one page (#825). Main starts the mpv process,
// hands it the page's port, and checks what may be opened. Frames, intents and
// reports go straight between the page and that process.

import * as fs from 'fs'
import * as path from 'path'
import type { MessagePortMain, WebContents } from 'electron'
import type { MpvAdapter } from '../../../../native/mpv/index'
import { VIDEO_EXT_RE } from '@shared/episode-files'
import { missingMpvFile, type MpvFiles } from '../../lib/mpv-library'
import type { MpvProcess } from '../../mpv-host'
import { askAdapter } from '../../mpv-host/adapter'
import { mpvOptions } from './options'
import { shaderFiles } from './shaders'
import type { ShaderLevels } from './shader-levels'

export type MpvPage = Pick<
  WebContents,
  'id' | 'on' | 'once' | 'send' | 'postMessage' | 'getOSProcessId' | 'isDestroyed'
>

export interface MpvPlayerDeps {
  /** Null where the app has no libmpv. */
  files: MpvFiles | null
  fork: () => MpvProcess
  /** The adapter Chromium draws with, if it is known. */
  getAdapter: () => Promise<MpvAdapter | undefined>
  createChannel: () => { port1: MessagePortMain; port2: MessagePortMain }
  /** Keeps the display on while something plays. */
  keepAwake: (on: boolean) => void
  /** Takes the media keys until the returned function is called. */
  grabMediaKeys: (onKey: (key: MpvMediaKey) => void) => () => void
  mediaKeyChannel: string
  /** Tells the page that its player is gone, with the reason. */
  lostChannel: string
  /** Hands the page its port. */
  portChannel: string
  /** Where mpv keeps compiled shaders, so that only their first use is slow. */
  shaderCacheDir: string
  /** What Anime4K's `auto` has learned on this PC. */
  shaderLevels: ShaderLevels
  /** The form of a path mpv is given: Windows' `\\?\` for a long one. */
  spawnPathFor: (abs: string) => string
  closeTimeoutMs?: number
  rebuildDelayMs?: number
  heartbeatMs?: number
}

export interface MpvPlayerService {
  open(page: MpvPage, request: unknown): Promise<MpvOpenResult>
  /** Resolves once mpv has let go of the file. */
  close(pageId: number): Promise<void>
  /** Chromium's graphics process has restarted, perhaps on another adapter. */
  graphicsLost(): void
  /** Resolves when no close is still under way. */
  settled(): Promise<void>
}

interface Session {
  page: MpvPage
  child: MpvProcess
  exited: Promise<void>
  /** Set by `stop`: its exit is expected then. */
  stopping: boolean
  onClosed: () => void
  /** Lets go of what was only taken for the time of the session. */
  dispose: () => void
  rebuilds: number
  adapter?: MpvAdapter
}

const CLOSE_TIMEOUT_MS = 2000
/** After a driver update or a sleep the new device can take a moment. */
const REBUILD_DELAY_MS = 500
const MAX_REBUILDS = 5
/** How often the mpv process says it is alive, and how often in a row it may not. */
const HEARTBEAT_MS = 1000
const MAX_MISSED = 10
/** Drawing for this long makes the next failure a new one. */
const REBUILD_FORGET_MS = 60_000
const MAX_SIZE = 16_384
/** Far above any real `.ass`. */
const MAX_SUBTITLES = 32 * 1024 * 1024

const isSize = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= MAX_SIZE

/**
 * The request, or why it is refused. Only an existing video file by its absolute
 * path gets through, so mpv never sees a URL, a playlist or an option.
 */
function check(request: unknown): MpvOpenRequest | string {
  const r = (request ?? {}) as Partial<Record<keyof MpvOpenRequest, unknown>>
  if (typeof r.open !== 'number' || !Number.isInteger(r.open) || r.open < 1) return 'no open number'
  if (!isSize(r.width) || !isSize(r.height)) return 'no picture size'
  if (typeof r.path !== 'string' || !path.isAbsolute(r.path) || !VIDEO_EXT_RE.test(r.path))
    return 'not a video file'
  if (typeof r.subtitles !== 'string' || r.subtitles.length > MAX_SUBTITLES)
    return 'no subtitle text'
  try {
    if (!fs.statSync(r.path).isFile()) return 'not a video file'
  } catch {
    return 'the file is not there'
  }
  return {
    open: r.open,
    path: r.path,
    subtitles: r.subtitles,
    width: r.width,
    height: r.height
  }
}

export function createMpvPlayerService(deps: MpvPlayerDeps): MpvPlayerService {
  let session: Session | null = null
  /** One start or stop at a time, in the order they were asked for. */
  let queue: Promise<unknown> = Promise.resolve()
  /** The newest open or close. An open that isn't it any more does nothing. */
  let newest = 0
  let newestPage = 0
  const wired = new Set<number>()

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work)
    queue = result.catch(() => {})
    return result
  }

  function lost(of: Session, reason: string): void {
    if (session !== of) return
    session = null
    of.dispose()
    console.warn(`[mpv] player lost: ${reason}`)
    if (!of.page.isDestroyed()) of.page.send(deps.lostChannel, reason)
  }

  function giveUp(of: Session, reason: string): void {
    lost(of, reason)
    of.stopping = true
    of.child.kill()
  }

  /**
   * Whatever watches mpv in its own process can't when a call into mpv or the
   * driver doesn't return. Counted in beats, so a PC that slept misses none.
   */
  function watchHeartbeat(of: Session): () => void {
    let missed = 0
    of.child.on('message', () => (missed = 0))
    const timer = setInterval(() => {
      if (++missed > MAX_MISSED) giveUp(of, 'mpv no longer answers')
    }, deps.heartbeatMs ?? HEARTBEAT_MS)
    return () => clearInterval(timer)
  }

  function rebuild(of: Session, reason: string): void {
    if (of.stopping) return
    if (++of.rebuilds > MAX_REBUILDS) return giveUp(of, reason)
    setTimeout(() => {
      void askAdapter(deps.getAdapter).then((adapter) => {
        if (of.stopping) return
        of.adapter = adapter
        const shaderStarts = deps.shaderLevels.startsFor(adapter)
        of.child.postMessage({ type: 'rebuild', adapter, shaderStarts })
      })
    }, deps.rebuildDelayMs ?? REBUILD_DELAY_MS)
    const seen = of.rebuilds
    setTimeout(() => {
      if (of.rebuilds === seen) of.rebuilds = 0
    }, REBUILD_FORGET_MS).unref()
  }

  async function start(files: MpvFiles, page: MpvPage, request: MpvOpenRequest): Promise<Session> {
    const adapter = await askAdapter(deps.getAdapter)
    if (page.isDestroyed()) throw new Error('the page is gone')
    const child = deps.fork()
    const dir = path.dirname(files.library)
    let onExit!: () => void
    const started: Session = {
      page,
      child,
      exited: new Promise((resolve) => (onExit = resolve)),
      stopping: false,
      onClosed: () => {},
      dispose: () => {},
      rebuilds: 0,
      adapter
    }
    /** A level that is tried again in the same player doesn't count twice. */
    const failed = new Set<string>()
    const { port1, port2 } = deps.createChannel()
    await new Promise<void>((resolve, reject) => {
      child.on('exit', (code) => {
        onExit()
        reject(new Error(`the mpv process stopped (exit code ${code})`))
        if (!started.stopping) lost(started, `the mpv process stopped (exit code ${code})`)
      })
      child.on('message', (reply) => {
        if (reply.type === 'started') resolve()
        else if (reply.type === 'failed') reject(new Error(reply.reason))
        else if (reply.type === 'closed') started.onClosed()
        else if (reply.type === 'render-failed') rebuild(started, reply.reason)
        else if (reply.type === 'playing' && session === started) deps.keepAwake(reply.playing)
        else if (reply.type === 'shader-result') {
          const { key, level, next } = reply
          if (next !== null) {
            if (failed.has(`${key}|${level}`)) return
            failed.add(`${key}|${level}`)
          }
          deps.shaderLevels.result(started.adapter, key, level, next)
        }
      })
      child.postMessage(
        {
          type: 'start',
          files,
          options: mpvOptions(dir, deps.shaderCacheDir),
          shaders: shaderFiles(dir),
          shaderStarts: deps.shaderLevels.startsFor(adapter),
          adapter,
          width: request.width,
          height: request.height,
          pagePid: page.getOSProcessId()
        },
        [port1]
      )
      page.postMessage(deps.portChannel, null, [port2])
    }).catch((err) => {
      started.stopping = true
      child.kill()
      throw err
    })
    const releaseKeys = deps.grabMediaKeys((key) => {
      if (!page.isDestroyed()) page.send(deps.mediaKeyChannel, key)
    })
    const stopWatching = watchHeartbeat(started)
    started.dispose = () => {
      stopWatching()
      releaseKeys()
      deps.keepAwake(false)
    }
    return started
  }

  async function stop(): Promise<void> {
    const ending = session
    if (!ending) return
    session = null
    ending.stopping = true
    ending.dispose()
    const closed = new Promise<void>((resolve) => (ending.onClosed = resolve))
    ending.child.postMessage({ type: 'close' })
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), deps.closeTimeoutMs ?? CLOSE_TIMEOUT_MS)
    })
    const how = await Promise.race([closed, ending.exited, late])
    clearTimeout(timer)
    ending.child.kill()
    // Only its exit frees the file then.
    if (how === 'late') await ending.exited
  }

  function close(pageId: number): Promise<void> {
    if (newestPage === pageId) newest++
    return enqueue(async () => {
      if (session?.page.id === pageId) await stop()
    })
  }

  function watchPage(page: MpvPage): void {
    const { id } = page
    if (wired.has(id)) return
    wired.add(id)
    page.once('destroyed', () => {
      wired.delete(id)
      void close(id)
    })
    page.on('render-process-gone', () => void close(id))
    // A reload too. Its port is gone, and so is whoever would close the session.
    page.on('did-navigate', () => void close(id))
  }

  return {
    async open(page, raw) {
      const { files } = deps
      if (!files) return { ok: false, reason: 'this app has no libmpv', noStart: true }
      const request = check(raw)
      if (typeof request === 'string') return { ok: false, reason: request }
      const missing = missingMpvFile(files)
      if (missing) return { ok: false, reason: missing, noStart: true }
      watchPage(page)
      const mine = ++newest
      newestPage = page.id
      return enqueue(async () => {
        if (newest !== mine) return { ok: true }
        try {
          if (session && session.page !== page) await stop()
          session ??= await start(files, page, request)
          // A close that came during the start is next in the queue.
          if (newest === mine)
            session.child.postMessage({
              type: 'open',
              open: request.open,
              path: deps.spawnPathFor(request.path),
              subtitles: request.subtitles
            })
          return { ok: true }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          return { ok: false, reason, ...(session ? {} : { noStart: true }) }
        }
      })
    },
    close,
    graphicsLost() {
      if (session) rebuild(session, 'the graphics process restarted')
    },
    async settled() {
      await queue
    }
  }
}
