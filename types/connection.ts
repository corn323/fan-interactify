export type ConnectionMode = 'quick' | 'vps-p2p' | 'vps-relay'

export const CONNECTION_MODES: readonly ConnectionMode[] = ['quick', 'vps-p2p', 'vps-relay']

export function isConnectionMode(value: unknown): value is ConnectionMode {
  return value === 'quick' || value === 'vps-p2p' || value === 'vps-relay'
}

export function isVpsMode(mode: ConnectionMode): boolean {
  return mode === 'vps-p2p' || mode === 'vps-relay'
}

export type VpsLinkStatus = 'disabled' | 'connecting' | 'online' | 'reconnecting' | 'offline' | 'error'

export interface TransportState {
  vps: VpsLinkStatus
  p2pCount: number
  relayCount: number
  fallbackCount: number
  error: string | null
}

export const IDLE_TRANSPORT_STATE: TransportState = {
  vps: 'disabled',
  p2pCount: 0,
  relayCount: 0,
  fallbackCount: 0,
  error: null,
}

export const VIEWER_COUNT_NOTICE = 120
export const VIEWER_COUNT_RECOMMEND = 150
export const VIEWER_COUNT_WARNING = 180

export function viewerCountNotice(count: number): 'none' | 'notice' | 'recommend' | 'warning' {
  if (!Number.isFinite(count) || count < VIEWER_COUNT_NOTICE) {
    return 'none'
  }
  if (count >= VIEWER_COUNT_WARNING) {
    return 'warning'
  }
  if (count >= VIEWER_COUNT_RECOMMEND) {
    return 'recommend'
  }
  return 'notice'
}
