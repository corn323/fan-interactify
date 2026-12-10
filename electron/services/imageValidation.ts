import type { Buffer } from 'node:buffer'

export const MAX_WAVING_ITEM_BYTES = 3 * 1024 * 1024
export const MIN_WAVING_ITEM_DIMENSION = 16
export const MAX_WAVING_ITEM_DIMENSION = 4096

export type WavingItemImageType = 'png' | 'webp'

export type WavingItemImageError
  = | 'empty'
    | 'too_large'
    | 'unsupported_format'
    | 'invalid_image'
    | 'dimensions'

export interface WavingItemImageInfo {
  type: WavingItemImageType
  width: number
  height: number
}

export type WavingItemImageResult
  = | { ok: true, info: WavingItemImageInfo }
    | { ok: false, reason: WavingItemImageError, message: string }

const MESSAGES: Record<WavingItemImageError, string> = {
  empty: '圖片檔案是空的，請重新選擇。',
  too_large: '圖片超過 3 MB，請先壓縮或改用較小的檔案。',
  unsupported_format: '只支援透明背景的 PNG 或 WebP 圖片。',
  invalid_image: '這個檔案不是有效的圖片，請重新選擇。',
  dimensions: '圖片尺寸必須介於 16 到 4096 像素之間。',
}

function fail(reason: WavingItemImageError): WavingItemImageResult {
  return { ok: false, reason, message: MESSAGES[reason] }
}

function pngSize(buffer: Buffer): { width: number, height: number } | null {
  if (buffer.length < 33) {
    return null
  }
  if (buffer.readUInt32BE(0) !== 0x89504E47 || buffer.readUInt32BE(4) !== 0x0D0A1A0A) {
    return null
  }
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') {
    return null
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  }
}

function webpSize(buffer: Buffer): { width: number, height: number } | null {
  if (buffer.length < 30) {
    return null
  }
  if (buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WEBP') {
    return null
  }
  const chunk = buffer.toString('latin1', 12, 16)
  if (chunk === 'VP8X') {
    return {
      width: 1 + buffer.readUIntLE(24, 3),
      height: 1 + buffer.readUIntLE(27, 3),
    }
  }
  if (chunk === 'VP8L') {
    if (buffer.readUInt8(20) !== 0x2F) {
      return null
    }
    const bits = buffer.readUInt32LE(21)
    return {
      width: (bits & 0x3FFF) + 1,
      height: ((bits >>> 14) & 0x3FFF) + 1,
    }
  }
  if (chunk === 'VP8 ') {
    if (buffer.readUInt8(23) !== 0x9D || buffer.readUInt8(24) !== 0x01 || buffer.readUInt8(25) !== 0x2A) {
      return null
    }
    return {
      width: buffer.readUInt16LE(26) & 0x3FFF,
      height: buffer.readUInt16LE(28) & 0x3FFF,
    }
  }
  return null
}

export function validateWavingItemImage(buffer: Buffer): WavingItemImageResult {
  if (buffer.length === 0) {
    return fail('empty')
  }
  if (buffer.length > MAX_WAVING_ITEM_BYTES) {
    return fail('too_large')
  }

  let type: WavingItemImageType | null = null
  let size: { width: number, height: number } | null = null

  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504E47) {
    type = 'png'
    size = pngSize(buffer)
  }
  else if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF') {
    type = 'webp'
    size = webpSize(buffer)
  }

  if (!type) {
    return fail('unsupported_format')
  }
  if (!size || size.width <= 0 || size.height <= 0) {
    return fail('invalid_image')
  }
  if (
    size.width < MIN_WAVING_ITEM_DIMENSION
    || size.height < MIN_WAVING_ITEM_DIMENSION
    || size.width > MAX_WAVING_ITEM_DIMENSION
    || size.height > MAX_WAVING_ITEM_DIMENSION
  ) {
    return fail('dimensions')
  }

  return {
    ok: true,
    info: {
      type,
      width: size.width,
      height: size.height,
    },
  }
}
