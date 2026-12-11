import type { MenuItemConstructorOptions, NativeImage } from 'electron'
import type { TurnstileTokenProvider } from '../types/managedTunnel'
import type { AppService } from './services/appService'
import type { AppDatabase } from './services/database'
import type { TrayController } from './tray'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, net, protocol, session, Tray } from 'electron'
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
  turnstilePreloadFile,
  userDatabaseFile,
  wavingItemsDir,
} from './paths'
import { createAppService } from './services/appService'
import { openDatabase } from './services/database'
import { resolveManagedTunnelWorkerUrl } from './services/managedTunnel'
import { SettingsStore } from './services/settings'
import { createTurnstileTokenProvider, resolveTurnstileSiteKey } from './services/turnstile'
import { createTrayController } from './tray'
import { createTurnstileWindowHost } from './turnstileWindow'
import { createMainWindow, WINDOW_MIN_HEIGHT, WINDOW_MIN_WIDTH } from './window'
import { hideWindowToTray, showWindowFromTray } from './windowVisibility'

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
let trayController: TrayController | null = null
let disposeIpc: (() => void) | null = null
let shuttingDown = false
let shutdownComplete = false
let quitting = false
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

function trayIcon(): NativeImage | null {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icon.png'),
      ]
    : [
        path.join(app.getAppPath(), 'assets', 'icon.png'),
      ]
  const file = candidates.find(candidate => fs.existsSync(candidate))
  if (!file) {
    return null
  }
  const image = nativeImage.createFromPath(file)
  if (image.isEmpty()) {
    return null
  }
  return image.resize({ width: 16, height: 16 })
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

function ensureMinimumWindowSize(win: BrowserWindow): void {
  win.setMinimumSize(WINDOW_MIN_WIDTH, WINDOW_MIN_HEIGHT)
  const [currentWidth, currentHeight] = win.getSize()
  if (currentWidth === undefined || currentHeight === undefined) {
    return
  }
  const targetWidth = Math.max(WINDOW_MIN_WIDTH, currentWidth)
  const targetHeight = Math.max(WINDOW_MIN_HEIGHT, currentHeight)
  if (targetWidth !== currentWidth || targetHeight !== currentHeight) {
    win.setSize(targetWidth, targetHeight)
  }
}

function openMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    ensureMinimumWindowSize(mainWindow)
    return mainWindow
  }
  const win = createMainWindow({
    preload: preloadFile(),
    rendererDir: rendererDir(),
    devServerUrl,
    icon: iconPath(),
  })
  ensureMinimumWindowSize(win)
  mainWindow = win
  win.on('maximize', () => broadcast(IPC_CHANNELS.maximizedEvent, true))
  win.on('unmaximize', () => broadcast(IPC_CHANNELS.maximizedEvent, false))
  win.on('close', (event) => {
    if (quitting || !trayController) {
      return
    }
    event.preventDefault()
    hideWindowToTray(win)
  })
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

function showMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    ensureMinimumWindowSize(mainWindow)
    showWindowFromTray(mainWindow)
    return
  }
  openMainWindow()
}

function quitApplication(): void {
  quitting = true
  app.quit()
}

function createSystemTray(): void {
  const icon = trayIcon()
  if (!icon) {
    logger.warn('找不到系統匣圖示，關閉視窗時將直接結束程式')
    return
  }
  trayController = createTrayController({
    icon,
    createTray: (trayIcon) => {
      const tray = new Tray(trayIcon)
      return {
        setToolTip: (toolTip) => {
          tray.setToolTip(toolTip)
        },
        setContextMenu: (menu) => {
          tray.setContextMenu(menu)
        },
        on: (event, listener) => {
          if (event === 'click') {
            tray.on('click', listener)
          }
          else {
            tray.on('double-click', listener)
          }
        },
        destroy: () => {
          tray.destroy()
        },
      }
    },
    buildMenu: template => Menu.buildFromTemplate(template as MenuItemConstructorOptions[]),
    onShow: showMainWindow,
    onQuit: quitApplication,
    logger,
  })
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

  const settings = new SettingsStore(database, {
    customAssetExists: id => fs.existsSync(path.join(wavingItemsDir(), id)),
  })
  await settings.initialize()
  nativeTheme.themeSource = settings.get().theme

  devServerUrl = process.env.ELECTRON_RENDERER_URL ?? process.env.VITE_DEV_SERVER_URL ?? null

  const mockTunnel = process.env.NODE_ENV === 'test' && process.env.FAN_INTERACTIFY_MOCK_TUNNEL === '1'
  const turnstileSiteKey = resolveTurnstileSiteKey(
    process.env,
    !app.isPackaged || process.env.NODE_ENV === 'test',
  )
  let turnstileTokenProvider: TurnstileTokenProvider | null = null
  if (!mockTunnel && turnstileSiteKey) {
    const turnstileHost = createTurnstileWindowHost({
      preload: turnstilePreloadFile(),
      getParentWindow: () => mainWindow,
      logger,
    })
    turnstileTokenProvider = createTurnstileTokenProvider({
      siteKey: turnstileSiteKey,
      localUrl: `http://127.0.0.1:${LOCAL_PORT}`,
      host: turnstileHost,
    })
  }

  appService = createAppService({
    db: database,
    settings,
    publicPort: PUBLIC_PORT,
    localPort: LOCAL_PORT,
    audienceDir: audienceDir(),
    interactionDir: interactionPageDir(),
    wavingItemsDir: wavingItemsDir(),
    simulatorDir: simulatorDir(),
    devMode: !app.isPackaged,
    mockTunnel,
    cloudflaredPath: cloudflaredBinary(),
    managedTunnelWorkerUrl: resolveManagedTunnelWorkerUrl(),
    turnstileTokenProvider,
    logger,
  })

  appService.on('state', state => broadcast(IPC_CHANNELS.stateEvent, state))
  appService.on('live', snapshot => broadcast(IPC_CHANNELS.liveEvent, snapshot))
  appService.on('theme', (theme) => {
    nativeTheme.themeSource = theme
    broadcast(IPC_CHANNELS.themeEvent, theme)
  })

  createSystemTray()
  openMainWindow()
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
  trayController?.destroy()
  trayController = null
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
    showMainWindow()
  })

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-attach-webview', (event) => {
      event.preventDefault()
    })
  })

  app.on('activate', () => {
    showMainWindow()
  })

  app.on('window-all-closed', () => {
    if (quitting) {
      app.quit()
    }
  })

  app.on('before-quit', (event) => {
    quitting = true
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
