import type { WavingItemSettings } from '../types/settings'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_WAVING_ITEM_BYTES,
  validateWavingItemImage,
} from '../electron/services/imageValidation'
import { WavingItemStore } from '../electron/services/wavingItemStore'
import { DEFAULT_WAVING_ITEM } from '../types/settings'
import { makeTestPng as makePng } from './pngFixture'

function makeWebpHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'latin1')
  buffer.writeUInt32LE(22, 4)
  buffer.write('WEBP', 8, 'latin1')
  buffer.write('VP8X', 12, 'latin1')
  buffer.writeUInt32LE(10, 16)
  buffer.writeUIntLE(width - 1, 24, 3)
  buffer.writeUIntLE(height - 1, 27, 3)
  return buffer
}

const tempDirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-waving-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function createStore(initial: WavingItemSettings = DEFAULT_WAVING_ITEM): {
  store: WavingItemStore
  assetsDir: string
  set: (next: WavingItemSettings) => void
} {
  let current = { ...initial }
  const assetsDir = path.join(tempDir(), 'waving-items')
  const store = new WavingItemStore({
    publicDir: path.join(process.cwd(), 'server', 'public'),
    assetsDir,
    getSettings: () => current,
  })
  return {
    store,
    assetsDir,
    set: (next) => {
      current = { ...next }
    },
  }
}

describe('imageValidation', () => {
  it('accepts PNG and WebP images with reasonable dimensions', () => {
    const png = validateWavingItemImage(makePng(64, 96))
    expect(png).toMatchObject({
      ok: true,
      info: { type: 'png', width: 64, height: 96 },
    })

    const webp = validateWavingItemImage(makeWebpHeader(128, 256))
    expect(webp).toMatchObject({
      ok: true,
      info: { type: 'webp', width: 128, height: 256 },
    })
  })

  it('rejects oversized files', () => {
    const oversized = Buffer.concat([
      makePng(16, 16),
      Buffer.alloc(MAX_WAVING_ITEM_BYTES),
    ])
    expect(validateWavingItemImage(oversized)).toMatchObject({ ok: false, reason: 'too_large' })
  })

  it('rejects unsupported or corrupt data', () => {
    expect(validateWavingItemImage(Buffer.from('<svg></svg>'))).toMatchObject({ ok: false, reason: 'unsupported_format' })
    expect(validateWavingItemImage(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0]))).toMatchObject({ ok: false, reason: 'invalid_image' })
    expect(validateWavingItemImage(Buffer.alloc(0))).toMatchObject({ ok: false, reason: 'empty' })
  })

  it('rejects images outside the dimension limits', () => {
    expect(validateWavingItemImage(makePng(8, 8))).toMatchObject({ ok: false, reason: 'dimensions' })
    expect(validateWavingItemImage(makeWebpHeader(5000, 40))).toMatchObject({ ok: false, reason: 'dimensions' })
  })
})

describe('wavingItemStore', () => {
  it('serves the original light stick as the default asset', () => {
    const { store } = createStore()
    const asset = store.readCurrentAsset()
    expect(asset.contentType).toBe('image/png')
    expect(asset.data.length).toBeGreaterThan(0)
    expect(store.snapshot()).toMatchObject({
      preset: 'classic',
      color: '#7dd3fc',
      size: 1,
      swingAmplitude: 1,
      imageUrl: '/assets/waving-item?v=1',
    })
  })

  it('renders built-in SVG presets with the chosen colour', () => {
    const { store, set } = createStore({ ...DEFAULT_WAVING_ITEM, preset: 'heart', color: '#c58e9d' })
    const asset = store.readCurrentAsset()
    expect(asset.contentType).toBe('image/svg+xml')
    const svg = asset.data.toString('utf8')
    expect(svg).toContain('#c58e9d')
    expect(svg).not.toContain('{{color}}')

    set({ ...DEFAULT_WAVING_ITEM, preset: 'star' })
    expect(store.readCurrentAsset().contentType).toBe('image/svg+xml')
  })

  it('stores imported custom images under a generated name', () => {
    const { store, set } = createStore()
    const png = makePng(48, 64)
    const id = store.writeCustomImage(png)
    expect(id).toMatch(/^[a-f0-9]{32}\.png$/)

    set({ ...DEFAULT_WAVING_ITEM, preset: 'custom', customAssetId: id })
    const asset = store.readCurrentAsset()
    expect(asset.contentType).toBe('image/png')
    expect(asset.data.equals(png)).toBe(true)
  })

  it('falls back to the default image when the custom file is missing', () => {
    const { store, set } = createStore()
    set({ ...DEFAULT_WAVING_ITEM, preset: 'custom', customAssetId: `${'a'.repeat(32)}.png` })
    const asset = store.readCurrentAsset()
    expect(asset.contentType).toBe('image/png')
    expect(asset.data.equals(fs.readFileSync(path.join(process.cwd(), 'server', 'public', 'lightStick.png')))).toBe(true)
  })

  it('rejects invalid custom images and prunes unused files', () => {
    const { store, assetsDir } = createStore()
    expect(() => store.writeCustomImage(Buffer.from('not an image'))).toThrow('只支援透明背景的 PNG 或 WebP 圖片。')

    const first = store.writeCustomImage(makePng(32, 32))
    const second = store.writeCustomImage(makePng(40, 40))
    expect(store.pruneUnused(second)).toBe(1)

    expect(fs.existsSync(path.join(assetsDir, first))).toBe(false)
    expect(fs.existsSync(path.join(assetsDir, second))).toBe(true)
  })

  it('publishes a new display version to subscribers', () => {
    const { store } = createStore()
    const versions: number[] = []
    const unsubscribe = store.subscribe(snapshot => versions.push(snapshot.version))
    store.notifyChanged()
    store.notifyChanged()
    unsubscribe()
    store.notifyChanged()
    expect(versions).toEqual([2, 3])
    expect(store.snapshot().version).toBe(4)
  })
})
