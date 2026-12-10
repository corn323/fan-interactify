import type { AppService } from './services/appService'
import type { AppDatabase } from './services/database'
import type { SecretCodec } from './services/settings'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, nativeTheme, net, protocol, safeStorage, session } from 'electron'
import { IPC_CHANNELS } from '../types/ipc'
import { registerIpcHandlers } from './ipc'
import { initLogger, logger } from './logger'
import {
  audienceDir,
  cloudflaredBinary,
  interactionPageDir,
  legacyBackupDir,
  legacyDatabaseCandidates,
  preloadFile,
  rendererDir,
  simulatorDir,
  userDatabaseFile,
} from './paths'
import { createAppService } from './services/appService'
import { openDatabase } from './services/database'
import { SettingsStore } from './services/settings'
import { createMainWindow } from './window'

const PUBLIC_PORT = 3001
const LOCAL_PORT = 3002

const userDataOverride = process.env.FAN_INTERACTIFY_USER_DATA_DIR
if (userDataOverride) {
  app.setPath('userData', path.resolve(userDataOverride))
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

let mainWindow: BrowserWindow | null = null
let appService: AppService | null = null
let database: AppDatabase | null = null
let disposeIpc: (() => void) | null = null
let shuttingDown = false
let shutdownComplete = false
let devServerUrl: string | null = null

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }
}

function iconPath(): string | undefined {
  const candidates = [
    path.join(rendererDir(), 'favicon.ico'),
    path.join(app.getAppPath(), 'public', 'favicon.ico'),
    path.join(process.resourcesPath, 'icon.ico'),
  ]
  return candidates.find(candidate => fs.existsSync(candidate))
}

function registerAppProtocol(): void {
  const root = path.normalize(rendererDir())
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url)
      if (url.host !== 'fan-interactify') {
        return new Response('Not found', { status: 404 })
      }
      let pathname = decodeURIComponent(url.pathname)
      if (pathname === '' || pathname.endsWith('/')) {
        pathname = `${pathname}index.html`
      }
      const target = path.normalize(path.join(root, pathname))
      const relative = path.relative(root, target)
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return new Response('Forbidden', { status: 403 })
      }
      const file = fs.existsSync(target) && fs.statSync(target).isFile()
        ? target
        : path.join(root, 'index.html')
      return await net.fetch(pathToFileURL(file).toString())
    }
    catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

function applyRendererCsp(): void {
  if (!app.isPackaged) {
    return
  }
  const policy = [
    'default-src \'self\'',
    'script-src \'self\' \'unsafe-inline\'',
    'style-src \'self\' \'unsafe-inline\'',
    'img-src \'self\' data:',
    'font-src \'self\' data:',
    'connect-src \'self\'',
    'object-src \'none\'',
    'base-uri \'none\'',
    'form-action \'none\'',
    'frame-ancestors \'none\'',
  ].join('; ')
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [policy],
      },
    })
  })
}

function createSecretCodec(): SecretCodec {
  return {
    isAvailable: async () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: async plain => (await safeStorage.encryptStringAsync(plain)).toString('base64'),
    decrypt: async (cipher) => {
      const decrypted = await safeStorage.decryptStringAsync(Buffer.from(cipher, 'base64'))
      return decrypted.result
    },
  }
}

function openMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow
  }
  const win = createMainWindow({
    preload: preloadFile(),
    rendererDir: rendererDir(),
    devServerUrl,
    icon: iconPath(),
  })
  mainWindow = win
  win.on('maximize', () => broadcast(IPC_CHANNELS.maximizedEvent, true))
  win.on('unmaximize', () => broadcast(IPC_CHANNELS.maximizedEvent, false))
  win.on('closed', () => {
    mainWindow = null
  })
  win.webContents.once('did-finish-load', () => {
    if (appService) {
      win.webContents.send(IPC_CHANNELS.stateEvent, appService.getState())
    }
  })
  return win
}

