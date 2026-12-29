// A local stand-in for AniList's GraphQL endpoint (#717), for
// `ANIME_DL_ANILIST_ORIGIN`. Every request is a `POST` of `{ query, variables }`,
// answered by its operation name, in the shapes of T7's captured fixtures
// (`test/fixtures/anilist/`):
//
// - `Viewer`: the signed-in user, with its `scoreFormat`;
// - `MediaListCollection`: the whole list, one chunk;
// - `MediaList`: one entry by media id (404 when it isn't on the list);
// - `SaveMediaListEntry`: creates or updates the entry, the score stored at
//   the user's format's step, as AniList does;
// - `DeleteMediaListEntry`: by entry id;
// - `UserActivity`: the user's own list activity, one page (#864);
// - `IdMap` / `Airing` / `Details` (`Page { media(idMal_in) }`): the mapping.
//
// Any other operation gets an empty `Page`, which the app reads as "nothing
// there". Every reply sends `X-RateLimit-Limit` / `X-RateLimit-Remaining`,
// which the client's limiter reads as it would AniList's. A request without a
// bearer token, or with another token, is a 401. On its own port, with
// `stop()` / `restart()` (`./server.ts`).

import { readBody, sendJson, startStubServer, type StubServer } from './server'

export type AnilistStubScoreFormat =
  | 'POINT_100'
  | 'POINT_10_DECIMAL'
  | 'POINT_10'
  | 'POINT_5'
  | 'POINT_3'

export interface AnilistStubUser {
  id: number
  name: string
  scoreFormat: AnilistStubScoreFormat
}

/** One list entry, in AniList's own terms (`score` is POINT_100). */
export interface AnilistStubEntry {
  id: number
  mediaId: number
  idMal: number
  status: string
  score: number
  progress: number
  repeat: number
  updatedAt: number
}

export interface AnilistStubMedia {
  mediaId: number
  idMal: number
  title: string
  episodes: number
  /** The `Details` answer's `averageScore`, 0–100 (#772); absent when not given. */
  averageScore?: number | null
}

/** A `ListActivity` of the user's own, newest first (#864). */
export interface AnilistStubActivity {
  id: number
  mediaId: number
  status: string
  progress: string | null
  createdAt: number
}

export interface AnilistStubCall {
  operation: string
  variables: Record<string, unknown>
}

export interface AnilistStub extends StubServer {
  /** Every request's operation name and variables, in order. */
  readonly calls: AnilistStubCall[]
  /** The mutations among `calls` (`SaveMediaListEntry`, `DeleteMediaListEntry`). */
  mutations(): AnilistStubCall[]
  /** The list entry for a MAL id, as stored. */
  entry(malId: number): AnilistStubEntry | undefined
  /**
   * Mutations are recorded but not applied or answered until `releaseMutations`
   * (#774): a write in flight. Release well inside the app's 15 s connect timeout.
   */
  holdMutations(): void
  releaseMutations(): void
}

const MUTATIONS = new Set(['SaveMediaListEntry', 'DeleteMediaListEntry'])
const OPERATION_RE = /^\s*(?:query|mutation)\s+(\w+)/
/**
 * Requests a minute, per window. Well above AniList's 90 so the limiter's
 * `60 s / limit` spacing is 50 ms and a spec isn't paced at AniList's speed;
 * a spec makes far fewer requests in a window, so `Remaining` never hits 0.
 */
const RATE_LIMIT = 1200

function quantize(raw: number, format: AnilistStubScoreFormat): number {
  switch (format) {
    case 'POINT_100':
    case 'POINT_10_DECIMAL':
      return Math.round(raw)
    case 'POINT_10':
      return Math.round(raw / 10) * 10
    case 'POINT_5':
      return Math.round(raw / 20) * 20
    case 'POINT_3':
      return raw <= 0 ? 0 : raw <= 35 ? 35 : raw <= 60 ? 60 : 85
  }
}

