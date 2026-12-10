<script setup lang="ts">
import type { ThemeMode, TunnelProvider } from '~/types/settings'
import { computed, ref } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'

const {
  settings,
  version,
  state,
  busy,
  actionError,
  saveSettings,
  clearDevices,
  resetSettings,
  clearLegacy,
  openExternal,
} = useAppBridge()

const saving = ref(false)
const tokenInput = ref('')
const tokenMessage = ref<string | null>(null)
const confirmReset = ref(false)
const confirmLegacy = ref(false)
const legacyMessage = ref<string | null>(null)

const provider = computed(() => settings.value.tunnelProvider)
const hasToken = computed(() => settings.value.hasNgrokToken)
const tokenPlaceholder = computed(() => hasToken.value ? '已設定 Token，輸入可取代' : '貼上 Ngrok Authtoken')
const tokenNote = computed(() => {
  if (!hasToken.value) {
    return 'Token 只會存放在你的電腦上。'
  }
  if (settings.value.ngrokTokenPersisted) {
    return 'Token 已使用系統加密儲存。'
  }
  return '系統不支援加密儲存，Token 只在本次執行期間有效。'
})

const themeOptions: Array<{ value: ThemeMode, label: string }> = [
  { value: 'light', label: '淺色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟隨系統' },
]

async function apply(patch: Parameters<typeof saveSettings>[0]): Promise<void> {
  saving.value = true
  try {
    await saveSettings(patch)
  }
  finally {
    saving.value = false
  }
}

function setTheme(theme: ThemeMode): void {
  if (theme !== settings.value.theme) {
    void apply({ theme })
  }
}

function setProvider(next: TunnelProvider): void {
  if (next !== provider.value) {
    void apply({ tunnelProvider: next })
  }
}

async function saveToken(): Promise<void> {
  const token = tokenInput.value.trim()
  if (!token) {
    return
  }
  await apply({ ngrokToken: token })
  tokenInput.value = ''
  tokenMessage.value = 'Token 已儲存'
  window.setTimeout(() => {
    tokenMessage.value = null
  }, 2200)
}

async function clearToken(): Promise<void> {
  await apply({ ngrokToken: '' })
  tokenInput.value = ''
  tokenMessage.value = 'Token 已清除'
  window.setTimeout(() => {
    tokenMessage.value = null
  }, 2200)
}

async function doReset(): Promise<void> {
  confirmReset.value = false
  await resetSettings()
  tokenInput.value = ''
}

async function doClearLegacy(): Promise<void> {
  confirmLegacy.value = false
  const cleared = await clearLegacy()
  legacyMessage.value = cleared ? '舊版裝置資料已清除' : '沒有需要清除的舊版資料'
  window.setTimeout(() => {
    legacyMessage.value = null
  }, 2600)
}

function openNgrok(): void {
  void openExternal('https://dashboard.ngrok.com/get-started/your-authtoken')
}

function openGithub(): void {
  void openExternal('https://github.com/corn323/fan-interactify')
}
</script>

