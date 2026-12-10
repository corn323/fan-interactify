import type { IpcRendererEvent } from 'electron'
import type { BridgeApi, IpcChannel } from '../types/ipc'
import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../types/ipc'

function invoke<T>(channel: IpcChannel, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>
}

function subscribe<T>(channel: IpcChannel, listener: (payload: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, payload: T): void => listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => {
    ipcRenderer.removeListener(channel, wrapped)
  }
}

const bridge: BridgeApi = {
  getState: () => invoke(IPC_CHANNELS.getState),
  getSettings: () => invoke(IPC_CHANNELS.getSettings),
  saveSettings: patch => invoke(IPC_CHANNELS.saveSettings, patch),
  getVersion: () => invoke(IPC_CHANNELS.getVersion),
  getQrCode: () => invoke(IPC_CHANNELS.getQrCode),
  getJoinUrl: () => invoke(IPC_CHANNELS.getJoinUrl),
  getShortUrl: () => invoke(IPC_CHANNELS.getShortUrl),
  generateShortUrl: (force?: boolean) => invoke(IPC_CHANNELS.generateShortUrl, force),
  service: {
    start: () => invoke(IPC_CHANNELS.serviceStart),
    stop: () => invoke(IPC_CHANNELS.serviceStop),
  },
  tunnel: {
    start: () => invoke(IPC_CHANNELS.tunnelStart),
    restart: () => invoke(IPC_CHANNELS.tunnelRestart),
    setMode: mode => invoke(IPC_CHANNELS.tunnelSetMode, mode),
  },
  devices: {
    clear: () => invoke(IPC_CHANNELS.devicesClear),
  },
  wavingItem: {
    getAsset: () => invoke(IPC_CHANNELS.wavingItemGetAsset),
    importImage: () => invoke(IPC_CHANNELS.wavingItemImportImage),
  },
  data: {
    resetSettings: confirm => invoke(IPC_CHANNELS.dataResetSettings, confirm),
    clearLegacy: confirm => invoke(IPC_CHANNELS.dataClearLegacy, confirm),
  },
  window: {
    minimize: () => invoke(IPC_CHANNELS.windowMinimize),
    toggleMaximize: () => invoke(IPC_CHANNELS.windowToggleMaximize),
    close: () => invoke(IPC_CHANNELS.windowClose),
    isMaximized: () => invoke(IPC_CHANNELS.windowIsMaximized),
  },
  openExternal: url => invoke(IPC_CHANNELS.openExternal, url),
  onState: listener => subscribe(IPC_CHANNELS.stateEvent, listener),
  onMaximizedChange: listener => subscribe(IPC_CHANNELS.maximizedEvent, listener),
  onLiveSnapshot: listener => subscribe(IPC_CHANNELS.liveEvent, listener),
  onThemeChange: listener => subscribe(IPC_CHANNELS.themeEvent, listener),
}

contextBridge.exposeInMainWorld('bridge', bridge)
