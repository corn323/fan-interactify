import type { WavingItemPreset } from './settings'

export interface DisplayPayload {
  preset: WavingItemPreset
  color: string
  size: number
  swingAmplitude: number
  imageUrl: string
  version: number
}
