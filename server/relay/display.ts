import type { DisplayPayload } from '../../types/display'

export type StoredDisplay = Omit<DisplayPayload, 'imageUrl'>

export const DEFAULT_STORED_DISPLAY: StoredDisplay = {
  preset: 'classic',
  color: '#7dd3fc',
  size: 1,
  swingAmplitude: 1,
  version: 1,
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value)
  if (!Number.isFinite(number)) {
    return fallback
  }
  return Math.max(min, Math.min(max, number))
}

export function normalizeDisplay(value: unknown): StoredDisplay | null {
  if (!value || typeof value !== 'object') {
    return null
  }
  const record = value as Record<string, unknown>
  const preset = record.preset === 'custom'
    ? 'custom'
    : 'classic'
  const color = typeof record.color === 'string' && /^#[0-9a-f]{6}$/i.test(record.color)
    ? record.color
    : DEFAULT_STORED_DISPLAY.color
  return {
    preset,
    color,
    size: clampNumber(record.size, 0.5, 1.8, 1),
    swingAmplitude: clampNumber(record.swingAmplitude, 0.4, 1.8, 1),
    version: Math.max(1, Math.floor(clampNumber(record.version, 1, Number.MAX_SAFE_INTEGER, 1))),
  }
}

export function publicDisplay(sessionId: string, display: StoredDisplay, hasAsset: boolean): DisplayPayload {
  return {
    ...display,
    imageUrl: hasAsset
      ? `/v1/sessions/${sessionId}/asset?v=${display.version}`
      : '/lightStick.png',
  }
}
