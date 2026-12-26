import type {
  AppRuntimeState,
  AppSettings,
  AppVersionInfo,
  ConnectionMode,
  InteractionActivityInput,
  InteractionSnapshot,
  RendererWavingItemAsset,
  SettingsPatch,
  ShortUrlState,
  ThemeMode,
} from './types'
import {
  DEFAULT_INTERACTION_SNAPSHOT,
  DEFAULT_WAVING_ITEM,
  IDLE_SHORT_URL,
  IDLE_TRANSPORT_STATE,
} from './types'
import * as bridge from './bridge'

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
  interactionJoinUrl: null,
  updatedAt: Date.now(),
}

const defaultSettings: AppSettings = {
  theme: 'system',
  wavingItem: { ...DEFAULT_WAVING_ITEM },
  tunnelMode: 'quick',
}

class AppStore {
  state = $state<AppRuntimeState>(defaultState)
  settings = $state<AppSettings>(defaultSettings)
  version = $state<AppVersionInfo | null>(null)
  qrCode = $state<string | null>(null)
  interactionQrCode = $state<string | null>(null)
  interaction = $state<InteractionSnapshot>(DEFAULT_INTERACTION_SNAPSHOT)
  interactionBusy = $state(false)
  interactionError = $state<string | null>(null)
  initialized = $state(false)
  busy = $state(false)
  actionError = $state<string | null>(null)
  maximized = $state(false)
  bridgeReady = $state(false)
  #started = false
  #qrRequest = 0
  #interactionQrRequest = 0

  get serviceRunning(): boolean {
    return this.state.service.status === 'running'
  }
  get servicePending(): boolean {
    return this.state.service.status === 'starting' || this.state.service.status === 'stopping'
  }
  get tunnelOnline(): boolean {
    return this.state.tunnel.status === 'online' && Boolean(this.state.tunnel.publicUrl)
  }
  get tunnelPending(): boolean {
    return this.state.tunnel.status === 'starting' || this.state.tunnel.status === 'reconnecting'
  }
  get publicUrl(): string | null {
    return this.state.tunnel.publicUrl
  }
  get shortUrl(): ShortUrlState {
    return this.state.shortUrl
  }
  get tunnelMode(): ConnectionMode {
    return this.settings.tunnelMode
  }
  get relayAvailable(): boolean {
    return this.state.relayAvailable
  }
  get interactionJoinUrl(): string | null {
    return this.state.interactionJoinUrl
  }
  get themeIsDark(): boolean {
    return resolveDark(this.settings.theme)
  }

