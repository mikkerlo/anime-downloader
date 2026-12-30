import type { StorageService } from './store/types'
import { shikimoriOrigin } from './lib/api-bases'
import { fetchWithTimeout } from './lib/net'

const CLIENT_ID = 'wlhQeTkDVSMFmXqvtDJqPG_ZhWEUnG8iI4YG9nadvLU'
const CLIENT_SECRET = 'r_lIMZbmFWZmVgP9pC9-9XaS0e96lwduMOegZ3YREfM'
const REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob'
const USER_AGENT = 'anime-dl'

export interface ShikiCredentials {
  access_token: string
  refresh_token: string
  created_at: number
  expires_in: number
}

export interface ShikiUser {
  id: number
  nickname: string
  avatar: string
}

export type ShikiUserRateStatus =
  | 'planned'
  | 'watching'
  | 'rewatching'
  | 'completed'
  | 'on_hold'
  | 'dropped'

export interface ShikiUserRate {
  id: number
  score: number
  status: ShikiUserRateStatus
  episodes: number
  rewatches: number
  target_id: number
  target_type: string
  /** The server's update time: `/api/v2/user_rates` sends it (#752). */
  updated_at?: string
}

export interface ShikiAnimeRateEntry {
  id: number
  score: number
  status: ShikiUserRateStatus
  episodes: number
  rewatches: number
  updated_at: string
  target_id: number
  target_type: string
  anime: {
    id: number
    name: string
    russian: string
    image: { original: string; preview: string; x96: string; x48: string }
    episodes: number
    episodes_aired: number
    kind: string
    score: string
    status: string
  }
}

/** Shikimori's two names. `name` is MAL's main title: romaji, for most titles (#859). */
export function shikimoriNames(
  anime: { russian?: string | null; name?: string | null } | null | undefined
): TitleNames {
  return {
    ...(anime?.russian ? { ru: anime.russian } : {}),
    ...(anime?.name ? { romaji: anime.name } : {})
  }
}

export class ShikiApiError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Scrubbed + truncated response body, `''` when it could not be read. */
    public body: string = ''
  ) {
    super(message)
    this.name = 'ShikiApiError'
  }
}

/**
 * The stored OAuth session is unusable: either the refresh token was rejected
 * by `/oauth/token` (`400 invalid_grant` — invalid, expired or revoked), or
 * there are no credentials at all.
 *
 * Discriminated by *call site*, never by status or URL: `exchangeCode` POSTs
 * the same `/oauth/token` and a mistyped authorization code also answers
 * `400 invalid_grant`, so keying on the response would "expire" a session that
 * was never established. Only `refreshToken`'s own failure maps here (#244).
 *
 * Subclasses `ShikiApiError`, so `isNetworkError` still reports `false` for it
 * — callers that want the offline-queue path must test `instanceof
 * ShikiAuthError` explicitly.
 */
export class ShikiAuthError extends ShikiApiError {
  constructor(message: string, status = 401, body = '') {
    super(message, status, body)
    this.name = 'ShikiAuthError'
  }
}

export const SESSION_EXPIRED_MESSAGE =
  'Shikimori session expired — sign in again in Settings → Trackers'

/**
 * The other reason there are no credentials: the account was never connected,
 * or the user disconnected it deliberately. Same class as the expiry message,
 * so the offline-queue predicate in Shikimori's rate write is unaffected —
 * only the wording the UI shows verbatim via `String(err)` differs.
 */
export const NOT_CONNECTED_MESSAGE = 'Not connected to Shikimori — connect in Settings → Trackers'

// Keys whose values must never reach a log line or the renderer. A Doorkeeper
// error body carries none of these (token material rides the 200, which never
// reaches the throw site below) — this is cheap hygiene against any other
// endpoint echoing a request back in its error payload.
const SECRET_BODY_KEYS = ['access_token', 'refresh_token', 'code', 'client_secret']
const ERROR_BODY_MAX_CHARS = 200

/** Replaces the value of every secret-bearing key, JSON- or form-encoded. */
export function scrubErrorBody(body: string): string {
  let out = body
  for (const key of SECRET_BODY_KEYS) {
    out = out.replace(new RegExp(`("${key}"\\s*:\\s*")[^"]*(")`, 'g'), '$1[redacted]$2')
    out = out.replace(new RegExp(`(\\b${key}=)[^&\\s"]*`, 'g'), '$1[redacted]')
  }
  return out
}

