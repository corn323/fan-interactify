<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'
import { isTunnelMode, viewerCountNotice } from '~/types/managedTunnel'

useHead({ title: 'Fan-Interactify・設定' })

const {
  state,
  qrCode,
  busy,
  actionError,
  serviceRunning,
  servicePending,
  tunnelOnline,
  tunnelPending,
  publicUrl,
  shortUrl,
  tunnelMode,
  getJoinUrl,
  startService,
  stopService,
  startTunnel,
  restartTunnel,
  setTunnelMode,
  generateShortUrl,
} = useAppBridge()

const route = useRoute()

const hasTunnelError = computed(() => state.value.tunnel.status === 'error')
const serviceError = computed(() => state.value.service.error)
const tunnelError = computed(() => state.value.tunnel.error)
const displayError = computed(() => actionError.value ?? serviceError.value ?? tunnelError.value)

const overall = computed<{ label: string, tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'busy' }>(() => {
  if (serviceError.value || hasTunnelError.value) {
    return { label: '需要注意', tone: 'danger' }
  }
  if (serviceRunning.value && tunnelOnline.value) {
    return { label: '直播準備就緒', tone: 'ok' }
  }
  if (serviceRunning.value) {
    return { label: '建立公開連線中', tone: 'busy' }
  }
  if (state.value.service.status === 'starting') {
    return { label: '服務啟動中', tone: 'busy' }
  }
  return { label: '服務未啟動', tone: 'neutral' }
})

const serviceLabel = computed(() => {
  switch (state.value.service.status) {
    case 'starting': return '啟動中'
    case 'running': return '運行中'
    case 'stopping': return '停止中'
    case 'error': return '發生錯誤'
    default: return '未啟動'
  }
})

const serviceDetail = computed(() => {
  if (!serviceRunning.value) {
    return '服務預設為停止。準備好直播互動時，再按下啟動服務。'
  }
  if (tunnelOnline.value) {
    return '觀眾可以掃描 QR Code 加入，OBS 也能開始擷取互動畫面。'
  }
  if (tunnelPending.value) {
    return '正在向 Cloudflare 取得公開網址，請稍候。'
  }
  if (hasTunnelError.value) {
    return '公開連線建立失敗，你可以重新嘗試或先檢查網路。'
  }
  return '本機服務已啟動，尚未建立公開連線。'
})

const tunnelLabel = computed(() => {
  switch (state.value.tunnel.status) {
    case 'starting': return '建立中'
    case 'online': return '已連線'
    case 'reconnecting': return '重新連線中'
    case 'error': return '發生錯誤'
    default: return '尚未建立'
  }
})

const shortUrlLabel = computed(() => {
  if (shortUrl.value.status === 'ready') {
    return '已建立'
  }
  if (shortUrl.value.status === 'generating') {
    return '產生中'
  }
  if (shortUrl.value.status === 'error') {
    return '建立失敗'
  }
  return '尚未建立'
})

const viewerNotice = computed(() => {
  if (tunnelMode.value === 'managed') {
    return 'none'
  }
  return viewerCountNotice(state.value.deviceCount)
})

const viewerNoticeText = computed(() => {
  const count = state.value.deviceCount
  if (viewerNotice.value === 'warning') {
    return `目前 ${count} 位觀眾在線，Quick Tunnel 可能已接近容量上限，強烈建議切換到高人數模式。`
  }
  if (viewerNotice.value === 'recommend') {
    return `目前 ${count} 位觀眾在線，建議切換到高人數模式以維持連線穩定。`
  }
  return `目前 ${count} 位觀眾在線，人數較多時可考慮切換到高人數模式。`
})

async function onTunnelModeChange(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value
  if (!isTunnelMode(value)) {
    return
  }
  await setTunnelMode(value)
}

const tipsOpen = ref(false)
const tipsButton = ref<HTMLButtonElement | null>(null)
const tipsPanel = ref<HTMLElement | null>(null)

function toggleTips(): void {
  tipsOpen.value = !tipsOpen.value
}

function closeTips(): void {
  tipsOpen.value = false
}

function onTipsKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !tipsOpen.value) {
    return
  }
  closeTips()
  tipsButton.value?.focus()
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!tipsOpen.value) {
    return
  }
  const target = event.target as Node
  if (tipsPanel.value?.contains(target) || tipsButton.value?.contains(target)) {
    return
  }
  closeTips()
}

