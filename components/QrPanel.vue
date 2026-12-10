<script setup lang="ts">
import type { ShortUrlState } from '~/types/shortUrl'
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  online: boolean
  pending: boolean
  stopped: boolean
  error: string | null
  url: string | null
  image: string | null
  shortUrl: ShortUrlState
  shortBusy: boolean
  resolveUrl?: () => Promise<string | null>
}>()

const emit = defineEmits<{
  restart: []
  settings: []
  generateShort: []
}>()

const copied = ref<string | null>(null)
const originalUrl = ref<string | null>(null)
let copiedTimer = 0

const showSpinner = computed(() => props.pending || (props.online && !props.image))
const shortReady = computed(() => props.shortUrl.status === 'ready' && Boolean(props.shortUrl.url))
const shortGenerating = computed(() => props.shortBusy || props.shortUrl.status === 'generating')

watch(
  () => [props.online, props.url] as const,
  async ([online]) => {
    if (!online || !props.resolveUrl) {
      originalUrl.value = null
      return
    }
    originalUrl.value = await props.resolveUrl()
  },
  { immediate: true },
)

async function writeClipboard(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
  }
  catch {
    const input = document.createElement('textarea')
    input.value = value
    input.setAttribute('readonly', '')
    input.style.position = 'fixed'
    input.style.opacity = '0'
    document.body.appendChild(input)
    input.select()
    try {
      document.execCommand('copy')
    }
    catch {
      // Ignore.
    }
    document.body.removeChild(input)
  }
}

async function copy(key: string, value: string | null | undefined): Promise<void> {
  if (!value) {
    return
  }
  await writeClipboard(value)
  copied.value = key
  window.clearTimeout(copiedTimer)
  copiedTimer = window.setTimeout(() => {
    copied.value = null
  }, 1800)
}
</script>

<template>
  <div class="qr-layout">
    <div class="qr-frame">
      <img v-if="online && image" :src="image" alt="觀眾連線 QR Code">
      <div v-else-if="showSpinner" class="qr-placeholder">
        <span class="qr-spinner" />
      </div>
      <div v-else class="qr-placeholder">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
          <rect x="14.5" y="3.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
          <rect x="3.5" y="14.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
          <path d="M14.5 14.5h2.6v2.6h-2.6zM18.9 18.9h1.6v1.6h-1.6zM14.5 20.5h2.6M20.5 14.5v2.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </svg>
        <span>服務啟動後，這裡會出現 QR Code</span>
      </div>
    </div>

    <div class="qr-info">
      <template v-if="error">
        <h3>無法建立公開連線</h3>
        <p>{{ error }}</p>
        <div class="qr-actions">
          <button class="btn sm primary" type="button" @click="emit('restart')">
            重新嘗試
          </button>
          <button class="btn sm ghost" type="button" @click="emit('settings')">
            查看建議
          </button>
        </div>
      </template>

      <template v-else-if="stopped">
        <h3>服務尚未啟動</h3>
        <p>按下「啟動服務」後，觀眾就能透過 QR Code 加入互動。</p>
      </template>

      <template v-else-if="online">
        <h3>觀眾掃描後即可加入</h3>
        <p>手機開啟頁面後，請允許「動作與方向」權限。</p>

        <div v-if="shortReady" class="share-field">
          <span class="share-label">短網址（QR Code 使用中）</span>
          <div class="share-url short" :title="shortUrl.url ?? ''">
            {{ shortUrl.url }}
          </div>
        </div>

        <div class="share-field">
          <span class="share-label">{{ shortReady ? '原始連結（含驗證碼）' : '分享連結（含驗證碼）' }}</span>
          <div class="share-url" :title="originalUrl ?? ''">
            {{ originalUrl ?? url }}
          </div>
        </div>

        <p v-if="shortUrl.status === 'error'" class="share-error">
          {{ shortUrl.error }} 你仍然可以複製上面的原始連結分享。
        </p>

        <div class="share-actions">
          <button
            v-if="shortReady"
            class="btn sm primary"
            type="button"
            :disabled="copied === 'short'"
            @click="copy('short', shortUrl.url)"
          >
            {{ copied === 'short' ? '已複製短網址' : '複製短網址' }}
          </button>
          <button
            v-else
            class="btn sm primary"
            type="button"
            :disabled="copied === 'original'"
            @click="copy('original', originalUrl ?? url)"
          >
            {{ copied === 'original' ? '已複製網址' : '複製網址' }}
          </button>
          <button
            class="btn sm"
            type="button"
            :disabled="shortGenerating"
            @click="emit('generateShort')"
          >
            {{ shortGenerating
              ? '產生中…'
              : shortReady
                ? '重新產生短網址'
                : shortUrl.status === 'error'
                  ? '重試短網址'
                  : '產生短網址' }}
          </button>
          <button
            v-if="shortReady"
            class="btn sm ghost"
            type="button"
            :disabled="copied === 'original'"
            @click="copy('original', originalUrl ?? url)"
          >
            {{ copied === 'original' ? '已複製原始網址' : '複製原始網址' }}
          </button>
        </div>
        <p v-if="shortReady" class="share-note">
          短網址僅在本次服務期間有效，重新建立公開連線後需要重新產生。
        </p>
        <div class="qr-actions">
          <button class="btn sm ghost" type="button" @click="emit('restart')">
            重新產生公開連線
          </button>
        </div>
      </template>

      <template v-else>
        <h3>正在建立公開連線…</h3>
        <p>首次啟動可能需要幾秒鐘，請稍候。</p>
        <div class="share-url">
          請保持網路暢通
        </div>
      </template>
    </div>
  </div>
</template>
