import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ipcMain } from 'electron'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { register } from '../../src/main/ipc/player.ipc'
import { CHANNELS, EVENT_CHANNELS } from '../../src/shared/ipc/channels'
import { InMemoryStorage } from '../helpers/in-memory-storage'
import { noSubtitleCache } from '../helpers/no-subtitle-cache'
import type { SubtitleCache } from '../../src/main/services/subtitle-cache'
import type { AppDeps } from '../../src/main/ipc'

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>

const mkv = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'player-ipc-subs-')), 'show.mkv')
fs.writeFileSync(mkv, 'mkv')

describe('player.ipc — embedded subtitles of an MSE open', () => {
  const send = vi.fn()
  beforeEach(() => send.mockClear())

  function handlersWith(cache: Partial<SubtitleCache>): Map<string, Handler> {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const handle = ipcMain.handle as unknown as ReturnType<typeof vi.fn>
    handle.mockClear()
    register({
      store: new InMemoryStorage({ hevcTranscodeOnPlay: 'ask' }),
      subtitleCache: { ...noSubtitleCache, ...cache },
      streamingService: {
        tmpDir: path.join(path.dirname(mkv), 'remux'),
        probeMkvForMse: async () => ({
          duration: 100,
          videoCodec: 'h264',
          audioStrategy: 'copy',
          streamCopyMimeType: 'video/mp4'
        }),
        probeCopyTimestampOffset: async () => 0,
        probeSeekAnchor: async () => 0,
        pickH264Encoder: async () => ({ name: 'libx264' }),
        registerSession: vi.fn(),
        cleanupSession: vi.fn(),
        spawnFfmpegForSession: () => ({ kill: vi.fn() })
      },
      getFfmpegPath: () => '/bin/ffmpeg',
      getFfprobePath: () => '/bin/ffprobe',
      attachedLibraryService: { spawnPathFor: (p: string) => p }
    } as unknown as AppDeps)
    return new Map(handle.mock.calls as [string, Handler][])
  }
  const event = { sender: { id: 1, isDestroyed: () => false, send } }

  it.each([CHANNELS.PLAYER_REMUX_MKV_STREAM, CHANNELS.PLAYER_REMUX_MKV_STREAM_TRANSCODE])(
    '%s: a cached track is in the reply, with no extraction',
    async (channel) => {
      const ensure = vi.fn()
      const handlers = handlersWith({ peek: async () => 'cached ass', ensure })
      expect(await handlers.get(channel)!(event, mkv)).toMatchObject({
        hasSubtitlesPending: false,
        subtitleContent: 'cached ass'
      })
      expect(ensure).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['extracted', async () => 'fresh ass', 'fresh ass'],
    ['failed', async () => undefined, null],
    ['rejected', async () => Promise.reject(new Error('x')), null]
  ])('pending subtitles are always followed by an event: %s', async (_name, ensure, content) => {
    const handlers = handlersWith({ hasSubtitleTrack: async () => true, ensure })
    const reply = (await handlers.get(CHANNELS.PLAYER_REMUX_MKV_STREAM)!(event, mkv)) as {
      sessionId: string
    }
    expect(reply).toMatchObject({ hasSubtitlesPending: true })
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(EVENT_CHANNELS.PLAYER_STREAM_SUBTITLES, {
        sessionId: reply.sessionId,
        content
      })
    )
  })

  it('prefetch extracts an .mkv in the background, once, and ignores other files', async () => {
    const ensure = vi.fn(async () => 'ass')
    const prefetch = (cache: Partial<SubtitleCache>, file: string): Promise<unknown> =>
      handlersWith({ hasSubtitleTrack: async () => true, ensure, ...cache }).get(
        CHANNELS.PLAYER_PREFETCH_SUBTITLES
      )!(event, file)
    await prefetch({ peek: async () => 'already there' }, mkv)
    await prefetch({}, '/x/show.mp4')
    expect(ensure).not.toHaveBeenCalled()
    await prefetch({}, mkv)
    expect(ensure).toHaveBeenCalledWith(mkv, { background: true })
  })
})
