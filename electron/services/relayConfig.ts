import process from 'node:process'

export interface RelayEndpoint {
  url: string
  // Optional. Only set for private/self-hosted relays that still require the
  // shared key. The public relay does not ship a key with the app.
  hostKey: string
}

// Both nodes run the same relay. A session is pinned to one node, so the list
// only distributes separate live sessions between them.
export const DEFAULT_RELAY_URLS: readonly string[] = [
  'https://relay.corn323.com',
  'https://relay2.corn323.com',
]

export const DEFAULT_RELAY_URL = DEFAULT_RELAY_URLS[0]!

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '[::1]'
    || hostname === '::1'
}

function normalizeRelayUrl(raw: string): string | null {
  const url = raw.trim().replace(/\/+$/, '')
  if (!url) {
    return null
  }
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null
    }
    // Tokens travel in the query string, so plain HTTP is only acceptable when
    // talking to a local relay during development.
    if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
      return null
    }
    return url
  }
  catch {
    return null
  }
}

/**
 * `FAN_INTERACTIFY_RELAY_URLS` (comma separated) or a single
 * `FAN_INTERACTIFY_RELAY_URL` override the built-in node list. Invalid entries
 * are dropped; an empty result disables VPS modes.
 */
export function resolveRelayEndpoints(env: NodeJS.ProcessEnv = process.env): RelayEndpoint[] {
  const override = (env.FAN_INTERACTIFY_RELAY_URLS ?? '').trim()
  const single = (env.FAN_INTERACTIFY_RELAY_URL ?? '').trim()
  const rawUrls = override
    ? override.split(',')
    : single
      ? [single]
      : [...DEFAULT_RELAY_URLS]
  const hostKey = (env.FAN_INTERACTIFY_RELAY_HOST_KEY ?? '').trim()
  const seen = new Set<string>()
  const endpoints: RelayEndpoint[] = []
  for (const raw of rawUrls) {
    const url = normalizeRelayUrl(raw)
    if (!url || seen.has(url)) {
      continue
    }
    seen.add(url)
    endpoints.push({ url, hostKey })
  }
  return endpoints
}

export function resolveRelayEndpoint(env: NodeJS.ProcessEnv = process.env): RelayEndpoint | null {
  return resolveRelayEndpoints(env)[0] ?? null
}
