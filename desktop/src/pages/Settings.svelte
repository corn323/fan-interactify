<script lang="ts">
  import { onMount } from 'svelte'
  import { store } from '../lib/store.svelte'
  import { isConnectionMode, viewerCountNotice } from '../lib/types'
  import QrPanel from '../components/QrPanel.svelte'
  import ObsGuide from '../components/ObsGuide.svelte'
  import StatusPill from '../components/StatusPill.svelte'

  const runtime = $derived(store.state)
  const hasTunnelError = $derived(runtime.tunnel.status === 'error')
  const serviceError = $derived(runtime.service.error)
  const tunnelError = $derived(runtime.tunnel.error)
  const displayError = $derived(store.actionError ?? serviceError ?? tunnelError)
  const isQuickMode = $derived(store.tunnelMode === 'quick')

  const modeHint = $derived(
    (() => {
      switch (store.tunnelMode) {
        case 'vps-p2p':
          return '觀眾會嘗試與你的電腦建立 WebRTC 直連（單場上限 500 人），直連成功時通常延遲較低。\n'
            + '無法直連的觀眾會自動改走 Relay 中繼，不影響加入。\n'
            + '直連會增加電腦 CPU 與上傳負擔，且觀眾可能得知你的網路位址；敏感場景建議改用中繼模式。'
        case 'vps-relay':
          return '觀眾們的螢光棒資訊會經我提供的伺服器轉發給你，單場容量已實測可接受至少 1,000 人。\n'
            + '人數較多、或直播主電腦硬體與網路不佳時，建議使用此模式。\n'
        default:
          return '此模式延遲無法確定，因為是透過第三方供應商（Cloudflare Quick Tunnel）來協助建立臨時連線。\n'
            + '網址每次不同，且有使用上限，建議觀眾人數 150 人以下時使用。'
      }
    })(),
  )

  const overall = $derived(
    (() => {
      if (serviceError || hasTunnelError) {
        return { label: '需要注意', tone: 'danger' as const }
      }
      if (store.serviceRunning && store.tunnelOnline) {
        return { label: '直播準備就緒', tone: 'ok' as const }
      }
      if (store.serviceRunning) {
        return { label: '建立公開連線中', tone: 'busy' as const }
      }
      if (runtime.service.status === 'starting') {
        return { label: '服務啟動中', tone: 'busy' as const }
      }
      return { label: '服務未啟動', tone: 'neutral' as const }
    })(),
  )

  const serviceLabel = $derived(
    (() => {
      switch (runtime.service.status) {
        case 'starting': return '啟動中'
        case 'running': return '運行中'
        case 'stopping': return '停止中'
        case 'error': return '發生錯誤'
        default: return '未啟動'
      }
    })(),
  )

  const serviceDetail = $derived(
    (() => {
      if (!store.serviceRunning) {
        return '服務預設為停止。準備好直播互動時，再按下啟動服務。'
      }
      if (store.tunnelOnline) {
        return '觀眾可以掃描 QR Code 加入，OBS 也能開始擷取互動畫面。'
      }
      if (store.tunnelPending) {
        return store.tunnelMode === 'quick'
          ? '正在取得 Cloudflare 公開網址，請稍候。'
          : '正在建立 VPS 連線與分享網址，請稍候。'
      }
      if (hasTunnelError) {
        return '公開連線建立失敗，你可以重新嘗試或先檢查網路。'
      }
      return '本機服務已啟動，尚未建立公開連線。'
    })(),
  )

  const tunnelLabel = $derived(
    (() => {
      switch (runtime.tunnel.status) {
        case 'starting': return '建立中'
        case 'online': return '已連線'
        case 'reconnecting': return '重新連線中'
        case 'error': return '發生錯誤'
        default: return '尚未建立'
      }
    })(),
  )

  const shortUrlLabel = $derived(
    (() => {
      if (runtime.shortUrl.status === 'ready') {
        return '已建立'
      }
      if (runtime.shortUrl.status === 'generating') {
        return '產生中'
      }
      if (runtime.shortUrl.status === 'error') {
        return '建立失敗'
      }
      return '尚未建立'
    })(),
  )

  const viewerNotice = $derived(
    store.tunnelMode !== 'quick' ? 'none' : viewerCountNotice(runtime.deviceCount),
  )

  const viewerNoticeText = $derived(
    (() => {
      const count = runtime.deviceCount
      if (viewerNotice === 'warning') {
        return `目前 ${count} 位觀眾在線，Quick Tunnel 可能已接近容量上限，強烈建議切換到 VPS 模式。`
      }
      if (viewerNotice === 'recommend') {
        return `目前 ${count} 位觀眾在線，建議切換到 VPS 模式以維持連線穩定。`
      }
      return `目前 ${count} 位觀眾在線，人數較多時可考慮切換到 VPS 模式。`
    })(),
  )

  const transportDetail = $derived(
    (() => {
      if (store.tunnelMode === 'quick') {
        return null
      }
      if (runtime.transport.vps === 'online') {
        const parts: string[] = []
        if (runtime.transport.p2pCount > 0) {
          parts.push(`P2P ${runtime.transport.p2pCount}`)
        }
        parts.push(`Relay ${runtime.transport.relayCount}`)
        if (runtime.transport.fallbackCount > 0) {
          parts.push(`中繼備援 ${runtime.transport.fallbackCount}`)
        }
        return parts.join(' · ')
      }
      if (runtime.transport.vps === 'connecting') {
        return '正在連線 Relay 服務…'
      }
      if (runtime.transport.vps === 'reconnecting') {
        return 'Relay 連線中斷，正在重新連線…'
      }
      return null
    })(),
  )

  async function onTunnelModeChange(event: Event): Promise<void> {
    const value = (event.currentTarget as HTMLSelectElement).value
    if (!isConnectionMode(value)) {
      return
    }
    await store.setTunnelMode(value)
  }

  let tipsOpen = $state(false)
  let tipsButton = $state<HTMLButtonElement | null>(null)
  let tipsPanel = $state<HTMLElement | null>(null)

  function toggleTips(): void {
    tipsOpen = !tipsOpen
  }

  function closeTips(): void {
    tipsOpen = false
  }

  function onTipsKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !tipsOpen) {
      return
    }
    closeTips()
    tipsButton?.focus()
  }

  function onDocumentPointerDown(event: PointerEvent): void {
    if (!tipsOpen) {
      return
    }
    const target = event.target as Node
    if (tipsPanel?.contains(target) || tipsButton?.contains(target)) {
      return
    }
    closeTips()
  }

  async function onPrimaryAction(): Promise<void> {
    if (!store.serviceRunning) {
      await store.startService()
      return
    }
    if (!store.tunnelOnline) {
      await store.startTunnel()
    }
  }

  onMount(() => {
    document.addEventListener('pointerdown', onDocumentPointerDown)
    document.addEventListener('keydown', onTipsKeydown)
    return () => {
      document.removeEventListener('pointerdown', onDocumentPointerDown)
      document.removeEventListener('keydown', onTipsKeydown)
    }
  })
