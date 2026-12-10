(() => {
  const params = new URLSearchParams(location.search)
  const requestedLayer = params.get('layer')
  const layer = requestedLayer === 'sticks' || requestedLayer === 'qr'
    ? requestedLayer
    : 'all'
  document.documentElement.dataset.layer = layer
  const showSticks = layer !== 'qr'
  const showQr = layer !== 'sticks'

  const stage = document.getElementById('stage')
  const qrPanel = document.getElementById('qr-panel')
  const qrImage = document.getElementById('qr')
  const waiting = document.getElementById('waiting')
  const connection = document.getElementById('connection')
  const offline = document.getElementById('offline')

  if (stage) {
    stage.hidden = !showSticks
  }
  if (qrPanel) {
    qrPanel.hidden = true
  }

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

  // The OBS canvas can hold many viewers, but only a readable number of light
  // sticks are drawn. All connected viewers still count and update state.
  const BASE_STICKS = 80
  const BASE_AREA = 1920 * 1080
  const MIN_STICKS = 24
  const MAX_STICKS = 96
  const COLUMNS = 12
  const ROWS = 8
  const MAX_SLOTS = COLUMNS * ROWS
  const LEAVE_MS = 420

  const states = new Map()
  const entries = new Map()
  const usedSlots = new Set()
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

  function visibleLimit() {
    const area = Math.max(1, window.innerWidth * window.innerHeight)
    const scaled = Math.round(BASE_STICKS * (area / BASE_AREA))
    return Math.max(MIN_STICKS, Math.min(MAX_SLOTS, Math.min(MAX_STICKS, scaled)))
  }

  function slotPosition(slot) {
    const column = slot % COLUMNS
    const row = Math.floor(slot / COLUMNS) % ROWS
    const jitterX = ((slot * 37) % 11) / 10
    const jitterY = ((slot * 53) % 11) / 10
    const left = 4 + (column + 0.15 + jitterX * 0.7) * (92 / COLUMNS)
    const bottom = 4 + (row + 0.15 + jitterY * 0.7) * (74 / ROWS)
    return { left: `${left.toFixed(2)}%`, bottom: `${bottom.toFixed(2)}%` }
  }

  function acquireSlot() {
    for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
      if (!usedSlots.has(slot)) {
        usedSlots.add(slot)
        return slot
      }
    }
    return 0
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
    for (const entry of entries.values()) {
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

  function createDevice() {
    const element = document.createElement('div')
    element.className = 'device enter'
    const slot = acquireSlot()
    const position = slotPosition(slot)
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
      slot,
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
      const rotation = Math.max(-1, Math.min(1, Number(device.rotation) || 0))
      const intensity = Math.max(0, Math.min(1, Number(device.intensity) || 0))
      const state = states.get(device.id)
      if (state) {
        state.rotation = rotation
        state.intensity = intensity
      }
      else {
        states.set(device.id, { rotation, intensity })
      }
    }
    for (const id of [
      ...states.keys(),
    ]) {
      if (!seen.has(id)) {
        states.delete(id)
      }
    }

    for (const [id, entry] of [...entries]) {
      if (seen.has(id)) {
        continue
      }
      entries.delete(id)
      entry.element.classList.add('leaving')
      // Keep the slot reserved during the fade-out so a newly admitted viewer
      // does not appear on top of the departing one.
      window.setTimeout(() => {
        entry.element.remove()
        usedSlots.delete(entry.slot)
      }, LEAVE_MS)
    }

    if (!showSticks) {
      return
    }

    for (const [id, entry] of entries) {
      const state = states.get(id)
      if (!state) {
        continue
      }
      entry.rotation = state.rotation
      entry.intensity = state.intensity
      applyTransform(entry)
    }

    // Admit in join order (the snapshot is already ordered), so the visible
    // subset is stable across frames instead of being re-sampled randomly.
    const limit = visibleLimit()
    if (entries.size >= limit) {
      return
    }
    for (const device of devices) {
      if (entries.size >= limit) {
        break
      }
      const id = device.id
      if (entries.has(id)) {
        continue
      }
      const state = states.get(id)
      if (!state) {
        continue
      }
      const entry = createDevice()
      entry.rotation = state.rotation
      entry.intensity = state.intensity
      applyTransform(entry)
      entries.set(id, entry)
    }
  }

  function setPublicUrl(url) {
    hasUrl = Boolean(url)
    if (waiting) {
      waiting.hidden = hasUrl
    }
    if (!showQr) {
      if (qrPanel) {
        qrPanel.hidden = true
      }
      return
    }
    if (hasUrl) {
      if (qrPanel) {
        qrPanel.hidden = false
      }
      if (qrImage) {
        qrImage.src = `${QR_URL}?v=${Date.now()}`
      }
    }
    else if (qrPanel) {
      qrPanel.hidden = true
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
    if (showQr && hasUrl && qrImage) {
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