/**
 * One-line, secret-free summary of an error response body.
 *
 * OAuth errors are the case that matters: a blind head-truncation of the raw
 * JSON would cut off `error_description`, which is the half that tells the
 * user what to do. Pull `error` + `error_description` out first, then cap.
 */
export function summarizeErrorBody(body: string): string {
  const scrubbed = scrubErrorBody(body.trim())
  if (!scrubbed) return ''
  try {
    const parsed = JSON.parse(scrubbed) as { error?: unknown; error_description?: unknown }
    const code = typeof parsed.error === 'string' ? parsed.error : null
    const desc = typeof parsed.error_description === 'string' ? parsed.error_description : null
    if (code) return truncate(desc ? `${code}: ${desc}` : code)
  } catch {
    // Not JSON (an HTML error page, a plain string) — fall through to the raw cap.
  }
  return truncate(scrubbed)
}

function truncate(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ')
  return collapsed.length <= ERROR_BODY_MAX_CHARS
    ? collapsed
    : `${collapsed.slice(0, ERROR_BODY_MAX_CHARS - 1)}…`
}

export function getAuthUrl(): string {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'user_rates'
  })
  return `${shikimoriOrigin()}/oauth/authorize?${params}`
}

const MAX_429_RETRIES = 3
const MAX_RETRY_AFTER_S = 60

async function shikiFetch(path: string, options: RequestInit = {}, attempt = 0): Promise<Response> {
  const url = path.startsWith('http') ? path : `${shikimoriOrigin()}${path}`
  const response = await fetchWithTimeout(url, {
    ...options,
    headers: {
      'User-Agent': USER_AGENT,
      ...options.headers
    }
  })

  if (response.status === 429 && attempt < MAX_429_RETRIES) {
    await response.body?.cancel().catch(() => {})
    const header = Number(response.headers.get('retry-after') || '1')
    const retryAfter = Math.min(
      Number.isFinite(header) && header >= 0 ? header : 1,
      MAX_RETRY_AFTER_S
    )
    await new Promise((r) => setTimeout(r, retryAfter * 1000))
    return shikiFetch(path, options, attempt + 1)
  }

  if (!response.ok) {
    // Read the body before throwing: a bare status is indistinguishable between
    // a dead refresh token (`invalid_grant`) and a genuine validation failure,
    // and this message reaches the user verbatim via `String(err)` (#244).
    // Best-effort — a body that cannot be read must not mask the status.
    const raw = await response.text().catch(() => '')
    const summary = summarizeErrorBody(raw)
    throw new ShikiApiError(
      summary
        ? `Shikimori API error: ${response.status} (${summary})`
        : `Shikimori API error: ${response.status}`,
      response.status,
      summary
    )
  }

  return response
}

export async function exchangeCode(code: string): Promise<ShikiCredentials> {
  const response = await shikiFetch(`${shikimoriOrigin()}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      redirect_uri: REDIRECT_URI
    })
  })
  return response.json() as Promise<ShikiCredentials>
}

async function refreshToken(token: string): Promise<ShikiCredentials> {
  const response = await shikiFetch(`${shikimoriOrigin()}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: token
    })
  })
  return response.json() as Promise<ShikiCredentials>
}

/** True for the response shape Doorkeeper returns on a rejected grant. */
function isInvalidGrant(err: unknown): boolean {
  if (!(err instanceof ShikiApiError)) return false
  if (err.status === 401) return true
  return err.status === 400 && err.body.includes('invalid_grant')
}

/**
 * Notified once per expiry transition, so the renderer learns about it wherever
 * the dead token is discovered. This module knows only about `StorageService` —
 * `src/main/index.ts` wires the sync service's `broadcastSyncStatus` in.
 *
 * Without it only the two catch sites that already broadcast would deliver, and
 * the background helpers that usually discover expiry first (details refresh,
 * details prefetch) are `.catch(console.warn)` — silent (#244 §6a).
 */
let onSessionExpired: (() => void) | undefined

export function setOnSessionExpired(fn: (() => void) | undefined): void {
  onSessionExpired = fn
}

/**
 * In-flight refresh, shared by every concurrent caller.
 *
 * `/oauth/token` rotates the refresh token, so two callers racing with the same
 * stored one means the loser gets `400 invalid_grant` — manufacturing the exact
 * failure this issue is about out of nothing but concurrency (#244 §5).
 */
