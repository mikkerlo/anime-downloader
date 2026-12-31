// The player's engine on the real mpv (#825): the session and `MpvMedia` as the
// app runs them, over the native module. On Windows, after `npm run fetch:mpv`
// and `npm run build:mpv`: `npm run test:mpv-player`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, test } from 'node:test'
import type * as Addon from '../index'
import { createMpvSession, type MpvSession } from '../../../src/main/mpv-host/session'
import { mpvOptions } from '../../../src/main/services/mpv-player/options'
import { shaderFiles } from '../../../src/main/services/mpv-player/shaders'
import type { MpvReport } from '../../../src/shared/mpv-protocol'
import { MpvMedia } from '../../../src/renderer/src/lib/mpv-media'
import {
  PLAYER_MEDIA_CONTRACT,
  runPlayerMediaCase
} from '../../../test/helpers/player-media-contract'

const dist = resolve('dist/win32-x64')
const files = resolve('tests/files')
const library = process.env.LIBMPV_PATH ?? join(dist, 'libmpv-2.dll')
const { MpvPlayer } = createRequire(join(dist, 'x.js'))('./anime-dl-mpv.node') as typeof Addon
const options = mpvOptions(resolve('.'), join(tmpdir(), 'mpv-test-shaders'))
const adapter = process.env.MPV_TEST_ADAPTER === 'software' ? { software: true } : undefined
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface Rig {
  media: MpvMedia
  player: Addon.MpvPlayer
  reports: MpvReport[]
  logs: string[]
  /** mpv's replies by id, with its error if there is one. */
  replies: Map<number, string | undefined>
  load: (path: string, subtitles?: string) => void
  dispose: () => void
}

function rig(): Rig {
  const reports: MpvReport[] = []
  const logs: string[] = []
  const replies = new Map<number, string | undefined>()
  const media = new MpvMedia({ send: (intent) => setImmediate(() => session.intent(intent)) })
  const player = new MpvPlayer(
    {
      library,
      options: [...options, ['ao', 'null']],
      adapter,
      width: 192,
      height: 108
    },
    (frame) => {
      player.ringPassed(frame.ring)
      player.release(frame.ring, frame.slot)
    },
    (event) => {
      if (event.type === 'log') logs.push(`${event.level} ${event.name}: ${event.text}`)
      if (event.type === 'reply') replies.set(event.id, event.error)
      session.event(event)
    }
  )
  const session: MpvSession = createMpvSession({
    player,
    shaders: shaderFiles(resolve('.')),
    output: { width: 192, height: 108 },
    report: (report) => {
      reports.push(report)
      setImmediate(() => media.onReport(report))
    }
  })
  player.attachPage(process.pid)
  return {
    media,
    player,
    reports,
    logs,
    replies,
    load: (path, subtitles) => {
      const open = media.open()
      setImmediate(() => session.open(open, path, subtitles))
    },
    dispose: () => session.close()
  }
}

describe('the timing contract of PlayerMedia', { concurrency: 4 }, () => {
  for (const { name } of PLAYER_MEDIA_CONTRACT)
    test(name, { timeout: 60_000 }, () =>
      runPlayerMediaCase(name, () => {
        const { media, load, dispose } = rig()
        return {
          media,
          load: (file) => load(join(files, file === 'a' ? 'a.mkv' : 'b.mp4')),
          advance: sleep,
          dispose
        }
      })
    )
})

test('mpv has every option of the list, with its value', async () => {
  const { player, dispose } = rig()
  const known = JSON.parse(player.getProperty('options/config'))
  assert.equal(known, false)
  for (const [listed, wanted] of options) {
    const name = listed.replace('?', '')
    let value: unknown
    try {
      value = JSON.parse(player.getProperty(`options/${name}`))
    } catch (err) {
      assert(listed.startsWith('?'), `${name}: ${err}`)
      continue
    }
    const plain = value === true ? 'yes' : value === false ? 'no' : value
    if (name === 'vo') assert.match(JSON.stringify(value), /libmpv/)
    else if (name === 'demuxer-lavf-o') assert.deepEqual(value, { protocol_whitelist: 'file' })
    else if (name === 'hwdec') assert.match(JSON.stringify(value), /auto-safe/)
    else assert.equal(plain, wanted, name)
  }
  dispose()
})

