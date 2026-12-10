import { describe, expect, it } from 'vitest'
import { buildCloudflaredArgs, parseCloudflaredUrl } from '../electron/services/tunnel'

describe('cloudflared', () => {
  it('builds quick tunnel arguments for the public port', () => {
    expect(buildCloudflaredArgs(3001)).toEqual([
      'tunnel',
      '--url',
      'http://127.0.0.1:3001',
      '--no-autoupdate',
    ])
  })

  it('extracts the last quick tunnel URL from log output', () => {
    const output = [
      'INF Requesting new quick Tunnel on trycloudflare.com...',
      'INF |  https://first-example.trycloudflare.com  |',
      'INF |  https://second-example.trycloudflare.com  |',
    ].join('\n')
    expect(parseCloudflaredUrl(output)).toBe('https://second-example.trycloudflare.com')
  })

  it('is case insensitive and returns null without URLs', () => {
    expect(parseCloudflaredUrl('HTTPS://ABC-DEF.trycloudflare.com')).toBe('https://abc-def.trycloudflare.com')
    expect(parseCloudflaredUrl('no tunnel yet')).toBeNull()
  })
})
