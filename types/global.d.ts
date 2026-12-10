import type { BridgeApi } from './ipc'

declare global {
  interface Window {
    bridge: BridgeApi
  }
}

export {}