test('a playlist that calls itself a video never causes a connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mpv-net-'))
  let connections = 0
  const server = createServer((_req, res) => res.end('x'))
  server.on('connection', () => connections++)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  after(() => server.close())
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.ts`
  const disguised: Record<string, string> = {
    hls: `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n${url}\n#EXT-X-ENDLIST\n`,
    concat: `ffconcat version 1.0\nfile '${url}'\n`,
    m3u: `#EXTM3U\n#EXTINF:5,x\n${url}\n`,
    bare: `${url}\n`,
    pls: `[playlist]\nFile1=${url}\nNumberOfEntries=1\nVersion=2\n`,
    edl: `# mpv EDL v0\n${url}\n`,
    cue: `FILE "${url}" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n`
  }
  for (const [kind, content] of Object.entries(disguised)) {
    for (const ext of ['mp4', 'mkv']) {
      const path = join(dir, `${kind}.${ext}`)
      writeFileSync(path, content)
      const { load, reports, dispose } = rig()
      load(path)
      for (let i = 0; i < 40 && !reports.some((r) => r.type === 'error'); i++) await sleep(50)
      await sleep(100)
      dispose()
      assert.equal(connections, 0, path)
      assert(!reports.some((r) => r.type === 'restart'), `${path} played something`)
    }
  }
  rmSync(dir, { recursive: true, force: true })
})

test('a subtitle and a script next to the file are left alone', async () => {
  const { player, load, reports, dispose } = rig()
  load(join(files, 'a.mkv'))
  while (!reports.some((r) => r.type === 'restart')) await sleep(20)
  const tracks = JSON.parse(player.getProperty('track-list')) as { external: boolean }[]
  assert.equal(tracks.length, 2)
  assert(tracks.every((t) => !t.external))
  dispose()
})

test('subtitles from outside are shown, replaced, and give way to the next file’s own', async () => {
  const text = (font: string): string =>
    [
      '[Script Info]\nScriptType: v4.00+\nPlayResX: 192\nPlayResY: 108\n\n[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      `Style: Default,${font},30,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,5,5,5,1`,
      '\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:00.00,0:00:29.00,Default,,0,0,0,,Привет; "мир", да'
    ].join('\n')
  const { player, media, load, dispose } = rig()
  load(join(files, 'a.mkv'), text('No Such Font Anywhere'))
  while (media.readyState < 4) await sleep(20)
  await sleep(300)
  const own = JSON.parse(player.getProperty('sub-text'))
  assert.equal(own, 'Привет; "мир", да')
  const track = JSON.parse(player.getProperty('current-tracks/sub'))
  assert(track.external && track.codec === 'ass')
  media.setSubtitles('1\n00:00:00,000 --> 00:00:29,000\nзамена\n')
  await sleep(500)
  assert.equal(JSON.parse(player.getProperty('sub-text')), 'замена')
  assert.equal(JSON.parse(player.getProperty('track-list')).length, 3)
  load(join(files, 'c.mkv'))
  while (media.readyState < 4 || media.duration > 25) await sleep(20)
  await sleep(200)
  assert.equal(JSON.parse(player.getProperty('track-list')).length, 3)
  assert.equal(JSON.parse(player.getProperty('sub-text')), 'своя дорожка')
  dispose()
})

test('the size and the frame rate of a file are known when it is open', async () => {
  const { player, media, reports, load, dispose } = rig()
  media.setShaders({ preset: 'mode-a', quality: 'fast', upscaleTo: 'screen' })
  load(join(files, 'a.mkv'))
  while (!reports.some((r) => r.type === 'loaded')) await sleep(1)
  const tracks = JSON.parse(player.getProperty('track-list')) as Record<string, unknown>[]
  const video = tracks.find((t) => t.type === 'video')!
  assert.equal(video.selected, true)
  for (const name of ['demux-w', 'demux-h', 'demux-fps']) assert(Number(video[name]) > 0, name)
  // `MpvMedia` sends the choice once the file is `opened`. When mpv is quicker than
  // that, the level is looked up with the choice and reported after `loaded`.
  for (let i = 0; i < 250 && !reports.some((r) => r.type === 'shaders-level'); i++) await sleep(20)
  const level = reports.find((r) => r.type === 'shaders-level')
  assert.equal(level?.type === 'shaders-level' && level.level, 'fast')
  while (media.readyState < 4) await sleep(20)
  dispose()
})

