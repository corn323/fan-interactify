import { describe, expect, it, vi } from 'vitest'
import { LiveState, rotationFromGamma } from '../electron/services/liveState'

describe('rotationFromGamma', () => {
  it('uses a dead zone around zero', () => {
    expect(rotationFromGamma(0)).toEqual({ rotation: 0, intensity: 0 })
    expect(rotationFromGamma(11)).toEqual({ rotation: 0, intensity: 0.24 })
    expect(rotationFromGamma(-11).rotation).toBe(0)
  })

  it('detects tilt direction', () => {
    expect(rotationFromGamma(20).rotation).toBe(1)
    expect(rotationFromGamma(-20).rotation).toBe(-1)
  })

  it('clamps intensity at 45 degrees and above', () => {
    expect(rotationFromGamma(45).intensity).toBe(1)
    expect(rotationFromGamma(120).intensity).toBe(1)
    expect(rotationFromGamma(22.5).intensity).toBe(0.5)
  })

  it('handles invalid input', () => {
    expect(rotationFromGamma(Number.NaN)).toEqual({ rotation: 0, intensity: 0 })
  })
})

describe('liveState', () => {
  it('adds, updates, and removes devices', () => {
    const live = new LiveState({
      now: () => 1_000,
    })
    const device = live.addDevice('device-1')
    expect(device).not.toBeNull()
    expect(live.count).toBe(1)

    const updated = live.update('device-1', { gamma: 30 })
    expect(updated?.rotation).toBe(1)
    expect(updated?.intensity).toBe(0.67)

    expect(live.remove('device-1')).toBe(true)
    expect(live.count).toBe(0)
  })

  it('expires stale devices', () => {
    let now = 10_000
    const live = new LiveState({
      now: () => now,
      ttlMs: 5_000,
    })
    live.addDevice('stale')
    now = 16_000
    expect(live.cleanup()).toBe(1)
    expect(live.count).toBe(0)
  })

  it('enforces the device limit', () => {
    const live = new LiveState({ maxDevices: 2 })
    expect(live.addDevice()).not.toBeNull()
    expect(live.addDevice()).not.toBeNull()
    expect(live.addDevice()).toBeNull()
  })

  it('notifies subscribers only when the visible state changes', () => {
    const live = new LiveState({ frameMs: 0 })
    let notifications = 0
    live.subscribe(() => {
      notifications += 1
    })
    const device = live.addDevice('observed')
    const baseline = notifications
    live.update(device!.id, { gamma: 45 })
    live.update(device!.id, { gamma: 60 })
    live.update(device!.id, { gamma: 0 })
    expect(notifications).toBe(baseline + 2)
  })

  it('coalesces rapid motion updates into one snapshot per frame', () => {
    vi.useFakeTimers()
    try {
      const live = new LiveState({ frameMs: 50 })
      const snapshots: Array<Array<{ id: string, intensity: number }>> = []
      live.subscribe((snapshot) => {
        snapshots.push(snapshot.devices.map(device => ({ id: device.id, intensity: device.intensity })))
      })
      const device = live.addDevice('burst')!
      for (let index = 0; index < 20; index += 1) {
        live.update(device.id, { gamma: index })
      }
      expect(snapshots).toHaveLength(0)
      vi.advanceTimersByTime(50)
      expect(snapshots).toHaveLength(1)
      // The last update of the burst is the one that is emitted.
      expect(snapshots[0]![0]!.intensity).toBe(Math.round(Math.min(1, 19 / 45) * 100) / 100)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('flushes a pending snapshot immediately on request', () => {
    vi.useFakeTimers()
    try {
      const live = new LiveState({ frameMs: 50 })
      let last: { devices: unknown[] } | null = null
      live.subscribe((snapshot) => {
        last = snapshot
      })
      live.addDevice('pending')
      expect(last).toBeNull()
      live.flush()
      expect(last!.devices).toHaveLength(1)
      vi.advanceTimersByTime(50)
      expect(last!.devices).toHaveLength(1)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('never exposes its internal device objects', () => {
    const live = new LiveState({ frameMs: 0 })
    const device = live.addDevice('private')!
    const snapshot = live.snapshot()
    snapshot.devices[0]!.rotation = 1
    expect(device.rotation).toBe(0)
  })
})
