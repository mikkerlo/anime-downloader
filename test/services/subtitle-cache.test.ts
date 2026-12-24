import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createSubtitleCache, type SubtitleCache } from '../../src/main/services/subtitle-cache'

// Fake binaries: ffmpeg logs each run and writes its last argument.
describe('subtitle cache', () => {
  let root: string
  let mkv: string
  let cache: SubtitleCache
  const runs = (): number =>
    fs.existsSync(path.join(root, 'runs'))
      ? fs.readFileSync(path.join(root, 'runs'), 'utf8').trim().split('\n').length
      : 0

  function script(name: string, body: string): string {
    const file = path.join(root, name)
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return file
  }
  function create(ffmpegBody: string): SubtitleCache {
    const ffmpeg = script('ffmpeg', `echo run >> "${root}/runs"\n${ffmpegBody}`)
    const ffprobe = script('ffprobe', 'echo 2')
    return createSubtitleCache({
      dir: path.join(root, 'cache'),
      getFfmpegPath: () => ffmpeg,
      getFfprobePath: () => ffprobe
    })
  }
  const WRITE = 'for last; do :; done\nsleep 0.1\nprintf "[Script Info]" > "$last"'

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-cache-'))
    mkv = path.join(root, 'Show - 01 [A].mkv')
    fs.writeFileSync(mkv, 'video')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    cache = create(WRITE)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('extracts once: concurrent and later calls share the run', async () => {
    expect(await cache.peek(mkv)).toBeUndefined()
    expect(await cache.hasSubtitleTrack(mkv)).toBe(true)
    const both = await Promise.all([cache.ensure(mkv, { background: true }), cache.ensure(mkv)])
    expect(both).toEqual(['[Script Info]', '[Script Info]'])
    expect(await cache.ensure(mkv)).toBe('[Script Info]')
    expect(await cache.peek(mkv)).toBe('[Script Info]')
    expect(runs()).toBe(1)
  })

  it('a merged episode is cached from its .ass, also after moving to cold storage', async () => {
    const ass = path.join(root, 'Show - 01 [A].ass')
    fs.writeFileSync(ass, 'merged subtitles')
    await cache.seed(mkv, ass)
    const cold = path.join(root, 'cold', path.basename(mkv))
    fs.mkdirSync(path.dirname(cold))
    fs.copyFileSync(mkv, cold)
    expect(await cache.peek(cold)).toBe('merged subtitles')
    expect(runs()).toBe(0)
  })

  it('a rewritten file of another size is extracted again', async () => {
    await cache.ensure(mkv)
    fs.writeFileSync(mkv, 'a longer video')
    expect(await cache.peek(mkv)).toBeUndefined()
  })

  it('a failed extraction resolves undefined, leaves nothing, and is tried again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failing = create('for last; do :; done\necho half > "$last"\nexit 1')
    expect(await failing.ensure(mkv)).toBeUndefined()
    expect(error).toHaveBeenCalled()
    expect(fs.readdirSync(path.join(root, 'cache'))).toEqual([])
    expect(await failing.ensure(mkv)).toBeUndefined()
    expect(runs()).toBe(2)
  })

  it('a track cut short by a read error is not cached, though ffmpeg exits 0', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const dropped = create(
      'for last; do :; done\nprintf "[Script Info] half" > "$last"\n' +
        'echo "[in#0/matroska,webm @ 0x1] Error during demuxing: Input/output error" >&2'
    )
    expect(await dropped.ensure(mkv)).toBeUndefined()
    expect(await dropped.peek(mkv)).toBeUndefined()
    expect(fs.readdirSync(path.join(root, 'cache'))).toEqual([])
    // The drive is back.
    expect(await create(WRITE).ensure(mkv)).toBe('[Script Info]')
  })

  it('removes the temp file of a killed run, but not a recent one', async () => {
    const dir = path.join(root, 'cache')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'a.ass.1.tmp'), 'x')
    fs.utimesSync(path.join(dir, 'a.ass.1.tmp'), 1, 1)
    fs.writeFileSync(path.join(dir, 'b.ass.2.tmp'), 'x')
    await cache.ensure(mkv)
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual(['b.ass.2.tmp'])
  })

  it('a missing file resolves undefined', async () => {
    expect(await cache.ensure(path.join(root, 'gone.mkv'))).toBeUndefined()
  })

  it('keeps the 200 last used files', async () => {
    const dir = path.join(root, 'cache')
    fs.mkdirSync(dir)
    for (let i = 0; i < 201; i++) {
      const file = path.join(dir, `old-${i}.ass`)
      fs.writeFileSync(file, 'x')
      fs.utimesSync(file, i + 1, i + 1)
    }
    await cache.ensure(mkv)
    const left = fs.readdirSync(dir)
    expect(left).toHaveLength(200)
    expect(left).not.toContain('old-0.ass')
    expect(left).not.toContain('old-1.ass')
    expect(await cache.peek(mkv)).toBe('[Script Info]')
  })
})