test('every list of Anime4K compiles and draws', async () => {
  const { player, media, load, logs, replies, dispose } = rig()
  // More than 2.4 times the file, so that the second step runs as well.
  player.resize(768, 432)
  load(join(files, 'a.mkv'))
  while (media.readyState < 4) await sleep(20)
  const lists = shaderFiles(resolve('.'))
  // Far above the session's own ids, whose replies it alone waits for.
  let id = 1_000_000
  for (const [name, wanted] of [
    ...Object.entries(lists).filter(([n]) => n !== 'off'),
    ['off', []]
  ] as [string, string[]][]) {
    // Not through `auto`: it alone knows Light, and nothing is slow here.
    // mpv runs the commands later. Until it replies to each, the list can still be
    // the one before, which may be as long or the same, or cleared and half filled.
    const sent: number[] = []
    for (const command of [['clr', ''], ...wanted.map((file) => ['append', file])]) {
      sent.push(++id)
      player.command(['change-list', 'glsl-shaders', ...command], id)
    }
    const done = (): boolean => sent.every((n) => replies.has(n))
    for (let i = 0; i < 200 && !done(); i++) await sleep(20)
    assert(done(), `${name}: mpv did not reply`)
    assert.deepEqual(
      sent.flatMap((n) => replies.get(n) ?? []),
      [],
      name
    )
    assert.deepEqual(JSON.parse(player.getProperty('glsl-shaders')), wanted, name)
    const before = player.stats().delivered
    for (let i = 0; player.stats().delivered < before + 10; i++) {
      assert(i < 1000, `${name} draws nothing`)
      await sleep(20)
    }
  }
  // Not the whole log: on the software device mpv first fails at hardware decoding.
  const wrong = (): string[] => logs.filter((line) => /shader|glsl/i.test(line))
  assert.deepEqual(wrong(), [])
  // What the player takes for a failed shader is what mpv really says.
  const broken = join(tmpdir(), `broken-${process.pid}.glsl`)
  writeFileSync(broken, '//!HOOK MAIN\n//!BIND HOOKED\nvec4 hook() { return nothing(1.0); }\n')
  player.command(['change-list', 'glsl-shaders', 'append', broken])
  // `player-host.ts` acts on this level only.
  const errors = (): string[] => wrong().filter((line) => line.startsWith('error '))
  for (let i = 0; i < 250 && !errors().length; i++) await sleep(20)
  assert(errors().length > 0, wrong().join('\n'))
  rmSync(broken)
  dispose()
})

test('a new graphics device does not end a file without sound', async () => {
  const { player, media, load, reports, dispose } = rig()
  player.setProperty('aid', 'no')
  load(join(files, 'a.mkv'))
  while (media.readyState < 4) await sleep(20)
  await sleep(300)
  for (let i = 0; i < 3; i++) {
    player.rebuild(adapter)
    await sleep(300)
  }
  assert(!reports.some((r) => r.type === 'ended' || r.type === 'error'), 'the file ended')
  const { delivered } = player.stats()
  const at = media.currentTime
  await sleep(1000)
  assert(player.stats().delivered > delivered + 10, 'no more frames')
  assert(media.currentTime > at + 0.5, 'the clock stands still')
  assert(!media.paused)
  dispose()
})

test('the file is free as soon as mpv is closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mpv-free-'))
  const path = join(dir, 'a.mkv')
  const { copyFileSync, renameSync } = await import('node:fs')
  copyFileSync(join(files, 'a.mkv'), path)
  const { load, media, dispose } = rig()
  load(path)
  while (media.readyState < 4) await sleep(20)
  dispose()
  renameSync(path, join(dir, 'b.mkv'))
  rmSync(dir, { recursive: true, force: true })
})

test('a path in the long form is taken', async () => {
  const { load, media, dispose } = rig()
  load(`\\\\?\\${join(files, 'a.mkv')}`)
  for (let i = 0; i < 250 && media.readyState < 4 && !media.error; i++) await sleep(20)
  assert.equal(media.error, null)
  assert.equal(media.readyState, 4)
  dispose()
})
