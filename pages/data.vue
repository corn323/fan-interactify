<script setup lang="ts">
import { ref } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'

const {
  state,
  busy,
  clearDevices,
  resetSettings,
  clearLegacy,
} = useAppBridge()

const confirmReset = ref(false)
const confirmLegacy = ref(false)
const legacyMessage = ref<string | null>(null)

async function doReset(): Promise<void> {
  confirmReset.value = false
  await resetSettings()
}

async function doClearLegacy(): Promise<void> {
  confirmLegacy.value = false
  const cleared = await clearLegacy()
  legacyMessage.value = cleared ? '舊版裝置資料已清除' : '沒有需要清除的舊版資料'
  window.setTimeout(() => {
    legacyMessage.value = null
  }, 2600)
}
</script>

<template>
  <div class="page settings-layout">
    <header class="page-head">
      <div>
        <p class="eyebrow">
          資料管理
        </p>
        <h1 class="page-title">
          管理本機資料
        </h1>
        <p class="page-subtitle">
          觀眾資料只用於目前的互動工作階段，不會上傳到伺服器。
        </p>
      </div>
    </header>

    <section class="settings-group">
      <h2>目前觀眾</h2>
      <p>立即移除線上觀眾，他們可以重新掃描 QR Code 加入。</p>
      <div class="setting-list">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              清除目前觀眾
            </p>
            <p class="setting-row-desc">
              目前有 {{ state.deviceCount }} 位觀眾在線。
            </p>
          </div>
          <button
            class="btn sm"
            type="button"
            :disabled="busy || state.deviceCount === 0"
            @click="clearDevices"
          >
            清除
          </button>
        </div>
      </div>
    </section>

    <section class="settings-group">
      <h2>舊版資料</h2>
      <p>舊版 Fan-Interactify 的裝置紀錄已匯入本機資料庫，原始檔案也已備份。</p>
      <div class="setting-list">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              清除舊版裝置資料
            </p>
            <p class="setting-row-desc">
              只會移除已匯入的舊紀錄，備份檔案不會被刪除。
            </p>
          </div>
          <button class="btn sm" type="button" :disabled="busy" @click="confirmLegacy = true">
            清除
          </button>
        </div>
        <div v-if="confirmLegacy" class="confirm-box">
          <p>確定要清除已匯入的舊版裝置資料嗎？此動作無法復原。</p>
          <div class="inline-actions">
            <button class="btn sm danger" type="button" :disabled="busy" @click="doClearLegacy">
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
      <h2>重設設定</h2>
      <p>恢復預設主題與介面設定。觀眾資料與舊版備份不會被刪除。</p>
      <div class="setting-list">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-row-title">
              重設所有設定
            </p>
            <p class="setting-row-desc">
              這不會停止目前正在運行的服務。
            </p>
          </div>
          <button class="btn sm danger" type="button" :disabled="busy" @click="confirmReset = true">
            重設
          </button>
        </div>
        <div v-if="confirmReset" class="confirm-box">
          <p>確定要重設所有設定嗎？此動作無法復原。</p>
          <div class="inline-actions">
            <button class="btn sm danger" type="button" :disabled="busy" @click="doReset">
              確定重設
            </button>
            <button class="btn sm ghost" type="button" @click="confirmReset = false">
              取消
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
