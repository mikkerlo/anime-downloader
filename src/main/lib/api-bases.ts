// Test seam (#567): unpackaged builds can point the API clients at stub
// servers. `index.ts` applies the overrides once at startup; packaged builds
// ignore them.
import { SHIKIMORI_ORIGIN } from '../../shared/shikimori'
import { DEFAULT_SMOTRET_DOMAIN, smotretHostOf } from '../../shared/smotret-domains'

// smotret moved off `.ru` in November 2026 (#684); its `.ru` hosts now answer
// poster URLs with a "site moved" HTML page. Since #801 the host is the
// `smotretDomain` setting; these are its `.app` default.
export const SMOTRET_ORIGIN = 'https://smotret-anime.app'
export const SMOTRET_API_BASE = `${SMOTRET_ORIGIN}/api`
export const LEGACY_SMOTRET_HOSTS: readonly string[] = [
  'smotret-anime.ru',
  'smotretanime.ru',
  'anime-365.ru'
]
/**
 * Every host smotret has served from (#801): a stored URL on any of them is
 * moved to the chosen one. `.com` is not offered as a choice, but the API has
 * handed out `.com` poster URLs.
 */
export const KNOWN_SMOTRET_HOSTS: readonly string[] = [
  ...LEGACY_SMOTRET_HOSTS,
  'smotret-anime.app',
  'smotret-anime.co',
  'smotret-anime.org',
  'smotret-anime.com'
]
export const SMOTRET_API_BASE_ENV = 'ANIME_DL_SMOTRET_API_BASE'
/** In an `ANIME_DL_SMOTRET_API_BASE` value, replaced by the chosen domain's id on every read (#801). */
export const SMOTRET_DOMAIN_TOKEN = '{domain}'
export const SHIKIMORI_ORIGIN_ENV = 'ANIME_DL_SHIKIMORI_ORIGIN'
/** AniList's GraphQL endpoint (#703). Every query and mutation is a POST to it. */
export const ANILIST_ORIGIN = 'https://graphql.anilist.co'
export const ANILIST_ORIGIN_ENV = 'ANIME_DL_ANILIST_ORIGIN'

// MyAnimeList (#702) has two hosts: REST on `api.myanimelist.net`, the OAuth
// authorize and token endpoints on `myanimelist.net`. One override each.
export const MAL_API_BASE = 'https://api.myanimelist.net/v2'
export const MAL_OAUTH_BASE = 'https://myanimelist.net/v1/oauth2'
export const MAL_API_BASE_ENV = 'ANIME_DL_MAL_API_BASE'
export const MAL_OAUTH_BASE_ENV = 'ANIME_DL_MAL_OAUTH_BASE'

// The smotret base is derived on every read from these two, so a domain switch
// can't leave a stale base behind (#801).
let smotretOverride: string | null = null
let smotretDomain: SmotretDomain = DEFAULT_SMOTRET_DOMAIN
let shikiOrigin = SHIKIMORI_ORIGIN
let anilistGraphqlOrigin = ANILIST_ORIGIN
let malApi = MAL_API_BASE
let malOauth = MAL_OAUTH_BASE

/** The site root an API base was built from: `<root>/api` → `<root>`, else its origin. */
function siteRootOf(apiBase: string): string {
  if (apiBase.endsWith('/api')) return apiBase.slice(0, -'/api'.length)
  try {
    return new URL(apiBase).origin
  } catch {
    return SMOTRET_ORIGIN
  }
}

export function applyApiBaseOverrides(env: NodeJS.ProcessEnv, isPackaged: boolean): void {
  const pick = (name: string, fallback: string): string => {
    const value = env[name]?.trim()
    return !isPackaged && value ? value.replace(/\/+$/, '') : fallback
  }
  const smotret = pick(SMOTRET_API_BASE_ENV, SMOTRET_API_BASE)
  smotretOverride = smotret === SMOTRET_API_BASE ? null : smotret
  shikiOrigin = pick(SHIKIMORI_ORIGIN_ENV, SHIKIMORI_ORIGIN)
  anilistGraphqlOrigin = pick(ANILIST_ORIGIN_ENV, ANILIST_ORIGIN)
  malApi = pick(MAL_API_BASE_ENV, MAL_API_BASE)
  malOauth = pick(MAL_OAUTH_BASE_ENV, MAL_OAUTH_BASE)
}

/** The smotret address every following request uses (#801); `index.ts` applies the stored one. */
export function setSmotretDomain(domain: SmotretDomain): void {
  smotretDomain = domain
}

export function getSmotretDomain(): SmotretDomain {
  return smotretDomain
}

/**
 * The API base for `domain`: `https://smotret-anime.<domain>/api`, or the
 * `ANIME_DL_SMOTRET_API_BASE` override with `{domain}` substituted. An
 * override with no `{domain}` is returned as is, for every domain.
 */
export function smotretApiBaseFor(domain: SmotretDomain): string {
  if (smotretOverride !== null) return smotretOverride.replaceAll(SMOTRET_DOMAIN_TOKEN, domain)
  return `https://${smotretHostOf(domain)}/api`
}

export function smotretApiBase(): string {
  return smotretApiBaseFor(smotretDomain)
}

/**
 * The site the subtitle, mp4-fallback and stored-URL redirects are built on:
 * the chosen domain's origin. Follows an `ANIME_DL_SMOTRET_API_BASE` override,
 * so a stubbed run keeps those requests on the stub too.
 */
export function smotretOrigin(): string {
  if (smotretOverride === null) return `https://${smotretHostOf(smotretDomain)}`
  return siteRootOf(smotretApiBase())
}

/**
 * The same path, query and hash on `smotretOrigin()` for an http(s) URL on
 * any known smotret host (`www.` included). `null` for any other URL, and for
 * one already on the chosen host, so a redirect through the request gate
 * can't loop (#801).
 */
export function rewriteSmotretUrl(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const host = parsed.hostname.replace(/^www\./, '')
  if (!KNOWN_SMOTRET_HOSTS.includes(host)) return null
  const rewritten = `${smotretOrigin()}${parsed.pathname}${parsed.search}${parsed.hash}`
  return rewritten === url ? null : rewritten
}

export function shikimoriOrigin(): string {
  return shikiOrigin
}

export function anilistOrigin(): string {
  return anilistGraphqlOrigin
}

/** MAL's REST base, `…/v2`: the list, entry, user and capability reads. */
export function malApiBase(): string {
  return malApi
}

/** MAL's OAuth base, `…/v1/oauth2`: `/authorize` and `/token`. */
export function malOauthBase(): string {
  return malOauth
}

/**
 * The offline probe's hosts (#717): the smotret base and the primary tracker's
 * origin, Shikimori's with no primary. The app goes `offline-auto` only when
 * every one is down, so a tracker that isn't the primary being down never
 * takes the app offline.
 */
export function probeUrlsFor(primary: TrackerId | null): string[] {
  switch (primary) {
    case 'anilist':
      return [smotretApiBase(), anilistOrigin()]
    case 'mal':
      return [smotretApiBase(), originOf(malApiBase())]
    default:
      return [smotretApiBase(), shikimoriOrigin()]
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}
