// The mpv process (#824): a utility process of its own, so that a crash in mpv,
// a decoder or the graphics driver doesn't take the app down. The only file that
// loads the native module; `test/mpv-host-isolation.test.ts` checks that.
import { createRequire } from 'module'
import { probe } from './probe'
import type { MpvProbeRequest } from './protocol'

const load = createRequire(__filename)

// Electron keeps a utility process after an uncaught error, and it then answers
// nothing any more. Main watches for the exit.
process.on('uncaughtException', (err) => {
  console.error('[mpv] uncaught error:', err)
  process.exit(1)
})

process.parentPort.on('message', ({ data }: { data: MpvProbeRequest }) => {
  if (data.type === 'probe') process.parentPort.postMessage(probe(data, load))
})
