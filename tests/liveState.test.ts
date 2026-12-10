import { describe, expect, it } from 'vitest'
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
    const live = new LiveState()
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
})
