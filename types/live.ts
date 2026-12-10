export type RotationDirection = -1 | 0 | 1

export interface DeviceSnapshot {
  id: string
  rotation: RotationDirection
  intensity: number
  joinedAt: number
  lastSeen: number
}

export interface LiveSnapshot {
  updatedAt: number
  devices: DeviceSnapshot[]
}

export interface MotionInput {
  gamma: number
  beta?: number
}
