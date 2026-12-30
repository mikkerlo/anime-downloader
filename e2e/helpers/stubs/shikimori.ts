// A local stand-in for shikimori.one (#587, split out in #717). The app is
// pointed at it through S1a (#567)'s `ANIME_DL_SHIKIMORI_ORIGIN` seam (main
// only, unpackaged builds only), so no run touches the real network.
//
// It keeps one rate row per MAL id and answers what the app's client asks for
// (`src/main/shikimori.ts`): `whoami`, the profile, the rates list, and
// `user_rates` GET / POST / PATCH, and `GET /api/animes/:id` for the titles in
// `details` (#784; that exact path only, never `/franchise` or `/similar`).
// `GET /api/animes` (exactly that path) answers `animes` and records its
// query, for Search's Shikimori path (#798 S2). `GET /api/users/:id/history`
// pages `history` as Shikimori does, one row past the limit (#864). The rates
// list leaves out `censored` titles when asked to, as Shikimori does (#866).
// Every other path is a 404, which the app
// treats as a reachable server with no data. Each request is recorded, so a
// spec can see what reached the server. It runs on its own port, and can
// `stop()` and `restart()` on it (`./server.ts`).

import { readBody, sendJson, startStubServer, type StubServer } from './server'

export interface StubUser {
  id: number
  nickname: string
  avatar: string
}

export interface StubRate {
  id: number
  target_id: number
  episodes: number
  status: string
  score: number
  rewatches: number
  updated_at: string
}

export interface StubAnime {
  malId: number
  name: string
  episodes: number
  /** Shikimori's `is_censored`: `anime_rates?censored=true` leaves it out (#866). */
  censored?: boolean
}

/** A `history` row, newest first (#864); `description` is Shikimori's HTML. */
export interface StubHistoryRow {
  id: number
  malId: number
  description: string
  createdAt: string
}

export interface ShikimoriStub extends StubServer {
  /** `METHOD path` of every request, in order. */
  readonly calls: string[]
  /** The query of every `GET /api/animes` (#798 S2: Search's Shikimori path), in order. */
  readonly animesQueries: URLSearchParams[]
  /** The query of every read of the user's `anime_rates`, in order (#866). */
  readonly ratesQueries: URLSearchParams[]
  /** The `page` of every history read, in order (#864). */
  readonly historyPages: number[]
  /** `GET /api/animes`' body; `undefined` makes it a 404 like any other path. */
  animes: unknown
  /** The server's current rate for a MAL id. */
  rate(malId: number): StubRate | undefined
}