async function onPrimaryAction(): Promise<void> {
  if (!serviceRunning.value) {
    await startService()
    return
  }
  if (!tunnelOnline.value) {
    await startTunnel()
  }
}

function scrollToHash(): void {
  if (!route.hash) {
    return
  }
  try {
    document.querySelector(route.hash)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }
  catch {
    // Ignore malformed hashes from old links.
  }
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('keydown', onTipsKeydown)
  void nextTick(scrollToHash)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('keydown', onTipsKeydown)
})

watch(() => route.hash, () => {
  void nextTick(scrollToHash)
})
</script>

<template>
  <div class="page settings-page">
    <header class="settings-head">
      <div class="settings-head-copy">
        <h1 class="page-title">
          設定
        </h1>
        <p class="page-subtitle">
          啟動直播互動服務、分享觀眾連線，並把互動畫面加進 OBS。
        </p>
      </div>
      <StatusPill :tone="overall.tone" :label="overall.label" />
    </header>

    <div v-if="displayError" class="alert" role="alert">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7" />
        <path d="M12 7.5v5.2M12 16.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      </svg>
      <span>{{ displayError }}</span>
    </div>

    <section class="connection-section" aria-label="直播連線">
      <div class="connection-bar" aria-live="polite">
        <div class="connection-info">
          <p class="connection-value">
            {{ serviceRunning ? (tunnelOnline ? '互動服務已就緒' : '互動服務運行中') : '互動服務未啟動' }}
          </p>
          <p class="connection-meta">
            {{ serviceDetail }}
          </p>
        </div>

        <div class="connection-actions">
          <template v-if="!serviceRunning">
            <button
              class="btn primary"
              type="button"
              :disabled="busy || servicePending"
              @click="startService"
            >
              {{ state.service.status === 'starting' ? '啟動中…' : '啟動服務' }}
            </button>
          </template>
          <template v-else>
            <button
              v-if="!tunnelOnline && !tunnelPending"
              class="btn primary"
              type="button"
              :disabled="busy"
              @click="onPrimaryAction"
            >
              建立公開連線
            </button>
            <button
              v-if="tunnelOnline || tunnelPending || hasTunnelError"
              class="btn"
              type="button"
              :disabled="busy"
              @click="restartTunnel"
            >
              重新建立連線
            </button>
            <button class="btn ghost" type="button" :disabled="busy" @click="stopService">
              停止服務
            </button>
          </template>
        </div>
      </div>

      <ul class="status-line" aria-label="服務狀態">
        <li>
          <span class="status-label">本機服務</span>
          <span class="status-value">{{ serviceLabel }}</span>
        </li>
        <li>
          <span class="status-label">Cloudflare 公開連線</span>
          <span class="status-value">{{ tunnelLabel }}</span>
        </li>
        <li>
          <span class="status-label">短網址</span>
          <span class="status-value">{{ shortUrlLabel }}</span>
        </li>
        <li class="status-devices">
          {{ state.deviceCount }} 位觀眾在線
        </li>
      </ul>

      <p
        v-if="viewerNotice !== 'none'"
        class="viewer-notice"
        :data-level="viewerNotice"
        role="status"
      >
        {{ viewerNoticeText }}
      </p>
    </section>

    <div class="grid settings-grid">
      <section class="panel share-panel">
        <div class="panel-head">
          <h2 class="panel-title">
            觀眾連線
          </h2>
          <label class="tunnel-mode">
            <span class="tunnel-mode-label">連線模式</span>
            <select
              class="tunnel-mode-select"
              :value="tunnelMode"
              :disabled="busy || servicePending"
              @change="onTunnelModeChange"
            >
              <option value="quick">一般（Quick Tunnel）</option>
              <option value="managed">高人數（Named Tunnel）</option>
            </select>
          </label>
        </div>

        <QrPanel
          :online="tunnelOnline"
          :pending="tunnelPending"
          :stopped="!serviceRunning"
          :error="hasTunnelError ? tunnelError : null"
          :url="publicUrl"
          :image="qrCode"
          :short-url="shortUrl"
          :short-busy="busy"
          :resolve-url="getJoinUrl"
          @restart="restartTunnel"
          @settings="startTunnel"
          @generate-short="generateShortUrl(shortUrl.status === 'ready')"
        />
      </section>

      <ObsGuide />
    </div>

    <div class="tips-dock">
      <button
        ref="tipsButton"
        class="tips-button"
        type="button"
        aria-label="分享小提醒"
        :aria-expanded="tipsOpen"
        aria-controls="share-tips"
        @click="toggleTips"
      >
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6" />
          <path d="M9.7 9.6a2.4 2.4 0 0 1 4.7.6c0 1.5-2.4 1.9-2.4 3.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
          <path d="M12 16.6v.1" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />
        </svg>
      </button>

      <div
        v-if="tipsOpen"
        id="share-tips"
        ref="tipsPanel"
        class="tips-popover"
        role="dialog"
        aria-label="分享小提醒"
      >
        <div class="tips-head">
          <p class="tips-title">
            分享小提醒
          </p>
          <button class="tips-close" type="button" aria-label="關閉分享小提醒" @click="closeTips">
            <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="m3 3 6 6M9 3 3 9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <ul>
          <li>公開網址是臨時的，重新建立連線後會改變，請重新分享。</li>
          <li>短網址只在目前服務期間有效，停止服務後會失效。</li>
          <li>短網址服務暫時無法使用時，原始連結仍可正常加入互動。</li>
        </ul>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-block: 22px;
}

