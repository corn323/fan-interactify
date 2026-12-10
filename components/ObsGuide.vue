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
  <section class="panel">
    <div class="panel-head">
      <div>
        <h2 class="panel-title">
          OBS 擷取
        </h2>
        <p class="panel-hint">
          把互動畫面加進直播
        </p>
      </div>
    </div>

    <ol class="obs-list">
      <li class="obs-step">
        <div class="obs-step-body">
          <p>在 OBS 新增「瀏覽器」來源。</p>
        </div>
      </li>
      <li class="obs-step">
        <div class="obs-step-body">
          <p>貼上以下網址。</p>
          <div class="copy-field">
            <code>{{ OBS_URL }}</code>
            <button class="btn sm" type="button" @click="copy('url', OBS_URL)">
              {{ copied === 'url' ? '已複製' : '複製' }}
            </button>
          </div>
        </div>
      </li>
      <li class="obs-step">
        <div class="obs-step-body">
          <p>建議尺寸 1920 × 1080，背景會自動保持透明。</p>
        </div>
      </li>
    </ol>

    <p class="obs-note">
      QR Code 會顯示在畫面左上角；若不需要出現在直播中，可裁切來源或將它移到畫面外。
    </p>
  </section>
</template>