export async function startShikimoriStub(opts: {
  user: StubUser
  anime: StubAnime[]
  rates: Omit<StubRate, 'updated_at'>[]
  /** The rates' `updated_at`; each write moves it to the time of the write. */
  at: number
  /** `GET /api/animes/:id`'s body, by MAL id; a title not here is a 404. */
  details?: Record<number, unknown>
  /** `GET /api/animes`' body (exactly that path, any query). */
  animes?: unknown
  /** The user's history, newest first; without it the path is a 404. */
  history?: StubHistoryRow[]
}): Promise<ShikimoriStub> {
  const iso = (t: number): string => new Date(t).toISOString()
  const rates = new Map<number, StubRate>(
    opts.rates.map((r) => [r.target_id, { ...r, updated_at: iso(opts.at) }])
  )
  let nextId = Math.max(0, ...opts.rates.map((r) => r.id)) + 1
  const calls: string[] = []
  const animesQueries: URLSearchParams[] = []
  const ratesQueries: URLSearchParams[] = []
  const historyPages: number[] = []
  const censored = new Set(opts.anime.filter((a) => a.censored).map((a) => a.malId))
  const state = { animes: opts.animes }
  const asRow = (r: StubRate) => ({
    ...r,
    user_id: opts.user.id,
    target_type: 'Anime',
    created_at: iso(opts.at)
  })
  const animeOf = (malId: number) => {
    const a = opts.anime.find((x) => x.malId === malId)
    return {
      id: malId,
      name: a?.name ?? `Anime ${malId}`,
      russian: '',
      image: { original: '', preview: '', x96: '', x48: '' },
      episodes: a?.episodes ?? 0,
      episodes_aired: a?.episodes ?? 0,
      kind: 'tv',
      score: '0',
      status: 'released'
    }
  }

  const server = await startStubServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    void readBody(req).then((raw) => {
      calls.push(`${req.method} ${url.pathname}`)
      const json = (code: number, v: unknown): void => sendJson(res, code, v)
      const body = (): Record<string, unknown> => {
        try {
          const parsed = JSON.parse(raw || '{}')
          return (parsed?.user_rate ?? {}) as Record<string, unknown>
        } catch {
          return {}
        }
      }
      const p = url.pathname
      if (p === '/api/users/whoami' || p === `/api/users/${opts.user.id}`) {
        return json(200, opts.user)
      }
      if (p === `/api/users/${opts.user.id}/anime_rates`) {
        ratesQueries.push(new URLSearchParams(url.search))
        // Shikimori's `animes.is_censored = false` join.
        const hide = url.searchParams.get('censored') === 'true'
        return json(
          200,
          [...rates.values()]
            .filter((r) => !(hide && censored.has(r.target_id)))
            .map((r) => ({ ...asRow(r), anime: animeOf(r.target_id) }))
        )
      }
      if (p === `/api/users/${opts.user.id}/history` && opts.history) {
        const limit = Math.min(100, Number(url.searchParams.get('limit') ?? 20))
        const page = Number(url.searchParams.get('page') ?? 1)
        historyPages.push(page)
        // `limit + 1` rows: the last one is the next page's first.
        const rows = opts.history.slice((page - 1) * limit, page * limit + 1)
        return json(
          200,
          rows.map((r) => ({
            id: r.id,
            created_at: r.createdAt,
            description: r.description,
            target: animeOf(r.malId)
          }))
        )
      }
      if (p === '/api/v2/user_rates' && req.method === 'GET') {
        const malId = Number(url.searchParams.get('target_id'))
        const r = rates.get(malId)
        return json(200, r ? [asRow(r)] : [])
      }
      if (p === '/api/v2/user_rates' && req.method === 'POST') {
        const b = body()
        const malId = Number(b.target_id)
        const r: StubRate = {
          id: nextId++,
          target_id: malId,
          episodes: Number(b.episodes ?? 0),
          status: String(b.status ?? 'planned'),
          score: Number(b.score ?? 0),
          rewatches: Number(b.rewatches ?? 0),
          updated_at: iso(Date.now())
        }
        rates.set(malId, r)
        return json(201, asRow(r))
      }
      const patch = /^\/api\/v2\/user_rates\/(\d+)$/.exec(p)
      if (patch && req.method === 'PATCH') {
        const r = [...rates.values()].find((x) => x.id === Number(patch[1]))
        if (!r) return json(404, { message: 'no such rate' })
        const b = body()
        for (const k of ['episodes', 'score', 'rewatches'] as const) {
          if (b[k] !== undefined) r[k] = Number(b[k])
        }
        if (b.status !== undefined) r.status = String(b.status)
        r.updated_at = iso(Date.now())
        return json(200, asRow(r))
      }
      if (p === '/api/animes' && req.method === 'GET') {
        animesQueries.push(new URLSearchParams(url.search))
        if (state.animes !== undefined) return json(200, state.animes)
      }
      const animeId = /^\/api\/animes\/(\d+)$/.exec(p)
      if (animeId && req.method === 'GET' && opts.details?.[Number(animeId[1])]) {
        return json(200, opts.details[Number(animeId[1])])
      }
      return json(404, { message: 'stub' })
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
    calls,
    animesQueries,
    ratesQueries,
    historyPages,
    get animes() {
      return state.animes
    },
    set animes(body: unknown) {
      state.animes = body
    },
    rate: (malId: number) => {
      const r = rates.get(malId)
      return r ? { ...r } : undefined
    }
  }
}
