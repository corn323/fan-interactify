<script lang="ts">
  import type { ShortUrlState } from '../lib/types'

  interface Props {
    online: boolean
    pending: boolean
    stopped: boolean
    error: string | null
    url: string | null
    image: string | null
    shortUrl: ShortUrlState
    shortUrlEnabled?: boolean
    shortBusy: boolean
    resolveUrl?: () => Promise<string | null>
    onrestart: () => void
    onsettings: () => void
    ongenerateShort: () => void
  }

  let {
    online,
    pending,
    stopped,
    error,
    url,
    image,
    shortUrl,
    shortUrlEnabled = true,
    shortBusy,
    resolveUrl,
    onrestart,
    onsettings,
    ongenerateShort,
  }: Props = $props()

  let copied = $state<string | null>(null)
  let originalUrl = $state<string | null>(null)
  let copiedTimer = 0

  const showSpinner = $derived(pending || (online && !image))
  const shortReady = $derived(shortUrlEnabled && shortUrl.status === 'ready' && Boolean(shortUrl.url))
  const shortGenerating = $derived(shortBusy || shortUrl.status === 'generating')

  $effect(() => {
    void (async () => {
      if (!online || !resolveUrl) {
        originalUrl = null
        return
      }
      originalUrl = await resolveUrl()
    })()
  })

  async function writeClipboard(value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
    }
    catch {
      const input = document.createElement('textarea')
      input.value = value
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
  }

  async function copy(key: string, value: string | null | undefined): Promise<void> {
    if (!value) {
      return
    }
    await writeClipboard(value)
    copied = key
    window.clearTimeout(copiedTimer)
    copiedTimer = window.setTimeout(() => {
      copied = null
    }, 1800)
  }
</script>

<div class="qr-layout">
  <div class="qr-frame">
    {#if online && image}
      <img src={image} alt="觀眾連線 QR Code" />
    {:else if showSpinner}
      <div class="qr-placeholder">
        <span class="qr-spinner"></span>
      </div>
    {:else}
      <div class="qr-placeholder">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
          <rect x="14.5" y="3.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
          <rect x="3.5" y="14.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
          <path
            d="M14.5 14.5h2.6v2.6h-2.6zM18.9 18.9h1.6v1.6h-1.6zM14.5 20.5h2.6M20.5 14.5v2.6" stroke="currentColor"
            stroke-width="1.5" stroke-linecap="round"
          />
        </svg>
        <span>服務啟動後，這裡會出現 QR Code</span>
      </div>
    {/if}
  </div>

  <div class="qr-info">
    {#if error}
      <h3>無法建立公開連線</h3>
      <p>{error}</p>
      <div class="qr-actions">
        <button class="btn sm primary" type="button" onclick={onrestart}>
          重新嘗試
        </button>
        <button class="btn sm ghost" type="button" onclick={onsettings}>
          查看建議
        </button>
      </div>
    {:else if stopped}
      <h3>服務尚未啟動</h3>
      <p>按下「啟動服務」後<br />觀眾就能透過 QR Code 加入互動</p>
    {:else if online}
      <h3>觀眾掃描後即可加入</h3>
      <p>手機開啟頁面後，請允許「動作與方向」權限。</p>

      {#if shortReady}
        <div class="share-field">
          <span class="share-label">短網址（分享用）</span>
          <div class="share-url short" title={shortUrl.url ?? ''}>
            {shortUrl.url}
          </div>
        </div>
      {/if}

      <div class="share-field">
        <br />
        <span class="share-label">{shortReady ? '原網址（含驗證碼）' : '分享網址（含驗證碼），覺得醜可以用下方短網址服務'}</span>
        <div class="share-url" title={originalUrl ?? ''}>
          {originalUrl ?? url}
        </div>
      </div>

      {#if shortUrlEnabled && shortUrl.status === 'error'}
        <p class="share-error">
          {shortUrl.error} 你仍然可以複製上面的原網址分享。
        </p>
      {/if}

      <div class="share-actions">
        {#if shortReady}
          <button
            class="btn sm primary" type="button" disabled={copied === 'short'}
            onclick={() => void copy('short', shortUrl.url)}
          >
            {copied === 'short' ? '已複製短網址' : '複製短網址'}
          </button>
        {:else}
          <button
            class="btn sm primary" type="button" disabled={copied === 'original'}
            onclick={() => void copy('original', originalUrl ?? url)}
          >
            {copied === 'original' ? '已複製網址' : '複製網址'}
          </button>
        {/if}
        {#if shortUrlEnabled}
          <button
            class="btn sm" type="button" disabled={shortGenerating}
            onclick={ongenerateShort}
          >
            {shortGenerating
              ? '產生中…'
              : shortReady
                ? '重新產生短網址'
                : shortUrl.status === 'error'
                  ? '重試短網址'
                  : '產生短網址'}
          </button>
        {/if}
        {#if shortReady}
          <button
            class="btn sm ghost" type="button" disabled={copied === 'original'}
            onclick={() => void copy('original', originalUrl ?? url)}
          >
            {copied === 'original' ? '已複製原網址' : '複製原網址'}
          </button>
        {/if}
      </div>
    {:else}
      <h3>正在建立公開連線…</h3>
      <p>首次啟動可能需要幾秒鐘，請稍候。</p>
      <div class="share-url">
        請保持網路暢通
      </div>
    {/if}
  </div>
</div>
