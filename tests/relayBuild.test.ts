import { describe, expect, it } from 'vitest'
import { RELAY_BUILD, resolveAssetVersion } from '../server/relay/build'

const KNOWN_BUILD = {
  version: '2.0.0',
  commit: 'abcdef1234567890abcdef1234567890abcdef12',
  builtAt: '2026-12-13T00:00:00.000Z',
  dirty: false,
}

describe('relay build metadata', () => {
  it('marks the metadata unknown outside the bundled build', () => {
    expect(RELAY_BUILD.commit).toBe('unknown')
    expect(RELAY_BUILD.dirty).toBe(true)
  })

  it('derives the audience asset version from the commit', () => {
    expect(resolveAssetVersion('7', KNOWN_BUILD)).toBe('7-abcdef123456')
    expect(resolveAssetVersion(undefined, KNOWN_BUILD)).toBe('abcdef123456')
    expect(resolveAssetVersion('  ', KNOWN_BUILD)).toBe('abcdef123456')
  })

  it('keeps the configured version when no commit is known', () => {
    expect(resolveAssetVersion('7', RELAY_BUILD)).toBe('7')
    expect(resolveAssetVersion(undefined, RELAY_BUILD)).toBe('1')
  })
})
