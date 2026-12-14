<script lang="ts">
  import { untrack } from 'svelte'
  import type { RendererWavingItemAsset, WavingItemPreset, WavingItemSettings } from '../lib/types'
  import { store } from '../lib/store.svelte'

  let asset = $state<RendererWavingItemAsset | null>(null)
  let draft = $state<WavingItemSettings>({ ...store.settings.wavingItem })
  // JSON of the wavingItem value last known to be in sync with the store.
  // Plain (non-reactive) on purpose: the sync effect below must react to
  // *store* changes only, never to local draft edits. Reading `draft`
  // inside the effect would re-trigger it on every slider tick and snap
  // the slider back to the stored value while the user is dragging.
  let syncedJson = JSON.stringify(store.settings.wavingItem)
  let importing = $state(false)
  let importError = $state<string | null>(null)

  const presets: ReadonlyArray<{ id: WavingItemPreset, label: string }> = [
    { id: 'classic', label: '經典螢光棒' },
    { id: 'custom', label: '自訂圖片' },
  ]

  const swatches = [
    '#c58e9d',
    '#7dd3fc',
    '#d8b36a',
    '#8fc7ad',
    '#e9e2e4',
  ] as const

  const hasCustomAsset = $derived(Boolean(draft.customAssetId))
  const usingCustomImage = $derived(draft.preset === 'custom' && hasCustomAsset)
  const previewSrc = $derived(asset?.dataUrl ?? null)
  const previewStyle = $derived({
    '--preview-swing': `${(12 * draft.swingAmplitude).toFixed(1)}deg`,
    '--preview-size': draft.size.toFixed(2),
    '--preview-color': draft.color,
  } as Record<string, string>)
  const activeLabel = $derived(presets.find(item => item.id === draft.preset)?.label ?? '')

  async function refreshAsset(): Promise<void> {
    asset = await store.getWavingItemAsset()
  }

  // Mirror of Vue watchers: refresh asset on preset/asset change; sync draft
  // when settings change externally (without clobbering in-flight edits).
  $effect(() => {
    void store.settings.wavingItem.preset
    void store.settings.wavingItem.customAssetId
    void refreshAsset()
  })

  $effect(() => {
    const next = store.settings.wavingItem
    const nextJson = JSON.stringify(next)
    if (nextJson === syncedJson) {
      return
    }
    const previousSyncedJson = syncedJson
    syncedJson = nextJson
    // Adopt the external change only when the user has no in-flight edit;
    // a diverged draft (mid-drag on a slider / color picker) always wins
    // and is pushed to the store by persist() when the gesture commits.
    if (untrack(() => JSON.stringify(draft)) === previousSyncedJson) {
      draft = { ...next }
    }
  })

  function updateDraft(patch: Partial<WavingItemSettings>): void {
    draft = {
      ...draft,
      ...patch,
    }
  }

  async function persist(): Promise<void> {
    const next = await store.saveSettings({
      wavingItem: { ...draft },
    })
    if (next) {
      syncedJson = JSON.stringify(next.wavingItem)
    }
  }

  async function choosePreset(preset: WavingItemPreset): Promise<void> {
    if (preset === 'custom' && !hasCustomAsset) {
      await chooseImage()
      return
    }
    updateDraft({ preset })
    await persist()
  }

  async function chooseImage(): Promise<void> {
    if (importing) {
      return
    }
    importing = true
    importError = null
    try {
      const next = await store.importWavingItemImage()
      if (next) {
        draft = { ...next.wavingItem }
        syncedJson = JSON.stringify(next.wavingItem)
        await refreshAsset()
      }
    }
    catch (error) {
      importError = error instanceof Error
        ? error.message
        : '匯入圖片失敗，請重新選擇。'
    }
    finally {
      importing = false
    }
  }

  function pickColor(color: string): void {
    updateDraft({ color })
    void persist()
  }
</script>

