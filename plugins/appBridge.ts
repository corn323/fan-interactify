import type { ConnectionMode } from '~/types/connection'
import type { AppRuntimeState, AppVersionInfo, BridgeApi } from '~/types/ipc'
import type { PublicSettings, RendererWavingItemAsset, SettingsPatch, ThemeMode } from '~/types/settings'
import type { ShortUrlState } from '~/types/shortUrl'
import { computed, ref, watch } from 'vue'
import { IDLE_TRANSPORT_STATE } from '~/types/connection'
import { DEFAULT_WAVING_ITEM } from '~/types/settings'
import { IDLE_SHORT_URL } from '~/types/shortUrl'

const THEME_STORAGE_KEY = 'fan-interactify-theme'

const defaultState: AppRuntimeState = {
  service: {
    status: 'stopped',
    publicPort: 3001,
    localPort: 3002,
    startedAt: null,
    error: null,
  },
  tunnel: {
    status: 'disabled',
    publicUrl: null,
    startedAt: null,
    error: null,
  },
  transport: { ...IDLE_TRANSPORT_STATE },
  shortUrl: { ...IDLE_SHORT_URL },
  deviceCount: 0,
  relayAvailable: false,
  updatedAt: Date.now(),
}

const defaultSettings: PublicSettings = {
  theme: 'system',
  wavingItem: { ...DEFAULT_WAVING_ITEM },
  tunnelMode: 'quick',
}

const state = ref<AppRuntimeState>(defaultState)
const settings = ref<PublicSettings>(defaultSettings)
const version = ref<AppVersionInfo | null>(null)
const qrCode = ref<string | null>(null)
const initialized = ref(false)
const busy = ref(false)
const actionError = ref<string | null>(null)
const maximized = ref(false)
const bridgeReady = ref(false)
let started = false
let qrRequest = 0

function getBridge(): BridgeApi | null {
  if (typeof window === 'undefined') {
    return null
  }
  return window.bridge ?? null
}

function resolveDark(theme: ThemeMode): boolean {
  if (theme === 'dark') {
    return true
  }
  if (theme === 'light') {
    return false
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

function applyTheme(theme: ThemeMode): void {
  if (typeof window === 'undefined') {
    return
  }
  document.documentElement.dataset.theme = resolveDark(theme)
    ? 'dark'
    : 'light'
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  }
  catch {
    // Theme persistence is optional.
  }
}

async function refreshQr(): Promise<void> {
  const bridge = getBridge()
  if (!bridge || !state.value.tunnel.publicUrl) {
    qrCode.value = null
    return
  }
  const request = ++qrRequest
  try {
    const data = await bridge.getQrCode()
    if (request === qrRequest) {
      qrCode.value = data
    }
  }
  catch {
    if (request === qrRequest) {
      qrCode.value = null
    }
  }
}

function applyState(next: AppRuntimeState): void {
  const previousUrl = state.value.tunnel.publicUrl
  state.value = next
  if (next.tunnel.publicUrl !== previousUrl) {
    if (next.tunnel.publicUrl) {
      void refreshQr()
    }
    else {
      qrRequest += 1
      qrCode.value = null
    }
  }
  if (next.service.status === 'stopped') {
    qrRequest += 1
    qrCode.value = null
  }
}

function applySettings(next: PublicSettings): void {
  settings.value = next
  applyTheme(next.theme)
}

async function loadAll(): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    actionError.value = '請從 Fan-Interactify 桌面應用程式啟動。'
    initialized.value = true
    return
  }
  try {
    const [nextState, nextSettings, nextVersion, maximizedNow] = await Promise.all([
      bridge.getState(),
      bridge.getSettings(),
      bridge.getVersion(),
      bridge.window.isMaximized(),
    ])
    applyState(nextState)
    applySettings(nextSettings)
    version.value = nextVersion
    maximized.value = maximizedNow
    bridgeReady.value = true
    if (nextState.tunnel.publicUrl) {
      void refreshQr()
    }
  }
  catch (error) {
    actionError.value = errorMessage(error, '無法載入應用程式狀態')
  }
  finally {
    initialized.value = true
  }
}

async function saveSettings(patch: SettingsPatch): Promise<PublicSettings | null> {
  const bridge = getBridge()
  if (!bridge) {
    return null
  }
  try {
    const next = await bridge.saveSettings(patch)
    applySettings(next)
    actionError.value = null
    return next
  }
  catch (error) {
    actionError.value = errorMessage(error, '儲存設定失敗')
    return null
  }
}

async function runAction(action: () => Promise<unknown>): Promise<void> {
  busy.value = true
  actionError.value = null
  try {
    await action()
  }
  catch (error) {
    actionError.value = errorMessage(error, '操作失敗，請稍後再試')
  }
  finally {
    busy.value = false
  }
}

async function getJoinUrl(): Promise<string | null> {
  const bridge = getBridge()
  if (!bridge) {
    return null
  }
  try {
    return await bridge.getJoinUrl()
  }
  catch {
    return null
  }
}