@supports (justify-content: safe center) {
  .settings-page {
    justify-content: safe center;
  }
}

.settings-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.settings-head-copy {
  min-width: 0;
}

.connection-section {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.connection-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 13px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface);
}

.connection-info {
  min-width: 0;
}

.connection-value {
  font-size: var(--fs-base);
  font-weight: 700;
}

.connection-meta {
  overflow: hidden;
  margin-top: 1px;
  color: var(--muted);
  font-size: var(--fs-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.connection-actions {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: 8px;
}

.status-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 16px;
  padding: 0 3px;
  color: var(--muted);
  font-size: var(--fs-xs);
  list-style: none;
}

.status-line li {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
}

.status-label {
  color: var(--muted);
}

.status-value {
  color: var(--text-soft);
  font-weight: 650;
}

.status-devices {
  margin-left: auto;
}

.viewer-notice {
  padding: 7px 11px;
  border: 1px solid var(--warn);
  border-radius: var(--radius);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: var(--fs-xs);
  line-height: 1.55;
}

.viewer-notice[data-level="warning"] {
  border-color: var(--danger);
  background: var(--danger-soft);
  color: var(--danger);
}

.tunnel-mode {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--muted);
  font-size: var(--fs-xs);
}

.tunnel-mode-label {
  white-space: nowrap;
}

.tunnel-mode-select {
  padding: 4px 8px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--input-bg);
  color: var(--text-soft);
  font: inherit;
}

.tunnel-mode-select:disabled {
  background: var(--disabled-bg);
  color: var(--disabled-ink);
}

.settings-grid {
  grid-template-columns: minmax(0, 1.12fr) minmax(0, 0.88fr);
  align-items: stretch;
}

.share-panel {
  display: flex;
  flex-direction: column;
}

.share-panel .panel-head {
  margin-bottom: 14px;
}

.share-panel .panel-title {
  font-size: var(--fs-base);
}

.tips-dock {
  position: fixed;
  right: 18px;
  bottom: 14px;
  z-index: 40;
}

.tips-button {
  display: grid;
  width: 30px;
  height: 30px;
  place-items: center;
  border: 1px solid var(--line-strong);
  border-radius: 50%;
  background: var(--surface);
  color: var(--muted);
}

.tips-button:hover,
.tips-button[aria-expanded="true"] {
  border-color: var(--accent-line);
  color: var(--accent-strong);
}

.tips-button svg {
  width: 17px;
  height: 17px;
}

.tips-popover {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  width: min(320px, calc(100vw - 36px));
  padding: 12px 14px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--dialog);
  box-shadow: var(--shadow-md);
  color: var(--text-soft);
  font-size: var(--fs-xs);
  line-height: 1.65;
}

.tips-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 6px;
}

.tips-title {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 700;
}

.tips-close {
  display: grid;
  width: 22px;
  height: 22px;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
}

.tips-close:hover {
  background: var(--surface-2);
  color: var(--text);
}

.tips-close svg {
  width: 11px;
  height: 11px;
}

.tips-popover ul {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-left: 15px;
}

@media (max-width: 900px) {
  .connection-bar {
    align-items: flex-start;
    flex-direction: column;
    gap: 12px;
  }

  .settings-grid {
    grid-template-columns: 1fr;
  }
}
</style>
