<script setup lang="ts">
import { ref } from 'vue'

const OBS_URL = 'http://localhost:3001/interactionPage'
const copied = ref<string | null>(null)
let timer = 0

async function copy(key: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  }
  catch {
    const input = document.createElement('textarea')
    input.value = text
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
  copied.value = key
  window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    copied.value = null
  }, 1800)
}
</script>

<template>
  <section id="obs" class="panel obs-panel" aria-labelledby="obs-heading">
    <div class="panel-head">
      <h2 id="obs-heading" class="panel-title">
        OBS 設定
      </h2>
      <span class="panel-hint">透明的互動畫面</span>
    </div>

    <div class="obs-url-row">
      <code>{{ OBS_URL }}</code>
      <button class="btn sm" type="button" @click="copy('url', OBS_URL)">
        {{ copied === 'url' ? '已複製' : '複製' }}
      </button>
    </div>

    <p class="obs-specs">
      <span><span class="obs-spec-label">解析度</span> <span class="obs-spec-value">1920 × 1080</span></span>
      <span><span class="obs-spec-label">背景</span> <span class="obs-spec-value">透明</span></span>
      <span><span class="obs-spec-label">QR Code</span> <span class="obs-spec-value">左上角，需要時可裁切</span></span>
    </p>

    <ol class="obs-steps">
      <li>在 OBS 新增「瀏覽器」來源，貼上上面的網址。</li>
      <li>寬高設為 1920 × 1080，背景會自動保持透明。</li>
      <li>需要更新畫面時，對來源按「重新整理」，不需重啟服務。</li>
    </ol>

    <p class="obs-note">
      這個網址只在本機使用，不會公開到網際網路。若 OBS 顯示「本機連線中斷」，請確認桌面程式的服務仍在運行。
    </p>
  </section>
</template>

<style scoped>
.obs-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 18px;
  scroll-margin-top: 14px;
}

.obs-panel .panel-head {
  margin-bottom: 2px;
}

.obs-panel .panel-title {
  font-size: var(--fs-base);
}

.obs-url-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.obs-url-row code {
  flex: 1;
  min-width: 0;
  padding: 7px 9px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text-soft);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.obs-specs {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 14px;
  color: var(--text-soft);
  font-size: 12px;
}

.obs-spec-label {
  color: var(--muted);
}

.obs-steps {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding-left: 17px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.55;
}

.obs-note {
  margin-top: auto;
  padding-top: 8px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: var(--fs-xs);
  line-height: 1.65;
}
</style>
