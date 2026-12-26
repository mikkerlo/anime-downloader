// The module as JavaScript sees it: run on Windows with `node --test`, after
// `npm run fetch:mpv` and `npm run build:mpv`.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

const dist = join(import.meta.dirname, '..', 'dist', 'win32-x64')
const mpv = createRequire(import.meta.url)(join(dist, 'anime-dl-mpv.node'))
const library = join(dist, 'libmpv-2.dll')
const adapter = process.env.MPV_TEST_ADAPTER === 'software' ? { software: true } : undefined
const options = Object.entries({
  config: 'no',
  vo: 'libmpv',
  ao: 'null',
  '?load-scripts': 'no',
  '?ytdl': 'no',
  terminal: 'no'
})
const source = 'av://lavfi:testsrc2=size=320x180:rate=30:duration=600'
const config = { library, options, adapter, width: 320, height: 180 }

const until = async (check) => {
  for (const end = Date.now() + 15_000; !check(); ) {
    assert(Date.now() < end, 'timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('versions and the self test', () => {
  const v = mpv.versions(library)
  assert.match(v.mpv, /^mpv v0\.42\.0/)
  assert.match(v.configuration, /-Dgpl=false/)
  const report = mpv.selfTest(library, adapter)
  assert(report.frames >= 5 && report.colors >= 8)
  assert.throws(() => mpv.versions('C:\\none.dll'), /could not be loaded/)
})

test('frames and events arrive, and late answers from the page are harmless', async () => {
  for (let round = 0; round < 5; round++) {
    const frames = []
    const events = []
    const player = new mpv.MpvPlayer(
      config,
      (f) => {
        frames.push(f)
        player.ringPassed(f.ring)
        player.release(f.ring, f.slot)
      },
      (e) => events.push(e)
    )
    player.observe('pause')
    player.command(['loadfile', source], 7)
    player.attachPage(process.pid)
    await until(() => frames.length > 5)
    assert.equal(typeof frames[0].handle, 'bigint')
    assert.deepEqual([frames[0].width, frames[0].height], [320, 180])
    assert(events.some((e) => e.type === 'reply' && e.id === 7 && e.error === undefined))
    assert(events.some((e) => e.type === 'property' && e.name === 'pause' && e.json === 'false'))
    assert(events.some((e) => e.type === 'file-loaded'))
    assert.equal(player.getProperty('width'), '320')
    player.close()
    player.close()
    player.release(1, 0)
    player.ringPassed(1)
    player.resize(10, 10)
    player.setVisible(true)
    player.detachPage()
    assert.throws(() => player.command(['stop']), /closed/)
    assert.throws(() => player.stats(), /closed/)
  }
})

test('bad settings are errors', () => {
  const make = (over) => () =>
    new mpv.MpvPlayer(
      { ...config, ...over },
      () => {},
      () => {}
    )
  assert.throws(make({ options: [['no-such-option', '1']] }), /no-such-option/)
  assert.throws(make({ options: [['one']] }), /pairs/)
  make({ options: [...options, ['?no-such-option', '1']] })().close()
  assert.throws(make({ options: [['?volume', 'loud']] }), /volume/)
  assert.throws(make({ adapter: { vendorId: 1, deviceId: 2 } }), /no graphics adapter/)
})