async function bootstrap(): Promise<void> {
  initLogger(app.getPath('userData'))
  registerAppProtocol()
  applyRendererCsp()
  logger.info('應用程式啟動', {
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
  })

  database = openDatabase({
    file: userDatabaseFile(),
    legacyFiles: legacyDatabaseCandidates(),
    backupDir: legacyBackupDir(),
  })
  for (const imported of database.legacyImports()) {
    logger.info('已匯入舊版裝置資料', imported)
  }
  for (const failure of database.legacyImportErrors()) {
    logger.warn('舊版裝置資料匯入失敗', failure)
  }

  const settings = new SettingsStore(database, createSecretCodec())
  await settings.initialize()
  nativeTheme.themeSource = settings.get().theme

  devServerUrl = process.env.ELECTRON_RENDERER_URL ?? process.env.VITE_DEV_SERVER_URL ?? null

  appService = createAppService({
    db: database,
    settings,
    publicPort: PUBLIC_PORT,
    localPort: LOCAL_PORT,
    audienceDir: audienceDir(),
    interactionDir: interactionPageDir(),
    simulatorDir: simulatorDir(),
    devMode: !app.isPackaged,
    mockTunnel: process.env.NODE_ENV === 'test' && process.env.FAN_INTERACTIFY_MOCK_TUNNEL === '1',
    cloudflaredPath: cloudflaredBinary(),
    logger,
  })

  appService.on('state', state => broadcast(IPC_CHANNELS.stateEvent, state))
  appService.on('live', snapshot => broadcast(IPC_CHANNELS.liveEvent, snapshot))
  appService.on('theme', (theme) => {
    nativeTheme.themeSource = theme
    broadcast(IPC_CHANNELS.themeEvent, theme)
  })

  const win = openMainWindow()
  disposeIpc = registerIpcHandlers({
    appService,
    db: database,
    devServerUrl,
    getMainWindow: () => mainWindow,
    logger,
  })

  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(permission === 'clipboard-sanitized-write')
  })
  session.defaultSession.setPermissionCheckHandler((_contents, permission) => {
    return permission === 'clipboard-sanitized-write'
  })

  win.once('ready-to-show', () => {
    void appService?.initialize().catch((error: unknown) => {
      logger.error('服務初始化失敗', {
        message: error instanceof Error
          ? error.message
          : String(error),
      })
    })
  })
}

async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  logger.info('正在關閉應用程式並釋放資源')
  try {
    disposeIpc?.()
    disposeIpc = null
    await appService?.shutdown()
  }
  catch (error) {
    logger.error('關閉服務時發生錯誤', {
      message: error instanceof Error
        ? error.message
        : String(error),
    })
  }
  try {
    database?.close()
  }
  catch {
    // Database may already be closed.
  }
  database = null
  appService = null
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
}
else {
  if (process.platform === 'win32') {
    app.setAppUserModelId('fan-interactify')
  }

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore()
      }
      mainWindow.focus()
    }
    else {
      openMainWindow()
    }
  })

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-attach-webview', (event) => {
      event.preventDefault()
    })
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      openMainWindow()
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    if (shutdownComplete) {
      return
    }
    event.preventDefault()
    void shutdown().finally(() => {
      shutdownComplete = true
      app.exit(0)
    })
  })

  process.on('SIGTERM', () => {
    void shutdown().finally(() => app.exit(0))
  })
  process.on('SIGINT', () => {
    void shutdown().finally(() => app.exit(0))
  })

  app.whenReady()
    .then(bootstrap)
    .catch((error: unknown) => {
      const message = error instanceof Error
        ? error.stack ?? error.message
        : String(error)
      logger.error('應用程式啟動失敗', { message })
      dialog.showErrorBox('Fan-Interactify 啟動失敗', `發生未預期的錯誤：\n${message.slice(0, 800)}`)
      app.exit(1)
    })
}
