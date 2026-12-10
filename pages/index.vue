<script setup lang="ts">
import { computed } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'

const {
  state,
  settings,
  qrCode,
  busy,
  actionError,
  serviceRunning,
  tunnelOnline,
  tunnelPending,
  publicUrl,
  getJoinUrl,
  startService,
  stopService,
  restartTunnel,
  startTunnel,
} = useAppBridge()

const router = useRouter()

const hasTunnelError = computed(() => state.value.tunnel.status === 'error')
const tunnelError = computed(() => state.value.tunnel.error)
const serviceError = computed(() => state.value.service.error)
const needsNgrokToken = computed(() => (
  settings.value.tunnelProvider === 'ngrok' && !settings.value.hasNgrokToken
))
const displayError = computed(() => actionError.value ?? serviceError.value ?? tunnelError.value)

const overall = computed<{ label: string, tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'busy' }>(() => {
  if (serviceError.value || hasTunnelError.value) {
    return { label: '需要注意', tone: 'danger' }
  }
  if (serviceRunning.value && tunnelOnline.value) {
    return { label: '直播準備就緒', tone: 'ok' }
  }
  if (serviceRunning.value) {
    return { label: '服務運行中', tone: 'busy' }
  }
  return { label: '服務未啟動', tone: 'neutral' }
})

const serviceTitle = computed(() => {
  if (state.value.service.status === 'starting') {
    return '正在啟動服務…'
  }
  if (state.value.service.status === 'stopping') {
    return '正在停止服務…'
  }
  return serviceRunning.value ? '互動服務運行中' : '互動服務未啟動'
})

const serviceDetail = computed(() => {
  if (!serviceRunning.value) {
    return '啟動後會自動建立觀眾連線與 OBS 畫面。'
  }
  if (tunnelOnline.value) {
    return '觀眾可以掃描 QR Code 加入，OBS 也能開始擷取。'
  }
  if (tunnelPending.value) {
    return '正在為觀眾建立公開連線，請稍候。'
  }
  return '服務已啟動，但尚未建立公開連線。'
})

const providerLabel = computed(() => (
  settings.value.tunnelProvider === 'ngrok'
    ? 'Ngrok'
    : 'Cloudflare Quick Tunnel'
))

function goSettings(): void {
  void router.push('/settings')
}
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <p class="eyebrow">
          互動主頁
        </p>
        <h1 class="page-title">
          讓觀眾一起揮動螢光棒
        </h1>
        <p class="page-subtitle">
          啟動服務、分享 QR Code，OBS 就會同步顯示觀眾的動作。
        </p>
      </div>
      <StatusPill :tone="overall.tone" :label="overall.label" />
    </header>

    <section class="control-strip" aria-live="polite">
      <div class="control-info">
        <StatusPill
          :tone="serviceRunning ? 'ok' : 'neutral'"
          :label="serviceRunning ? '服務中' : '已停止'"
        />
        <div>
          <p class="control-value">
            {{ serviceTitle }}
          </p>
          <p class="control-meta">
            {{ serviceDetail }}
          </p>
        </div>
      </div>
      <div class="control-actions">
        <button
          v-if="!serviceRunning"
          class="btn primary"
          type="button"
          :disabled="busy"
          @click="startService"
        >
          啟動服務
        </button>
        <template v-else>
          <button
            v-if="!tunnelOnline && !tunnelPending && !hasTunnelError"
            class="btn primary"
            type="button"
            :disabled="busy"
            @click="startTunnel"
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
            重新產生網址
          </button>
          <button class="btn ghost" type="button" :disabled="busy" @click="stopService">
            停止服務
          </button>
        </template>
      </div>
    </section>

    <div v-if="needsNgrokToken" class="alert" role="alert">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7" />
        <path d="M12 7.5v5.2M12 16.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      </svg>
      <span>
        目前使用 Ngrok，但尚未設定 Token。
        <button class="inline-link" type="button" @click="goSettings">前往設定</button>
      </span>
    </div>

    <div v-else-if="displayError" class="alert" role="alert">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7" />
        <path d="M12 7.5v5.2M12 16.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      </svg>
      <span>{{ displayError }}</span>
    </div>

    <div class="home-grid">
      <section class="panel">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">
              觀眾連線
            </h2>
            <p class="panel-hint">
              {{ providerLabel }}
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
          :resolve-url="getJoinUrl"
          @restart="restartTunnel"
          @settings="goSettings"
        />
      </section>

      <ObsGuide />
    </div>
  </div>
</template>

<style scoped>
.inline-link {
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font-weight: 700;
  text-decoration: underline;
}
</style>
