// The page's end of the mpv process's port (#825). The textures stay in here:
// the page gets `VideoFrame`s and closes each one once.

import { sharedTexture, type IpcRendererEvent } from 'electron'
import type { Unsubscribe } from '@shared/ipc/channels'
import type {
  MpvFrameMessage,
  MpvIntent,
  MpvPageMessage,
  MpvPortMessage,
  MpvReport
} from '@shared/mpv-protocol'

type FrameListener = (frame: VideoFrame, width: number, height: number) => void

let port: MessagePort | null = null
let ring = 0
let onFrame: FrameListener | null = null
const reportListeners = new Set<(report: MpvReport) => void>()
/** What a process that starts later has to hear first. */
let size: { width: number; height: number } | null = null
let visible = true

const send = (message: MpvPageMessage): void => port?.postMessage(message)

function receive(from: MessagePort, frame: MpvFrameMessage): void {
  const reply = (message: MpvPageMessage): void => from.postMessage(message)
  if (frame.ring !== ring) {
    ring = frame.ring
    reply({ type: 'ring-passed', ring })
  }
  const { ring: of, slot } = frame
  const release = (): void => reply({ type: 'release', ring: of, slot })
  let imported = false
  try {
    const ntHandle = Buffer.alloc(8)
    ntHandle.writeBigUInt64LE(frame.handle)
    const texture = sharedTexture.subtle.importSharedTexture({
      pixelFormat: 'bgra',
      codedSize: { width: frame.width, height: frame.height },
      timestamp: frame.seq,
      handle: { ntHandle }
    })
    imported = true
    try {
      const picture = texture.getVideoFrame()
      if (onFrame) onFrame(picture, frame.width, frame.height)
      else picture.close()
    } finally {
      // Called once the graphics process has finished with it, which is after
      // the page has closed the frame.
      texture.release(release)
    }
  } catch (err) {
    console.warn('[mpv] could not take a frame:', err)
    // An imported texture gives itself back, and a second release would free the
    // one that is drawn into it next.
    if (imported) reply({ type: 'frame-failed' })
    else reply({ type: 'release', ring: of, slot, failed: true })
  }
}

/** A new mpv process: `mpv:port` brings the page's end of its channel. */
export function acceptMpvPort(event: IpcRendererEvent): void {
  port?.close()
  const mine = event.ports[0]
  port = mine
  ring = 0
  mine.onmessage = ({ data }: MessageEvent<MpvPortMessage>) => {
    // A message that was queued before the port closed can still arrive.
    if (port !== mine) return
    if (data.type === 'frame') receive(mine, data)
    else for (const listener of [...reportListeners]) listener(data.report)
  }
  if (size) send({ type: 'size', ...size })
  if (!visible) send({ type: 'visible', visible })
}

/** The page goes away without a word to Vue: a frame that arrives now would be
 *  imported and never given back (#835). */
export function leaveMpvPort(): void {
  port?.close()
  port = null
}

/**
 * Lets go of the port, then has the process closed. The process closes its
 * handles in this page, so a frame still waiting in the port must not be imported.
 */
export function closeMpvPort<T>(closeProcess: () => T): T {
  leaveMpvPort()
  return closeProcess()
}

export const mpvPort = {
  mpvSend: (intent: MpvIntent): void => send(intent),
  mpvSetSize: (width: number, height: number): void => {
    size = { width, height }
    send({ type: 'size', width, height })
  },
  mpvSetVisible: (value: boolean): void => {
    visible = value
    send({ type: 'visible', visible })
  },
  onMpvReport: (listener: (report: MpvReport) => void): Unsubscribe => {
    reportListeners.add(listener)
    return () => reportListeners.delete(listener)
  },
  /** One listener: whoever gets a frame closes it. */
  onMpvFrame: (listener: FrameListener): Unsubscribe => {
    onFrame = listener
    return () => {
      if (onFrame === listener) onFrame = null
    }
  }
}
