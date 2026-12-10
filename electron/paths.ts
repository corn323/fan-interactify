import path from 'node:path'
import process from 'node:process'
import { app } from 'electron'

const cloudflaredName = process.platform === 'win32'
  ? 'cloudflared.exe'
  : 'cloudflared'

export function appRoot(): string {
  return app.getAppPath()
}

export function rendererDir(): string {
  return path.join(app.getAppPath(), '.output', 'public')
}

export function preloadFile(): string {
  return path.join(__dirname, 'preload.js')
}

export function webrtcPreloadFile(): string {
  return path.join(__dirname, 'webrtcPreload.js')
}

export function webrtcAgentFile(): string {
  return path.join(__dirname, 'webrtcAgent.html')
}

export function audienceDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'public')
    : path.join(app.getAppPath(), 'audience')
}

export function interactionPageDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'interactionPage')
    : path.join(app.getAppPath(), 'liveStickInteractionPage')
}

export function simulatorDir(): string {
  return path.join(app.getAppPath(), 'server', 'dev', 'simulator')
}

export function cloudflaredBinary(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'bin', cloudflaredName)
    : path.join(app.getAppPath(), 'electron', 'bin', cloudflaredName)
}

export function userDatabaseFile(): string {
  return path.join(app.getPath('userData'), 'fan-interactify.db')
}

export function wavingItemsDir(): string {
  return path.join(app.getPath('userData'), 'waving-items')
}

export function legacyDatabaseCandidates(): string[] {
  const candidates = new Set<string>()
  if (app.isPackaged) {
    candidates.add(path.join(path.dirname(app.getPath('exe')), 'userData.db'))
    candidates.add(path.join(process.resourcesPath, 'server', 'prisma', 'userData.db'))
  }
  candidates.add(path.join(app.getAppPath(), 'server', 'prisma', 'userData.db'))
  candidates.add(path.join(app.getAppPath(), 'userData.db'))
  candidates.add(path.join(app.getPath('userData'), 'userData.db'))
  return [...candidates]
}

export function legacyBackupDir(): string {
  return path.join(app.getPath('userData'), 'legacy-backups')
}