let inFlightRefresh: Promise<ShikiCredentials> | null = null

/** Test seam: the single-flight promise is module state and must not leak. */
export function __resetRefreshStateForTests(): void {
  inFlightRefresh = null
  onSessionExpired = undefined
}

// Whether the stored credentials are still the session a refresh started from.
// A logout plus another account's login can land while it is in flight (#588).
function isSameSession(store: StorageService, refreshedFrom: ShikiCredentials): boolean {
  const stored = store.get('shikimoriCredentials') as ShikiCredentials | null
  return stored?.refresh_token === refreshedFrom.refresh_token
}

/**
 * The single point every Shikimori request converges on, and therefore the only
 * place session expiry can be detected without auditing 11 call sites — four of
 * which are fire-and-forget helpers whose `.catch(console.warn)` would swallow
 * it (#244).
 *
 * On a rejected refresh: clear the credentials, persist the expiry flag, and
 * throw `ShikiAuthError`. Only `shikimoriCredentials` is cleared — the queued
 * updates, the rate cache and `shikimoriUser` are the state a reconnect needs,
 * and wiping them is what makes a logout the wrong tool here.
 *
 * A non-`invalid_grant` failure (a Shikimori outage, a network error) is
 * re-thrown untouched: it is not evidence the session is over, and expiring on
 * it would sign the user out every time the API has a bad afternoon.
 */
export async function ensureFreshToken(store: StorageService): Promise<string> {
  const creds = store.get('shikimoriCredentials') as ShikiCredentials | null
  if (!creds) {
    // Both causes land here — expiry cleared the credentials below, or the user
    // never connected / disconnected. The persisted flag is what tells them
    // apart (expiry sets it in the same breath as clearing; a logout clears
    // it), so key on that rather than telling a never-connected user
    // their session "expired".
    const expired = Boolean(store.get('shikimoriSessionExpired'))
    throw new ShikiAuthError(expired ? SESSION_EXPIRED_MESSAGE : NOT_CONNECTED_MESSAGE)
  }

  const expiresAt = (creds.created_at + creds.expires_in) * 1000
  if (Date.now() < expiresAt - 60_000) {
    return creds.access_token
  }

  if (!inFlightRefresh) {
    inFlightRefresh = (async () => {
      const refreshed = await refreshToken(creds.refresh_token)
      // Persist *before* the guard is released, not after the `await` below: a
      // caller entering in between would find `inFlightRefresh` already null
      // and the store still holding the token this call just rotated away, and
      // re-POST it — which Doorkeeper answers with `400 invalid_grant`, which
      // this change turns into a sign-out. That is the race §5 exists to close.
      //
      // Re-read first: a logout (or another expiry) may have landed while the
      // refresh was in flight, and writing the resolved credentials back would
      // silently re-authenticate an account the user just disconnected. A
      // logout plus another account's login in that window leaves credentials
      // that aren't this session's, and they must survive too (#588).
      if (isSameSession(store, creds)) store.set('shikimoriCredentials', refreshed)
      return refreshed
    })().finally(() => {
      inFlightRefresh = null
    })
  }

  let newCreds: ShikiCredentials
  try {
    newCreds = await inFlightRefresh
  } catch (err) {
    if (!isInvalidGrant(err)) throw err
    if (isSameSession(store, creds)) {
      store.set('shikimoriCredentials', null)
      const wasExpired = Boolean(store.get('shikimoriSessionExpired'))
      store.set('shikimoriSessionExpired', true)
      if (!wasExpired) onSessionExpired?.()
    }
    const detail = err instanceof ShikiApiError ? err.body : ''
    throw new ShikiAuthError(
      SESSION_EXPIRED_MESSAGE,
      err instanceof ShikiApiError ? err.status : 401,
      detail
    )
  }

  return newCreds.access_token
}

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json'
  }
}

export async function getUser(accessToken: string): Promise<ShikiUser> {
  const response = await shikiFetch('/api/users/whoami', {
    headers: authHeaders(accessToken)
  })
  return response.json() as Promise<ShikiUser>
}

export interface ShikiUserStats {
  // Anime list-breakdown buckets, e.g. { name: 'watching', size: 42 }.
  statuses: { name: string; size: number }[]
  // Score distribution indexed 0..9 for scores 1..10 (0 = "rated 1").
  scores: number[]
}

