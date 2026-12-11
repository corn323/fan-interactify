(() => {
  const statusEl = document.getElementById('status')
  const statusTextEl = document.getElementById('status-text')
  const permissionEl = document.getElementById('permission')
  const permissionButton = document.getElementById('permission-button')
  const hintEl = document.getElementById('hint')
  const noteEl = document.getElementById('note')
  const stickEl = document.getElementById('stick')

  const TOKEN_STORAGE_KEY = 'fan-interactify-session'
  const wsProtocol = location.protocol === 'https:'
    ? 'wss'
    : 'ws'

  function readSessionToken() {
    const fromUrl = new URLSearchParams(location.search).get('t')
    if (fromUrl) {
      try {
        window.sessionStorage.setItem(TOKEN_STORAGE_KEY, fromUrl)
      }
      catch {
        // Storage may be unavailable in private mode.
      }
      try {
        history.replaceState(null, '', location.pathname)
      }
      catch {
        // Keep the query string if history cannot be rewritten.
      }
      return fromUrl
    }
    try {
      return window.sessionStorage.getItem(TOKEN_STORAGE_KEY)
    }
    catch {
      return null
    }
  }

  const sessionToken = readSessionToken()
  const wsUrl = sessionToken
    ? `${wsProtocol}://${location.host}/ws?t=${encodeURIComponent(sessionToken)}`
    : null
  const supportsOrientation = typeof window.DeviceOrientationEvent !== 'undefined'
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const canUseSensor = supportsOrientation && navigator.maxTouchPoints > 0
  const needsPermission = isIOS
    && supportsOrientation
    && typeof window.DeviceOrientationEvent.requestPermission === 'function'

  let socket = null
  let reconnectTimer = 0
  let reconnectDelay = 800
  let heartbeatTimer = 0
  let attached = false
  let sensorSeen = false
  let lastSentAt = 0
  let lastDirection = 0
  let lastGamma = 0
  let targetAngle = 0
  let currentAngle = 0
  let animationFrame = 0
  let swingAmplitude = 1
  let imageFallback = false

  function applyDisplay(next) {
    if (!next || typeof next !== 'object') {
      return
    }
    swingAmplitude = typeof next.swingAmplitude === 'number'
      ? Math.max(0.4, Math.min(1.8, next.swingAmplitude))
      : 1
    if (stickEl) {
      if (typeof next.imageUrl === 'string' && next.imageUrl && stickEl.getAttribute('src') !== next.imageUrl) {
        imageFallback = false
        stickEl.src = next.imageUrl
      }
      stickEl.style.setProperty('--stick-scale', String(typeof next.size === 'number'
        ? next.size
        : 1))
      if (typeof next.color === 'string') {
        stickEl.style.setProperty('--stick-color', next.color)
      }
    }
  }

  function loadDisplay() {
    fetch('/api/display-settings', { cache: 'no-store' })
      .then(response => response.ok
        ? response.json()
        : null)
      .then(applyDisplay)
      .catch(() => {
        // Keep the default light stick when display settings are unavailable.
      })
  }

  if (stickEl) {
    stickEl.addEventListener('error', () => {
      if (imageFallback) {
        return
      }
      imageFallback = true
      stickEl.src = '/lightStick.png'
    })
  }
  loadDisplay()

  function setStatus(state, text) {
    if (!statusEl || !statusTextEl) {
      return
    }
    statusEl.dataset.state = state
    statusTextEl.textContent = text
  }

  function socketOpen() {
    return socket !== null && socket.readyState === WebSocket.OPEN
  }

  function send(payload) {
    if (socketOpen()) {
      socket.send(JSON.stringify(payload))
    }
  }

  function startHeartbeat() {
    stopHeartbeat()
    heartbeatTimer = window.setInterval(() => {
      send({ type: 'heartbeat' })
    }, 4000)
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      window.clearInterval(heartbeatTimer)
      heartbeatTimer = 0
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
    reconnectDelay = Math.min(10000, Math.round(reconnectDelay * 1.6))
  }

  function connect() {
    if (!wsUrl) {
      setStatus('token', '請掃描 QR Code 加入')
      return
    }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return
    }
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = 0
    }
    if (!needsPermission || attached) {
      setStatus('connecting', '正在連線…')
    }
    let ws = null
    try {
      ws = new WebSocket(wsUrl)
    }
    catch {
      scheduleReconnect()
      return
    }
    socket = ws
    ws.addEventListener('open', () => {
      reconnectDelay = 800
      setStatus('online', '已連線')
      startHeartbeat()
    })
    ws.addEventListener('message', (event) => {
      let message = null
      try {
        message = JSON.parse(event.data)
      }
      catch {
        return
      }
      if (message && message.type === 'display') {
        applyDisplay(message.display)
      }
      else if (message && message.type === 'reconnect' && typeof message.url === 'string') {
        try {
          const next = new URL(message.url)
          if (next.protocol === 'https:') {
            location.replace(next.toString())
          }
        }
        catch {
          // Ignore malformed reconnect URLs.
        }
      }
    })
    ws.addEventListener('close', () => {
      stopHeartbeat()
      if (socket === ws) {
        socket = null
      }
      setStatus('offline', '連線中斷，正在重新連線…')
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

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value))
  }

  function effectiveGamma(event) {
    const angle = (window.screen && window.screen.orientation && window.screen.orientation.angle)
      || window.orientation
      || 0
    if (angle === 90) {
      return (event.beta ?? 0) * -1
    }
    if (angle === -90 || angle === 270) {
      return event.beta ?? 0
    }
    return event.gamma ?? 0
  }

  function onOrientation(event) {
    if (event.gamma === null) {
      return
    }
    sensorSeen = true
    if (noteEl) {
      noteEl.hidden = true
    }
    const gamma = clamp(effectiveGamma(event), -90, 90)
    targetAngle = clamp(gamma * 0.62 * swingAmplitude, -40, 40)

    const direction = gamma > 12
      ? 1
      : gamma < -12
        ? -1
        : 0
    const now = Date.now()
    const movedEnough = Math.abs(gamma - lastGamma) >= 4
    const directionChanged = direction !== lastDirection
    if ((directionChanged || movedEnough) && now - lastSentAt >= 100) {
      lastSentAt = now
      lastDirection = direction
      lastGamma = gamma
      send({ type: 'motion', gamma: Math.round(gamma * 10) / 10 })
    }
  }

  function attachSensor() {
    if (attached) {
      return
    }
    attached = true
    window.addEventListener('deviceorientation', onOrientation, { passive: true })
    window.setTimeout(() => {
      if (!sensorSeen && noteEl) {
        noteEl.hidden = false
      }
    }, 4500)
  }

  async function requestPermission() {
    if (!permissionButton) {
      return
    }
    permissionButton.disabled = true
    try {
      const response = await window.DeviceOrientationEvent.requestPermission()
      if (response === 'granted') {
        if (permissionEl) {
          permissionEl.hidden = true
        }
        attachSensor()
        if (hintEl) {
          hintEl.textContent = '把手機拿穩，左右傾斜約 15 度就會開始擺動。'
        }
        connect()
      }
      else if (hintEl) {
        hintEl.textContent = '未取得方向感測權限。你可以到瀏覽器設定中重新允許此網站使用動作與方向。'
      }
    }
    catch {
      if (hintEl) {
        hintEl.textContent = '無法啟用方向感測器，請確認使用 Safari 開啟並允許動作與方向權限。'
      }
    }
    finally {
      permissionButton.disabled = false
    }
  }

  function animate() {
    currentAngle += (targetAngle - currentAngle) * 0.14
    if (Math.abs(targetAngle - currentAngle) < 0.05) {
      currentAngle = targetAngle
    }
    if (stickEl) {
      stickEl.style.setProperty('--tilt', `${currentAngle.toFixed(2)}deg`)
    }
    animationFrame = window.requestAnimationFrame(animate)
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      if (!canUseSensor || (needsPermission && !attached)) {
        return
      }
      if (!socketOpen()) {
        connect()
      }
      send({ type: 'heartbeat' })
    }
  }

  function onPageHide() {
    stopHeartbeat()
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = 0
    }
    if (animationFrame) {
      window.cancelAnimationFrame(animationFrame)
      animationFrame = 0
    }
    if (attached) {
      window.removeEventListener('deviceorientation', onOrientation)
      attached = false
    }
    if (socket) {
      try {
        socket.close()
      }
      catch {
        // Ignore.
      }
      socket = null
    }
  }

  animate()

  if (!sessionToken) {
    setStatus('token', '請掃描 QR Code 加入')
    if (noteEl) {
      noteEl.hidden = true
    }
    if (hintEl) {
      hintEl.textContent = '請使用直播主提供的 QR Code 開啟此頁面。'
    }
    return
  }

  if (!supportsOrientation || !canUseSensor) {
    setStatus('unsupported', '僅支援手機或平板')
    if (noteEl) {
      noteEl.hidden = false
    }
    if (hintEl) {
      hintEl.textContent = '請使用支援方向感測器的手機或平板開啟此頁面。'
    }
  }
  else if (needsPermission) {
    setStatus('permission', '請允許方向感測')
    if (permissionEl) {
      permissionEl.hidden = false
    }
    if (hintEl) {
      hintEl.textContent = '點擊上方按鈕允許方向感測，才能控制螢光棒。'
    }
    if (permissionButton) {
      permissionButton.addEventListener('click', requestPermission)
    }
  }
  else {
    attachSensor()
    connect()
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('online', () => {
    if (!canUseSensor || (needsPermission && !attached)) {
      return
    }
    if (!socketOpen()) {
      connect()
    }
  })
})()
