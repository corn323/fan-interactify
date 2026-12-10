<script setup lang="ts">
import { computed } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'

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
  getJoinUrl,
  startService,
  stopService,
  startTunnel,
  restartTunnel,
  generateShortUrl,
} = useAppBridge()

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

async function onPrimaryAction(): Promise<void> {
  if (!serviceRunning.value) {
    await startService()
    return
  }
  if (!tunnelOnline.value) {
    await startTunnel()
  }
}
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <p class="eyebrow">
          連線設定
        </p>
        <h1 class="page-title">
          讓觀眾加入你的互動
        </h1>
        <p class="page-subtitle">
          服務不會在開啟程式時自動啟動。準備好之後，按下啟動服務，再將 QR Code 或網址分享給觀眾。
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

    <section class="connection-hero" aria-live="polite">
      <div class="connection-info">
        <span class="connection-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none">
            <path d="M5 12.8a7 7 0 0 1 14 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            <circle cx="12" cy="13" r="2.2" stroke="currentColor" stroke-width="1.8" />
            <path d="M12 15.2V19" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </span>
        <div>
          <p class="connection-value">
            {{ serviceRunning ? (tunnelOnline ? '互動服務已就緒' : '互動服務運行中') : '互動服務未啟動' }}
          </p>
          <p class="connection-meta">
            {{ serviceDetail }}
          </p>
        </div>
      </div>
      <div class="connection-actions">
        <button
          v-if="!serviceRunning"
          class="btn primary lg"
          type="button"
          :disabled="busy || servicePending"
          @click="startService"
        >
          {{ state.service.status === 'starting' ? '啟動中…' : '啟動服務' }}
        </button>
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
    </section>

    <div class="stat-grid" style="margin-bottom: 20px;">
      <div class="stat">
        <p class="stat-label">
          本機服務
        </p>
        <p class="stat-value small">
          {{ serviceLabel }}
        </p>
        <p class="stat-meta">
          觀眾透過公開網址加入互動
        </p>
      </div>
      <div class="stat">
        <p class="stat-label">
          Cloudflare 公開連線
        </p>
        <p class="stat-value small">
          {{ tunnelLabel }}
        </p>
        <p class="stat-meta">
          {{ publicUrl ? 'Quick Tunnel 已建立' : '啟動服務後自動建立' }}
        </p>
      </div>
      <div class="stat">
        <p class="stat-label">
          短網址
        </p>
        <p class="stat-value small">
          {{ shortUrlLabel }}
        </p>
        <p class="stat-meta">
          由 shorten.corn323.com 提供
        </p>
      </div>
    </div>

    <div class="grid grid-main">
      <section class="panel">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">
              觀眾連線
            </h2>
            <p class="panel-hint">
              Cloudflare Quick Tunnel
            </p>
          </div>
          <span class="device-count">{{ state.deviceCount }} 位觀眾在線</span>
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
          @generate-short="generateShortUrl"
        />
      </section>

      <div class="stack">
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">
                開始直播
              </h2>
              <p class="panel-hint">
                三個步驟就能開始互動
              </p>
            </div>
          </div>
          <ol class="obs-list">
            <li class="obs-step">
              <div class="obs-step-body">
                <p>按下「啟動服務」，等待公開連線建立。</p>
              </div>
            </li>
            <li class="obs-step">
              <div class="obs-step-body">
                <p>複製網址或請觀眾掃描 QR Code 加入。</p>
              </div>
            </li>
            <li class="obs-step">
              <div class="obs-step-body">
                <p>在 OBS 加入瀏覽器來源，顯示互動畫面。</p>
              </div>
            </li>
          </ol>
          <div class="inline-actions">
            <NuxtLink class="btn sm" to="/obs">
              前往 OBS 設定
            </NuxtLink>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">
                分享小提醒
              </h2>
            </div>
          </div>
          <ul class="bullet-list">
            <li>公開網址是臨時的，重新建立連線後會改變，請重新分享。</li>
            <li>短網址只在目前服務期間有效，停止服務後會失效。</li>
            <li>短網址服務暫時無法使用時，原始連結仍可正常加入互動。</li>
          </ul>
        </section>
      </div>
    </div>
  </div>
</template>