// GET /api/users/:id returns the full user object including a `stats` block the
// `/whoami` endpoint omits. Parse defensively — the shape varies (anime vs manga
// buckets, missing arrays for fresh accounts).
export async function getUserStats(accessToken: string, userId: number): Promise<ShikiUserStats> {
  const response = await shikiFetch(`/api/users/${userId}`, {
    headers: authHeaders(accessToken)
  })
  const body = (await response.json()) as {
    stats?: {
      statuses?: { anime?: { name?: string; size?: number }[] }
      scores?: { anime?: { name?: string; value?: number }[] }
    }
  }
  const statusList = body.stats?.statuses?.anime ?? []
  const statuses = statusList
    .filter((s) => typeof s?.name === 'string')
    .map((s) => ({ name: s.name as string, size: Number(s.size) || 0 }))

  const scores = new Array<number>(10).fill(0)
  for (const s of body.stats?.scores?.anime ?? []) {
    const idx = Number(s?.name) - 1
    if (idx >= 0 && idx < 10) scores[idx] = Number(s?.value) || 0
  }
  return { statuses, scores }
}

export async function getUserRate(
  accessToken: string,
  userId: number,
  malId: number
): Promise<ShikiUserRate | null> {
  const response = await shikiFetch(
    `/api/v2/user_rates?user_id=${userId}&target_id=${malId}&target_type=Anime`,
    { headers: authHeaders(accessToken) }
  )
  const rates = (await response.json()) as ShikiUserRate[]
  return rates.length > 0 ? rates[0] : null
}

export async function createUserRate(
  accessToken: string,
  userId: number,
  malId: number,
  episodes: number,
  status: ShikiUserRateStatus,
  score: number,
  rewatches: number
): Promise<ShikiUserRate> {
  const response = await shikiFetch('/api/v2/user_rates', {
    method: 'POST',
    headers: authHeaders(accessToken),
    body: JSON.stringify({
      user_rate: {
        user_id: userId,
        target_id: malId,
        target_type: 'Anime',
        episodes,
        status,
        score,
        rewatches
      }
    })
  })
  return response.json() as Promise<ShikiUserRate>
}

export async function updateUserRate(
  accessToken: string,
  rateId: number,
  episodes: number,
  status: ShikiUserRateStatus,
  score: number,
  rewatches: number
): Promise<ShikiUserRate> {
  const response = await shikiFetch(`/api/v2/user_rates/${rateId}`, {
    method: 'PATCH',
    headers: authHeaders(accessToken),
    body: JSON.stringify({
      user_rate: { episodes, status, score, rewatches }
    })
  })
  return response.json() as Promise<ShikiUserRate>
}

export interface ShikiFriend {
  id: number
  nickname: string
  avatar: string
  lastOnlineAt: string | null
}

export interface ShikiFriendRate {
  nickname: string
  avatar: string
  status: ShikiUserRateStatus
  score: number
  episodes: number
}

export async function getFriends(accessToken: string, userId: number): Promise<ShikiFriend[]> {
  const response = await shikiFetch(`/api/users/${userId}/friends?limit=100`, {
    headers: authHeaders(accessToken)
  })
  const raw = (await response.json()) as {
    id: number
    nickname: string
    avatar: string
    last_online_at?: string | null
  }[]
  return raw.map((f) => ({
    id: f.id,
    nickname: f.nickname,
    avatar: f.avatar,
    lastOnlineAt: f.last_online_at ?? null
  }))
}

async function getFriendRateForAnime(
  accessToken: string,
  friend: ShikiFriend,
  malId: number
): Promise<ShikiFriendRate | null> {
  // Unfiltered: only the opened title is kept (#866).
  const params = new URLSearchParams({ limit: '5000' })
  const response = await shikiFetch(`/api/users/${friend.id}/anime_rates?${params}`, {
    headers: authHeaders(accessToken)
  })
  const rates = (await response.json()) as ShikiAnimeRateEntry[]
  const rate = rates.find((r) => r.anime.id === malId)
  if (!rate) return null
  return {
    nickname: friend.nickname,
    avatar: friend.avatar,
    status: rate.status,
    score: rate.score,
    episodes: rate.episodes
  }
}

