<script setup lang="ts">
import { useAppBridge } from '~/plugins/appBridge'

useHead({ title: 'Fan-Interactify・首頁' })

const { version } = useAppBridge()
</script>

<template>
  <div class="page home">
    <section class="home-hero">
      <span class="hero-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none">
          <path d="M11 21h2M12 17v4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          <path d="M12 3v11" stroke="currentColor" stroke-width="4.6" stroke-linecap="round" opacity=".28" />
          <path d="M12 3v11" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
          <circle cx="17.4" cy="5.4" r="1.15" fill="currentColor" />
          <circle cx="20" cy="8.4" r=".8" fill="currentColor" opacity=".65" />
          <circle cx="6.2" cy="4.6" r=".85" fill="currentColor" opacity=".65" />
        </svg>
      </span>

      <div class="hero-copy">
        <p class="eyebrow">
          Fan-Interactify
          <span class="tag">v{{ version?.app ?? '2.0.0' }}</span>
        </p>
        <h1 class="home-title">
          讓觀眾的應援，即時出現在直播畫面
        </h1>
        <p class="home-lede">
          觀眾掃描 QR Code 後，用手機方向感測器揮舞螢光棒，動作透過 WebSocket 即時同步到 OBS 的透明互動畫面。也可以換成自己匯入的 PNG / WebP 應援圖片。
        </p>
      </div>
    </section>

    <footer id="developer" class="home-footer">
      <span>免費使用</span>
      <span class="footer-sep" aria-hidden="true">·</span>
      <span>作者：玉米（corn323）</span>
      <span class="footer-sep" aria-hidden="true">·</span>
      <a href="https://web.corn323.com" target="_blank" rel="noreferrer">玉米的個人網站</a>
      <span class="footer-sep" aria-hidden="true">·</span>
      <a href="https://github.com/corn323/fan-interactify" target="_blank" rel="noreferrer">GitHub 專案</a>
      <span class="footer-sep" aria-hidden="true">·</span>
      <span>Fan-Interactify v{{ version?.app ?? '2.0.0' }}</span>
    </footer>
  </div>
</template>

<style scoped>
.home {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 28px;
  min-height: 100%;
}

.home-hero {
  display: flex;
  align-items: flex-start;
  gap: 18px;
  padding: 26px 28px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface);
}

.hero-mark {
  display: grid;
  flex: none;
  width: 52px;
  height: 52px;
  place-items: center;
  border: 1px solid var(--accent-line);
  border-radius: 12px;
  color: var(--accent);
}

.hero-mark svg {
  width: 27px;
  height: 27px;
}

.hero-copy {
  min-width: 0;
}

.home-title {
  font-size: 27px;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.3;
  white-space: nowrap;
}

.home-lede {
  max-width: 72ch;
  margin-top: 9px;
  color: var(--text-soft);
  font-size: 14px;
  line-height: 1.75;
}

.home-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 12px;
  scroll-margin-top: 20px;
}

.home-footer a {
  color: var(--text-soft);
  text-decoration: underline;
  text-decoration-color: var(--line-strong);
  text-underline-offset: 3px;
}

.home-footer a:hover {
  color: var(--accent);
}

.footer-sep {
  color: var(--line-strong);
}

@media (max-width: 720px) {
  .home-title {
    white-space: normal;
  }

  .home-hero {
    flex-direction: column;
    padding: 22px;
  }
}
</style>
