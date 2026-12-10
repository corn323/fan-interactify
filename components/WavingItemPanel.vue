<script setup lang="ts">
import type { RendererWavingItemAsset, WavingItemPreset, WavingItemSettings } from '~/types/settings'
import { computed, onMounted, ref, watch } from 'vue'
import { useAppBridge } from '~/plugins/appBridge'

const {
  settings,
  saveSettings,
  getWavingItemAsset,
  importWavingItemImage,
} = useAppBridge()

const asset = ref<RendererWavingItemAsset | null>(null)
const draft = ref<WavingItemSettings>({ ...settings.value.wavingItem })
const importing = ref(false)
const importError = ref<string | null>(null)

const presets: ReadonlyArray<{ id: WavingItemPreset, label: string }> = [
  { id: 'classic', label: '經典螢光棒' },
  { id: 'heart', label: '愛心應援棒' },
  { id: 'star', label: '星星魔法棒' },
  { id: 'fan', label: '應援扇' },
  { id: 'custom', label: '自訂圖片' },
]

const swatches = [
  '#c58e9d',
  '#7dd3fc',
  '#d8b36a',
  '#8fc7ad',
  '#e9e2e4',
] as const

const hasCustomAsset = computed(() => Boolean(draft.value.customAssetId))
const usingCustomImage = computed(() => draft.value.preset === 'custom' && hasCustomAsset.value)

