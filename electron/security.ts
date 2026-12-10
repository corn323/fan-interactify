import type { IpcMainInvokeEvent, WebContents } from 'electron'

export function isTrustedFrameUrl(url: string, devServerUrl: string | null): boolean {
  if (url.startsWith('app://fan-interactify/')) {
    return true
  }
  if (url.startsWith('file://')) {
    return true
  }
  if (devServerUrl && url.startsWith(devServerUrl)) {
    return true
  }
  return false
}

export function isTrustedSender(
  event: IpcMainInvokeEvent,
  devServerUrl: string | null,
  expected: WebContents | null,
): boolean {
  if (!expected || event.sender !== expected) {
    return false
  }
  const frame = event.senderFrame
  if (!frame || frame.parent !== null) {
    return false
  }
  return isTrustedFrameUrl(frame.url, devServerUrl)
}

const blockedHosts = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
])

export function parseExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return null
  }
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') {
      return null
    }
    if (blockedHosts.has(url.hostname) || url.hostname.endsWith('.local')) {
      return null
    }
    return url.toString()
  }
  catch {
    return null
  }
}