export async function startAnilistStub(opts: {
  user: AnilistStubUser
  /** The token the app must send. */
  token: string
  media: AnilistStubMedia[]
  entries: Omit<AnilistStubEntry, 'updatedAt'>[]
  activities?: AnilistStubActivity[]
  /** The entries' `updatedAt`, in seconds; each write moves it to the time of the write. */
  at: number
}): Promise<AnilistStub> {
  const entries = new Map<number, AnilistStubEntry>(
    opts.entries.map((e) => [e.mediaId, { ...e, updatedAt: opts.at }])
  )
  const mediaByMal = new Map(opts.media.map((m) => [m.idMal, m]))
  const mediaById = new Map(opts.media.map((m) => [m.mediaId, m]))
  let nextId = Math.max(0, ...opts.entries.map((e) => e.id)) + 1
  let remaining = RATE_LIMIT
  let windowStart = Date.now()
  const calls: AnilistStubCall[] = []
  let held: (() => void)[] | null = null
  const nowSeconds = (): number => Math.floor(Date.now() / 1000)
  const rateOf = (e: AnilistStubEntry) => ({
    id: e.id,
    status: e.status,
    score: e.score,
    progress: e.progress,
    repeat: e.repeat,
    updatedAt: e.updatedAt
  })
  const mediaOf = (m: AnilistStubMedia | undefined, mediaId: number, idMal: number) => ({
    id: mediaId,
    idMal,
    title: { romaji: m?.title ?? `#${idMal}`, english: null },
    coverImage: { large: '' },
    format: 'TV',
    episodes: m?.episodes ?? 12,
    status: 'FINISHED',
    nextAiringEpisode: null
  })

  const answer = (operation: string, v: Record<string, unknown>): [number, unknown] => {
    switch (operation) {
      case 'Viewer':
        return [
          200,
          {
            data: {
              Viewer: {
                id: opts.user.id,
                name: opts.user.name,
                avatar: { medium: '' },
                options: { displayAdultContent: false },
                mediaListOptions: { scoreFormat: opts.user.scoreFormat }
              }
            }
          }
        ]
      case 'MediaListCollection':
        return [
          200,
          {
            data: {
              MediaListCollection: {
                hasNextChunk: false,
                lists: [
                  {
                    isCustomList: false,
                    entries: [...entries.values()].map((e) => ({
                      ...rateOf(e),
                      mediaId: e.mediaId,
                      media: mediaOf(mediaById.get(e.mediaId), e.mediaId, e.idMal)
                    }))
                  }
                ]
              }
            }
          }
        ]
      case 'MediaList': {
        const e = entries.get(Number(v.mediaId))
        if (!e)
          return [
            404,
            { data: { MediaList: null }, errors: [{ message: 'Not Found.', status: 404 }] }
          ]
        return [200, { data: { MediaList: rateOf(e) } }]
      }
      case 'SaveMediaListEntry': {
        const mediaId = Number(v.mediaId)
        const e: AnilistStubEntry = entries.get(mediaId) ?? {
          id: nextId++,
          mediaId,
          idMal: mediaById.get(mediaId)?.idMal ?? 0,
          status: 'PLANNING',
          score: 0,
          progress: 0,
          repeat: 0,
          updatedAt: 0
        }
        if (v.status !== undefined) e.status = String(v.status)
        if (v.progress !== undefined) e.progress = Number(v.progress)
        if (v.scoreRaw !== undefined) e.score = quantize(Number(v.scoreRaw), opts.user.scoreFormat)
        if (v.repeat !== undefined) e.repeat = Number(v.repeat)
        e.updatedAt = Math.max(e.updatedAt + 1, nowSeconds())
        entries.set(mediaId, e)
        return [200, { data: { SaveMediaListEntry: rateOf(e) } }]
      }
      case 'DeleteMediaListEntry': {
        const found = [...entries.values()].find((e) => e.id === Number(v.id))
        if (!found) return [404, { data: null, errors: [{ message: 'Not Found.', status: 404 }] }]
        entries.delete(found.mediaId)
        return [200, { data: { DeleteMediaListEntry: { deleted: true } } }]
      }
      case 'UserActivity': {
        const activities = (opts.activities ?? []).map(({ mediaId, ...a }) => {
          const m = mediaById.get(mediaId)
          return { ...a, media: { ...mediaOf(m, mediaId, m?.idMal ?? 0), isAdult: false } }
        })
        return [200, { data: { Page: { pageInfo: { hasNextPage: false }, activities } } }]
      }
      case 'IdMap':
      case 'Airing':
      case 'Details': {
        const ids = Array.isArray(v.ids) ? (v.ids as number[]) : []
        const media = ids.flatMap((mal) => {
          const m = mediaByMal.get(mal)
          if (!m) return []
          return operation === 'IdMap'
            ? [{ id: m.mediaId, idMal: mal }]
            : [
                {
                  ...mediaOf(m, m.mediaId, mal),
                  description: '',
                  genres: [],
                  // `Airing` shares this element; only `Details` asks for the score.
                  ...(operation === 'Details' && m.averageScore !== undefined
                    ? { averageScore: m.averageScore }
                    : {})
                }
              ]
        })
        return [200, { data: { Page: { media } } }]
      }
      default:
        return [
          200,
          {
            data: {
              Page: {
                pageInfo: { hasNextPage: false, currentPage: 1 },
                media: [],
                mediaList: [],
                following: [],
                activities: [],
                airingSchedules: []
              }
            }
          }
        ]
    }
  }

  const server = await startStubServer((req, res) => {
    void readBody(req).then((raw) => {
      let body: { query?: string; variables?: Record<string, unknown> } = {}
      try {
        body = JSON.parse(raw || '{}')
      } catch {
        /* an empty operation below */
      }
      const operation = OPERATION_RE.exec(body.query ?? '')?.[1] ?? '?'
      const variables = body.variables ?? {}
      calls.push({ operation, variables })
      if (Date.now() - windowStart >= 60_000) {
        windowStart = Date.now()
        remaining = RATE_LIMIT
      }
      remaining = Math.max(0, remaining - 1)
      const headers = {
        'x-ratelimit-limit': String(RATE_LIMIT),
        'x-ratelimit-remaining': String(remaining)
      }
      if (req.method !== 'POST')
        return sendJson(res, 405, { errors: [{ message: 'POST only' }] }, headers)
      if (req.headers.authorization !== `Bearer ${opts.token}`) {
        return sendJson(
          res,
          401,
          { data: null, errors: [{ message: 'Invalid token', status: 401 }] },
          headers
        )
      }
      const reply = (): void => {
        const [code, body] = answer(operation, variables)
        sendJson(res, code, body, headers)
      }
      if (held && MUTATIONS.has(operation)) held.push(reply)
      else reply()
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
    mutations: () => calls.filter((c) => MUTATIONS.has(c.operation)),
    entry: (malId) => {
      const e = [...entries.values()].find((x) => x.idMal === malId)
      return e ? { ...e } : undefined
    },
    holdMutations: () => {
      held ??= []
    },
    releaseMutations: () => {
      const replies = held ?? []
      held = null
      for (const reply of replies) reply()
    }
  }
}