  async init(): Promise<void> {
    if (this.#started || typeof window === 'undefined') {
      return
    }
    this.#started = true
    const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (storedTheme === 'light' || storedTheme === 'dark' || storedTheme === 'system') {
      applyTheme(storedTheme)
    }
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', () => {
      if (this.settings.theme === 'system') {
        applyTheme('system')
      }
    })
    // Register event listeners BEFORE the initial snapshot: events emitted
    // before registration are covered by loadAll's getState below, events
    // after it arrive via these listeners. Without this ordering a state
    // event (e.g. tunnel coming online right after service start) could be
    // missed entirely, leaving the UI stuck on a stale status.
    try {
      await Promise.all([
        bridge.onState(next => this.applyState(next)),
        bridge.onThemeChange(theme => {
          this.settings = { ...this.settings, theme }
          applyTheme(theme)
        }),
        bridge.onInteractionSnapshot(snapshot => {
          if (isAcceptableRevision(this.interaction.revision, snapshot.revision)) {
            this.interaction = snapshot
          }
        }),
      ])
      bridge.onMaximizedChange(value => {
        this.maximized = value
      })
    }
    catch {
      // Browser preview without Tauri: loadAll below surfaces the
      // bridge-not-ready banner as before.
    }
    void this.loadAll()
  }

  async loadAll(): Promise<void> {
    try {
      const [nextState, nextSettings, nextVersion, maximizedNow] = await Promise.all([
        bridge.getState(),
        bridge.getSettings(),
        bridge.getVersion(),
        bridge.windowIsMaximized(),
      ])
      this.applyState(nextState)
      this.applySettings(nextSettings)
      this.version = nextVersion
      this.maximized = maximizedNow
      this.bridgeReady = true
      if (nextState.tunnel.publicUrl) {
        void this.refreshQr()
      }
    }
    catch (error) {
      this.actionError = errorMessage(error, '無法載入應用程式狀態')
    }
    finally {
      this.initialized = true
    }
    try {
      const initialInteraction = await bridge.interactionGetState()
      this.interaction = initialInteraction.snapshot
      this.state = { ...this.state, interactionJoinUrl: initialInteraction.joinUrl }
      if (initialInteraction.joinUrl) {
        void this.refreshInteractionQr()
      }
    }
    catch {
      // Browser preview or bridge not ready.
    }
  }

  async refreshInteraction(): Promise<void> {
    try {
      const next = await bridge.interactionGetState()
      if (isAcceptableRevision(this.interaction.revision, next.snapshot.revision)) {
        this.interaction = next.snapshot
      }
      const urlChanged = this.state.interactionJoinUrl !== next.joinUrl
      this.state = { ...this.state, interactionJoinUrl: next.joinUrl }
      if (urlChanged) {
        if (next.joinUrl) {
          void this.refreshInteractionQr()
        }
        else {
          this.#interactionQrRequest += 1
          this.interactionQrCode = null
        }
      }
    }
    catch {
      // Keep the last snapshot; reconnect/state events will refresh it.
    }
  }

  async #runInteraction(action: () => Promise<unknown>): Promise<boolean> {
    this.interactionBusy = true
    this.interactionError = null
    try {
      await action()
      await this.refreshInteraction()
      return true
    }
    catch (error) {
      this.interactionError = interactionErrorMessage(error, '互動操作失敗，請稍後再試')
      return false
    }
    finally {
      this.interactionBusy = false
    }
  }

  async createInteractionActivity(input: InteractionActivityInput): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionCreateActivity(input)
    })
  }

  async startInteractionActivity(activityId: string | null): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionStartActivity(activityId)
    })
  }

  async updateInteractionActivity(title: string | null, prompt: string | null): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionUpdateActivity(title, prompt)
    })
  }

  async endInteractionActivity(): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionEndActivity()
    })
  }

  async replaceDraftInteractionActivity(input: InteractionActivityInput): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionReplaceDraftActivity(input)
    })
  }

  async advanceInteractionActivity(): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionAdvanceActivity()
    })
  }

  async endAllInteractionActivities(): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionEndAllActivities()
    })
  }

  async removeQueuedInteractionActivity(activityId: string): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionRemoveQueuedActivity(activityId)
    })
  }

  async setInteractionGoal(
    title: string | null,
    description: string | null,
    target: number,
  ): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionSetGoal(title, description, target)
    })
  }

  async lockInteractionActivity(): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionLockActivity()
    })
  }

  async revealInteractionActivity(correctOptionId: string | null): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionRevealActivity(correctOptionId)
    })
  }

  async nextInteractionQuestion(): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionNextQuestion()
    })
  }

  async correctInteractionPrediction(correctOptionId: string): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionCorrectPrediction(correctOptionId)
    })
  }

  async moderateWordCloud(submissionId: string, moderation: string): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionModerateWordCloud(submissionId, moderation)
    })
  }

  async moderateQa(questionId: string, moderation: string): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionModerateQa(questionId, moderation)
    })
  }

  async setQaPinned(questionId: string, pinned: boolean): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionSetQaPinned(questionId, pinned)
    })
  }

  async setQaAnswered(questionId: string, answered: boolean): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionSetQaAnswered(questionId, answered)
    })
  }

  async setParticipantBlocked(participantId: string, blocked: boolean): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionSetParticipantBlocked(participantId, blocked)
    })
  }

  async setRaffleExcluded(participantId: string, excluded: boolean): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionSetRaffleExcluded(participantId, excluded)
    })
  }

  async drawRaffle(): Promise<boolean> {
    return this.#runInteraction(async () => {
      await bridge.interactionDrawRaffle()
    })
  }

  applyState(next: AppRuntimeState): void {
    // Command responses carry a snapshot taken before the response was
    // sent; a state event emitted after that snapshot may already have
    // been applied. Ignore strictly-older snapshots so a slow command
    // response cannot regress fresher event state (e.g. tunnel online
    // reverting to starting).
    if (next.updatedAt && this.state.updatedAt && next.updatedAt < this.state.updatedAt) {
      return
    }
    const previousUrl = this.state.tunnel.publicUrl
    const previousInteractionUrl = this.state.interactionJoinUrl
    this.state = next
    if (next.interactionJoinUrl !== previousInteractionUrl) {
      if (next.interactionJoinUrl) {
        void this.refreshInteractionQr()
      }
      else {
        this.#interactionQrRequest += 1
        this.interactionQrCode = null
      }
    }
    if (next.tunnel.publicUrl !== previousUrl) {
      if (next.tunnel.publicUrl) {
        void this.refreshQr()
      }
      else {
        this.#qrRequest += 1
        this.qrCode = null
      }
    }
    if (next.service.status === 'stopped') {
      this.#qrRequest += 1
      this.qrCode = null
    }
  }

  applySettings(next: AppSettings): void {
    this.settings = next
    applyTheme(next.theme)
  }

  async refreshQr(): Promise<void> {
    if (!this.state.tunnel.publicUrl) {
      this.qrCode = null
      return
    }
    const request = ++this.#qrRequest
    try {
      const data = await bridge.getQrCode()
      if (request === this.#qrRequest) {
        this.qrCode = data
      }
    }
    catch {
      if (request === this.#qrRequest) {
        this.qrCode = null
      }
    }
  }

  async refreshInteractionQr(): Promise<void> {
    if (!this.state.interactionJoinUrl) {
      this.interactionQrCode = null
      return
    }
    const request = ++this.#interactionQrRequest
    try {
      const data = await bridge.getInteractionQrCode()
      if (request === this.#interactionQrRequest) {
        this.interactionQrCode = data
      }
    }
    catch {
      if (request === this.#interactionQrRequest) {
        this.interactionQrCode = null
      }
    }
  }

  async saveSettings(patch: SettingsPatch): Promise<AppSettings | null> {
    try {
      const next = await bridge.saveSettings(patch)
      this.applySettings(next)
      this.actionError = null
      return next
    }
    catch (error) {
      this.actionError = errorMessage(error, '儲存設定失敗')
      return null
    }
  }

  async #runAction(action: () => Promise<unknown>): Promise<void> {
    this.busy = true
    this.actionError = null
    try {
      await action()
    }
    catch (error) {
      this.actionError = errorMessage(error, '操作失敗，請稍後再試')
    }
    finally {
      this.busy = false
    }
  }

  async getJoinUrl(): Promise<string | null> {
    try {
      return await bridge.getJoinUrl()
    }
    catch {
      return null
    }
  }

  async getShortUrl(): Promise<ShortUrlState> {
    try {
      const next = await bridge.getShortUrl()
      this.state = { ...this.state, shortUrl: next }
      return next
    }
    catch {
      return this.state.shortUrl
    }
  }

  async generateShortUrl(force = false): Promise<void> {
    await this.#runAction(async () => {
      const next = await bridge.generateShortUrl(force)
      this.state = { ...this.state, shortUrl: next }
    })
  }

  // Re-read the authoritative snapshot after a lifecycle action. The
  // action response carries a snapshot taken before the response was
  // sent; a state event emitted in between (e.g. tunnel coming online)
  // would otherwise be overwritten by that stale snapshot when the
  // response is applied afterwards.
  async refreshState(): Promise<AppRuntimeState | null> {
    try {
      const fresh = await bridge.getState()
      this.applyState(fresh)
      return fresh
    }
    catch {
      return null
    }
  }

  async startService(): Promise<void> {
    await this.#runAction(async () => {
      const next = await bridge.serviceStart()
      this.applyState(next)
      const fresh = await this.refreshState()
      if ((fresh ?? next).tunnel.publicUrl) {
        await this.refreshQr()
      }
    })
  }

  async stopService(): Promise<void> {
    await this.#runAction(async () => {
      this.applyState(await bridge.serviceStop())
    })
  }

  async startTunnel(): Promise<void> {
    await this.#runAction(async () => {
      this.applyState(await bridge.tunnelStart())
      await this.refreshState()
    })
  }

  async restartTunnel(): Promise<void> {
    await this.#runAction(async () => {
      this.applyState(await bridge.tunnelRestart())
      await this.refreshState()
    })
  }

  async setTunnelMode(mode: ConnectionMode): Promise<void> {
    await this.#runAction(async () => {
      this.applyState(await bridge.tunnelSetMode(mode))
      await this.refreshState()
      this.applySettings(await bridge.getSettings())
    })
  }

  async clearDevices(): Promise<void> {
    await this.#runAction(async () => {
      this.applyState(await bridge.devicesClear())
    })
  }

  async resetSettings(): Promise<void> {
    await this.#runAction(async () => {
      const next = await bridge.dataResetSettings(true)
      this.applySettings(next)
    })
  }

  // Returns the deleted row count on success (0 = nothing to clear) and
  // null on failure, with the error surfaced via actionError for display.
  async clearLegacy(): Promise<number | null> {
    this.busy = true
    this.actionError = null
    try {
      return await bridge.dataClearLegacy(true)
    }
    catch (error) {
      this.actionError = errorMessage(error, '清除舊裝置資料失敗')
      return null
    }
    finally {
      this.busy = false
    }
  }

  async getWavingItemAsset(): Promise<RendererWavingItemAsset | null> {
    try {
      return await bridge.wavingItemGetAsset()
    }
    catch {
      return null
    }
  }

  async importWavingItemImage(): Promise<AppSettings | null> {
    const next = await bridge.wavingItemImportImage()
    if (next) {
      this.applySettings(next)
    }
    return next
  }

  async toggleTheme(): Promise<void> {
    const dark = resolveDark(this.settings.theme)
    await this.saveSettings({ theme: dark ? 'light' : 'dark' })
  }

  async openExternal(url: string): Promise<void> {
    try {
      await bridge.openExternal(url)
    }
    catch {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }
}

// Snapshot revisions are monotonic within a live session; revision 0 is
// the session-reset marker and is always accepted. Delayed/duplicate
// frames with an older revision must never regress fresher state.
function isAcceptableRevision(current: number, next: number): boolean {
  return next === 0 || next >= current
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
  document.documentElement.dataset.theme = resolveDark(theme) ? 'dark' : 'light'
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  }
  catch {
    // Theme persistence is optional.
  }
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message && error.message !== 'unauthorized') {
    return error.message
  }
  return fallback
}

function interactionErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) {
    return error
  }
  if (error instanceof Error && error.message) {
    return error.message
  }
  return fallback
}

export const store = new AppStore()
