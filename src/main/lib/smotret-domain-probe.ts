// Settings › Connectors' "Test connection" (#801): one unauthenticated request
// per smotret address, in parallel, so the user can see which one answers from
// their network. It never sends the token and never throws: every domain gets
// a row. Like every `fetchWithTimeout` call, its outcomes reach the offline
// service's network observer; a timed-out host the app isn't using costs one
// extra probe of the real hosts, which was accepted in review.

import { OfflineError, TimeoutError, fetchWithTimeout } from './net'
import { SMOTRET_DOMAINS } from '../../shared/smotret-domains'

export const DOMAIN_PROBE_TIMEOUT_MS = 8_000

export interface SmotretDomainProbeDeps {
  /** `fetchWithTimeout` unless a test passes a fake. */
  fetch?: typeof fetchWithTimeout
  /** The API base a domain is probed at, `smotretApiBaseFor`. */
  baseFor: (domain: SmotretDomain) => string
  /** Which offline state refused the request, for an `offline` row. */
  offlineMode: () => OfflineMode
  now?: () => number
}

export function probeSmotretDomains(deps: SmotretDomainProbeDeps): Promise<SmotretDomainProbe[]> {
  return Promise.all(SMOTRET_DOMAINS.map(({ id }) => probeOne(id, deps)))
}

async function probeOne(
  domain: SmotretDomain,
  deps: SmotretDomainProbeDeps
): Promise<SmotretDomainProbe> {
  const now = deps.now ?? Date.now
  const fetchFn = deps.fetch ?? fetchWithTimeout
  const started = now()
  try {
    const response = await fetchFn(`${deps.baseFor(domain)}/series/?limit=1&fields=id`, {
      connectMs: DOMAIN_PROBE_TIMEOUT_MS,
      idleMs: DOMAIN_PROBE_TIMEOUT_MS
    })
    const status = response.status
    let hasData = false
    if (response.ok) {
      try {
        const json = (await response.json()) as { data?: unknown }
        hasData = Array.isArray(json?.data)
      } catch {
        /* not JSON: an HTML page is not the API */
      }
    } else {
      await response.body?.cancel().catch(() => {})
    }
    const ms = Math.max(0, Math.round(now() - started))
    return { domain, state: hasData ? 'ok' : 'http-error', status, ms }
  } catch (err) {
    if (err instanceof OfflineError) {
      const mode = deps.offlineMode()
      return {
        domain,
        state: 'offline',
        offlineMode: mode === 'offline-manual' ? 'offline-manual' : 'offline-auto'
      }
    }
    if (err instanceof TimeoutError) {
      return { domain, state: 'unreachable', timedOut: true, error: err.message }
    }
    return { domain, state: 'unreachable', error: transportMessage(err) }
  }
}

/** Node's fetch rejects with "fetch failed" and the socket error as its `cause`. */
function transportMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = (err as { cause?: unknown }).cause
  if (cause instanceof Error && cause.message) return cause.message
  return err.message
}
