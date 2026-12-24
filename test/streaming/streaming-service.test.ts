import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  createStreamingService,
  seekAnchorStreamFor,
  type MseSession
} from '../../src/main/streaming'

function mkSession(over: Partial<MseSession> = {}): MseSession {
  const kills: string[] = []
  const proc = {
    kill: (sig: string): boolean => {
      kills.push(sig)
      return true
    }
  } as unknown as ChildProcess
  return {
    proc,
    pendingBytes: 0,
    stderrTail: [],
    done: false,
    error: null,
    senderId: 1,
    ready: false,
    prelude: [],
    endPending: false,
    mkvPath: '/tmp/show.mkv',
    generation: 1,
    videoCodec: 'h264',
    transcode: false,
    audioStrategy: 'copy',
    h264Encoder: null,
    ...over
  }
}

describe('StreamingService session management', () => {
  const channels = {
    streamChunk: 'sc',
    streamEnd: 'se',
    streamError: 'sx',
    streamProgress: 'sp'
  }

  let svc: ReturnType<typeof createStreamingService>

  beforeEach(() => {
    svc = createStreamingService({
      getFfmpegPath: () => '/bin/ffmpeg',
      getFfprobePath: () => '/bin/ffprobe',
      channels
    })
  })

  it('exposes the backpressure watermarks + tmpDir constants', () => {
    expect(svc.highWatermark).toBe(64 * 1024 * 1024)
    expect(svc.lowWatermark).toBe(16 * 1024 * 1024)
    expect(svc.tmpDir).toMatch(/anime-dl-remux$/)
  })

  it('registerSession + getSession round-trip; getSession returns undefined for unknown ids', () => {
    const s = mkSession()
    svc.registerSession('abc', s)
    expect(svc.getSession('abc')).toBe(s)
    expect(svc.getSession('missing')).toBeUndefined()
  })

  it('allSessionIds reflects current registrations', () => {
    expect(svc.allSessionIds()).toEqual([])
    svc.registerSession('a', mkSession())
    svc.registerSession('b', mkSession())
    expect(svc.allSessionIds().sort()).toEqual(['a', 'b'])
  })

  it('cleanupSession kills the proc with SIGKILL, marks done, and drops the entry', () => {
    const s = mkSession()
    svc.registerSession('a', s)
    svc.cleanupSession('a')
    expect(s.done).toBe(true)
    expect(svc.getSession('a')).toBeUndefined()
    expect((s.proc as unknown as { kill: (sig: string) => boolean }).kill).toBeTruthy()
  })

  it('cleanupSession on unknown id is a no-op', () => {
    expect(() => svc.cleanupSession('missing')).not.toThrow()
  })

  it('cleanupSession unlinks its own .ass, leaving the tmpDir and other sessions alone (#291)', () => {
    // The targeted `player:close-stream-session` reaps ONE session, so the
    // blanket sweep — until now the only thing that unlinked the tmpDir — no
    // longer runs on this path. Without the unlink here every superseded open
    // leaves `${baseName}-${sessionId}.ass` behind forever.
    //
    // The scratch dir is INJECTED (`StreamingServiceDeps.tmpDir`), never the
    // default `os.tmpdir()/anime-dl-remux`: that path belongs to whatever app
    // instance is streaming on this machine, and a unit run must neither
    // `mkdirSync` it nor `rmdirSync` it out from under a live ffmpeg. Randomised
    // ids would only have handled a colliding *test*. The default stays covered
    // by `exposes the backpressure watermarks + tmpDir constants` above.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streaming-svc-'))
    const own = createStreamingService({
      getFfmpegPath: () => '/bin/ffmpeg',
      getFfprobePath: () => '/bin/ffprobe',
      tmpDir,
      channels
    })
    expect(own.tmpDir).toBe(tmpDir)
    const mineId = 'mine'
    const theirsId = 'theirs'
    // `mkSession()`'s `mkvPath` is `/tmp/show.mkv`; the second session gets a
    // distinct one so the two `.ass` names differ by base as well as by id.
    const mine = path.join(tmpDir, `show-${mineId}.ass`)
    const theirs = path.join(tmpDir, `other-${theirsId}.ass`)
    fs.writeFileSync(mine, '[Script Info]')
    fs.writeFileSync(theirs, '[Script Info]')
    try {
      own.registerSession(mineId, mkSession())
      own.registerSession(theirsId, mkSession({ mkvPath: '/tmp/other.mkv' }))

      const ret = own.cleanupSession(mineId)

      // SYNCHRONOUS. `cleanupSession` is `: void` and every caller ignores the
      // return — including the blanket sweep in `player:cleanup-remux`, which
      // `rmdirSync`s the tmpDir on the next line. An `async` cleanupSession
      // would return a Promise here and the unlink would not have happened yet,
      // which is how the sweep would silently start leaving the tmpDir behind.
      expect(ret).toBeUndefined()
      expect(fs.existsSync(mine)).toBe(false)
      // The other session's artifact and the shared directory both survive —
      // this is a targeted close, not the blanket sweep.
      expect(fs.existsSync(theirs)).toBe(true)
      expect(fs.existsSync(own.tmpDir)).toBe(true)
      expect(own.allSessionIds()).toEqual([theirsId])
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('cleanupSession swallows ENOENT when the session had no subtitle track (#291)', () => {
    // The common case: most sessions never produce an `.ass` at all, so the
    // unlink must not throw out of a function whose callers ignore its result.
    const s = mkSession()
    svc.registerSession('no-subs', s)
    expect(() => svc.cleanupSession('no-subs')).not.toThrow()
    expect(s.done).toBe(true)
    expect(svc.getSession('no-subs')).toBeUndefined()
  })

  it('cleanupAllSessions drops every registered session', () => {
    svc.registerSession('a', mkSession())
    svc.registerSession('b', mkSession())
    svc.cleanupAllSessions()
    expect(svc.allSessionIds()).toEqual([])
  })
})

describe('StreamingService h264EncoderCandidates', () => {
  const svc = createStreamingService({
    getFfmpegPath: () => '/bin/ffmpeg',
    getFfprobePath: () => '/bin/ffprobe',
    channels: {
      streamChunk: 'sc',
      streamEnd: 'se',
      streamError: 'sx',
      streamProgress: 'sp'
    }
  })

  it('always includes libx264 as the final fallback', () => {
    const candidates = svc.h264EncoderCandidates()
    expect(candidates[candidates.length - 1].name).toBe('libx264')
  })

  it('libx264 args contain the per-second keyframe expression', () => {
    const lx = svc.h264EncoderCandidates().find((c) => c.name === 'libx264')!
    const idx = lx.videoArgs.indexOf('-force_key_frames')
    expect(idx).toBeGreaterThanOrEqual(0)
    expect(lx.videoArgs[idx + 1]).toBe('expr:gte(t,n_forced*1)')
  })

  // #639: h264_nvenc / h264_qsv honour a forced keyframe as a non-IDR intra
  // frame by default, which leaves MSE one random-access point per run.
  it('every hardware candidate forces its keyframes as IDRs', () => {
    const candidates = svc.h264EncoderCandidates()
    const nvenc = candidates.find((c) => c.name === 'h264_nvenc')!
    const nvIdx = nvenc.videoArgs.indexOf('-forced-idr')
    expect(nvIdx).toBeGreaterThanOrEqual(0)
    expect(nvenc.videoArgs[nvIdx + 1]).toBe('1')
    if (process.platform === 'win32' || process.platform === 'linux') {
      const qsv = candidates.find((c) => c.name === 'h264_qsv')!
      const qsvIdx = qsv.videoArgs.indexOf('-forced_idr')
      expect(qsvIdx).toBeGreaterThanOrEqual(0)
      expect(qsv.videoArgs[qsvIdx + 1]).toBe('1')
    }
  })

  it('candidate list is platform-aware (linux: nvenc + qsv reachable; mac: nvenc-only after vaapi)', () => {
    const names = svc.h264EncoderCandidates().map((c) => c.name)
    expect(names).toContain('h264_nvenc')
    expect(names).toContain('libx264')
    if (process.platform === 'win32' || process.platform === 'linux') {
      expect(names).toContain('h264_qsv')
    } else {
      expect(names).not.toContain('h264_qsv')
    }
  })
})

describe('StreamingService player diagnostics', () => {
  const channels = {
    streamChunk: 'sc',
    streamEnd: 'se',
    streamError: 'sx',
    streamProgress: 'sp'
  }
  const event = {
    sender: { isDestroyed: (): boolean => false, send: (): void => {} }
  }

  function mkSvc(opts: {
    enabled: () => boolean
    sink?: (line: string) => void
  }): ReturnType<typeof createStreamingService> {
    return createStreamingService({
      // `echo` stands in for ffmpeg — spawn succeeds and exits harmlessly, and
      // the diag line is emitted synchronously before the spawn either way.
      getFfmpegPath: () => '/bin/echo',
      getFfprobePath: () => '/bin/ffprobe',
      isPlayerDiagEnabled: opts.enabled,
      playerDiagSink: opts.sink,
      channels
    })
  }

  it('spawnFfmpegForSession sends the spawn args to the diag sink when enabled', () => {
    const lines: string[] = []
    const svc = mkSvc({ enabled: () => true, sink: (l) => lines.push(l) })
    const session = mkSession()
    const proc = svc.spawnFfmpegForSession(session, event, 'sid', 42)
    proc.kill('SIGKILL')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\[player\]\[diag\] ffmpeg spawn transcode=false seek=42/)
    expect(lines[0]).toContain('-ss 42')
  })

  it('stays silent when diagnostics are disabled', () => {
    const lines: string[] = []
    const svc = mkSvc({ enabled: () => false, sink: (l) => lines.push(l) })
    const proc = svc.spawnFfmpegForSession(mkSession(), event, 'sid', 42)
    proc.kill('SIGKILL')
    expect(lines).toHaveLength(0)
  })

  it('the enabled check is live — toggling on mid-session logs the next spawn without a rebuild', () => {
    let enabled = false
    const lines: string[] = []
    const svc = mkSvc({ enabled: () => enabled, sink: (l) => lines.push(l) })
    svc.spawnFfmpegForSession(mkSession(), event, 'sid', 10).kill('SIGKILL')
    expect(lines).toHaveLength(0)
    enabled = true
    svc.spawnFfmpegForSession(mkSession(), event, 'sid', 20).kill('SIGKILL')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('seek=20')
  })

  it('a throwing sink never breaks the spawn path', () => {
    const svc = mkSvc({
      enabled: () => true,
      sink: () => {
        throw new Error('disk full')
      }
    })
    expect(() =>
      svc.spawnFfmpegForSession(mkSession(), event, 'sid', 5).kill('SIGKILL')
    ).not.toThrow()
  })
})

// #607: a run that ends before `player:stream-start` must not send its end. The
// seek reply that lands after it clears the renderer's `streamEnded`, so an end
// sent early is lost and `endOfStream()` never runs. The release half lives in
// test/services/player-ipc-stream-end-held.test.ts.
describe('StreamingService run end vs. the prelude (#607)', () => {
  const channels = {
    streamChunk: 'sc',
    streamEnd: 'se',
    streamError: 'sx',
    streamProgress: 'sp'
  }

  let dir: string
  let ffmpeg: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-end-held-'))
    ffmpeg = path.join(dir, 'ffmpeg')
    // A whole short run: one stdout write, then a clean exit.
    fs.writeFileSync(ffmpeg, '#!/bin/sh\nprintf tail-run\n', { mode: 0o755 })
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function runToEnd(session: MseSession): Promise<[string, unknown][]> {
    const sent: [string, unknown][] = []
    const event = {
      sender: {
        isDestroyed: (): boolean => false,
        send: (ch: string, payload: unknown): void => void sent.push([ch, payload])
      }
    }
    const svc = createStreamingService({
      getFfmpegPath: () => ffmpeg,
      getFfprobePath: () => '/bin/ffprobe',
      channels
    })
    const proc = svc.spawnFfmpegForSession(session, event, 'sid', 0)
    // The service's `close` listener was registered at spawn, so it has
    // settled the run by the time this one fires.
    await new Promise<void>((res) => proc.on('close', () => res()))
    return sent
  }

  it('holds the end while the session is not ready, next to the prelude', async () => {
    const session = mkSession({ ready: false })
    const sent = await runToEnd(session)

    // Before the fix the end went out here, ahead of the seek reply.
    expect(sent).toEqual([])
    expect(session.done).toBe(true)
    expect(session.endPending).toBe(true)
    expect(Buffer.concat(session.prelude).toString()).toBe('tail-run')
  })

  it('sends the end straight away once the session is ready', async () => {
    const session = mkSession({ ready: true })
    const sent = await runToEnd(session)

    expect(session.endPending).toBe(false)
    expect(session.prelude).toEqual([])
    expect(sent.map(([ch]) => ch)).toEqual(['sc', 'se'])
    expect((sent[0][1] as { data: Buffer }).data.toString()).toBe('tail-run')
    expect(sent[1][1]).toEqual({ sessionId: 'sid' })
  })
})

describe('StreamingService probeCopyTimestampOffset', () => {
  const channels = {
    streamChunk: 'sc',
    streamEnd: 'se',
    streamError: 'sx',
    streamProgress: 'sp'
  }

  let dir: string
  let argsFile: string
  let ffmpeg: string
  let ffprobe: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-test-'))
    argsFile = path.join(dir, 'ffmpeg-args')
    ffmpeg = path.join(dir, 'ffmpeg')
    ffprobe = path.join(dir, 'ffprobe')
    // Fake ffmpeg records its args; fake ffprobe answers the NUT (absolute
    // start) probe with 198.115 and the fMP4-replica (emitted start) probe
    // with 0.083 — the values measured on the real repro file.
    // Like the real one it reads a piped input to the end first: the probe kills
    // ffmpeg at the first line, which must not come before ffmpeg has logged.
    fs.writeFileSync(ffmpeg, `#!/bin/sh\necho "$@" >> "${argsFile}"\n`, { mode: 0o755 })
    fs.writeFileSync(
      ffprobe,
      '#!/bin/sh\ncase "$*" in *pipe:0*) cat > /dev/null ;; esac\ncase "$*" in\n  *" nut "*) echo 198.115 ;;\n  *" mp4 "*) echo 0.083 ;;\nesac\n',
      { mode: 0o755 }
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function mkSvc(
    playerDiagSink?: (line: string) => void
  ): ReturnType<typeof createStreamingService> {
    return createStreamingService({
      getFfmpegPath: () => ffmpeg,
      getFfprobePath: () => ffprobe,
      playerDiagSink,
      channels
    })
  }

  it('returns absolute landing minus emitted start (not the keyframe PTS alone)', async () => {
    const offset = await mkSvc().probeCopyTimestampOffset('/x.mkv', 207, 'hevc')
    // 198.115 (absolute keyframe PTS) - 0.083 (output PTS the live mux emits
    // it at) = 198.032. The pre-fix behavior returned 198.115 — a ~83 ms
    // subtitle-ahead drift.
    expect(offset).toBeCloseTo(198.032, 3)
  })

  it('runs both probes through pipes with the live-mux args (no temp files)', async () => {
    await mkSvc().probeCopyTimestampOffset('/x.mkv', 207, 'hevc')
    const args = fs.readFileSync(argsFile, 'utf-8')
    // Absolute-start probe: raw -ss, both streams mapped, -copyts, NUT to stdout.
    expect(args).toContain('-ss 207')
    expect(args).toContain('-copyts')
    expect(args).toContain('-f nut pipe:1')
    // Emitted-start probe: replicates the live fMP4 mux verbatim.
    expect(args).toContain('-avoid_negative_ts make_zero')
    expect(args).toContain('-movflags +frag_keyframe+empty_moov+default_base_moof+separate_moof')
    expect(args).toContain('-tag:v hvc1')
    expect(args).toContain('-f mp4 pipe:1')
    // Nothing was asked to write to disk.
    expect(args).not.toContain('.nut ')
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.nut'))).toEqual([])
  })

  it('does not let the first audio packet terminate either video probe', async () => {
    await mkSvc().probeCopyTimestampOffset('/x.mkv', 207, 'hevc')
    const lines = fs.readFileSync(argsFile, 'utf-8').trim().split('\n')
    const absoluteProbe = lines.find(
      (line) => line.includes('-f nut pipe:1') && !line.includes('-frames:a 1')
    )!
    const emittedProbe = lines.find((line) => line.includes('-f mp4 pipe:1'))!

    // ffmpeg's per-stream frame limit terminates the whole output as soon as
    // that stream reaches it. Audio commonly arrives before the seek's video
    // keyframe, so the old `-frames:v 1 -frames:a 1` pair emitted audio only;
    // both ffprobes returned no video PTS and seek alignment fell back to the
    // raw request (up to one GOP late).
    for (const args of [absoluteProbe, emittedProbe]) {
      expect(args).toContain('-frames:v 1')
      expect(args).not.toContain('-frames:a 1')
    }
  })

  it('caps both timestamp probes while waiting for the measured stream', async () => {
    await mkSvc().probeCopyTimestampOffset('/x.mkv', 207, 'hevc')
    const lines = fs.readFileSync(argsFile, 'utf-8').trim().split('\n')
    const absoluteProbe = lines.filter((line) => line.includes('-f nut pipe:1'))
    const emittedProbe = lines.filter((line) => line.includes('-f mp4 pipe:1'))
    // Two NUT probes since #560: the video landing and the copied audio's.
    expect(absoluteProbe).toHaveLength(2)
    expect(absoluteProbe.filter((line) => line.includes('-frames:v 1'))).toHaveLength(1)
    expect(absoluteProbe.filter((line) => line.includes('-frames:a 1'))).toHaveLength(1)
    expect(emittedProbe).toHaveLength(1)

    // The -copyts probes must cap their INPUT: an output -t is measured against
    // the copied absolute timestamps, so every packet past 60 s into the file
    // is dropped and the probe silently falls back to the raw request (#556).
    for (const line of absoluteProbe) {
      const nut = ` ${line} `
      expect(nut.split(' -t 60 ')).toHaveLength(2)
      expect(nut.indexOf(' -t 60 ')).toBeGreaterThan(-1)
      expect(nut.indexOf(' -t 60 ')).toBeLessThan(nut.indexOf(' -i '))
    }

    // The emitted-start probe has no -copyts, so its output cap is correct.
    const mp4 = ` ${emittedProbe[0]} `
    expect(mp4.indexOf(' -t 60 ')).toBeGreaterThan(mp4.indexOf(' -i '))
  })

  it('omits the hvc1 tag for H.264 sources', async () => {
    await mkSvc().probeCopyTimestampOffset('/x.mkv', 207, 'h264')
    expect(fs.readFileSync(argsFile, 'utf-8')).not.toContain('-tag:v hvc1')
  })

  it('falls back to the requested time when the probes fail', async () => {
    fs.writeFileSync(ffprobe, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const lines: string[] = []
    const offset = await mkSvc((line) => lines.push(line)).probeCopyTimestampOffset(
      '/x.mkv',
      207,
      'h264'
    )
    expect(offset).toBe(207)
    expect(warn).toHaveBeenCalledWith(
      '[player][warn] probeCopyTimestampOffset fallback requested=207.000 absStart=n/a'
    )
    expect(lines).toEqual([
      '[player][warn] probeCopyTimestampOffset fallback requested=207.000 absStart=n/a'
    ])
  })

  it('returns 0 for negative seek times without spawning anything', async () => {
    const offset = await mkSvc().probeCopyTimestampOffset('/x.mkv', -5, 'h264')
    expect(offset).toBe(0)
    expect(fs.existsSync(argsFile)).toBe(false)
  })

  // #560: the mux zeroes on the earliest track. Audio landing at 197.900, before
  // the video's zero of 198.032, is the zero; main used to return 198.032.
  const audioAt = (audio: string): string =>
    `#!/bin/sh\ncase "$*" in\n  *" nut "*"a:0"*) echo ${audio} ;;\n  *" nut "*) echo 198.115 ;;\n  *" mp4 "*) echo 0.083 ;;\nesac\n`

  it('anchors on the copied audio when it lands before the video zero (#560)', async () => {
    fs.writeFileSync(ffprobe, audioAt('197.900'), { mode: 0o755 })
    const offset = await mkSvc().probeCopyTimestampOffset('/x.mkv', 207, 'hevc')
    expect(offset).toBeCloseTo(197.9, 3)
  })

  it.each([
    { label: 'after the video zero', audio: '198.050' },
    { label: 'more than 10 s before it', audio: '188.000' }
  ])('ignores an audio landing $label', async ({ audio }) => {
    fs.writeFileSync(ffprobe, audioAt(audio), { mode: 0o755 })
    const offset = await mkSvc().probeCopyTimestampOffset('/x.mkv', 207, 'hevc')
    expect(offset).toBeCloseTo(198.032, 3)
  })

  // The first GOP, as measured on the audio-earliest repro: the NUT probe reads
  // the keyframe at 0 as 0.083 and the audio at 0.062 as 0.145. The file's own
  // first packets (keyframes at 0 and 4, audio at 0.062) give the real starts.
  const firstGop = (nutVideo: string, nutAudio = '0.145'): string =>
    '#!/bin/sh\ncase "$*" in\n' +
    `  *" nut "*"a:0"*) echo ${nutAudio} ;;\n  *" nut "*) echo ${nutVideo} ;;\n` +
    '  *" mp4 "*) echo 0.083 ;;\n' +
    '  *"v:0 -read_intervals %+2 "*) printf "0.000000,K__\\n0.125000,___\\n1.500000,K__\\n" ;;\n' +
    '  *"a:0 -read_intervals %+#1 "*) echo 0.062000 ;;\nesac\n'

  it.each([0, 2.0])(
    'takes both starts from the file itself in the first GOP (T = %s)',
    async (time) => {
      fs.writeFileSync(ffprobe, firstGop('0.083'), { mode: 0o755 })
      const offset = await mkSvc().probeCopyTimestampOffset('/x.mkv', time, 'h264')
      // min(0.000 - 0.083, 0.062): negative, the B-frame delay.
      expect(offset).toBeCloseTo(-0.083, 3)
    }
  )

  it('uses the NUT values once the run lands on a later keyframe', async () => {
    fs.writeFileSync(ffprobe, firstGop('1.500', '1.480'), { mode: 0o755 })
    const offset = await mkSvc().probeCopyTimestampOffset('/x.mkv', 2.0, 'h264')
    // 1.500 - 0.083 from the NUT probe; the audio at 1.480 is after that zero.
    expect(offset).toBeCloseTo(1.417, 3)
  })
})

describe('StreamingService probeSeekAnchor (transcode audio-copy desync)', () => {
  const channels = {
    streamChunk: 'sc',
    streamEnd: 'se',
    streamError: 'sx',
    streamProgress: 'sp'
  }

  let dir: string
  let argsFile: string
  let ffmpeg: string
  let ffprobe: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-test-'))
    argsFile = path.join(dir, 'ffmpeg-args')
    ffmpeg = path.join(dir, 'ffmpeg')
    ffprobe = path.join(dir, 'ffprobe')
    fs.writeFileSync(ffmpeg, `#!/bin/sh\necho "$@" >> "${argsFile}"\n`, { mode: 0o755 })
    // Values measured on the real repro file for a 207 s seek: the muxed-seek
    // audio landing (198.043) differs from a lone audio-only seek (198.136) —
    // the demuxer positions differently when the video stream is mapped too.
    fs.writeFileSync(
      ffprobe,
      '#!/bin/sh\ncase "$*" in\n  *"a:0"*) echo 198.043 ;;\n  *" nut "*) echo 198.115 ;;\n  *" mp4 "*) echo 0.083 ;;\nesac\n',
      { mode: 0o755 }
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function mkSvc(): ReturnType<typeof createStreamingService> {
    return createStreamingService({
      getFfmpegPath: () => ffmpeg,
      getFfprobePath: () => ffprobe,
      channels
    })
  }

  it('seekAnchorStreamFor maps run type to the anchoring stream', () => {
    expect(seekAnchorStreamFor({ transcode: false, audioStrategy: 'copy' })).toBe('video')
    expect(seekAnchorStreamFor({ transcode: false, audioStrategy: 'transcode' })).toBe('video')
    // Transcode with copied AAC: the untrimmable audio anchors make_zero.
    expect(seekAnchorStreamFor({ transcode: true, audioStrategy: 'copy' })).toBe('audio')
    // Full transcode trims every stream to the exact -ss — no early anchor.
    expect(seekAnchorStreamFor({ transcode: true, audioStrategy: 'transcode' })).toBeNull()
  })

  it('full transcode returns the raw request without spawning probes', async () => {
    const anchor = await mkSvc().probeSeekAnchor(
      { mkvPath: '/x.mkv', transcode: true, audioStrategy: 'transcode', videoCodec: 'hevc' },
      207
    )
    expect(anchor).toBe(207)
    expect(fs.existsSync(argsFile)).toBe(false)
  })

  it('stream copy delegates to the full offset measurement', async () => {
    const anchor = await mkSvc().probeSeekAnchor(
      { mkvPath: '/x.mkv', transcode: false, audioStrategy: 'copy', videoCodec: 'hevc' },
      207
    )
    expect(anchor).toBeCloseTo(198.032, 3) // 198.115 - 0.083
  })

  it('transcode-with-copied-audio probes the audio landing in the muxed demux context (old behavior returned the raw request)', async () => {
    const anchor = await mkSvc().probeSeekAnchor(
      { mkvPath: '/x.mkv', transcode: true, audioStrategy: 'copy', videoCodec: 'hevc' },
      207
    )
    expect(anchor).toBeCloseTo(198.043, 3)
    const lines = fs.readFileSync(argsFile, 'utf-8').trim().split('\n')
    const args = lines.find((line) => line.includes('-frames:a 1'))!
    // Muxed context: BOTH streams mapped (a lone audio map seeks differently),
    // absolute timestamps preserved, stopped after the measured audio packet,
    // piped. Video stays mapped to preserve the live run's demux context, but
    // must not have its own frame limit competing to terminate the mux.
    expect(args).toContain('-map 0:v:0')
    expect(args).toContain('-map 0:a:0?')
    expect(args).toContain('-copyts')
    expect(args).not.toContain('-frames:v 1')
    expect(args).toContain('-f nut pipe:1')
    // The video landing is probed too, only to tell a first-GOP run (#560).
    expect(lines.filter((line) => line.includes('-f nut pipe:1'))).toHaveLength(2)
  })

  it('takes the audio start from the file itself in the first GOP (#560)', async () => {
    // NUT reads the keyframe at 0 as 0.083 and the audio at 0.100 as 0.162 (the
    // repro fixture); the file's first audio packet is at 0.100.
    fs.writeFileSync(
      ffprobe,
      '#!/bin/sh\ncase "$*" in\n' +
        '  *" nut "*"a:0"*) echo 0.162 ;;\n  *" nut "*) echo 0.083 ;;\n' +
        '  *"v:0 -read_intervals %+2 "*) printf "0.021000,K__\\n" ;;\n' +
        '  *"a:0 -read_intervals %+#1 "*) echo 0.100000 ;;\nesac\n',
      { mode: 0o755 }
    )
    const session = {
      mkvPath: '/x.mkv',
      transcode: true,
      audioStrategy: 'copy' as const,
      videoCodec: 'h264' as const
    }
    expect(await mkSvc().probeSeekAnchor(session, 2.0)).toBeCloseTo(0.1, 3)
    // At T = 0 the audio lands after the request: min(T, audio) is T.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await mkSvc().probeSeekAnchor(session, 0)).toBe(0)
  })

  it('warns when a copied-audio probe falls back to the requested time', async () => {
    fs.writeFileSync(ffprobe, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const anchor = await mkSvc().probeSeekAnchor(
      { mkvPath: '/x.mkv', transcode: true, audioStrategy: 'copy', videoCodec: 'h264' },
      207
    )

    expect(anchor).toBe(207)
    expect(warn).toHaveBeenCalledWith(
      '[player][warn] probeSeekAnchor fallback stream=audio requested=207.000 audioStart=n/a'
    )
  })

  // #560 review: negatives are allowed now, but only inside the copy path's
  // lead window. A bad probe far below T must fall back to T, not label the
  // buffer with it.
  it.each([
    { label: 'a large negative', audio: '-500.000' },
    { label: 'more than 10 s before T', audio: '196.000' }
  ])('falls back to the requested time on $label audio landing', async ({ audio }) => {
    fs.writeFileSync(
      ffprobe,
      `#!/bin/sh\ncase "$*" in\n  *" nut "*"a:0"*) echo ${audio} ;;\n  *" nut "*) echo 198.115 ;;\nesac\n`,
      { mode: 0o755 }
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const anchor = await mkSvc().probeSeekAnchor(
      { mkvPath: '/x.mkv', transcode: true, audioStrategy: 'copy', videoCodec: 'h264' },
      207
    )
    expect(anchor).toBe(207)
    expect(warn).toHaveBeenCalledWith(
      `[player][warn] probeSeekAnchor fallback stream=audio requested=207.000 audioStart=${audio}`
    )
  })

  it('negative times return 0 without probing', async () => {
    const anchor = await mkSvc().probeSeekAnchor(
      { mkvPath: '/x.mkv', transcode: true, audioStrategy: 'copy', videoCodec: 'h264' },
      -5
    )
    expect(anchor).toBe(0)
    expect(fs.existsSync(argsFile)).toBe(false)
  })
})

describe('StreamingService exit classification (#582)', () => {
  const channels = {
    streamChunk: 'sc',
    streamEnd: 'se',
    streamError: 'sx',
    streamProgress: 'sp'
  }

  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-exit-classify-'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /**
   * A fake ffmpeg. `endFirst` only makes stdout ending before the exit likely;
   * Node doesn't order them, so the forced orders live in
   * test/streaming/streaming-exit-order.test.ts (#631).
   */
  function fakeFfmpeg(code: number, endFirst: boolean, stderr = ''): string {
    const file = path.join(dir, `ffmpeg-${code}-${endFirst}-${stderr.length}`)
    const say = stderr ? `printf '%s\\n' '${stderr}' >&2\n` : ''
    // Exit first: a background child keeps stdout open past the exit.
    const body = endFirst ? `printf x\n${say}exit ${code}\n` : `${say}(sleep 0.3) &\nexit ${code}\n`
    fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 })
    return file
  }

  /** What ffmpeg 6.1 logs when a read of its open input fails, before it exits 0. */
  const DEMUX_EIO = '[in#0/matroska,webm @ 0x1] Error during demuxing: Input/output error'

  type Classify = (
    input: string,
    hint: { readError: boolean }
  ) => Promise<PlayerFailureReason | null>

  async function run(
    ffmpeg: string,
    classifyExit?: Classify,
    ready = true,
    /** Called with the spawned process, to kill it at the moment a test needs. */
    onSpawn?: (
      proc: ReturnType<typeof createStreamingService>['spawnFfmpegForSession'] extends (
        ...a: never[]
      ) => infer P
        ? P
        : never
    ) => void
  ): Promise<{
    sent: [string, unknown][]
    session: MseSession
    inputs: string[]
    hints: { readError: boolean }[]
  }> {
    const sent: [string, unknown][] = []
    const inputs: string[] = []
    const hints: { readError: boolean }[] = []
    const event = {
      sender: {
        isDestroyed: (): boolean => false,
        send: (ch: string, payload: unknown): void => void sent.push([ch, payload])
      }
    }
    const svc = createStreamingService({
      getFfmpegPath: () => ffmpeg,
      getFfprobePath: () => '/bin/ffprobe',
      channels,
      ...(classifyExit
        ? {
            classifyExit: (input: string, hint: { readError: boolean }) => {
              inputs.push(input)
              hints.push(hint)
              return classifyExit(input, hint)
            }
          }
        : {})
    })
    const session = mkSession({ ready, inputPath: '/drive/show.mkv', mkvPath: '\\\\?\\X' })
    const proc = svc.spawnFfmpegForSession(session, event, 'sid', 0)
    onSpawn?.(proc)
    await new Promise<void>((res) => proc.on('close', () => res()))
    await new Promise((r) => setTimeout(r, 10))
    return { sent, session, inputs, hints }
  }

  const disconnected = async (): Promise<PlayerFailureReason> => 'drive-disconnected'
  const unclassified = async (): Promise<null> => null

  it('a failed run whose stdout ended first: the classified error, with its reason, and no end', async () => {
    const { sent, session, inputs } = await run(fakeFfmpeg(1, true), disconnected)
    expect(inputs).toEqual(['/drive/show.mkv'])
    expect(sent.filter(([ch]) => ch !== 'sc')).toEqual([
      [
        'sx',
        { sessionId: 'sid', error: expect.stringContaining('code 1'), reason: 'drive-disconnected' }
      ]
    ])
    expect(session.endPending).toBe(false)
  })

  it('a failed run that exits first: an error, with the reason only when classified', async () => {
    const plain = await run(fakeFfmpeg(1, false), unclassified)
    expect(plain.sent).toEqual([
      ['sx', { sessionId: 'sid', error: expect.stringContaining('code 1') }]
    ])
    const drive = await run(fakeFfmpeg(1, false), disconnected)
    expect(drive.sent).toEqual([
      [
        'sx',
        { sessionId: 'sid', error: expect.stringContaining('code 1'), reason: 'drive-disconnected' }
      ]
    ])
  })

  it('a real unplug under the open fd: ffmpeg logs the demux read error and exits 0, which is the disconnect, not the end (review r4407995013)', async () => {
    const { sent, hints, session } = await run(
      fakeFfmpeg(0, true, DEMUX_EIO),
      async (_input, hint) => (hint.readError ? 'drive-disconnected' : null)
    )
    expect(hints).toEqual([{ readError: true }])
    expect(sent.filter(([ch]) => ch !== 'sc')).toEqual([
      [
        'sx',
        {
          sessionId: 'sid',
          error: expect.stringContaining('Error during demuxing'),
          reason: 'drive-disconnected'
        }
      ]
    ])
    expect(session.endPending).toBe(false)
  })

  it('a clean exit whose input is gone now is the disconnect too; one still there just ends', async () => {
    const gone = await run(fakeFfmpeg(0, true), disconnected)
    expect(gone.hints).toEqual([{ readError: false }])
    expect(gone.sent.map(([ch]) => ch)).toEqual(['sx'])
    const there = await run(fakeFfmpeg(0, true), unclassified)
    expect(there.sent.map(([ch]) => ch)).toEqual(['sc', 'se'])
    // A clean exit before stdout ended is asked once, at `close`.
    const exitFirst = await run(fakeFfmpeg(0, false), disconnected)
    expect(exitFirst.hints).toHaveLength(1)
    expect(exitFirst.sent.map(([ch]) => ch)).toEqual(['sx'])
  })

  it('the demux read error is a hint only: without the classifier the run ends, as on main', async () => {
    const { sent } = await run(fakeFfmpeg(0, true, DEMUX_EIO))
    expect(sent.map(([ch]) => ch)).toEqual(['sc', 'se'])
  })

  it('an outside SIGKILL after stdout ended finishes the held end (review r4407995020)', async () => {
    const file = path.join(dir, 'ffmpeg-held')
    // Writes, closes stdout, then hangs until killed.
    fs.writeFileSync(file, '#!/bin/sh\nprintf x\nexec 1>&-\nexec sleep 30\n', { mode: 0o755 })
    const { sent, session } = await run(file, unclassified, true, (proc) =>
      proc.stdout?.on('end', () => setTimeout(() => proc.kill('SIGKILL'), 20))
    )
    expect(sent.map(([ch]) => ch)).toEqual(['sc', 'se'])
    expect(session.done).toBe(true)
  })

  it('an outside SIGKILL whose exit comes before stdout ends also finishes the end, never "code null" (review r4408200621)', async () => {
    const file = path.join(dir, 'ffmpeg-held-open')
    // Writes, then hangs; a background child keeps stdout open past the kill.
    fs.writeFileSync(file, '#!/bin/sh\nprintf x\n(sleep 0.4) &\nexec sleep 30\n', {
      mode: 0o755
    })
    const order: string[] = []
    const { sent, session } = await run(file, unclassified, true, (proc) => {
      proc.on('exit', () => order.push('exit'))
      proc.stdout?.on('end', () => order.push('end'))
      proc.stdout?.once('data', () => setTimeout(() => proc.kill('SIGKILL'), 20))
    })
    expect(order).toEqual(['exit', 'end'])
    expect(sent.map(([ch]) => ch)).toEqual(['sc', 'se'])
    expect(session.error).toBeNull()
    expect(session.done).toBe(true)
  })

  it('a classifier that throws is unclassified', async () => {
    const { sent } = await run(fakeFfmpeg(1, false), async () => {
      throw new Error('boom')
    })
    expect(sent).toEqual([['sx', { sessionId: 'sid', error: expect.stringContaining('code 1') }]])
  })
})
