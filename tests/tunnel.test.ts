import { describe, expect, it } from 'vitest'
import {
  buildCloudflaredArgs,
  MockTunnelManager,
  parseCloudflaredUrl,
  TunnelManager,
} from '../electron/services/tunnel'

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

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

describe('tunnel lifecycle', () => {
  it('reports an error instead of staying in the starting state when the binary is missing', async () => {
    const states: Array<{ status: string, error: string | null }> = []
    const tunnel = new TunnelManager({
      binaryPath: 'Z:\\definitely-missing\\cloudflared.exe',
      logger: silentLogger,
      onState: update => states.push({ status: update.status, error: update.error }),
    })

    await tunnel.start('cloudflare', 3001)
    expect(states[0]).toEqual({ status: 'starting', error: null })
    expect(states.at(-1)?.status).toBe('error')
    expect(states.at(-1)?.error).toBeTruthy()
    await tunnel.stop()
  })

  it('mock tunnel publishes a URL for tests', async () => {
    const states: Array<{ status: string, publicUrl: string | null }> = []
    const tunnel = new MockTunnelManager({
      logger: silentLogger,
      onState: update => states.push({ status: update.status, publicUrl: update.publicUrl }),
    })

    await tunnel.start('cloudflare')
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(states.at(-1)?.status).toBe('online')
    expect(states.at(-1)?.publicUrl).toMatch(/^https:\/\/mock-\d+\.trycloudflare\.test$/)
    expect(tunnel.url).toBe(states.at(-1)?.publicUrl)
    await tunnel.stop()
  })
})