export async function getFriendsRatesForAnime(
  accessToken: string,
  userId: number,
  malId: number
): Promise<ShikiFriendRate[]> {
  const friends = await getFriends(accessToken, userId)
  if (friends.length === 0) return []

  const CONCURRENCY = 2
  const results: ShikiFriendRate[] = []

  for (let i = 0; i < friends.length; i += CONCURRENCY) {
    const batch = friends.slice(i, i + CONCURRENCY)
    const rates = await Promise.all(
      batch.map(async (friend) => {
        try {
          return await getFriendRateForAnime(accessToken, friend, malId)
        } catch {
          return null
        }
      })
    )
    for (const r of rates) {
      if (r) results.push(r)
    }
  }

  return results
}

export interface ShikiHistoryEntry {
  id: number
  created_at: string
  description: string
  target?: {
    id: number
    name: string
    russian: string
    image: { original: string; preview: string; x96: string; x48: string }
  } | null
}

export interface ShikiFriendActivity {
  friendId: number
  friendNickname: string
  friendAvatar: string
  malId: number
  animeName: string
  names?: TitleNames
  animeImage: string
  description: string
  createdAt: string
}

const FRIENDS_ACTIVITY_TOTAL_LIMIT = 50
const FRIENDS_ACTIVITY_PER_FRIEND_FETCH = 100

function historyImage(image: { original: string; preview: string; x96: string }): string {
  const img = image.preview || image.x96 || image.original
  return img.startsWith('http') ? img : `${shikimoriOrigin()}${img}`
}

async function getFriendHistory(
  accessToken: string,
  friend: ShikiFriend
): Promise<ShikiFriendActivity[]> {
  const params = new URLSearchParams({
    limit: String(FRIENDS_ACTIVITY_PER_FRIEND_FETCH),
    target_type: 'Anime'
  })
  const response = await shikiFetch(`/api/users/${friend.id}/history?${params}`, {
    headers: authHeaders(accessToken)
  })
  const entries = (await response.json()) as ShikiHistoryEntry[]
  const activities: ShikiFriendActivity[] = []
  for (const entry of entries) {
    if (!entry.target) continue
    activities.push({
      friendId: friend.id,
      friendNickname: friend.nickname,
      friendAvatar: friend.avatar,
      malId: entry.target.id,
      animeName: entry.target.russian || entry.target.name,
      names: shikimoriNames(entry.target),
      animeImage: historyImage(entry.target.image),
      description: entry.description,
      createdAt: entry.created_at
    })
  }
  return activities
}

/** One row of the user's own history (#864); `description` is Shikimori's HTML. */
export interface ShikiUserHistoryRow {
  id: number
  createdAt: string
  description: string
  malId: number
  animeName: string
  names: TitleNames
  animeImage: string
}

export interface ShikiUserHistoryPage {
  rows: ShikiUserHistoryRow[]
  hasMore: boolean
}

const USER_HISTORY_PAGE_SIZE = 100

/**
 * One page of a user's anime history (#864). Shikimori answers `limit + 1`
 * rows when there is a next page, the last being that page's first; it is
 * counted before rows without a target are dropped, then left to its own page.
 */
export async function getUserHistory(
  accessToken: string,
  userId: number,
  page: number
): Promise<ShikiUserHistoryPage> {
  const params = new URLSearchParams({
    limit: String(USER_HISTORY_PAGE_SIZE),
    page: String(page),
    target_type: 'Anime'
  })
  const response = await shikiFetch(`/api/users/${userId}/history?${params}`, {
    headers: authHeaders(accessToken)
  })
  const entries = (await response.json()) as ShikiHistoryEntry[]
  const rows = entries.slice(0, USER_HISTORY_PAGE_SIZE).flatMap((entry) => {
    if (!entry.target) return []
    return [
      {
        id: entry.id,
        createdAt: entry.created_at,
        description: entry.description,
        malId: entry.target.id,
        animeName: entry.target.russian || entry.target.name,
        names: shikimoriNames(entry.target),
        animeImage: historyImage(entry.target.image)
      }
    ]
  })
  return { rows, hasMore: entries.length > USER_HISTORY_PAGE_SIZE }
}

export async function getFriendsActivity(
  accessToken: string,
  userId: number
): Promise<ShikiFriendActivity[]> {
  const friends = await getFriends(accessToken, userId)
  if (friends.length === 0) return []

  const CONCURRENCY = 2
  const results: ShikiFriendActivity[] = []

  for (let i = 0; i < friends.length; i += CONCURRENCY) {
    const batch = friends.slice(i, i + CONCURRENCY)
    const histories = await Promise.all(
      batch.map(async (friend) => {
        try {
          return await getFriendHistory(accessToken, friend)
        } catch {
          return [] as ShikiFriendActivity[]
        }
      })
    )
    for (const h of histories) results.push(...h)
  }

  results.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  return results.slice(0, FRIENDS_ACTIVITY_TOTAL_LIMIT)
}

