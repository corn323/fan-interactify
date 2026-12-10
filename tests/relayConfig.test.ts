import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RELAY_URL,
  DEFAULT_RELAY_URLS,
  resolveRelayEndpoint,
  resolveRelayEndpoints,
} from '../electron/services/relayConfig'

describe('resolveRelayEndpoints', () => {
  it('uses both public relays by default, without a host key', () => {
    expect(resolveRelayEndpoints({})).toEqual([
      { url: DEFAULT_RELAY_URLS[0], hostKey: '' },
      { url: DEFAULT_RELAY_URLS[1], hostKey: '' },
    ])
    expect(DEFAULT_RELAY_URL).toBe(DEFAULT_RELAY_URLS[0])
  })

  it('keeps an optional host key for private relays', () => {
    expect(resolveRelayEndpoints({
      FAN_INTERACTIFY_RELAY_URL: 'https://relay.example.com/',
      FAN_INTERACTIFY_RELAY_HOST_KEY: ' secret ',
    })).toEqual([
      { url: 'https://relay.example.com', hostKey: 'secret' },
    ])
  })

  it('accepts a comma separated node list and removes duplicates', () => {
    expect(resolveRelayEndpoints({
      FAN_INTERACTIFY_RELAY_URLS: 'https://one.example.com, https://two.example.com/ ,https://one.example.com',
    }).map(endpoint => endpoint.url)).toEqual([
      'https://one.example.com',
      'https://two.example.com',
    ])
  })

  it('lets the plural list override the single URL', () => {
    expect(resolveRelayEndpoints({
      FAN_INTERACTIFY_RELAY_URL: 'https://single.example.com',
      FAN_INTERACTIFY_RELAY_URLS: 'https://one.example.com,https://two.example.com',
    }).map(endpoint => endpoint.url)).toEqual([
      'https://one.example.com',
      'https://two.example.com',
    ])
  })

  it('accepts cleartext HTTP only for loopback development relays', () => {
    expect(resolveRelayEndpoints({ FAN_INTERACTIFY_RELAY_URL: 'http://127.0.0.1:8787' })[0]?.url)
      .toBe('http://127.0.0.1:8787')
    expect(resolveRelayEndpoints({ FAN_INTERACTIFY_RELAY_URL: 'http://relay.example.com' })).toEqual([])
  })

  it('drops unsupported protocols, malformed URLs and empty entries', () => {
    expect(resolveRelayEndpoints({
      FAN_INTERACTIFY_RELAY_URLS: 'ws://relay.example.com,not a url,,https://ok.example.com',
    }).map(endpoint => endpoint.url)).toEqual(['https://ok.example.com'])
  })

  it('keeps resolveRelayEndpoint as the first-node helper', () => {
    expect(resolveRelayEndpoint({})).toEqual({ url: DEFAULT_RELAY_URLS[0], hostKey: '' })
    expect(resolveRelayEndpoint({ FAN_INTERACTIFY_RELAY_URL: 'ws://relay.example.com' })).toBeNull()
  })
})
