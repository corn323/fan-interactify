<script setup lang="ts">
import { useAppBridge } from '~/plugins/appBridge'

useHead({ title: 'Fan-Interactify・首頁' })

const { version } = useAppBridge()

const features = [
  { title: '手機方向感測', text: '觀眾拿起手機左右揮動，就能操控螢光棒。' },
  { title: '即時觀眾互動', text: '每一位觀眾的動作都透過 WebSocket 即時同步。' },
  { title: 'OBS 透明應援畫面', text: '把透明的互動畫面加進直播，不需要額外後製。' },
  { title: '自訂螢光棒圖片', text: '使用經典螢光棒，或匯入自己的 PNG / WebP。' },
  { title: 'Cloudflare Quick Tunnel', text: '不用註冊帳號，就能取得臨時的公開連線。' },
  { title: '自訂短網址', text: '把帶驗證碼的連結縮短，觀眾更容易加入。' },
] as const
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
          Fan-Interactify 是一款為實況主設計的免費直播觀眾互動應援工具。觀眾掃描 QR Code 後，可以用手機方向感測器揮舞螢光棒，並即時同步到 OBS 直播畫面。
        </p>
      </div>
    </section>

    <section class="home-section" aria-labelledby="features-heading">
      <h2 id="features-heading" class="home-heading">
        功能
      </h2>
      <ul class="feature-list">
        <li v-for="feature in features" :key="feature.title" class="feature">
          <span class="feature-dot" aria-hidden="true" />
          <div>
            <p class="feature-title">
              {{ feature.title }}
            </p>
            <p class="feature-text">
              {{ feature.text }}
            </p>
          </div>
        </li>
      </ul>
    </section>

    <section id="developer" class="home-section developer" aria-labelledby="developer-heading">
      <h2 id="developer-heading" class="home-heading">
        開發者
      </h2>
      <p class="developer-name">
        玉米（corn323）
      </p>
      <p class="developer-text">
        Fan-Interactify 由玉米開發與維護。有興趣的話，可以到個人網站或 GitHub 專案看看。
      </p>
      <div class="developer-links">
        <a class="btn sm" href="https://web.corn323.com" target="_blank" rel="noreferrer">玉米的個人網站</a>
        <a class="btn sm" href="https://github.com/corn323/fan-interactify" target="_blank" rel="noreferrer">GitHub
          專案</a>
      </div>
    </section>

    <footer class="home-footer">
      <span>Fan-Interactify v{{ version?.app ?? '2.0.0' }}</span>
      <span>免費使用・由玉米（corn323）製作</span>
    </footer>
  </div>
</template>

<style scoped>
.home {
  display: flex;
  flex-direction: column;
  gap: 34px;
}

.home-hero {
  display: flex;
  align-items: flex-start;
  gap: 20px;
  padding: 28px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background:
    radial-gradient(120% 140% at 0% 0%, color-mix(in srgb, var(--accent) 14%, transparent), transparent 60%),
    var(--surface);
  box-shadow: var(--shadow-sm);
}

.hero-mark {
  display: grid;
  flex: none;
  width: 58px;
  height: 58px;
  place-items: center;
  border-radius: 16px;
  background: var(--accent-soft);
  color: var(--accent);
}

.hero-mark svg {
  width: 30px;
  height: 30px;
}

.hero-copy {
  min-width: 0;
}

.home-title {
  max-width: 24ch;
  font-size: 27px;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.3;
}

.home-lede {
  max-width: 66ch;
  margin-top: 9px;
  color: var(--text-soft);
  font-size: 14px;
  line-height: 1.75;
}

.home-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
  scroll-margin-top: 20px;
}

.home-heading {
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
  font-size: 16px;
  font-weight: 700;
}

.feature-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 26px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.feature {
  display: flex;
  gap: 11px;
  padding: 4px 2px;
}

.feature-dot {
  flex: none;
  width: 7px;
  height: 7px;
  margin-top: 8px;
  border-radius: 50%;
  background: var(--accent);
}

.feature-title {
  font-size: 13.5px;
  font-weight: 700;
}

.feature-text {
  margin-top: 2px;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.65;
}

.developer {
  max-width: 640px;
}

.developer-name {
  font-size: 18px;
  font-weight: 700;
}

.developer-text {
  color: var(--muted);
  font-size: 13px;
  line-height: 1.7;
}

.developer-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.home-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 11.5px;
}

@media (max-width: 860px) {
  .feature-list {
    grid-template-columns: 1fr;
  }

  .home-hero {
    flex-direction: column;
    padding: 22px;
  }
}
</style>