export async function getUserAnimeRates(
  accessToken: string,
  userId: number,
  status?: ShikiUserRateStatus,
  opts: { censored?: boolean } = {}
): Promise<ShikiAnimeRateEntry[]> {
  // The own list is read whole, as AniList's and MyAnimeList's are (#866).
  const params = new URLSearchParams({ limit: '5000' })
  if (opts.censored) params.set('censored', 'true')
  if (status) params.set('status', status)
  const response = await shikiFetch(`/api/users/${userId}/anime_rates?${params}`, {
    headers: authHeaders(accessToken)
  })
  return response.json() as Promise<ShikiAnimeRateEntry[]>
}

// A friend is "online" if Shikimori last saw them within this window.
const FRIEND_ONLINE_WINDOW_MS = 5 * 60 * 1000

export interface ShikiFriendWatching {
  malId: number
  // Resolved smotret-anime id for in-app navigation; null when not in catalog.
  animeId: number | null
  title: string
  names?: TitleNames
  image: string
  episode: number
  total: number
  status: ShikiUserRateStatus
}

export interface ShikiFriendCard {
  id: number
  nickname: string
  avatar: string
  lastOnlineAt: string | null
  online: boolean
  titles: number
  mean: number
  // Shared rated titles with the signed-in user (approximate "mutual").
  mutual: number
  watching: ShikiFriendWatching | null
}

// Pure aggregation of a single friend's card from their rate list — split out
// from the fetch orchestration so it can be unit-tested without network.
export function buildFriendCard(
  friend: ShikiFriend,
  friendRates: ShikiAnimeRateEntry[],
  ownMalIds: Set<number>,
  now: number = Date.now()
): ShikiFriendCard {
  const online = friend.lastOnlineAt
    ? now - new Date(friend.lastOnlineAt).getTime() < FRIEND_ONLINE_WINDOW_MS
    : false

  const scored = friendRates.filter((r) => r.score > 0)
  const mean = scored.length > 0 ? scored.reduce((s, r) => s + r.score, 0) / scored.length : 0
  const mutual = friendRates.reduce((n, r) => n + (ownMalIds.has(r.anime.id) ? 1 : 0), 0)

  const byRecency = friendRates
    .slice()
    .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
  const active = byRecency.find((r) => r.status === 'watching' || r.status === 'rewatching')
  const pick = active ?? byRecency.find((r) => r.status === 'completed') ?? null

  let watching: ShikiFriendWatching | null = null
  if (pick) {
    const img = pick.anime.image.preview || pick.anime.image.x96 || pick.anime.image.original || ''
    watching = {
      malId: pick.anime.id,
      animeId: null,
      title: pick.anime.russian || pick.anime.name,
      names: shikimoriNames(pick.anime),
      image: img.startsWith('http') ? img : `${shikimoriOrigin()}${img}`,
      episode: pick.episodes,
      total: pick.anime.episodes,
      status: pick.status
    }
  }

  return {
    id: friend.id,
    nickname: friend.nickname,
    avatar: friend.avatar,
    lastOnlineAt: friend.lastOnlineAt,
    online,
    titles: friendRates.length,
    mean,
    mutual,
    watching
  }
}

// Friend list joined with per-friend presence + a compact stat block. Per-friend
// rate fetches run batched (concurrency 2) to respect the rate limit; a failed
// friend degrades to a stat-less card rather than failing the whole list.
export async function getFriendsWithStats(
  accessToken: string,
  userId: number,
  ownMalIds: Set<number>
): Promise<ShikiFriendCard[]> {
  const friends = await getFriends(accessToken, userId)
  if (friends.length === 0) return []

  const CONCURRENCY = 2
  const cards: ShikiFriendCard[] = []
  for (let i = 0; i < friends.length; i += CONCURRENCY) {
    const batch = friends.slice(i, i + CONCURRENCY)
    const built = await Promise.all(
      batch.map(async (friend) => {
        try {
          const rates = await getUserAnimeRates(accessToken, friend.id, undefined, {
            censored: true
          })
          return buildFriendCard(friend, rates, ownMalIds)
        } catch {
          return buildFriendCard(friend, [], ownMalIds)
        }
      })
    )
    cards.push(...built)
  }
  return cards
}

