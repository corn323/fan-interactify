export interface RelayBuildInfo {
  version: string
  commit: string
  builtAt: string
  dirty: boolean
}

declare const __RELAY_BUILD__: RelayBuildInfo

const UNKNOWN_BUILD: RelayBuildInfo = {
  version: 'dev',
  commit: 'unknown',
  builtAt: 'unknown',
  dirty: true,
}

export const RELAY_BUILD: RelayBuildInfo = typeof __RELAY_BUILD__ === 'undefined'
  ? UNKNOWN_BUILD
  : __RELAY_BUILD__

export function resolveAssetVersion(configured: string | undefined, build: RelayBuildInfo): string {
  const base = configured?.trim() ?? ''
  const shortCommit = build.commit === 'unknown'
    ? ''
    : build.commit.slice(0, 12)
  if (!shortCommit) {
    return base || '1'
  }
  return base
    ? `${base}-${shortCommit}`
    : shortCommit
}