async function getShortUrl(): Promise<ShortUrlState> {
  const bridge = getBridge()
  if (!bridge) {
    return { ...IDLE_SHORT_URL }
  }
  try {
    const next = await bridge.getShortUrl()
    state.value = { ...state.value, shortUrl: next }
    return next
  }
  catch {
    return state.value.shortUrl
  }
}

async function generateShortUrl(force = false): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    const next = await bridge.generateShortUrl(force)
    state.value = { ...state.value, shortUrl: next }
  })
}

async function startService(): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    const next = await bridge.service.start()
    applyState(next)
    if (next.tunnel.publicUrl) {
      await refreshQr()
    }
  })
}

async function stopService(): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    applyState(await bridge.service.stop())
  })
}

async function startTunnel(): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    applyState(await bridge.tunnel.start())
  })
}

async function restartTunnel(): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    applyState(await bridge.tunnel.restart())
  })
}

async function setTunnelMode(mode: ConnectionMode): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    applyState(await bridge.tunnel.setMode(mode))
    applySettings(await bridge.getSettings())
  })
}

async function clearDevices(): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    applyState(await bridge.devices.clear())
  })
}

async function resetSettings(): Promise<void> {
  const bridge = getBridge()
  if (!bridge) {
    return
  }
  await runAction(async () => {
    const next = await bridge.data.resetSettings(true)
    applySettings(next)
  })
}

async function clearLegacy(): Promise<boolean> {
  const bridge = getBridge()
  if (!bridge) {
    return false
  }
  let result = false
  await runAction(async () => {
    result = await bridge.data.clearLegacy(true)
  })
  return result
}

async function getWavingItemAsset(): Promise<RendererWavingItemAsset | null> {
  const bridge = getBridge()
  if (!bridge) {
    return null
  }
  try {
    return await bridge.wavingItem.getAsset()
  }
  catch {
    return null
  }
}

async function importWavingItemImage(): Promise<PublicSettings | null> {
  const bridge = getBridge()
  if (!bridge) {
    return null
  }
  const next = await bridge.wavingItem.importImage()
  if (next) {
    applySettings(next)
  }
  return next
}

async function toggleTheme(): Promise<void> {
  const dark = resolveDark(settings.value.theme)
  await saveSettings({
    theme: dark ? 'light' : 'dark',
  })
}

async function openExternal(url: string): Promise<void> {
  const bridge = getBridge()
  if (bridge) {
    await bridge.openExternal(url)
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message && error.message !== 'unauthorized') {
    return error.message
  }
  return fallback
}

export function useAppBridge() {
  const themeIsDark = computed(() => resolveDark(settings.value.theme))
  const serviceRunning = computed(() => state.value.service.status === 'running')
  const servicePending = computed(() => state.value.service.status === 'starting' || state.value.service.status === 'stopping')
  const tunnelOnline = computed(() => state.value.tunnel.status === 'online' && Boolean(state.value.tunnel.publicUrl))
  const tunnelPending = computed(() => state.value.tunnel.status === 'starting' || state.value.tunnel.status === 'reconnecting')
  const publicUrl = computed(() => state.value.tunnel.publicUrl)
  const shortUrl = computed(() => state.value.shortUrl)
  const tunnelMode = computed(() => settings.value.tunnelMode)
  const relayAvailable = computed(() => state.value.relayAvailable)
  const transport = computed(() => state.value.transport)

  return {
    state,
    settings,
    version,
    qrCode,
    initialized,
    busy,
    actionError,
    maximized,
    bridgeReady,
    themeIsDark,
    serviceRunning,
    servicePending,
    tunnelOnline,
    tunnelPending,
    publicUrl,
    shortUrl,
    tunnelMode,
    relayAvailable,
    transport,
    refreshQr,
    getJoinUrl,
    getShortUrl,
    generateShortUrl,
    startService,
    stopService,
    startTunnel,
    restartTunnel,
    setTunnelMode,
    clearDevices,
    resetSettings,
    clearLegacy,
    getWavingItemAsset,
    importWavingItemImage,
    saveSettings,
    toggleTheme,
    openExternal,
    loadAll,
  }
}

export default defineNuxtPlugin(() => {
  if (started || typeof window === 'undefined') {
    return
  }
  started = true

  const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY)
  if (storedTheme === 'light' || storedTheme === 'dark' || storedTheme === 'system') {
    applyTheme(storedTheme)
  }

  const media = window.matchMedia('(prefers-color-scheme: dark)')
  media.addEventListener('change', () => {
    if (settings.value.theme === 'system') {
      applyTheme('system')
    }
  })

  const bridge = getBridge()
  if (bridge) {
    bridge.onState((next) => {
      applyState(next)
    })
    bridge.onMaximizedChange((value) => {
      maximized.value = value
    })
    bridge.onThemeChange((theme) => {
      settings.value = { ...settings.value, theme }
      applyTheme(theme)
    })
  }

  void loadAll()

  watch(() => settings.value.theme, theme => applyTheme(theme))
})
