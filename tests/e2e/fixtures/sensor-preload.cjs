Object.defineProperty(navigator, 'maxTouchPoints', {
  configurable: true,
  get: () => 1,
})

if (typeof window.DeviceOrientationEvent === 'undefined') {
  window.DeviceOrientationEvent = function DeviceOrientationEvent() {}
}