export interface ShikiAnimeGenre {
  id: number
  name: string
  russian: string
  kind: string
}

export interface ShikiAnimeStudio {
  id: number
  name: string
  filtered_name: string
  real: boolean
  image: string | null
}

export interface ShikiAnimeDetails {
  id: number
  name: string
  russian: string
  kind: string
  description: string | null
  description_html: string | null
  rating: string
  duration: number
  aired_on: string | null
  released_on: string | null
  genres: ShikiAnimeGenre[]
  studios: ShikiAnimeStudio[]
  score: string
  status: string
  episodes: number
  episodes_aired: number
}

export async function getAnimeDetails(
  accessToken: string,
  malId: number
): Promise<ShikiAnimeDetails> {
  const response = await shikiFetch(`/api/animes/${malId}`, {
    headers: authHeaders(accessToken)
  })
  return response.json() as Promise<ShikiAnimeDetails>
}

/**
 * The same `GET /api/animes/:id` with no token, as `getFranchise` reads: it is
 * public, so the detail page reads a title it opens signed in or not (#784).
 */
export async function getAnimeDetailsPublic(malId: number): Promise<ShikiAnimeDetails> {
  const response = await shikiFetch(`/api/animes/${malId}`)
  return response.json() as Promise<ShikiAnimeDetails>
}

// Brief anime serializer returned by `/api/animes/:id/similar` (no genres —
// those come from the cached `getAnimeDetails` payload when available).
export interface ShikiSimilarAnime {
  id: number
  name: string
  russian: string
  image: { original: string; preview: string; x96: string; x48: string }
  url: string
  kind: string | null
  score: string
  status: string
  episodes: number
  episodes_aired: number
  aired_on: string | null
  released_on: string | null
}

export async function getSimilar(accessToken: string, malId: number): Promise<ShikiSimilarAnime[]> {
  const response = await shikiFetch(`/api/animes/${malId}/similar`, {
    headers: authHeaders(accessToken)
  })
  return response.json() as Promise<ShikiSimilarAnime[]>
}

// `GET /api/animes` uses the same brief list serializer as `/similar`.
export type ShikiOngoingAnime = ShikiSimilarAnime

export async function getOngoingRanked(
  accessToken: string,
  limit: number
): Promise<ShikiOngoingAnime[]> {
  const params = new URLSearchParams({
    status: 'ongoing',
    order: 'ranked',
    limit: String(limit)
  })
  const response = await shikiFetch(`/api/animes?${params}`, {
    headers: authHeaders(accessToken)
  })
  return response.json() as Promise<ShikiOngoingAnime[]>
}

/**
 * Search's Shikimori path (#798 S2): the same `GET /api/animes` with no token,
 * whoever is signed in. `src/main/lib/shikimori-search.ts` builds `params`.
 */
export async function searchAnimesPublic(params: URLSearchParams): Promise<ShikiOngoingAnime[]> {
  const response = await shikiFetch(`/api/animes?${params}`)
  return response.json() as Promise<ShikiOngoingAnime[]>
}

export interface ShikiFranchiseNode {
  id: number
  date: number | null
  name: string
  image_url: string
  url: string
  year: number | null
  kind: string | null
  weight: number
}

export interface ShikiFranchiseLink {
  id: number
  source_id: number
  target_id: number
  source: number
  target: number
  weight: number
  relation: string
}

export interface ShikiFranchise {
  links: ShikiFranchiseLink[]
  nodes: ShikiFranchiseNode[]
  current_id: number
}

export async function getFranchise(malId: number): Promise<ShikiFranchise> {
  const response = await shikiFetch(`/api/animes/${malId}/franchise`)
  return response.json() as Promise<ShikiFranchise>
}

export interface ShikiCalendarEntry {
  next_episode: number | null
  next_episode_at: string | null
  duration: number | null
  anime: {
    id: number
    name: string
    russian: string
    image: { original: string; preview: string; x96: string; x48: string }
    url: string
    kind: string
    score: string
    status: string
    episodes: number
    episodes_aired: number
    aired_on: string | null
    released_on: string | null
  }
}

export async function getCalendar(): Promise<ShikiCalendarEntry[]> {
  const response = await shikiFetch('/api/calendar')
  return response.json() as Promise<ShikiCalendarEntry[]>
}
