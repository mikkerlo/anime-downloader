// The mpv process (#824): a utility process of its own, so that a crash in mpv,
// a decoder or the graphics driver doesn't take the app down. The only file that
// loads the native module; `test/mpv-host-isolation.test.ts` checks that.
import { createRequire } from 'module'
import { createPlayerHost } from './player-host'
import { probe } from './probe'
import type { MpvHostReply, MpvHostRequest } from './protocol'

const load = createRequire(__filename)

// Electron keeps a utility process after an uncaught error, and it then answers
// nothing any more. Main watches for the exit.
process.on('uncaughtException', (err) => {
  console.error('[mpv] uncaught error:', err)
  process.exit(1)
})

const post = (reply: MpvHostReply): void => process.parentPort.postMessage(reply)
const player = createPlayerHost({ load, post })

process.parentPort.on('message', ({ data, ports }) => {
  const request = data as MpvHostRequest
  if (request.type === 'probe') post(probe(request, load))
  else player.handle(request, ports[0])
})
