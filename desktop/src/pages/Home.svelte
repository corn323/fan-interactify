<script lang="ts">
  import { store } from '../lib/store.svelte'

  interface Props {
    navigate: (route: 'home' | 'settings' | 'waving-items' | 'interaction') => void
  }
  let { navigate }: Props = $props()

  const features = [
    {
      title: '手機感測互動',
      text: '觀眾掃描 QR Code 加入，傾斜手機就能揮舞應援物。',
      icon: 'phone',
    },
    {
      title: '多人即時同步',
      text: '多位觀眾同時參與，動作透過 WebSocket 即時彙整。',
      icon: 'users',
    },
    {
      title: 'OBS 透明畫面',
      text: '把互動頁加進 OBS 的瀏覽器來源，透明背景直接進直播。',
      icon: 'frame',
    },
    {
      title: '自訂應援物',
      text: '使用經典螢光棒，或匯入自己的 PNG / WebP 圖片。',
      icon: 'image',
    },
  ] as const
</script>

<div class="home">
  <main class="home-main">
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

      <p class="hero-eyebrow">
        Fan-Interactify
        <span class="tag">v{store.version?.app ?? '2.0.0'}</span>
      </p>

      <h1 class="home-title">
        讓觀眾的應援，即時出現在直播畫面
      </h1>

      <p class="home-lede">
        免費的直播觀眾互動應援工具<br />
        觀眾用手機掃描 QR Code 加入，傾斜手機就能控制螢光棒<br />
        多位觀眾的動作會即時同步到 OBS 的透明互動畫面<br />
        公開連線可用免架設的 Quick Tunnel<br />
        或透過 VPS 中繼與 P2P 模式支援更多人同時參與
      </p>

      <div class="home-actions">
        <button class="btn primary lg" type="button" onclick={() => navigate('interaction')}>
          前往直播互動
        </button>
        <button class="btn lg" type="button" onclick={() => navigate('waving-items')}>
          自訂螢光棒
        </button>
      </div>
    </section>

    <section class="home-features" aria-label="主要功能">
      {#each features as feature (feature.title)}
        <article class="home-feature">
          {#if feature.icon === 'phone'}
            <svg class="feature-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="7" y="2.5" width="10" height="19" rx="2.4" stroke="currentColor" stroke-width="1.6" />
              <path d="M10.4 18.6h3.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
              <path d="M12 6v6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity=".55" />
            </svg>
          {:else if feature.icon === 'users'}
            <svg class="feature-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="9" cy="8" r="3" stroke="currentColor" stroke-width="1.6" />
              <path
                d="M3.5 19c.6-3 2.8-4.6 5.5-4.6s4.9 1.6 5.5 4.6" stroke="currentColor" stroke-width="1.6"
                stroke-linecap="round"
              />
              <path
                d="M15.5 5.4a3 3 0 0 1 0 5.2M17.5 14.8c1.6.7 2.7 2.1 3 4.2" stroke="currentColor" stroke-width="1.6"
                stroke-linecap="round" opacity=".55"
              />
            </svg>
          {:else if feature.icon === 'frame'}
            <svg class="feature-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="3" y="4.5" width="18" height="15" rx="2" stroke="currentColor" stroke-width="1.6" />
              <path d="M3 9h18" stroke="currentColor" stroke-width="1.6" opacity=".55" />
              <path d="M8.5 13.5h7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
            </svg>
          {:else}
            <svg class="feature-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="3.5" y="4.5" width="17" height="15" rx="2" stroke="currentColor" stroke-width="1.6" />
              <circle cx="9" cy="10" r="1.6" stroke="currentColor" stroke-width="1.4" />
              <path
                d="m4.5 17 5-4.6 3.4 3 2.8-2.4 3.8 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          {/if}
          <h2 class="feature-title">
            {feature.title}
          </h2>
          <p class="feature-text">
            {feature.text}
          </p>
        </article>
      {/each}
    </section>
  </main>

  <footer id="developer" class="home-footer">
    <span>免費使用</span>
    <span class="footer-sep" aria-hidden="true">·</span>
    <span>作者：玉米（corn323）</span>
    <span class="footer-sep" aria-hidden="true">·</span>
    <a href="https://web.corn323.com" target="_blank" rel="noreferrer" onclick={e => { e.preventDefault(); void store.openExternal('https://web.corn323.com') }}>玉米的個人網站</a>
    <span class="footer-sep" aria-hidden="true">·</span>
    <a href="https://github.com/corn323/fan-interactify" target="_blank" rel="noreferrer" onclick={e => { e.preventDefault(); void store.openExternal('https://github.com/corn323/fan-interactify') }}>本專案原始碼</a>
    <span class="footer-sep" aria-hidden="true">·</span>
    <span>Fan-Interactify 版本：{store.version?.app ?? '2.0.0'}</span>
  </footer>
</div>

<style>
  .home {
    display: flex;
    flex-direction: column;
    min-height: 100%;
  }

  .home-main {
    display: flex;
    flex: 1 0 auto;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 30px;
    width: 100%;
    max-width: 960px;
    margin: 0 auto;
    padding: 28px 32px;
  }

  .home-hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    max-width: 700px;
    text-align: center;
  }

  .hero-mark {
    display: grid;
    width: 46px;
    height: 46px;
    margin-bottom: 14px;
    place-items: center;
    border: 1px solid var(--accent-line);
    border-radius: 13px;
    background: var(--accent-soft);
    color: var(--accent-strong);
  }

  .hero-mark svg {
    width: 25px;
    height: 25px;
  }

  .hero-eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    font-size: var(--fs-xs);
    font-weight: 700;
    letter-spacing: 0.11em;
    text-transform: uppercase;
  }

  .home-title {
    margin-top: 10px;
    color: var(--text);
    font-size: clamp(26px, 3vw, 34px);
    font-weight: 700;
    letter-spacing: -0.028em;
    line-height: 1.28;
  }

  .home-lede {
    max-width: 60ch;
    margin-top: 12px;
    color: var(--text-soft);
    font-size: var(--fs-base);
    line-height: 1.85;
  }

  .home-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 10px;
    margin-top: 20px;
  }

  .home-features {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    width: 100%;
    border-block: 1px solid var(--line);
  }

  .home-feature {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 16px 18px 18px;
  }

  .home-feature + .home-feature {
    border-left: 1px solid var(--line);
  }

  .feature-icon {
    width: 18px;
    height: 18px;
    margin-bottom: 3px;
    color: var(--accent-strong);
  }

  .feature-title {
    font-size: var(--fs-sm);
    font-weight: 700;
    letter-spacing: -0.005em;
  }

  .feature-text {
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.65;
  }

  .home-footer {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 4px 10px;
    padding: 14px 24px 18px;
    border-top: 1px solid var(--line);
    color: var(--muted);
    font-size: var(--fs-xs);
    scroll-margin-top: 20px;
  }

  .home-footer a {
    color: var(--text-soft);
    text-decoration: underline;
    text-decoration-color: var(--line-strong);
    text-underline-offset: 3px;
  }

  .home-footer a:hover {
    color: var(--accent-strong);
  }

  .footer-sep {
    color: var(--line-strong);
  }

  @media (max-width: 900px) {
    .home-main {
      padding: 24px 20px;
    }

    .home-features {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .home-feature:nth-child(odd) {
      border-left: none;
    }

    .home-feature:nth-child(n + 3) {
      border-top: 1px solid var(--line);
    }
  }

  @media (max-width: 560px) {
    .home-features {
      grid-template-columns: 1fr;
    }

    .home-feature:nth-child(n) {
      border-left: none;
    }

    .home-feature + .home-feature {
      border-top: 1px solid var(--line);
    }
  }

  @media (max-height: 690px) {
    .home-main {
      gap: 20px;
      padding-block: 18px;
    }

    .hero-mark {
      width: 40px;
      height: 40px;
      margin-bottom: 10px;
    }

    .home-title {
      margin-top: 6px;
      font-size: clamp(24px, 2.8vw, 30px);
    }

    .home-lede {
      margin-top: 8px;
      line-height: 1.7;
    }

    .home-actions {
      margin-top: 14px;
    }

    .home-feature {
      padding-block: 12px 14px;
    }
  }
</style>