const previewSrc = computed(() => {
  const current = asset.value
  if (!current) {
    return null
  }
  if (current.kind === 'image') {
    return current.dataUrl
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg.replaceAll('{{color}}', draft.value.color))}`
})

const previewStyle = computed(() => ({
  '--preview-swing': `${(12 * draft.value.swingAmplitude).toFixed(1)}deg`,
  '--preview-size': draft.value.size.toFixed(2),
  '--preview-color': draft.value.color,
}))

const activeLabel = computed(() => presets.find(item => item.id === draft.value.preset)?.label ?? '')

async function refreshAsset(): Promise<void> {
  asset.value = await getWavingItemAsset()
}

watch(
  () => [settings.value.wavingItem.preset, settings.value.wavingItem.customAssetId] as const,
  () => {
    void refreshAsset()
  },
)

watch(settings, () => {
  const next = settings.value.wavingItem
  if (JSON.stringify(next) !== JSON.stringify(draft.value)) {
    draft.value = { ...next }
  }
}, { deep: true })

function updateDraft(patch: Partial<WavingItemSettings>): void {
  draft.value = {
    ...draft.value,
    ...patch,
  }
}

async function persist(): Promise<void> {
  await saveSettings({
    wavingItem: { ...draft.value },
  })
}

async function choosePreset(preset: WavingItemPreset): Promise<void> {
  if (preset === 'custom' && !hasCustomAsset.value) {
    await chooseImage()
    return
  }
  updateDraft({ preset })
  await persist()
}

async function chooseImage(): Promise<void> {
  if (importing.value) {
    return
  }
  importing.value = true
  importError.value = null
  try {
    const next = await importWavingItemImage()
    if (next) {
      draft.value = { ...next.wavingItem }
      await refreshAsset()
    }
  }
  catch (error) {
    importError.value = error instanceof Error
      ? error.message
      : '匯入圖片失敗，請重新選擇。'
  }
  finally {
    importing.value = false
  }
}

function pickColor(color: string): void {
  updateDraft({ color })
  void persist()
}

onMounted(() => {
  void refreshAsset()
})
</script>

<template>
  <div class="waving-grid">
    <div class="preview-card">
      <div class="preview-stage" :style="previewStyle">
        <span class="preview-glow" aria-hidden="true" />
        <img v-if="previewSrc" class="preview-stick" :src="previewSrc" alt="">
        <span v-else class="preview-empty">應援物載入中…</span>
      </div>
      <div class="preview-meta">
        <p class="preview-name">
          {{ activeLabel }}
        </p>
        <p class="preview-note">
          {{ usingCustomImage ? '自訂圖片保留原始色彩' : '預覽會同步到觀眾手機與 OBS' }}
        </p>
      </div>
    </div>

    <div class="controls">
      <div class="control-block">
        <p class="control-label">
          應援物種類
        </p>
        <div class="preset-grid" role="group" aria-label="應援物種類">
          <button
            v-for="item in presets"
            :key="item.id"
            class="preset"
            type="button"
            :aria-pressed="draft.preset === item.id"
            :class="{ active: draft.preset === item.id }"
            :disabled="importing"
            @click="choosePreset(item.id)"
          >
            <svg v-if="item.id === 'classic'" class="preset-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M11 22h2M12 18v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
              <path d="M12 2v14" stroke="currentColor" stroke-width="4.4" stroke-linecap="round" opacity=".25" />
              <path d="M12 2v14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
            </svg>
            <svg v-else-if="item.id === 'heart'" class="preset-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M12 20.3 4.9 13.4A4.7 4.7 0 0 1 12 7a4.7 4.7 0 0 1 7.1 6.4Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
            </svg>
            <svg v-else-if="item.id === 'star'" class="preset-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="m12 3.6 2.5 5.4 5.9.7-4.4 4 1.2 5.8L12 16.6l-5.2 2.9 1.2-5.8-4.4-4 5.9-.7Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
            </svg>
            <svg v-else-if="item.id === 'fan'" class="preset-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="10" r="6.6" stroke="currentColor" stroke-width="1.6" />
              <path d="M12 3.4v13.2M5.4 10h13.2M7.3 5.3l9.4 9.4M16.7 5.3l-9.4 9.4" stroke="currentColor" stroke-width="1" opacity=".55" />
              <path d="M12 16.6V22" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
            <svg v-else class="preset-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="3.5" y="4.5" width="17" height="15" rx="2" stroke="currentColor" stroke-width="1.6" />
              <circle cx="9" cy="10" r="1.6" stroke="currentColor" stroke-width="1.4" />
              <path d="m4.5 17 5-4.6 3.4 3 2.8-2.4 3.8 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>{{ item.label }}</span>
          </button>
        </div>
        <p v-if="importError" class="control-error" role="alert">
          {{ importError }}
        </p>
      </div>

      <div class="control-block">
        <div class="control-row">
          <div>
            <p class="control-label">
              {{ usingCustomImage ? '圖片' : '顏色' }}
            </p>
            <p class="control-hint">
              {{ usingCustomImage ? '使用你上傳的原始圖片' : '套用到應援物與光暈' }}
            </p>
          </div>
          <button
            v-if="usingCustomImage"
            class="btn sm"
            type="button"
            :disabled="importing"
            @click="chooseImage"
          >
            {{ importing ? '匯入中…' : '更換圖片' }}
          </button>
          <input
            v-else
            class="color-input"
            type="color"
            :value="draft.color"
            aria-label="應援物顏色"
            @input="updateDraft({ color: ($event.target as HTMLInputElement).value })"
            @change="persist"
          >
        </div>
        <div v-if="!usingCustomImage" class="swatch-row">
          <button
            v-for="color in swatches"
            :key="color"
            class="swatch"
            type="button"
            :class="{ active: draft.color === color }"
            :style="{ backgroundColor: color }"
            :aria-label="`套用顏色 ${color}`"
            @click="pickColor(color)"
          />
        </div>
        <button
          v-if="!usingCustomImage"
          class="btn sm ghost import-button"
          type="button"
          :disabled="importing"
          @click="chooseImage"
        >
          {{ importing ? '匯入中…' : '匯入自訂圖片（PNG / WebP）' }}
        </button>
      </div>

      <div class="control-block">
        <label class="field" for="waving-size">
          <span class="field-label">
            大小
            <span class="field-value">{{ draft.size.toFixed(1) }}×</span>
          </span>
          <input
            id="waving-size"
            class="range"
            type="range"
            min="0.5"
            max="1.8"
            step="0.1"
            :value="draft.size"
            @input="updateDraft({ size: Number(($event.target as HTMLInputElement).value) })"
            @change="persist"
          >
        </label>

        <label class="field" for="waving-swing">
          <span class="field-label">
            揮舞幅度
            <span class="field-value">{{ Math.round(draft.swingAmplitude * 100) }}%</span>
          </span>
          <input
            id="waving-swing"
            class="range"
            type="range"
            min="0.4"
            max="1.8"
            step="0.1"
            :value="draft.swingAmplitude"
            @input="updateDraft({ swingAmplitude: Number(($event.target as HTMLInputElement).value) })"
            @change="persist"
          >
        </label>

        <p class="control-hint">
          設定會立即同步到觀眾頁面與 OBS，不需要重新啟動服務。
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.waving-grid {
  display: grid;
  grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr);
  gap: 20px;
  align-items: stretch;
}

.preview-card {
  display: flex;
  flex-direction: column;
  padding: 18px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow-sm);
}

.preview-stage {
  position: relative;
  display: grid;
  flex: 1;
  min-height: 268px;
  place-items: center;
  overflow: hidden;
  border-radius: var(--radius);
  background: var(--surface-2);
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
  height: 210px;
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
  font-size: 12.5px;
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
  font-size: 13.5px;
  font-weight: 700;
}

.preview-note {
  margin-top: 2px;
  color: var(--muted);
  font-size: 12px;
}

.controls {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.control-block {
  padding: 18px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface);
  box-shadow: var(--shadow-sm);
}

.control-label {
  font-size: 13px;
  font-weight: 700;
}

.control-hint {
  margin-top: 3px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}

.control-error {
  margin-top: 10px;
  color: var(--danger);
  font-size: 12px;
}

.preset-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
  margin-top: 12px;
}

.preset {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  padding: 12px 6px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface-2);
  color: var(--muted);
  font-size: 11.5px;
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
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.preset-icon {
  width: 22px;
  height: 22px;
}

.control-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}

.color-input {
  width: 44px;
  height: 32px;
  padding: 2px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--input-bg);
  cursor: pointer;
}

.swatch-row {
  display: flex;
  flex-wrap: wrap;
  gap: 9px;
  margin-top: 12px;
}

.swatch {
  width: 24px;
  height: 24px;
  border: 2px solid var(--surface);
  border-radius: 50%;
  box-shadow: 0 0 0 1px var(--line-strong);
}

.swatch.active {
  box-shadow: 0 0 0 2px var(--accent);
}

.import-button {
  margin-top: 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.field + .field {
  margin-top: 14px;
}

.field-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  color: var(--text-soft);
  font-size: 12.5px;
  font-weight: 650;
}

.field-value {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.range {
  width: 100%;
  height: 22px;
  accent-color: var(--accent);
  cursor: pointer;
}

@media (max-width: 1020px) {
  .waving-grid {
    grid-template-columns: 1fr;
  }

  .preview-stage {
    min-height: 230px;
  }
}

@media (max-width: 560px) {
  .preset-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
