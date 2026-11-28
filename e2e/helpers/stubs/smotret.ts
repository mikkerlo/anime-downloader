// A local stand-in for smotret-anime's API (#587, split out in #717), for
// `ANIME_DL_SMOTRET_API_BASE`. Every path is a 404, which the app treats as a
// reachable server with no data, so it is also the offline probe's smotret
// host (`src/main/services/offline/index.ts`: any HTTP answer is "up"). On its
// own port, apart from every tracker stub: stopping a tracker's stub leaves
// this host answering, so the app stays online.

import { readBody, sendJson, startStubServer, type StubServer } from './server'

export interface SmotretStub extends StubServer {
  /** For `ANIME_DL_SMOTRET_API_BASE`. */
  readonly base: string
  /** `METHOD path` of every request, in order. */
  readonly calls: string[]
}

export async function startSmotretStub(): Promise<SmotretStub> {
  const calls: string[] = []
  const server = await startStubServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    void readBody(req).then(() => {
      calls.push(`${req.method} ${url.pathname}`)
      sendJson(res, 404, { message: 'stub' })
    })
  })
  return {
    origin: server.origin,
    port: server.port,
    get stopped() {
      return server.stopped
    },
    stop: server.stop,
    restart: server.restart,
    close: server.close,
    base: `${server.origin}/smotret/api`,
    calls
  }
}
