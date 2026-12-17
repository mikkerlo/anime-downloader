// The smotret-anime addresses the app can use (#801), in the order Settings ›
// Connectors lists them. The developers publish `.app` for Russia, where it
// works without a VPN, and `.co` / `.org` for everywhere else. Main applies
// the stored choice and the Connectors tab shows it; both read this list.

export const DEFAULT_SMOTRET_DOMAIN: SmotretDomain = 'app'

export const SMOTRET_DOMAINS: readonly { id: SmotretDomain; host: string; hint: string }[] = [
  { id: 'app', host: 'smotret-anime.app', hint: 'From Russia — works without a VPN' },
  { id: 'co', host: 'smotret-anime.co', hint: 'Outside Russia' },
  { id: 'org', host: 'smotret-anime.org', hint: 'Outside Russia' }
]

/** `value` when it is exactly one of the three ids, else the default. */
export function normalizeSmotretDomain(value: unknown): SmotretDomain {
  return SMOTRET_DOMAINS.some((d) => d.id === value)
    ? (value as SmotretDomain)
    : DEFAULT_SMOTRET_DOMAIN
}

export function smotretHostOf(domain: SmotretDomain): string {
  return `smotret-anime.${domain}`
}
