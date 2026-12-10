<script setup lang="ts">
import type { ThemeMode } from '~/types/settings'
import { ref } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'

const { settings, saveSettings } = useAppBridge()
const saving = ref(false)

const themeOptions: Array<{ value: ThemeMode, label: string, description: string }> = [
  { value: 'light', label: '淺色', description: '暖灰與米白，適合明亮的實況環境。' },
  { value: 'dark', label: '深色', description: '暖炭灰與低彩度鼠尾草綠，長時間使用更舒適。' },
  { value: 'system', label: '跟隨系統', description: '依 Windows 的淺色或深色設定自動切換。' },
]

async function setTheme(theme: ThemeMode): Promise<void> {
  if (theme === settings.value.theme || saving.value) {
    return
  }
  saving.value = true
  try {
    await saveSettings({ theme })
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="page settings-layout">
    <header class="page-head">
      <div>
        <p class="eyebrow">
          介面偏好
        </p>
        <h1 class="page-title">
          調整顯示方式
        </h1>
        <p class="page-subtitle">
          主題會立即套用到整個應用程式，並記住你的選擇。
        </p>
      </div>
    </header>

    <section class="settings-group">
      <h2>主題模式</h2>
      <p>選擇你習慣的外觀。深色模式使用暖灰色系，不會有刺眼的藍色光暈。</p>

      <div class="setting-list">
        <div
          v-for="option in themeOptions"
          :key="option.value"
          class="setting-row"
        >
          <div class="setting-row-text">
            <p class="setting-row-title">
              {{ option.label }}
            </p>
            <p class="setting-row-desc">
              {{ option.description }}
            </p>
          </div>
          <button
            class="segmented-select"
            type="button"
            role="radio"
            :aria-label="option.label"
            :aria-checked="settings.theme === option.value"
            :class="{ active: settings.theme === option.value }"
            :disabled="saving"
            @click="setTheme(option.value)"
          >
            {{ settings.theme === option.value ? '使用中' : '選擇' }}
          </button>
        </div>
      </div>
    </section>

    <section class="settings-group">
      <h2>系統匣行為</h2>
      <p>Fan-Interactify 可以留在 Windows 通知區域持續執行，不佔用工作列。</p>
      <ul class="bullet-list">
        <li>最小化與關閉視窗都會隱藏到系統匣，服務與公開連線不會中斷。</li>
        <li>點擊系統匣圖示，或從選單選擇「開啟 Fan-Interactify」即可重新顯示。</li>
        <li>要真正結束程式，請在系統匣選單選擇「結束程式」。</li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.segmented-select {
  flex: none;
  min-width: 74px;
  height: 31px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--surface);
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 650;
}

.segmented-select.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
