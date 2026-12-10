import path from 'node:path'
import { app, BrowserWindow, nativeTheme, shell } from 'electron'
import { parseExternalUrl } from './security'

export interface MainWindowOptions {
  preload: string
  rendererDir: string
  devServerUrl: string | null
  icon?: string
}

export function createMainWindow(options: MainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 960,
    minHeight: 640,
    show: false,
    frame: false,
    resizable: true,
    maximizable: true,
    minimizable: true,
    closable: true,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1a17' : '#f2f0ea',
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
    void win.loadURL(options.devServerUrl)
  }
  else {
    void win.loadURL('app://fan-interactify/')
  }

  return win
}
