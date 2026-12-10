<script setup lang="ts">
import { useAppBridge } from '~/plugins/appBridge'

const { version, openExternal } = useAppBridge()

function openGithub(): void {
  void openExternal('https://github.com/corn323/fan-interactify')
}
</script>

<template>
  <div class="page settings-layout">
    <header class="page-head">
      <div>
        <p class="eyebrow">
          關於
        </p>
        <h1 class="page-title">
          Fan-Interactify
        </h1>
        <p class="page-subtitle">
          給實況主使用的觀眾互動應援工具。
        </p>
      </div>
    </header>

    <section class="settings-group">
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
          <p class="about-name">
            Fan-Interactify
          </p>
          <p class="about-author">
            作者：玉米（corn323）
          </p>
        </div>
      </div>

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
    </section>

    <section class="settings-group">
      <h2>元件與服務</h2>
      <p>本應用程式使用下列開源與第三方服務。</p>
      <div class="meta-list">
        <div class="meta-row">
          <span>Electron / Nuxt / Vue</span>
          <strong>桌面與介面</strong>
        </div>
        <div class="meta-row">
          <span>Cloudflare Quick Tunnel</span>
          <strong>公開連線</strong>
        </div>
        <div class="meta-row">
          <span>shorten.corn323.com</span>
          <strong>短網址服務</strong>
        </div>
      </div>
    </section>
  </div>
</template>
