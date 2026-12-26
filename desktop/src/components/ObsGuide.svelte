<script lang="ts">
  const STICKS_URL = 'http://localhost:3001/interactionPage/?layer=sticks'
  const QR_URL = 'http://localhost:3001/interactionPage/?layer=qr'
  const INTERACTION_URL = 'http://127.0.0.1:3002/interactivePage/'
  const LEGACY_URL = 'http://localhost:3001/interactionPage'
  let copied = $state<string | null>(null)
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
    copied = key
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      copied = null
    }, 1800)
  }
</script>

<section id="obs" class="panel obs-panel" aria-labelledby="obs-heading">
  <div class="panel-head">
    <h2 id="obs-heading" class="panel-title">
      OBS 設定
    </h2>
      <span class="panel-hint">三個透明來源</span>
  </div>

  <div class="obs-source">
    <div class="obs-source-head">
      <span class="obs-source-name">QR Code 來源（掃描後開啟觀眾互動頁，含螢光棒）</span>
      <span class="obs-spec-value">360 × 360</span>
    </div>
    <div class="obs-url-row">
      <code>{QR_URL}</code>
      <button class="btn sm" type="button" onclick={() => void copy('qr', QR_URL)}>
        {copied === 'qr' ? '已複製' : '複製'}
      </button>
    </div>
  </div>

  <div class="obs-source">
    <div class="obs-source-head">
      <span class="obs-source-name">螢光棒來源</span>
      <span class="obs-spec-value">1920 × 1080</span>
    </div>
    <div class="obs-url-row">
      <code>{STICKS_URL}</code>
      <button class="btn sm" type="button" onclick={() => void copy('sticks', STICKS_URL)}>
        {copied === 'sticks' ? '已複製' : '複製'}
      </button>
    </div>
  </div>

  <div class="obs-source">
    <div class="obs-source-head">
      <span class="obs-source-name">互動圖層來源（題目・反應・目標）</span>
      <span class="obs-spec-value">1920 × 1080</span>
    </div>
    <div class="obs-url-row">
      <code>{INTERACTION_URL}</code>
      <button class="btn sm" type="button" onclick={() => void copy('interaction', INTERACTION_URL)}>
        {copied === 'interaction' ? '已複製' : '複製'}
      </button>
    </div>
  </div>

  <p class="obs-specs">
    <span><span class="obs-spec-label">背景</span> <span class="obs-spec-value">透明</span></span>
    <span><span class="obs-spec-label">來源</span> <span class="obs-spec-value">三個瀏覽器來源</span></span>
  </p>

  <ol class="obs-steps">
    <li>在 OBS 新增三個「瀏覽器」來源，分別貼上網址；互動圖層與螢光棒圖層設為 1920 × 1080，背景保持透明。</li>
    <li>觀眾網址只用於 QR / 分享，不要貼到 OBS 來源；OBS 只貼本區的三個本機網址。</li>
    <li>三個來源可自由移動、縮放、顯示或隱藏；QR Code 請避免縮得太小。</li>
    <li>需要更新畫面時，對來源按「重新整理」，不需重啟服務。</li>
  </ol>

  <p class="obs-note">
    舊的合併網址 <code>{LEGACY_URL}</code> 仍可使用。
    網址只在本機使用；若 OBS 顯示「本機連線中斷」，請確認桌面程式的服務仍在運行。
  </p>
</section>

<style>
  .obs-panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px;
    scroll-margin-top: 14px;
  }

  .obs-panel .panel-head {
    margin-bottom: 2px;
  }

  .obs-panel .panel-title {
    font-size: var(--fs-base);
  }

  .obs-source {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .obs-source-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    color: var(--muted);
    font-size: 11.5px;
  }

  .obs-source-name {
    color: var(--text-soft);
    font-weight: 650;
  }

  .obs-url-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .obs-url-row code {
    flex: 1;
    min-width: 0;
    padding: 5px 9px;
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
    font-size: 12px;
    line-height: 1.65;
  }

  .obs-note code {
    color: var(--text-soft);
    word-break: break-all;
  }
</style>
