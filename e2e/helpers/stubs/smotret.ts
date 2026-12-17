// A local stand-in for smotret-anime's API (#587, split out in #717), for
// `ANIME_DL_SMOTRET_API_BASE`. Every path is a 404, which the app treats as a
// reachable server with no data, so it is also the offline probe's smotret
// host (`src/main/services/offline/index.ts`: any HTTP answer is "up"). On its
// own port, apart from every tracker stub: stopping a tracker's stub leaves
// this host answering, so the app stays online.
//
// `routes` (#781) answers a pathname with a 200 JSON body instead, e.g.
// `/smotret/api/series/44015`; a spec can add or delete routes while the app runs.

import { readBody, sendJson, startStubServer, type StubServer } from './server'

export interface SmotretStub extends StubServer {
  /** For `ANIME_DL_SMOTRET_API_BASE`. */
  readonly base: string
  /**
   * `base` with the `{domain}` hook (#801): the app substitutes the chosen
   * address, so a request for `.co` lands on `/smotret/co/api/…` and its site
   * root, posters included, is `/smotret/co`.
   */
  readonly domainBase: string
  /** `METHOD path` of every request, in order. */
  readonly calls: string[]
  /** `METHOD path?search` of every request, in order (#798: the search filters). */
  readonly urls: string[]
  /** Pathname → the 200 JSON body served for it; every other path is a 404. */
  readonly routes: Map<string, unknown>
}

export async function startSmotretStub(
  opts: { routes?: Record<string, unknown> } = {}
): Promise<SmotretStub> {
  const calls: string[] = []
  const urls: string[] = []
  const routes = new Map(Object.entries(opts.routes ?? {}))
  const server = await startStubServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    void readBody(req).then(() => {
      calls.push(`${req.method} ${url.pathname}`)
      urls.push(`${req.method} ${url.pathname}${url.search}`)
      if (routes.has(url.pathname)) sendJson(res, 200, routes.get(url.pathname))
      else sendJson(res, 404, { message: 'stub' })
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
    domainBase: `${server.origin}/smotret/{domain}/api`,
    calls,
    urls,
    routes
  }
}
