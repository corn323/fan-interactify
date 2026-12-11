import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../types/ipc'
import { isValidTurnstileToken, TURNSTILE_REQUEST_ID_PATTERN } from '../types/managedTunnel'

function submit(requestId: unknown, token: unknown): void {
  if (typeof requestId !== 'string' || !TURNSTILE_REQUEST_ID_PATTERN.test(requestId)) {
    return
  }
  if (!isValidTurnstileToken(token)) {
    return
  }
  ipcRenderer.send(IPC_CHANNELS.turnstileToken, { requestId, token })
}

contextBridge.exposeInMainWorld('turnstileBridge', { submit })
