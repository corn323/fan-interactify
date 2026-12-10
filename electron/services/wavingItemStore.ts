import type { Buffer } from 'node:buffer'
import type { RendererWavingItemAsset, WavingItemPreset, WavingItemSettings } from '../../types/settings'
import type { WavingItemImageType } from './imageValidation'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { validateWavingItemImage } from './imageValidation'

export interface DisplaySnapshot {
  preset: WavingItemPreset
  color: string
  size: number
  swingAmplitude: number
  imageUrl: string
  version: number
}

export interface WavingItemAsset {
  file: string
  contentType: string
}

export interface WavingItemStoreOptions {
  publicDir: string
  assetsDir: string
  getSettings: () => WavingItemSettings
}

const CUSTOM_ASSET_PATTERN = /^[a-f0-9]{16,64}\.(?:png|webp)$/
const CONTENT_TYPES: Record<WavingItemImageType, string> = {
  png: 'image/png',
  webp: 'image/webp',
}

export class WavingItemStore {
  private version = 1
  private readonly listeners = new Set<(snapshot: DisplaySnapshot) => void>()
  private readonly classicFile: string

  constructor(private readonly options: WavingItemStoreOptions) {
    this.classicFile = path.join(options.publicDir, 'lightStick.png')
  }

  snapshot(): DisplaySnapshot {
    const settings = this.options.getSettings()
    return {
      preset: settings.preset,
      color: settings.color,
      size: settings.size,
      swingAmplitude: settings.swingAmplitude,
      imageUrl: `/assets/waving-item?v=${this.version}`,
      version: this.version,
    }
  }

  subscribe(listener: (snapshot: DisplaySnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  notifyChanged(): void {
    this.version += 1
    const snapshot = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      }
      catch {
        // A broken listener must not affect the others.
      }
    }
  }

  resolveCurrent(): WavingItemAsset {
    const settings = this.options.getSettings()
    if (settings.preset === 'custom' && settings.customAssetId) {
      return this.customAsset(settings.customAssetId) ?? this.classicAsset()
    }
    return this.classicAsset()
  }

  readCurrentAsset(): { data: Buffer, contentType: string } {
    const asset = this.resolveCurrent()
    return {
      data: fs.readFileSync(asset.file),
      contentType: asset.contentType,
    }
  }

  readRendererAsset(): RendererWavingItemAsset | null {
    try {
      const asset = this.resolveCurrent()
      const raw = fs.readFileSync(asset.file)
      return {
        kind: 'image',
        dataUrl: `data:${asset.contentType};base64,${raw.toString('base64')}`,
      }
    }
    catch {
      return null
    }
  }

  writeCustomImage(buffer: Buffer): string {
    const result = validateWavingItemImage(buffer)
    if (!result.ok) {
      throw new Error(result.message)
    }
    fs.mkdirSync(this.options.assetsDir, { recursive: true })
    const id = `${randomUUID().replaceAll('-', '')}.${result.info.type}`
    const file = path.join(this.options.assetsDir, id)
    fs.writeFileSync(file, buffer, { flag: 'wx' })
    return id
  }

  pruneUnused(keepId: string | null): number {
    if (!fs.existsSync(this.options.assetsDir)) {
      return 0
    }
    let removed = 0
    for (const name of fs.readdirSync(this.options.assetsDir)) {
      if (!CUSTOM_ASSET_PATTERN.test(name) || name === keepId) {
        continue
      }
      try {
        fs.rmSync(path.join(this.options.assetsDir, name), { force: true })
        removed += 1
      }
      catch {
        // A locked file is retried on the next prune.
      }
    }
    return removed
  }

  private classicAsset(): WavingItemAsset {
    return { file: this.classicFile, contentType: 'image/png' }
  }

  private customAsset(id: string): WavingItemAsset | null {
    if (!CUSTOM_ASSET_PATTERN.test(id)) {
      return null
    }
    const file = path.resolve(this.options.assetsDir, id)
    if (path.dirname(file) !== path.resolve(this.options.assetsDir)) {
      return null
    }
    try {
      if (!fs.statSync(file).isFile()) {
        return null
      }
    }
    catch {
      return null
    }
    const extension = id.endsWith('.webp')
      ? 'webp'
      : 'png'
    return {
      file,
      contentType: CONTENT_TYPES[extension],
    }
  }
}