</script>

<div class="page settings-page">
  <header class="settings-head">
    <div class="settings-head-copy">
      <h1 class="page-title">
        設定
      </h1>
      <p class="page-subtitle">
        啟動直播互動服務、分享觀眾連線，並把互動畫面加進 OBS。
      </p>
    </div>
    <StatusPill tone={overall.tone} label={overall.label} />
  </header>

  {#if displayError}
    <div class="alert" role="alert">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7" />
        <path d="M12 7.5v5.2M12 16.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      </svg>
      <span>{displayError}</span>
    </div>
  {/if}

  <section class="connection-section" aria-label="直播連線">
    <div class="connection-bar" aria-live="polite">
      <div class="connection-info">
        <p class="connection-value">
          {store.serviceRunning ? (store.tunnelOnline ? '互動服務已就緒' : '互動服務運行中') : '互動服務未啟動'}
        </p>
        <p class="connection-meta">
          {serviceDetail}
        </p>
      </div>

      <div class="connection-actions">
        {#if !store.serviceRunning}
          <button class="btn primary" type="button" disabled={store.busy || store.servicePending} onclick={() => void store.startService()}>
            {runtime.service.status === 'starting' ? '啟動中…' : '啟動服務'}
          </button>
        {:else}
          {#if !store.tunnelOnline && !store.tunnelPending}
            <button
              class="btn primary" type="button" disabled={store.busy}
              onclick={() => void onPrimaryAction()}
            >
              建立公開連線
            </button>
          {/if}
          {#if store.tunnelOnline || store.tunnelPending || hasTunnelError}
            <button class="btn" type="button" disabled={store.busy} onclick={() => void store.restartTunnel()}>
              重新建立連線
            </button>
          {/if}
          <button class="btn ghost" type="button" disabled={store.busy} onclick={() => void store.stopService()}>
            停止服務
          </button>
        {/if}
      </div>
    </div>

    <ul class="status-line" aria-label="服務狀態">
      <li>
        <span class="status-label">本機服務</span>
        <span class="status-value">{serviceLabel}</span>
      </li>
      <li>
        <span class="status-label">公開連線</span>
        <span class="status-value">{tunnelLabel}</span>
      </li>
      {#if transportDetail}
        <li>
          <span class="status-label">傳輸</span>
          <span class="status-value">{transportDetail}</span>
        </li>
      {/if}
      {#if isQuickMode}
        <li>
          <span class="status-label">短網址</span>
          <span class="status-value">{shortUrlLabel}</span>
        </li>
      {/if}
      <li class="status-devices">
        {runtime.deviceCount} 位觀眾在線
      </li>
    </ul>

    {#if viewerNotice !== 'none'}
      <p class="viewer-notice" data-level={viewerNotice} role="status">
        {viewerNoticeText}
      </p>
    {/if}
  </section>

  <div class="grid settings-grid">
    <section class="panel share-panel">
      <div class="panel-head">
        <h2 class="panel-title">
          觀眾連線
        </h2>
        <label class="tunnel-mode">
          <span class="tunnel-mode-label">連線模式</span>
          <select
            class="tunnel-mode-select" value={store.tunnelMode} disabled={store.busy || store.servicePending}
            aria-describedby="tunnel-mode-hint" onchange={onTunnelModeChange}
          >
            <option value="quick">一般模式（建議 150 人以下）</option>
            <option value="vps-p2p" disabled={!store.relayAvailable}>P2P 模式（最多 500 人，直連會增加電腦負擔）</option>
            <option value="vps-relay" disabled={!store.relayAvailable}>中繼模式（至少 1,000 人目標，經伺服器轉發，可能增加延遲）</option>
          </select>
        </label>
      </div>

      <p class="mode-hint" id="tunnel-mode-hint">
        {modeHint}
      </p>

      <!-- Single audience entry: QR and displayed URL both come from
           interactionJoinUrl (interaction page, which also embeds the
           light-stick). The stick-only join URL is no longer shown here
           so hosts cannot share the wrong page. -->
      <QrPanel
        online={store.tunnelOnline} pending={store.tunnelPending} stopped={!store.serviceRunning}
        error={hasTunnelError ? tunnelError : null} url={store.interactionJoinUrl} image={store.interactionQrCode} shortUrl={runtime.shortUrl}
        shortUrlEnabled={isQuickMode} shortBusy={store.busy} resolveUrl={() => Promise.resolve(store.interactionJoinUrl)}
        onrestart={() => void store.restartTunnel()}
        onsettings={() => void store.startTunnel()}
        ongenerateShort={() => void store.generateShortUrl(runtime.shortUrl.status === 'ready')}
      />
    </section>

    <ObsGuide />
  </div>

  <div class="tips-dock">
    <button
      bind:this={tipsButton} class="tips-button" type="button" aria-label="分享小提醒" aria-expanded={tipsOpen}
      aria-controls="share-tips" onclick={toggleTips}
    >
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6" />
        <path d="M9.7 9.6a2.4 2.4 0 0 1 4.7.6c0 1.5-2.4 1.9-2.4 3.4" stroke="currentColor" stroke-width="1.6"
          stroke-linecap="round"
        />
        <path d="M12 16.6v.1" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />
      </svg>
    </button>

    {#if tipsOpen}
      <div bind:this={tipsPanel} id="share-tips" class="tips-popover" role="dialog" aria-label="分享小提醒">
        <div class="tips-head">
          <p class="tips-title">
            分享小提醒
          </p>
          <button class="tips-close" type="button" aria-label="關閉分享小提醒" onclick={closeTips}>
            <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="m3 3 6 6M9 3 3 9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>
        </div>
        <ul>
          <li>公開網址是臨時的，重新建立連線後會改變，請重新分享。</li>
          {#if isQuickMode}
            <li>
              短網址只在目前服務期間有效，停止服務後會失效。
            </li>
          {/if}
          {#if isQuickMode}
            <li>
              短網址服務暫時無法使用時，原網址仍可正常加入互動。
            </li>
          {/if}
        </ul>
      </div>
    {/if}
  </div>
</div>

<style>
  .settings-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding-block: 22px;
  }

  @supports (justify-content: safe center) {
    .settings-page {
      justify-content: safe center;
    }
  }

  .settings-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }

  .settings-head-copy {
    min-width: 0;
  }

  .connection-section {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  .connection-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 18px;
    padding: 13px 16px;
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }

  .connection-info {
    min-width: 0;
  }

  .connection-value {
    font-size: var(--fs-base);
    font-weight: 700;
  }

  .connection-meta {
    overflow: hidden;
    margin-top: 1px;
    color: var(--muted);
    font-size: var(--fs-xs);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .connection-actions {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    gap: 8px;
  }

  .status-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 16px;
    padding: 0 3px;
    color: var(--muted);
    font-size: var(--fs-xs);
    list-style: none;
  }

  .status-line li {
    display: inline-flex;
    align-items: baseline;
    gap: 5px;
  }

  .status-label {
    color: var(--muted);
  }

  .status-value {
    color: var(--text-soft);
    font-weight: 650;
  }

  .status-devices {
    margin-left: auto;
  }

  .viewer-notice {
    padding: 7px 11px;
    border: 1px solid var(--warn);
    border-radius: var(--radius);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: var(--fs-xs);
    line-height: 1.55;
  }

  .viewer-notice[data-level="warning"] {
    border-color: var(--danger);
    background: var(--danger-soft);
    color: var(--danger);
  }

  .mode-hint {
    margin: -4px 0 14px;
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.6;
    white-space: pre-line;
  }

  .tunnel-mode {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--muted);
    font-size: var(--fs-xs);
  }

  .tunnel-mode-label {
    white-space: nowrap;
  }

  .tunnel-mode-select {
    padding: 4px 8px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-sm);
    background: var(--input-bg);
    color: var(--text-soft);
    font: inherit;
  }

  .tunnel-mode-select:disabled {
    background: var(--disabled-bg);
    color: var(--disabled-ink);
  }

  .settings-grid {
    grid-template-columns: minmax(0, 1.12fr) minmax(0, 0.88fr);
    align-items: stretch;
  }

  .share-panel {
    display: flex;
    flex-direction: column;
  }

  .share-panel .panel-head {
    margin-bottom: 14px;
  }

  .share-panel .panel-title {
    font-size: var(--fs-base);
  }

  .tips-dock {
    position: fixed;
    right: 18px;
    bottom: 14px;
    z-index: 40;
  }

  .tips-button {
    display: grid;
    width: 30px;
    height: 30px;
    place-items: center;
    border: 1px solid var(--line-strong);
    border-radius: 50%;
    background: var(--surface);
    color: var(--muted);
  }

  .tips-button:hover,
  .tips-button[aria-expanded="true"] {
    border-color: var(--accent-line);
    color: var(--accent-strong);
  }

  .tips-button svg {
    width: 17px;
    height: 17px;
  }

  .tips-popover {
    position: absolute;
    right: 0;
    bottom: calc(100% + 8px);
    width: min(320px, calc(100vw - 36px));
    padding: 12px 14px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius);
    background: var(--dialog);
    box-shadow: var(--shadow-md);
    color: var(--text-soft);
    font-size: var(--fs-xs);
    line-height: 1.65;
  }

  .tips-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 6px;
  }

  .tips-title {
    color: var(--text);
    font-size: var(--fs-sm);
    font-weight: 700;
  }

  .tips-close {
    display: grid;
    width: 22px;
    height: 22px;
    place-items: center;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
  }

  .tips-close:hover {
    background: var(--surface-2);
    color: var(--text);
  }

  .tips-close svg {
    width: 11px;
    height: 11px;
  }

  .tips-popover ul {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-left: 15px;
  }

  @media (max-width: 900px) {
    .connection-bar {
      align-items: flex-start;
      flex-direction: column;
      gap: 12px;
    }

    .settings-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
