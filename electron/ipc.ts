import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { AppVersionInfo } from '../types/ipc'
import type { AppService } from './services/appService'
import type { AppDatabase } from './services/database'
import fs from 'node:fs'
import process from 'node:process'
import { app, dialog, ipcMain, nativeImage, shell } from 'electron'
import { isConnectionMode } from '../types/connection'
import { IPC_CHANNELS } from '../types/ipc'
import { isTrustedSender, parseExternalUrl } from './security'
import { MAX_WAVING_ITEM_BYTES, validateWavingItemImage } from './services/imageValidation'
import { settingsPatchSchema } from './services/settings'
import { hideWindowToTray } from './windowVisibility'

export interface IpcContext {
  appService: AppService
  db: AppDatabase
  devServerUrl: string | null
  getMainWindow: () => BrowserWindow | null
  logger: {
    warn: (message: string, extra?: unknown) => void
    error: (message: string, extra?: unknown) => void
  }
}

const IMAGE_DIALOG_FILTERS = [
  {
    name: '應援物圖片',
    extensions: ['png', 'webp'],
  },
]

export function registerIpcHandlers(context: IpcContext): () => void {
  const channels: string[] = []

  function assertTrusted(event: IpcMainInvokeEvent): void {
    if (!isTrustedSender(event, context.devServerUrl, context.getMainWindow()?.webContents ?? null)) {
      context.logger.warn('已拒絕來源不明的 IPC 呼叫', { sender: event.senderFrame?.url })
      throw new Error('unauthorized')
    }
  }

  function handle<T>(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => T): void {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      assertTrusted(event)
      return listener(event, ...args)
    })
    channels.push(channel)
  }

  function mainWindow(): BrowserWindow {
    const win = context.getMainWindow()
    if (!win || win.isDestroyed()) {
      throw new Error('window_unavailable')
    }
    return win
  }

  handle(IPC_CHANNELS.getState, () => context.appService.getState())
  handle(IPC_CHANNELS.getSettings, () => context.appService.getPublicSettings())
  handle(IPC_CHANNELS.saveSettings, (_event, patch) => {
    const parsed = settingsPatchSchema.safeParse(patch)
    if (!parsed.success) {
      throw new Error('invalid_settings')
    }
    return context.appService.saveSettings(parsed.data)
  })
  handle(IPC_CHANNELS.getVersion, (): AppVersionInfo => ({
    app: app.getVersion(),
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node ?? 'unknown',
  }))
  handle(IPC_CHANNELS.getQrCode, () => context.appService.getQrCode())
  handle(IPC_CHANNELS.getJoinUrl, () => context.appService.getJoinUrl())
  handle(IPC_CHANNELS.getShortUrl, () => context.appService.getShortUrlState())
  handle(IPC_CHANNELS.generateShortUrl, (_event, force) => context.appService.generateShortUrl(force === true))
  handle(IPC_CHANNELS.serviceStart, () => context.appService.startService())
  handle(IPC_CHANNELS.serviceStop, () => context.appService.stopService())
  handle(IPC_CHANNELS.tunnelStart, () => context.appService.startTunnel())
  handle(IPC_CHANNELS.tunnelRestart, () => context.appService.restartTunnel())
  handle(IPC_CHANNELS.tunnelSetMode, (_event, mode) => {
    if (!isConnectionMode(mode)) {
      throw new Error('invalid_tunnel_mode')
    }
    return context.appService.setTunnelMode(mode)
  })
  handle(IPC_CHANNELS.devicesClear, () => context.appService.clearDevices())
  handle(IPC_CHANNELS.wavingItemGetAsset, () => context.appService.getWavingItemAsset())
  handle(IPC_CHANNELS.wavingItemImportImage, async () => {
    const win = context.getMainWindow()
    const selection = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, {
          title: '選擇應援物圖片',
          filters: IMAGE_DIALOG_FILTERS,
          properties: ['openFile'],
        })
      : await dialog.showOpenDialog({
          title: '選擇應援物圖片',
          filters: IMAGE_DIALOG_FILTERS,
          properties: ['openFile'],
        })
    const file = selection.filePaths[0]
    if (selection.canceled || !file) {
      return null
    }
    const stat = fs.statSync(file)
    if (stat.size > MAX_WAVING_ITEM_BYTES) {
      throw new Error('圖片超過 3 MB，請先壓縮或改用較小的檔案。')
    }
    const buffer = fs.readFileSync(file)
    const validation = validateWavingItemImage(buffer)
    if (!validation.ok) {
      throw new Error(validation.message)
    }
    if (validation.info.type === 'png') {
      const image = nativeImage.createFromBuffer(buffer)
      if (image.isEmpty()) {
        throw new Error('這個 PNG 圖片無法解碼，請重新選擇。')
      }
      const size = image.getSize()
      if (size.width !== validation.info.width || size.height !== validation.info.height) {
        throw new Error('圖片尺寸資訊不一致，請重新選擇。')
      }
    }
    return context.appService.importWavingItemImage(buffer)
  })
  handle(IPC_CHANNELS.dataResetSettings, (_event, confirm) => {
    if (confirm !== true) {
      throw new Error('confirmation_required')
    }
    return context.appService.resetSettings()
  })
  handle(IPC_CHANNELS.dataClearLegacy, (_event, confirm) => {
    if (confirm !== true) {
      throw new Error('confirmation_required')
    }
    return context.db.clearLegacyDevices() > 0
  })
  handle(IPC_CHANNELS.windowMinimize, () => {
    hideWindowToTray(mainWindow())
  })
  handle(IPC_CHANNELS.windowToggleMaximize, () => {
    const win = mainWindow()
    if (win.isMaximized()) {
      win.unmaximize()
    }
    else {
      win.maximize()
    }
    return win.isMaximized()
  })
  handle(IPC_CHANNELS.windowClose, () => {
    mainWindow().close()
  })
  handle(IPC_CHANNELS.windowIsMaximized, () => mainWindow().isMaximized())
  handle(IPC_CHANNELS.openExternal, async (_event, value) => {
    const url = parseExternalUrl(value)
    if (!url) {
      context.logger.warn('已阻擋不安全的外部網址')
      return false
    }
    await shell.openExternal(url)
    return true
  })

  return () => {
    for (const channel of channels) {
      ipcMain.removeHandler(channel)
    }
  }
}