<template>
  <div class="page settings-layout">
    <header class="page-head">
      <div>
        <p class="eyebrow">
          設定
        </p>
        <h1 class="page-title">
          偏好設定
        </h1>
        <p class="page-subtitle">
          調整連線方式、啟動行為與外觀。
        </p>
      </div>
    </header>

    <div v-if="actionError" class="alert" role="alert">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7" />
        <path d="M12 7.5v5.2M12 16.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      </svg>
      <span>{{ actionError }}</span>
    </div>

    <section class="settings-group">
      <h2>公開連線</h2>
      <p>觀眾透過這個連線加入互動。變更後會自動重新建立連線。</p>

      <div class="radio-list" role="radiogroup" aria-label="公開連線方式">
        <label class="radio-option" :class="{ active: provider === 'cloudflare' }">
          <input
            type="radio"
            name="tunnel-provider"
            value="cloudflare"
            :checked="provider === 'cloudflare'"
            :disabled="saving"
            @change="setProvider('cloudflare')"
          >
          <span>
            <span class="radio-option-title">
              Cloudflare Quick Tunnel
              <span class="badge">推薦</span>
            </span>
            <span class="radio-option-desc">免申請、免 Token。網址是臨時的，重新產生後會改變。</span>
          </span>
        </label>

        <label class="radio-option" :class="{ active: provider === 'ngrok' }">
          <input
            type="radio"
            name="tunnel-provider"
            value="ngrok"
            :checked="provider === 'ngrok'"
            :disabled="saving"
            @change="setProvider('ngrok')"
          >
          <span>
            <span class="radio-option-title">Ngrok</span>
            <span class="radio-option-desc">需要免費帳號 Token。免費方案可能顯示警告頁。</span>
          </span>
        </label>
      </div>

      <template v-if="provider === 'ngrok'">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              Ngrok Authtoken
            </p>
            <p class="setting-row-desc">
              {{ tokenNote }}
            </p>
          </div>
          <button v-if="hasToken" class="btn sm ghost" type="button" :disabled="saving" @click="clearToken">
            清除
          </button>
        </div>

        <div class="input-row">
          <input
            v-model="tokenInput"
            class="text-input"
            type="password"
            autocomplete="off"
            spellcheck="false"
            :placeholder="tokenPlaceholder"
            aria-label="Ngrok Authtoken"
          >
          <button class="btn" type="button" :disabled="saving || !tokenInput.trim()" @click="saveToken">
            儲存
          </button>
        </div>
        <div class="inline-actions">
          <button class="btn sm ghost" type="button" @click="openNgrok">
            取得 Ngrok Token
          </button>
          <span v-if="tokenMessage" class="inline-note">{{ tokenMessage }}</span>
        </div>
      </template>
    </section>

    <section class="settings-group">
      <h2>啟動行為</h2>
      <p>控制應用程式開啟後要自動執行哪些步驟。</p>

      <div class="setting-list">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              開啟時自動啟動服務
            </p>
            <p class="setting-row-desc">
              自動啟動觀眾連線與 OBS 畫面服務。
            </p>
          </div>
          <button
            class="switch"
            type="button"
            role="switch"
            :aria-checked="settings.autoStartService"
            aria-label="開啟時自動啟動服務"
            :disabled="saving"
            @click="apply({ autoStartService: !settings.autoStartService })"
          />
        </div>
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              開啟時自動建立公開連線
            </p>
            <p class="setting-row-desc">
              自動向 Cloudflare 或 Ngrok 取得觀眾網址。
            </p>
          </div>
          <button
            class="switch"
            type="button"
            role="switch"
            :aria-checked="settings.autoStartTunnel"
            aria-label="開啟時自動建立公開連線"
            :disabled="saving || !settings.autoStartService"
            @click="apply({ autoStartTunnel: !settings.autoStartTunnel })"
          />
        </div>
      </div>
    </section>

    <section class="settings-group">
      <h2>外觀</h2>
      <p>選擇應用程式的主題。</p>

      <div class="setting-row">
        <div class="setting-row-text">
          <p class="setting-row-title">
            主題模式
          </p>
          <p class="setting-row-desc">
            跟隨系統會依作業系統設定自動切換。
          </p>
        </div>
        <div class="segmented" role="radiogroup" aria-label="主題模式">
          <button
            v-for="option in themeOptions"
            :key="option.value"
            type="button"
            role="radio"
            :aria-checked="settings.theme === option.value"
            :class="{ active: settings.theme === option.value }"
            :disabled="saving"
            @click="setTheme(option.value)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
    </section>

    <section class="settings-group">
      <h2>資料</h2>
      <p>管理目前的觀眾與本機儲存的資料。</p>

      <div class="setting-list">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              清除目前觀眾
            </p>
            <p class="setting-row-desc">
              立即移除線上觀眾，他們可以重新掃描加入。
            </p>
          </div>
          <button class="btn sm" type="button" :disabled="busy || state.deviceCount === 0" @click="clearDevices">
            清除
          </button>
        </div>

        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              重設所有設定
            </p>
            <p class="setting-row-desc">
              恢復預設主題與連線設定，並清除已儲存的 Ngrok Token。
            </p>
          </div>
          <button class="btn sm danger" type="button" :disabled="saving" @click="confirmReset = true">
            重設
          </button>
        </div>
        <div v-if="confirmReset" class="confirm-box">
          <p>確定要重設所有設定嗎？此動作無法復原。</p>
          <div class="inline-actions">
            <button class="btn sm danger" type="button" :disabled="saving" @click="doReset">
              確定重設
            </button>
            <button class="btn sm ghost" type="button" @click="confirmReset = false">
              取消
            </button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              舊版裝置資料
            </p>
            <p class="setting-row-desc">
              從舊版本匯入的裝置紀錄，原始資料庫已備份。
            </p>
          </div>
          <button class="btn sm" type="button" :disabled="saving" @click="confirmLegacy = true">
            清除
          </button>
        </div>
        <div v-if="confirmLegacy" class="confirm-box">
          <p>確定要清除已匯入的舊版裝置資料嗎？備份檔案不會被刪除。</p>
          <div class="inline-actions">
            <button class="btn sm danger" type="button" :disabled="saving" @click="doClearLegacy">
              確定清除
            </button>
            <button class="btn sm ghost" type="button" @click="confirmLegacy = false">
              取消
            </button>
          </div>
        </div>
        <p v-if="legacyMessage" class="inline-note">
          {{ legacyMessage }}
        </p>
      </div>
    </section>

    <section class="settings-group">
      <h2>關於</h2>
      <p>Fan-Interactify 是給直播主使用的觀眾互動應援工具。</p>
      <div class="meta-list">
        <div class="meta-row">
          <span>版本</span>
          <strong>{{ version ? `v${version.app}` : '—' }}</strong>
        </div>
        <div v-if="version" class="meta-row">
          <span>Electron / Chrome</span>
          <strong>{{ version.electron }} / {{ version.chrome }}</strong>
        </div>
        <div v-if="version" class="meta-row">
          <span>Node.js</span>
          <strong>{{ version.node }}</strong>
        </div>
        <div class="meta-row">
          <span>專案連結</span>
          <button class="link-button" type="button" @click="openGithub">
            GitHub
          </button>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.link-button {
  padding: 0;
  border: none;
  background: none;
  color: var(--accent);
  font-size: 12.5px;
  font-weight: 650;
}

.link-button:hover {
  text-decoration: underline;
}
</style>
