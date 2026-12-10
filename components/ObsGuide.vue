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
  <section class="panel obs-panel">
    <div class="obs-top">
      <div class="obs-url-block">
        <p class="obs-label">
          OBS 瀏覽器來源網址
        </p>
        <div class="copy-field">
          <code>{{ OBS_URL }}</code>
          <button class="btn sm primary" type="button" @click="copy('url', OBS_URL)">
            {{ copied === 'url' ? '已複製' : '複製' }}
          </button>
        </div>
      </div>

      <dl class="obs-specs">
        <div class="obs-spec">
          <dt>解析度</dt>
          <dd>1920 × 1080</dd>
        </div>
        <div class="obs-spec">
          <dt>背景</dt>
          <dd>透明</dd>
        </div>
        <div class="obs-spec">
          <dt>QR Code</dt>
          <dd>左上角，可裁切</dd>
        </div>
      </dl>
    </div>

    <ol class="obs-list">
      <li class="obs-step">
        <div class="obs-step-body">
          <p>在 OBS 新增「瀏覽器」來源，貼上上面的網址。</p>
        </div>
      </li>
      <li class="obs-step">
        <div class="obs-step-body">
          <p>將寬高設為 1920 × 1080；背景會自動保持透明。</p>
        </div>
      </li>
      <li class="obs-step">
        <div class="obs-step-body">
          <p>需要更新畫面時，對來源按「重新整理」即可，不需要重啟服務。</p>
        </div>
      </li>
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
  gap: 18px;
}

.obs-top {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
}

.obs-url-block {
  flex: 1;
  min-width: min(100%, 320px);
}

.obs-label {
  margin-bottom: 7px;
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.02em;
}

.obs-specs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
}

.obs-spec {
  padding: 7px 11px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface-2);
}

.obs-spec dt {
  color: var(--muted);
  font-size: 10.5px;
  font-weight: 650;
}

.obs-spec dd {
  margin: 1px 0 0;
  color: var(--text-soft);
  font-size: 12.5px;
  font-weight: 650;
}

.obs-list {
  gap: 12px;
}
</style>
