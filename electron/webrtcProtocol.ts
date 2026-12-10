import type { IceCandidatePayload } from '../types/protocol'

export const WEBRTC_COMMAND_CHANNEL = 'fan-interactify:webrtc:command'
export const WEBRTC_EVENT_CHANNEL = 'fan-interactify:webrtc:event'

export type WebRtcCommand
  = | { type: 'offer', clientId: string, sdp: string }
    | { type: 'ice', clientId: string, candidate: IceCandidatePayload }
    | { type: 'close', clientId: string }

export type WebRtcPeerState = 'connected' | 'disconnected' | 'failed' | 'closed'

export type WebRtcEvent
  = | { type: 'ready' }
    | { type: 'answer', clientId: string, sdp: string }
    | { type: 'ice', clientId: string, candidate: IceCandidatePayload }
    | { type: 'state', clientId: string, state: WebRtcPeerState }
    | { type: 'data', clientId: string, event: unknown }
    | { type: 'error', clientId: string, message: string }

export interface WebRtcHost {
  start: () => Promise<void>
  stop: () => Promise<void>
  applyOffer: (clientId: string, sdp: string) => void
  addIce: (clientId: string, candidate: IceCandidatePayload) => void
  closePeer: (clientId: string) => void
}
