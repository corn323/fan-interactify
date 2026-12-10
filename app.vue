<script setup lang="ts">
import { useAppBridge } from '~/plugins/appBridge'

const { initialized, bridgeReady } = useAppBridge()
</script>

<template>
  <div class="app-shell">
    <AppTitleBar />
    <div v-if="initialized && !bridgeReady" class="browser-banner" role="status">
      目前是瀏覽器開發預覽，桌面功能尚未連線。請使用 <code>npm run dev</code> 開啟 Electron 視窗。
    </div>
    <div class="app-main">
      <AppSidebar />
      <main class="app-content">
        <NuxtPage />
      </main>
    </div>
  </div>
</template>

<style scoped>
.browser-banner {
  padding: 8px 16px;
  border-bottom: 1px solid var(--line);
  background: color-mix(in srgb, var(--warn) 14%, var(--surface));
  color: var(--text);
  font-size: 12px;
  text-align: center;
}

.browser-banner code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--surface-2);
  font-size: 11.5px;
}
</style>
