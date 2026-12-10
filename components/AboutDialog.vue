<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'

const open = defineModel<boolean>('open', { default: false })
const dialog = ref<HTMLDialogElement | null>(null)
const { version, openExternal } = useAppBridge()

watch(open, async (value) => {
  await nextTick()
  const element = dialog.value
  if (!element) {
    return
  }
  if (value && !element.open) {
    element.showModal()
  }
  else if (!value && element.open) {
    element.close()
  }
})

function close(): void {
  open.value = false
}

function openGithub(): void {
  void openExternal('https://github.com/corn323/fan-interactify')
}
</script>

<template>
  <dialog
    ref="dialog"
    class="dialog"
    aria-labelledby="about-title"
    @close="open = false"
    @cancel="open = false"
  >
    <div class="dialog-inner">
      <div class="dialog-head">
        <div class="about-brand">
          <span class="about-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M11 21h2M12 17v4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
              <path d="M12 3v11" stroke="currentColor" stroke-width="4.6" stroke-linecap="round" opacity=".28" />
              <path d="M12 3v11" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              <circle cx="17.4" cy="5.4" r="1.15" fill="currentColor" />
              <circle cx="20" cy="8.4" r=".8" fill="currentColor" opacity=".65" />
              <circle cx="6.2" cy="4.6" r=".85" fill="currentColor" opacity=".65" />
            </svg>
          </span>
          <div>
            <p id="about-title" class="about-name">
              Fan-Interactify
            </p>
            <p class="about-author">
              作者：玉米（corn323）
            </p>
          </div>
        </div>
        <button class="icon-button" type="button" aria-label="關閉" @click="close">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          </svg>
        </button>
      </div>

      <p class="about-lede">
        給實況主使用的觀眾互動應援工具。觀眾用手機控制應援物，OBS 即時顯示互動畫面。
      </p>

      <div class="meta-list">
        <div class="meta-row">
          <span>版本</span>
          <strong>{{ version ? `v${version.app}` : 'v2.0.0' }}</strong>
        </div>
        <div v-if="version" class="meta-row">
          <span>Electron</span>
          <strong>{{ version.electron }}</strong>
        </div>
        <div v-if="version" class="meta-row">
          <span>Chrome</span>
          <strong>{{ version.chrome }}</strong>
        </div>
        <div v-if="version" class="meta-row">
          <span>Node.js</span>
          <strong>{{ version.node }}</strong>
        </div>
        <div class="meta-row">
          <span>GitHub 專案</span>
          <button class="link-button" type="button" @click="openGithub">
            開啟 corn323/fan-interactify
          </button>
        </div>
      </div>

      <p class="about-services">
        使用 Electron、Nuxt、Vue、Cloudflare Quick Tunnel 與 shorten.corn323.com。
      </p>
    </div>
  </dialog>
</template>

<style scoped>
.dialog {
  width: min(540px, calc(100vw - 48px));
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--dialog);
  color: var(--text);
  box-shadow: var(--shadow-md);
}

.dialog::backdrop {
  background: rgba(35, 27, 31, 0.44);
}

.dialog-inner {
  padding: 22px;
}

.dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.about-brand {
  display: flex;
  align-items: center;
  gap: 13px;
}

.about-mark {
  display: grid;
  width: 48px;
  height: 48px;
  place-items: center;
  border-radius: 13px;
  background: var(--accent-soft);
  color: var(--accent);
}

.about-mark svg {
  width: 26px;
  height: 26px;
}

.about-name {
  font-size: 18px;
  font-weight: 700;
}

.about-author {
  color: var(--muted);
  font-size: 12.5px;
}

.about-lede {
  margin: 16px 0 4px;
  color: var(--text-soft);
  font-size: 13px;
  line-height: 1.65;
}

.about-services {
  margin-top: 16px;
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.6;
}
</style>
