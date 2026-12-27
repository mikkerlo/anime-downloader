// The mpv process's side of a player (#825): one mpv, the page's port, and the
// frames between them. Main starts it and is not on the frame path.

import type * as Addon from '../../../native/mpv/index'
import type { MpvPageMessage, MpvPortMessage } from '@shared/mpv-protocol'
import type { MpvHostReply, MpvHostRequest, MpvStartRequest } from './protocol'
import { createMpvSession, type MpvSession } from './session'

/** The part of Electron's `MessagePortMain` used here. */
export interface HostPort {
  postMessage(message: MpvPortMessage): void
  on(event: 'message', listener: (event: { data: MpvPageMessage }) => void): unknown
  start(): void
  close(): void
}

const TICK_MS = 1000

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function createPlayerHost(deps: {
  load: (file: string) => typeof Addon
  post: (reply: MpvHostReply) => void
}): { handle(request: MpvHostRequest, port?: HostPort): void } {
  let player: Addon.MpvPlayer | null = null
  let session: MpvSession | null = null
  let port: HostPort | null = null
  let ticks: ReturnType<typeof setInterval> | undefined

  function start(request: MpvStartRequest, pagePort: HostPort): void {
    const { MpvPlayer } = deps.load(request.files.addon)
    port = pagePort
    player = new MpvPlayer(
      {
        library: request.files.library,
        options: request.options,
        adapter: request.adapter,
        width: request.width,
        height: request.height
      },
      (frame) => pagePort.postMessage({ type: 'frame', ...frame }),
      (event) => {
        if (event.type === 'render-failed')
          deps.post({ type: 'render-failed', reason: event.error })
        else if (event.type === 'log') {
          console.warn(`[mpv] ${event.name}: ${event.text.trimEnd()}`)
          if (event.level === 'error' && /shader|glsl/i.test(event.text)) session?.shaderError()
        } else session?.event(event)
      }
    )
    session = createMpvSession({
      player,
      shaders: request.shaders,
      shaderStarts: request.shaderStarts,
      output: { width: request.width, height: request.height },
      onShaderResult: (result) => deps.post({ type: 'shader-result', ...result }),
      report: (report) => pagePort.postMessage({ type: 'report', report }),
      onPlaying: (playing) => deps.post({ type: 'playing', playing })
    })
    player.attachPage(request.pagePid)
    ticks = setInterval(() => {
      deps.post({ type: 'alive' })
      session?.checkStall()
    }, TICK_MS)
    pagePort.on('message', ({ data }) => fromPage(data))
    pagePort.start()
  }

  function fromPage(message: MpvPageMessage): void {
    if (message.type === 'release') {
      player?.release(message.ring, message.slot)
      if (message.failed) session?.frameFailed()
    } else if (message.type === 'frame-failed') session?.frameFailed()
    else if (message.type === 'ring-passed') player?.ringPassed(message.ring)
    else if (message.type === 'size') {
      player?.resize(message.width, message.height)
      session?.resize({ width: message.width, height: message.height })
    } else if (message.type === 'visible') {
      player?.setVisible(message.visible)
      session?.setVisible(message.visible)
    } else session?.intent(message)
  }

  return {
    handle(request, pagePort) {
      if (request.type === 'start') {
        if (!pagePort) return
        try {
          start(request, pagePort)
          deps.post({ type: 'started' })
        } catch (err) {
          deps.post({ type: 'failed', reason: reason(err) })
        }
      } else if (request.type === 'open') {
        session?.open(request.open, request.path, request.subtitles)
      } else if (request.type === 'rebuild') {
        try {
          player?.rebuild(request.adapter)
          session?.rebuilt(request.shaderStarts)
        } catch (err) {
          deps.post({ type: 'render-failed', reason: reason(err) })
        }
      } else if (request.type === 'close') {
        clearInterval(ticks)
        session?.close()
        port?.close()
        player = session = port = null
        deps.post({ type: 'closed' })
      }
    }
  }
}
