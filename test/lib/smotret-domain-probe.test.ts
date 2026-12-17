// Settings › Connectors' Test connection (#801): one row per smotret address,
// whatever each host does, and an `offline` row says which offline state
// refused the request.
import { describe, it, expect, vi } from 'vitest'
import {
  DOMAIN_PROBE_TIMEOUT_MS,
  probeSmotretDomains,
  type SmotretDomainProbeDeps
} from '../../src/main/lib/smotret-domain-probe'
import { OfflineError, TimeoutError } from '../../src/main/lib/net'
import { smotretApiBaseFor } from '../../src/main/lib/api-bases'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function deps(
  answer: (url: string) => Promise<Response>,
  mode: OfflineMode = 'online'
): SmotretDomainProbeDeps & { fetch: ReturnType<typeof vi.fn> } {
  let clock = 0
  return {
    fetch: vi.fn(async (input: string | URL) => answer(String(input))),
    baseFor: smotretApiBaseFor,
    offlineMode: () => mode,
    now: () => (clock += 25)
  } as SmotretDomainProbeDeps & { fetch: ReturnType<typeof vi.fn> }
}

const byHost = (url: string): string => new URL(url).hostname

describe('probeSmotretDomains (#801)', () => {
  it('timeout → unreachable, a 200 data array → ok with ms, a 403 → http-error', async () => {
    const d = deps(async (url) => {
      switch (byHost(url)) {
        case 'smotret-anime.app':
          throw new TimeoutError(`No response within ${DOMAIN_PROBE_TIMEOUT_MS} ms: ${url}`)
        case 'smotret-anime.co':
          return json({ data: [{ id: 1 }] })
        default:
          return json({ message: 'Forbidden' }, 403)
      }
    })
    const rows = await probeSmotretDomains(d)
    expect(rows).toEqual([
      { domain: 'app', state: 'unreachable', timedOut: true, error: expect.any(String) },
      { domain: 'co', state: 'ok', status: 200, ms: expect.any(Number) },
      { domain: 'org', state: 'http-error', status: 403, ms: expect.any(Number) }
    ])
    expect(rows[1].ms).toBeGreaterThan(0)
  })

  it('requests one unauthenticated series page per domain, with an 8 s connect deadline', async () => {
    const d = deps(async () => json({ data: [] }))
    await probeSmotretDomains(d)
    const urls = d.fetch.mock.calls.map((c) => String(c[0]))
    expect(urls).toEqual([
      'https://smotret-anime.app/api/series/?limit=1&fields=id',
      'https://smotret-anime.co/api/series/?limit=1&fields=id',
      'https://smotret-anime.org/api/series/?limit=1&fields=id'
    ])
    for (const url of urls) expect(url).not.toContain('access_token')
    for (const call of d.fetch.mock.calls) {
      expect(call[1]).toMatchObject({ connectMs: 8000 })
      expect(call[1]).not.toHaveProperty('bypassOffline')
    }
  })

  it('a transport error → unreachable with the socket message', async () => {
    const d = deps(async () => {
      throw new TypeError('fetch failed', { cause: new Error('read ECONNRESET') })
    })
    const rows = await probeSmotretDomains(d)
    expect(rows.map((r) => [r.state, r.error, r.timedOut])).toEqual([
      ['unreachable', 'read ECONNRESET', undefined],
      ['unreachable', 'read ECONNRESET', undefined],
      ['unreachable', 'read ECONNRESET', undefined]
    ])
  })

  it('a 200 HTML page is http-error, not ok', async () => {
    const d = deps(
      async () =>
        new Response('<!DOCTYPE html><html>', { headers: { 'content-type': 'text/html' } })
    )
    const rows = await probeSmotretDomains(d)
    expect(rows.map((r) => [r.state, r.status])).toEqual([
      ['http-error', 200],
      ['http-error', 200],
      ['http-error', 200]
    ])
  })

  it('Work offline: every row is offline, marked offline-manual', async () => {
    const d = deps(async () => {
      throw new OfflineError()
    }, 'offline-manual')
    const rows = await probeSmotretDomains(d)
    expect(rows).toEqual([
      { domain: 'app', state: 'offline', offlineMode: 'offline-manual' },
      { domain: 'co', state: 'offline', offlineMode: 'offline-manual' },
      { domain: 'org', state: 'offline', offlineMode: 'offline-manual' }
    ])
  })

  // Review of #801: `isOffline()` is true in offline-auto too, which is when
  // the chosen host and the primary tracker are both down.
  it('offline-auto: every row is offline, marked offline-auto', async () => {
    const d = deps(async () => {
      throw new OfflineError()
    }, 'offline-auto')
    const rows = await probeSmotretDomains(d)
    expect(rows.map((r) => [r.domain, r.state, r.offlineMode])).toEqual([
      ['app', 'offline', 'offline-auto'],
      ['co', 'offline', 'offline-auto'],
      ['org', 'offline', 'offline-auto']
    ])
  })
})