<div class="waving-grid">
  <div class="preview-card">
    <div class="preview-stage" style={Object.entries(previewStyle).map(([k, v]) => `${k}: ${v}`).join('; ')}>
      <span class="preview-glow" aria-hidden="true"></span>
      {#if previewSrc}
        <img class="preview-stick" src={previewSrc} alt="" />
      {:else}
        <span class="preview-empty">應援物載入中…</span>
      {/if}
    </div>
    <div class="preview-meta">
      <p class="preview-name">
        {activeLabel}
      </p>
      <p class="preview-note">
        {usingCustomImage ? '自訂圖片保留原始色彩' : '預覽會同步到觀眾手機與 OBS'}
      </p>
    </div>
  </div>

  <div class="controls">
    <section class="control-block">
      <p class="control-label">
        應援物種類
      </p>
      <div class="preset-grid" role="group" aria-label="應援物種類">
        {#each presets as item (item.id)}
          <button
            type="button"
            class="preset"
            class:active={draft.preset === item.id}
            aria-pressed={draft.preset === item.id}
            disabled={importing}
            onclick={() => void choosePreset(item.id)}
          >
            {#if item.id === 'classic'}
              <svg class="preset-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M11 22h2M12 18v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
                <path d="M12 2v14" stroke="currentColor" stroke-width="4.4" stroke-linecap="round" opacity=".25" />
                <path d="M12 2v14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
              </svg>
            {:else}
              <svg class="preset-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <rect x="3.5" y="4.5" width="17" height="15" rx="2" stroke="currentColor" stroke-width="1.6" />
                <circle cx="9" cy="10" r="1.6" stroke="currentColor" stroke-width="1.4" />
                <path
                  d="m4.5 17 5-4.6 3.4 3 2.8-2.4 3.8 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            {/if}
            <span>{item.label}</span>
          </button>
        {/each}
      </div>
      {#if importError}
        <p class="control-error" role="alert">
          {importError}
        </p>
      {/if}
    </section>

    <section class="control-block">
      <div class="control-row">
        <div>
          <p class="control-label">
            {usingCustomImage ? '圖片' : '顏色'}
          </p>
          <p class="control-hint">
            {usingCustomImage ? '使用你上傳的原始圖片' : '套用到應援物與光暈'}
          </p>
        </div>
        {#if usingCustomImage}
          <button
            class="btn sm"
            type="button"
            disabled={importing}
            onclick={() => void chooseImage()}
          >
            {importing ? '匯入中…' : '更換圖片'}
          </button>
        {:else}
          <input
            class="color-input"
            type="color"
            value={draft.color}
            aria-label="應援物顏色"
            oninput={e => updateDraft({ color: (e.currentTarget as HTMLInputElement).value })}
            onchange={() => void persist()}
          />
        {/if}
      </div>
      {#if !usingCustomImage}
        <div class="swatch-row">
          {#each swatches as color (color)}
            <button
              class="swatch"
              type="button"
              class:active={draft.color === color}
              style={`background-color: ${color}`}
              aria-label={`套用顏色 ${color}`}
              onclick={() => pickColor(color)}
            ></button>
          {/each}
        </div>
        <button
          class="btn sm ghost import-button"
          type="button"
          disabled={importing}
          onclick={() => void chooseImage()}
        >
          {importing ? '匯入中…' : '匯入自訂圖片（PNG / WebP）'}
        </button>
      {/if}
    </section>

    <section class="control-block">
      <label class="field" for="waving-size">
        <span class="field-label">
          大小
          <span class="field-value">{draft.size.toFixed(1)}×</span>
        </span>
        <input
          id="waving-size"
          class="range"
          type="range"
          min="0.5"
          max="1.8"
          step="0.1"
          value={draft.size}
          oninput={e => updateDraft({ size: Number((e.currentTarget as HTMLInputElement).value) })}
          onchange={() => void persist()}
        />
      </label>

      <label class="field" for="waving-swing">
        <span class="field-label">
          揮舞幅度
          <span class="field-value">{Math.round(draft.swingAmplitude * 100)}%</span>
        </span>
        <input
          id="waving-swing"
          class="range"
          type="range"
          min="0.4"
          max="1.8"
          step="0.1"
          value={draft.swingAmplitude}
          oninput={e => updateDraft({ swingAmplitude: Number((e.currentTarget as HTMLInputElement).value) })}
          onchange={() => void persist()}
        />
      </label>

      <p class="control-hint">
        設定會立即同步到觀眾頁面與 OBS，不需要重新啟動服務。
      </p>
    </section>
  </div>
</div>

<style>
  .waving-grid {
    display: grid;
    grid-template-columns: minmax(0, 0.88fr) minmax(0, 1.12fr);
    gap: 16px;
    align-items: stretch;
  }

  .preview-card {
    display: flex;
    flex-direction: column;
    padding: 16px;
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }

  .preview-stage {
    position: relative;
    display: grid;
    flex: 1;
    min-height: 250px;
    place-items: center;
    overflow: hidden;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background:
      radial-gradient(circle at 50% 38%, color-mix(in srgb, var(--preview-color) 14%, transparent), transparent 62%),
      var(--surface-2);
  }

  .preview-glow {
    position: absolute;
    width: 62%;
    height: 48%;
    border-radius: 50%;
    background: radial-gradient(circle, color-mix(in srgb, var(--preview-color) 34%, transparent), transparent 70%);
    filter: blur(16px);
    transform: translateY(-12%);
    pointer-events: none;
  }

  .preview-stick {
    position: relative;
    width: auto;
    max-width: 72%;
    height: 200px;
    object-fit: contain;
    transform-origin: 50% 88%;
    animation: preview-sway 4.2s ease-in-out infinite;
    filter: drop-shadow(0 0 16px color-mix(in srgb, var(--preview-color) 40%, transparent));
    user-select: none;
    -webkit-user-drag: none;
    will-change: transform;
  }

  .preview-empty {
    color: var(--muted);
    font-size: var(--fs-xs);
  }

  @keyframes preview-sway {
    0%,
    100% {
      transform: rotate(calc(-1 * var(--preview-swing))) scale(var(--preview-size));
    }

    50% {
      transform: rotate(var(--preview-swing)) scale(var(--preview-size));
    }
  }

  .preview-meta {
    margin-top: 12px;
  }

  .preview-name {
    font-size: var(--fs-base);
    font-weight: 700;
  }

  .preview-note {
    margin-top: 2px;
    color: var(--muted);
    font-size: var(--fs-xs);
  }

  .controls {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);
  }

  .control-block {
    padding: 16px 18px;
  }

  .control-block + .control-block {
    border-top: 1px solid var(--line);
  }

  .control-label {
    font-size: var(--fs-base);
    font-weight: 700;
  }

  .control-hint {
    margin-top: 3px;
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.65;
  }

  .control-error {
    margin-top: 8px;
    color: var(--danger);
    font-size: var(--fs-xs);
  }

  .preset-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin-top: 10px;
  }

  .preset {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 10px 6px 9px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--muted);
    font-size: var(--fs-xs);
    font-weight: 650;
    line-height: 1.3;
    text-align: center;
    transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
  }

  .preset:hover:not(:disabled) {
    border-color: var(--line-strong);
    color: var(--text);
  }

  .preset.active {
    border-color: var(--accent-line);
    background: var(--accent-soft);
    color: var(--accent-strong);
  }

  .preset-icon {
    width: 21px;
    height: 21px;
  }

  .control-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
  }

  .color-input {
    width: 44px;
    height: 30px;
    padding: 2px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-sm);
    background: var(--input-bg);
    cursor: pointer;
  }

  .swatch-row {
    display: flex;
    flex-wrap: wrap;
    gap: 9px;
    margin-top: 11px;
  }

  .swatch {
    width: 22px;
    height: 22px;
    border: 2px solid var(--surface);
    border-radius: 50%;
    box-shadow: 0 0 0 1px var(--line-strong);
  }

  .swatch.active {
    box-shadow: 0 0 0 2px var(--accent-strong);
  }

  .import-button {
    margin-top: 9px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .field + .field {
    margin-top: 12px;
  }

  .field-label {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    color: var(--text-soft);
    font-size: var(--fs-sm);
    font-weight: 650;
  }

  .field-value {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }

  .range {
    width: 100%;
    height: 20px;
    accent-color: var(--accent-strong);
    cursor: pointer;
  }

  @media (max-width: 1020px) {
    .waving-grid {
      grid-template-columns: 1fr;
    }

    .preview-stage {
      min-height: 220px;
    }
  }

  @media (max-height: 690px) {
    .preview-stage {
      min-height: 190px;
    }

    .preview-stick {
      height: 170px;
    }

    .control-block {
      padding: 13px 16px;
    }
  }
</style>
