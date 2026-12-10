import type { DeviceSnapshot, LiveSnapshot, MotionInput, RotationDirection } from '../../types/live'
import { randomUUID } from 'node:crypto'
import { RELAY_VIEWER_LIMIT } from '../../types/protocol'

export interface LiveStateOptions {
  now?: () => number
  ttlMs?: number
  maxDevices?: number
  // Minimum interval between full snapshots. 50 ms = 20 FPS, which is more
  // than enough for the OBS overlay while bounding work at high event rates.
  frameMs?: number
}

const DEAD_ZONE_DEGREES = 12
const MAX_INTENSITY_DEGREES = 45

export function rotationFromGamma(gamma: number): { rotation: RotationDirection, intensity: number } {
  const safeGamma = Number.isFinite(gamma)
    ? Math.max(-180, Math.min(180, gamma))
    : 0
  const rotation: RotationDirection = safeGamma > DEAD_ZONE_DEGREES
    ? 1
    : safeGamma < -DEAD_ZONE_DEGREES
      ? -1
      : 0
  const intensity = Math.min(1, Math.abs(safeGamma) / MAX_INTENSITY_DEGREES)
  return { rotation, intensity: Math.round(intensity * 100) / 100 }
}

export class LiveState {
  private readonly devices = new Map<string, DeviceSnapshot>()
  private readonly listeners = new Set<(snapshot: LiveSnapshot) => void>()
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly maxDevices: number
  private readonly frameMs: number
  private emitTimer: NodeJS.Timeout | null = null
  private dirty = false

  constructor(options: LiveStateOptions = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? 15_000
    this.maxDevices = options.maxDevices ?? RELAY_VIEWER_LIMIT
    this.frameMs = options.frameMs ?? 50
  }

  addDevice(id?: string): DeviceSnapshot | null {
    if (this.devices.size >= this.maxDevices) {
      return null
    }
    const now = this.now()
    const device: DeviceSnapshot = {
      id: id ?? randomUUID(),
      rotation: 0,
      intensity: 0,
      joinedAt: now,
      lastSeen: now,
    }
    this.devices.set(device.id, device)
    this.scheduleEmit()
    return device
  }

  update(id: string, input: MotionInput): DeviceSnapshot | null {
    const device = this.devices.get(id)
    if (!device) {
      return null
    }
    const { rotation, intensity } = rotationFromGamma(input.gamma)
    const changed = device.rotation !== rotation || device.intensity !== intensity
    device.rotation = rotation
    device.intensity = intensity
    device.lastSeen = this.now()
    if (changed) {
      this.scheduleEmit()
    }
    return { ...device }
  }

  touch(id: string): void {
    const device = this.devices.get(id)
    if (device) {
      device.lastSeen = this.now()
    }
  }

  remove(id: string): boolean {
    const removed = this.devices.delete(id)
    if (removed) {
      this.scheduleEmit()
    }
    return removed
  }

  clear(): number {
    const count = this.devices.size
    if (count > 0) {
      this.devices.clear()
      this.scheduleEmit()
    }
    return count
  }

  cleanup(): number {
    const cutoff = this.now() - this.ttlMs
    let removed = 0
    for (const [id, device] of this.devices) {
      if (device.lastSeen < cutoff) {
        this.devices.delete(id)
        removed += 1
      }
    }
    if (removed > 0) {
      this.scheduleEmit()
    }
    return removed
  }

  get count(): number {
    return this.devices.size
  }

  has(id: string): boolean {
    return this.devices.has(id)
  }

  snapshot(): LiveSnapshot {
    // The Map already keeps insertion (join) order, so no per-snapshot sort is
    // needed. Copies keep the internal device objects private.
    return {
      updatedAt: this.now(),
      devices: [
        ...this.devices.values(),
      ].map(device => ({ ...device })),
    }
  }

  subscribe(listener: (snapshot: LiveSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Emits any pending snapshot immediately (shutdown, tests). */
  flush(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    if (!this.dirty) {
      return
    }
    this.dirty = false
    const snapshot = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      }
      catch {
        // A broken observer must not affect device tracking.
      }
    }
  }

  private scheduleEmit(): void {
    this.dirty = true
    if (this.frameMs <= 0) {
      this.flush()
      return
    }
    if (this.emitTimer) {
      return
    }
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.flush()
    }, this.frameMs)
    this.emitTimer.unref?.()
  }
}
