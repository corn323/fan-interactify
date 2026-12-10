import type { DisplayPayload } from './display'

export const PROTOCOL_VERSION = 1

// Per-session viewer limits. P2P is bounded by the number of PeerConnections
// the host must sustain; relay mode is bounded by the relay node and the host
// event pipeline instead.
export const P2P_VIEWER_LIMIT = 500
export const RELAY_VIEWER_LIMIT = 1_000

export const CLOSE_SESSION_CLOSED = 4000
export const CLOSE_REPLACED = 4001
export const CLOSE_INVALID = 4004

export type VpsSessionMode = 'vps-p2p' | 'vps-relay'

export const AUDIENCE_MESSAGE_WINDOW_MS = 5_000
export const AUDIENCE_MESSAGE_LIMIT = 60
export const AUDIENCE_EVENT_MAX_BYTES = 2_048
export const SIGNAL_MESSAGE_MAX_BYTES = 16_384

export interface MotionEvent {
  type: 'motion'
  gamma: number
  seq: number
  ts: number
}

export interface HeartbeatEvent {
  type: 'heartbeat'
  seq: number
  ts: number
}

export interface ByeEvent {
  type: 'bye'
  seq: number
  ts: number
}

export type AudienceEvent = MotionEvent | HeartbeatEvent | ByeEvent

export interface IceCandidatePayload {
  candidate: string
  sdpMid: string | null
  sdpMLineIndex: number | null
}

export type SignalData
  = | { kind: 'offer', sdp: string }
    | { kind: 'answer', sdp: string }
    | { kind: 'ice', candidate: IceCandidatePayload }
    | { kind: 'fallback', reason: string }

export type ClientToServerMessage
  = | { type: 'signal', data: SignalData }
    | { type: 'relay', event: AudienceEvent }

export type ServerToClientMessage
  = | { type: 'welcome', clientId: string, protocolVersion: number, mode: VpsSessionMode, display: DisplayPayload, heartbeatMs: number, hostOnline: boolean }
    | { type: 'signal', data: SignalData }
    | { type: 'relay', event: { type: 'display', display: DisplayPayload } }
    | { type: 'display', display: DisplayPayload }
    | { type: 'host-status', online: boolean }
    | { type: 'error', code: string, message: string }

export type HostToServerMessage
  = | { type: 'signal', clientId: string, data: SignalData }
    | { type: 'relay', clientId: string, event: { type: 'display', display: DisplayPayload } }
    | { type: 'relay-broadcast', event: { type: 'display', display: DisplayPayload } }

export type ServerToHostMessage
  = | { type: 'welcome', sessionId: string, protocolVersion: number, mode: VpsSessionMode, display: DisplayPayload, clientCount: number }
    | { type: 'client-joined', clientId: string }
    | { type: 'client-left', clientId: string }
    | { type: 'signal', clientId: string, data: SignalData }
    | { type: 'relay', clientId: string, event: AudienceEvent }
    | { type: 'display', display: DisplayPayload }
    | { type: 'error', code: string, message: string }

export function isSignalData(value: unknown): value is SignalData {
  if (!value || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.kind === 'offer' || record.kind === 'answer') {
    return typeof record.sdp === 'string' && record.sdp.length > 0
  }
  if (record.kind === 'fallback') {
    return typeof record.reason === 'string'
  }
  if (record.kind !== 'ice' || !record.candidate || typeof record.candidate !== 'object') {
    return false
  }
  const candidate = record.candidate as Record<string, unknown>
  return typeof candidate.candidate === 'string'
    && (candidate.sdpMid === null || typeof candidate.sdpMid === 'string')
    && (candidate.sdpMLineIndex === null || typeof candidate.sdpMLineIndex === 'number')
}

export function isAudienceEvent(value: unknown): value is AudienceEvent {
  if (!value || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, unknown>
  const hasSeq = typeof record.seq === 'number' && Number.isFinite(record.seq)
  if (!hasSeq) {
    return false
  }
  if (record.type === 'heartbeat' || record.type === 'bye') {
    return true
  }
  if (record.type !== 'motion') {
    return false
  }
  return typeof record.gamma === 'number'
    && Number.isFinite(record.gamma)
    && record.gamma >= -180
    && record.gamma <= 180
}

export function eventSeq(value: unknown): number {
  if (!value || typeof value !== 'object') {
    return 0
  }
  const seq = (value as Record<string, unknown>).seq
  return typeof seq === 'number' && Number.isFinite(seq) && seq >= 0
    ? Math.floor(seq)
    : 0
}
