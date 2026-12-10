import path from 'node:path'
import { app, BrowserWindow, nativeTheme, shell } from 'electron'
import { parseExternalUrl } from './security'

export interface MainWindowOptions {
  preload: string
  rendererDir: string
  devServerUrl: string | null
  icon?: string
}

export const INITIAL_ROUTE = '/'
export const WINDOW_DEFAULT_WIDTH = 1120
export const WINDOW_DEFAULT_HEIGHT = 650
export const WINDOW_MIN_WIDTH = 1120
export const WINDOW_MIN_HEIGHT = 650

export function resolveInitialUrl(devServerUrl: string | null): string {
  return devServerUrl
    ? new URL(INITIAL_ROUTE, devServerUrl).toString()
    : `app://fan-interactify${INITIAL_ROUTE}`
}

export function createMainWindow(options: MainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: WINDOW_DEFAULT_WIDTH,
    height: WINDOW_DEFAULT_HEIGHT,
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    show: false,
    frame: false,
    resizable: true,
    maximizable: true,
    minimizable: true,
    closable: true,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#292326' : '#f8f2f1',
    icon: options.icon,
    title: 'Fan-Interactify',
    webPreferences: {
      preload: options.preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      devTools: !app.isPackaged,
      navigateOnDragDrop: false,
      webviewTag: false,
    },
  })

  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => {
    win.show()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    const safeUrl = parseExternalUrl(url)
    if (safeUrl) {
      void shell.openExternal(safeUrl)
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    const current = win.webContents.getURL()
    if (url === current) {
      return
    }
    if (options.devServerUrl && url.startsWith(options.devServerUrl)) {
      return
    }
    if (!options.devServerUrl && url.startsWith('app://fan-interactify')) {
      return
    }
    if (url.startsWith('file://')) {
      const target = path.normalize(decodeURIComponent(url.replace('file://', '')))
      const allowedRoot = path.normalize(options.rendererDir)
      if (target.startsWith(allowedRoot)) {
        return
      }
    }
    event.preventDefault()
    const safeUrl = parseExternalUrl(url)
    if (safeUrl) {
      void shell.openExternal(safeUrl)
    }
  })

  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })

  if (options.devServerUrl) {
    const initialUrl = resolveInitialUrl(options.devServerUrl)
    console.info(`[window] Loading initial route: ${initialUrl}`)
    void win.loadURL(initialUrl)
  }
  else {
    const initialUrl = resolveInitialUrl(null)
    console.info(`[window] Loading initial route: ${initialUrl}`)
    void win.loadURL(initialUrl)
  }

  return win
}
