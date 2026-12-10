import type { IceCandidatePayload } from '../types/protocol'
import type { WebRtcCommand, WebRtcEvent, WebRtcPeerState } from './webrtcProtocol'
import { ipcRenderer } from 'electron'
import { IceCandidateQueue } from './iceCandidateQueue'
import { WEBRTC_COMMAND_CHANNEL, WEBRTC_EVENT_CHANNEL } from './webrtcProtocol'

interface Peer {
  pc: RTCPeerConnection
  channel: RTCDataChannel | null
  pendingIce: IceCandidateQueue<RTCIceCandidateInit>
  remoteReady: boolean
  closed: boolean
  // Serializes async SDP/candidate work so a late answer cannot clobber a
  // newer PeerConnection with the same clientId.
  chain: Promise<void>
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]

// Defense in depth: the host transport also caps P2P peers, but a compromised
// or buggy relay must not be able to exhaust this renderer.
const MAX_PEERS = 500
const MAX_PENDING_ICE = 200

const peers = new Map<string, Peer>()

function send(event: WebRtcEvent): void {
  ipcRenderer.send(WEBRTC_EVENT_CHANNEL, event)
}

function sendState(clientId: string, peer: Peer, state: WebRtcPeerState): void {
  if (peer.closed || peers.get(clientId) !== peer) {
    return
  }
  send({ type: 'state', clientId, state })
}

function toPayload(candidate: RTCIceCandidate): IceCandidatePayload {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
  }
}

function attachChannel(clientId: string, peer: Peer, channel: RTCDataChannel): void {
  peer.channel = channel
  channel.onopen = () => {
    if (peer.closed) {
      return
    }
    sendState(clientId, peer, 'connected')
  }
  channel.onclose = () => {
    if (peer.closed) {
      return
    }
    peer.closed = true
    peers.delete(clientId)
    peer.pendingIce.clear()
    try {
      peer.pc.close()
    }
    catch {
      // Ignore.
    }
    // sendState() refuses closed peers, so report the final state directly.
    send({ type: 'state', clientId, state: 'closed' })
  }
  channel.onerror = () => sendState(clientId, peer, 'failed')
  channel.onmessage = (event) => {
    if (peer.closed || typeof event.data !== 'string') {
      return
    }
    let payload: unknown
    try {
      payload = JSON.parse(event.data)
    }
    catch {
      return
    }
    send({ type: 'data', clientId, event: payload })
  }
}

function createPeer(clientId: string): Peer {
  const pc = new RTCPeerConnection({
    iceServers: ICE_SERVERS,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  })
  const peer: Peer = {
    pc,
    channel: null,
    pendingIce: new IceCandidateQueue<RTCIceCandidateInit>(MAX_PENDING_ICE),
    remoteReady: false,
    closed: false,
    chain: Promise.resolve(),
  }
  pc.onicecandidate = (event) => {
    if (peer.closed || !event.candidate) {
      return
    }
    send({
      type: 'ice',
      clientId,
      candidate: toPayload(event.candidate),
    })
  }
  pc.ondatachannel = (event) => {
    if (peer.closed) {
      return
    }
    attachChannel(clientId, peer, event.channel)
  }
  pc.onconnectionstatechange = () => {
    if (peer.closed) {
      return
    }
    if (pc.connectionState === 'connected') {
      sendState(clientId, peer, 'connected')
    }
    else if (pc.connectionState === 'failed') {
      sendState(clientId, peer, 'failed')
    }
    else if (pc.connectionState === 'disconnected') {
      sendState(clientId, peer, 'disconnected')
    }
    else if (pc.connectionState === 'closed') {
      sendState(clientId, peer, 'closed')
    }
  }
  pc.oniceconnectionstatechange = () => {
    if (!peer.closed && pc.iceConnectionState === 'failed') {
      sendState(clientId, peer, 'failed')
    }
  }
  peers.set(clientId, peer)
  return peer
}

function closePeer(clientId: string): void {
  const peer = peers.get(clientId)
  if (!peer) {
    return
  }
  peer.closed = true
  peer.pendingIce.clear()
  peers.delete(clientId)
  try {
    peer.channel?.close()
  }
  catch {
    // Ignore.
  }
  peer.pc.close()
}

function enqueue(clientId: string, task: (peer: Peer) => Promise<void>): void {
  const peer = peers.get(clientId)
  if (!peer) {
    return
  }
  peer.chain = peer.chain.then(() => {
    if (peer.closed || peers.get(clientId) !== peer) {
      return
    }
    return task(peer)
  }).catch(() => {
    // Errors are reported by the task itself.
  })
}

function applyOffer(clientId: string, sdp: string): void {
  if (!peers.has(clientId) && peers.size >= MAX_PEERS) {
    send({ type: 'error', clientId, message: 'peer_limit' })
    return
  }
  closePeer(clientId)
  createPeer(clientId)
  enqueue(clientId, async (current) => {
    try {
      await current.pc.setRemoteDescription({ type: 'offer', sdp })
      if (current.closed) {
        return
      }
      current.remoteReady = true
      const queued = current.pendingIce.drain()
      for (const candidate of queued) {
        if (current.closed) {
          return
        }
        await current.pc.addIceCandidate(candidate).catch(() => {})
      }
      const answer = await current.pc.createAnswer()
      if (current.closed) {
        return
      }
      await current.pc.setLocalDescription(answer)
      if (current.closed) {
        return
      }
      const local = current.pc.localDescription?.sdp ?? answer.sdp ?? ''
      if (!local) {
        throw new Error('empty_answer')
      }
      send({ type: 'answer', clientId, sdp: local })
    }
    catch (error) {
      closePeer(clientId)
      send({
        type: 'error',
        clientId,
        message: error instanceof Error
          ? error.message
          : String(error),
      })
    }
  })
}

function addIce(clientId: string, candidate: IceCandidatePayload): void {
  if (!candidate.candidate) {
    return
  }
  const peer = peers.get(clientId)
  if (!peer) {
    // A candidate can only be meaningful for a peer that exists; if none does,
    // the matching offer has not arrived yet and the candidate is unusable.
    return
  }
  const init: RTCIceCandidateInit = {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
  }
  if (!peer.remoteReady || peer.pc.remoteDescription === null) {
    peer.pendingIce.push(init)
    return
  }
  enqueue(clientId, async (current) => {
    if (!current.remoteReady) {
      current.pendingIce.push(init)
      return
    }
    await current.pc.addIceCandidate(init).catch(() => {})
  })
}

ipcRenderer.on(WEBRTC_COMMAND_CHANNEL, (_event, command: WebRtcCommand) => {
  if (!command || typeof command !== 'object' || typeof command.clientId !== 'string') {
    return
  }
  if (command.type === 'offer') {
    applyOffer(command.clientId, command.sdp)
  }
  else if (command.type === 'ice') {
    addIce(command.clientId, command.candidate)
  }
  else if (command.type === 'close') {
    closePeer(command.clientId)
  }
})

window.addEventListener('pagehide', () => {
  for (const clientId of [
    ...peers.keys(),
  ]) {
    closePeer(clientId)
  }
})

send({ type: 'ready' })
