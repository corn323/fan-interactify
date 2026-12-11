import type { BrowserWindow } from 'electron'
import type { TurnstileWindowHandle, TurnstileWindowHost, TurnstileWindowOpenOptions } from './services/turnstile'
import { app, BrowserWindow as ElectronBrowserWindow, ipcMain } from 'electron'
import { IPC_CHANNELS } from '../types/ipc'
import { isValidTurnstileToken, TURNSTILE_REQUEST_ID_PATTERN } from '../types/managedTunnel'

export interface TurnstileWindowHostOptions {
  preload: string
  getParentWindow: () => BrowserWindow | null
  logger: {
    warn: (message: string, extra?: unknown) => void
  }
}

interface PendingWindow {
  requestId: string
  onToken: (requestId: string, token: string) => void
  onClosed: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function createTurnstileWindowHost(options: TurnstileWindowHostOptions): TurnstileWindowHost {
  const pending = new Map<number, PendingWindow>()

  ipcMain.on(IPC_CHANNELS.turnstileToken, (event, payload: unknown) => {
    const entry = pending.get(event.sender.id)
    if (!entry || !isRecord(payload)) {
      return
    }
    const { requestId, token } = payload
    if (typeof requestId !== 'string' || !TURNSTILE_REQUEST_ID_PATTERN.test(requestId)) {
      return
    }
    if (!isValidTurnstileToken(token)) {
      return
    }
    if (requestId !== entry.requestId) {
      return
    }
    pending.delete(event.sender.id)
    entry.onToken(requestId, token)
  })

  return {
    open: (openOptions: TurnstileWindowOpenOptions): TurnstileWindowHandle => {
      const parent = options.getParentWindow()
      const win = new ElectronBrowserWindow({
        width: 420,
        height: 360,
        parent: parent && !parent.isDestroyed()
          ? parent
          : undefined,
        show: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        autoHideMenuBar: true,
        title: 'Fan-Interactify・人機驗證',
        webPreferences: {
          preload: options.preload,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          spellcheck: false,
          devTools: !app.isPackaged,
          webviewTag: false,
        },
      })
      win.setMenuBarVisibility(false)
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith(openOptions.url)) {
          event.preventDefault()
        }
      })
      win.webContents.on('did-fail-load', (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return
        }
        options.logger.warn('人機驗證頁面載入失敗')
        if (!win.isDestroyed()) {
          win.close()
        }
      })

      pending.set(win.webContents.id, {
        requestId: openOptions.requestId,
        onToken: openOptions.onToken,
        onClosed: openOptions.onClosed,
      })
      const contentsId = win.webContents.id

      win.on('closed', () => {
        if (pending.delete(contentsId)) {
          openOptions.onClosed()
        }
      })
      win.once('ready-to-show', () => {
        if (!win.isDestroyed()) {
          win.show()
        }
      })
      void win.loadURL(openOptions.url)

      return {
        close: () => {
          if (!win.isDestroyed()) {
            win.close()
          }
        },
      }
    },
  }
}
