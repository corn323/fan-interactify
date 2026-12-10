(() => {
  const stage = document.getElementById('stage')
  const qrPanel = document.getElementById('qr-panel')
  const qrImage = document.getElementById('qr')
  const waiting = document.getElementById('waiting')
  const connection = document.getElementById('connection')
  const offline = document.getElementById('offline')

  const localHosts = new Set([
    'localhost',
    '127.0.0.1',
    '::1',
    '[::1]',
  ])
  const isLocal = localHosts.has(location.hostname)
  if (!isLocal) {
    if (offline) {
      offline.hidden = false
    }
    return
  }

  const LIVE_URL = 'ws://127.0.0.1:3002/live'
  const DEVICE_IMAGE = 'http://127.0.0.1:3002/lightStick.png'
  const QR_URL = 'http://127.0.0.1:3002/qr.svg'
  const DISPLAY_URL = 'http://127.0.0.1:3002/api/display-settings'

  const elements = new Map()
  const positions = new Map()
  let socket = null
  let reconnectTimer = 0
  let reconnectDelay = 700
  let hasUrl = false
  let display = {
    imageUrl: DEVICE_IMAGE,
    color: '#7dd3fc',
    size: 1,
    swingAmplitude: 1,
    version: 0,
  }

  function clampNumber(value, min, max, fallback) {
    const number = Number(value)
    if (!Number.isFinite(number)) {
      return fallback
    }
    return Math.max(min, Math.min(max, number))
  }

  function applyDisplay(next) {
    if (!next || typeof next !== 'object') {
      return
    }
    display = {
      imageUrl: typeof next.imageUrl === 'string' && next.imageUrl
        ? next.imageUrl
        : DEVICE_IMAGE,
      color: typeof next.color === 'string'
        ? next.color
        : '#7dd3fc',
      size: clampNumber(next.size, 0.5, 1.8, 1),
      swingAmplitude: clampNumber(next.swingAmplitude, 0.4, 1.8, 1),
      version: Number(next.version) || 0,
    }
    document.documentElement.style.setProperty('--stick-color', display.color)
    for (const entry of elements.values()) {
      if (entry.image.getAttribute('src') !== display.imageUrl) {
        entry.fallback = false
        entry.image.src = display.imageUrl
      }
      applyTransform(entry)
    }
  }

  function applyTransform(entry) {
    const angle = (entry.rotation * 18 * display.swingAmplitude).toFixed(1)
    const scale = ((1 + entry.intensity * 0.07) * display.size).toFixed(3)
    entry.image.style.transform = `rotate(${angle}deg) scale(${scale})`
  }

  function loadDisplay() {
    fetch(DISPLAY_URL, { cache: 'no-store' })
      .then(response => response.ok
        ? response.json()
        : null)
      .then(applyDisplay)
      .catch(() => {
        // Keep the default light stick when display settings are unavailable.
      })
  }

  function hash(text) {
    let value = 2166136261
    for (let index = 0; index < text.length; index += 1) {
      value ^= text.charCodeAt(index)
      value = Math.imul(value, 16777619)
    }
    return Math.abs(value)
  }

  function positionFor(id) {
    const cached = positions.get(id)
    if (cached) {
      return cached
    }
    const value = hash(id)
    const left = 6 + (value % 84)
    const bottom = 8 + (Math.floor(value / 97) % 26)
    const position = { left: `${left}%`, bottom: `${bottom}%` }
    positions.set(id, position)
    return position
  }

  function createDevice(id) {
    const element = document.createElement('div')
    element.className = 'device enter'
    const position = positionFor(id)
    element.style.left = position.left
    element.style.bottom = position.bottom
    const image = document.createElement('img')
    image.className = 'stick'
    image.src = display.imageUrl
    image.alt = ''
    image.draggable = false
    const entry = {
      element,
      image,
      rotation: 0,
      intensity: 0,
      fallback: false,
    }
    image.addEventListener('error', () => {
      if (entry.fallback) {
        return
      }
      entry.fallback = true
      image.src = DEVICE_IMAGE
    })
    element.appendChild(image)
    stage.appendChild(element)
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => element.classList.remove('enter'))
    })
    return entry
  }

  function renderDevices(snapshot) {
    const devices = snapshot && Array.isArray(snapshot.devices)
      ? snapshot.devices
      : []
    const seen = new Set()
    for (const device of devices) {
      if (!device || typeof device.id !== 'string') {
        continue
      }
      seen.add(device.id)
      let entry = elements.get(device.id)
      if (!entry) {
        entry = createDevice(device.id)
        elements.set(device.id, entry)
      }
      entry.rotation = Math.max(-1, Math.min(1, Number(device.rotation) || 0))
      entry.intensity = Math.max(0, Math.min(1, Number(device.intensity) || 0))
      applyTransform(entry)
    }

    for (const [id, entry] of elements) {
      if (seen.has(id)) {
        continue
      }
      elements.delete(id)
      positions.delete(id)
      entry.element.classList.add('leaving')
      window.setTimeout(() => entry.element.remove(), 420)
    }
  }

  function setPublicUrl(url) {
    hasUrl = Boolean(url)
    if (hasUrl) {
      if (qrPanel) {
        qrPanel.hidden = false
      }
      if (waiting) {
        waiting.hidden = true
      }
      if (qrImage) {
        qrImage.src = `${QR_URL}?v=${Date.now()}`
      }
    }
    else {
      if (qrPanel) {
        qrPanel.hidden = true
      }
      if (waiting) {
        waiting.hidden = false
      }
    }
  }

  function setConnection(ok) {
    if (connection) {
      connection.hidden = ok
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) {
      return
    }
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = 0
      connect()
    }, reconnectDelay)
    reconnectDelay = Math.min(8000, Math.round(reconnectDelay * 1.5))
  }

  function connect() {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return
    }
    let ws = null
    try {
      ws = new WebSocket(LIVE_URL)
    }
    catch {
      setConnection(false)
      scheduleReconnect()
      return
    }
    socket = ws
    ws.addEventListener('open', () => {
      reconnectDelay = 700
      setConnection(true)
    })
    ws.addEventListener('message', (event) => {
      let message = null
      try {
        message = JSON.parse(event.data)
      }
      catch {
        return
      }
      if (message.type === 'init') {
        applyDisplay(message.display)
        setPublicUrl(message.url)
        renderDevices(message.snapshot)
      }
      else if (message.type === 'devices') {
        renderDevices(message.snapshot)
      }
      else if (message.type === 'display') {
        applyDisplay(message.display)
      }
      else if (message.type === 'url') {
        setPublicUrl(message.url)
        if (!message.url) {
          renderDevices({ devices: [] })
        }
      }
    })
    ws.addEventListener('close', () => {
      if (socket === ws) {
        socket = null
      }
      setConnection(false)
      scheduleReconnect()
    })
    ws.addEventListener('error', () => {
      try {
        ws.close()
      }
      catch {
        // Ignore.
      }
    })
  }

  function refreshQr() {
    if (hasUrl && qrImage) {
      qrImage.src = `${QR_URL}?v=${Date.now()}`
    }
  }

  window.setInterval(refreshQr, 10 * 60 * 1000)
  window.addEventListener('pagehide', () => {
    if (socket) {
      try {
        socket.close()
      }
      catch {
        // Ignore.
      }
      socket = null
    }
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = 0
    }
  })

  loadDisplay()
  connect()
})()
