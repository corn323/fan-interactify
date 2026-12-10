(() => {
  const angleEl = document.getElementById('angle')
  const rangeEl = document.getElementById('angle-range')
  const leftEl = document.getElementById('left')
  const centerEl = document.getElementById('center')
  const rightEl = document.getElementById('right')
  const wsStatusEl = document.getElementById('ws-status')
  const sentAngleEl = document.getElementById('sent-angle')
  const deviceStatusEl = document.getElementById('device-status')
  const deviceCountEl = document.getElementById('device-count')
  const errorEl = document.getElementById('error')

  let socket = null
  let config = null
  let reconnectTimer = 0
  let reconnectDelay = 700
  let heartbeatTimer = 0
  let stateTimer = 0
  let lastSentAt = 0
  let lastSentAngle = null
  let angle = 0

  function showError(message) {
    if (!errorEl) {
      return
    }
    errorEl.hidden = !message
    errorEl.textContent = message ?? ''
  }

  function setWsStatus(state, text) {
    if (wsStatusEl) {
      wsStatusEl.dataset.state = state
      wsStatusEl.textContent = text
    }
  }

  function formatAngle(value) {
    const sign = value > 0
      ? '+'
      : ''
    return `${sign}${value}°`
  }

  function renderAngle() {
    if (angleEl) {
      angleEl.textContent = formatAngle(angle)
    }
    if (rangeEl && Number(rangeEl.value) !== angle) {
      rangeEl.value = String(angle)
    }
  }

  function socketOpen() {
    return socket !== null && socket.readyState === WebSocket.OPEN
  }

  function send(payload) {
    if (!socketOpen()) {
      return
    }
    socket.send(JSON.stringify(payload))
  }

  function sendMotion(force) {
    const now = Date.now()
    if (!force && now - lastSentAt < 100) {
      return
    }
    if (lastSentAngle === angle && !force) {
      return
    }
    lastSentAt = now
    lastSentAngle = angle
    send({ type: 'motion', gamma: angle })
    if (sentAngleEl) {
      sentAngleEl.textContent = formatAngle(angle)
    }
  }

  function setAngle(next) {
    angle = Math.max(-45, Math.min(45, Math.round(next)))
    renderAngle()
    sendMotion(false)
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
    reconnectDelay = Math.min(8000, Math.round(reconnectDelay * 1.5))
  }

  function connect() {
    if (!config) {
      return
    }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return
    }
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = 0
    }
    setWsStatus('connecting', '正在連線…')
    let ws = null
    try {
      ws = new WebSocket(`${config.wsUrl}?t=${encodeURIComponent(config.token)}`)
    }
    catch {
      setWsStatus('closed', '連線失敗')
      scheduleReconnect()
      return
    }
    socket = ws
    ws.addEventListener('open', () => {
      reconnectDelay = 700
      setWsStatus('open', '已連線')
      showError(null)
      startHeartbeat()
      sendMotion(true)
    })
    ws.addEventListener('message', (event) => {
      let message = null
      try {
        message = JSON.parse(event.data)
      }
      catch {
        return
      }
      if (message.type === 'welcome' && deviceStatusEl) {
        deviceStatusEl.textContent = `已加入（${String(message.id).slice(0, 8)}）`
      }
    })
    ws.addEventListener('close', () => {
      stopHeartbeat()
      if (socket === ws) {
        socket = null
      }
      if (deviceStatusEl) {
        deviceStatusEl.textContent = '離線'
      }
      setWsStatus('closed', '連線中斷，正在重試…')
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

  async function loadConfig() {
    try {
      const response = await fetch('/api/dev/session', { cache: 'no-store' })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      config = await response.json()
      connect()
    }
    catch {
      showError('無法取得開發用連線資訊，請確認互動服務已啟動。')
      setWsStatus('closed', '無法連線')
      scheduleReconnect()
    }
  }

  function refreshState() {
    fetch('/api/state', { cache: 'no-store' })
      .then(response => response.json())
      .then((state) => {
        if (deviceCountEl) {
          deviceCountEl.textContent = String(state?.snapshot?.devices?.length ?? 0)
        }
      })
      .catch(() => {})
  }

  function onRangeInput() {
    setAngle(Number(rangeEl.value))
  }

  renderAngle()
  leftEl?.addEventListener('click', () => setAngle(-30))
  centerEl?.addEventListener('click', () => setAngle(0))
  rightEl?.addEventListener('click', () => setAngle(30))
  rangeEl?.addEventListener('input', onRangeInput)
  stateTimer = window.setInterval(refreshState, 1000)
  refreshState()
  loadConfig()

  window.addEventListener('pagehide', () => {
    stopHeartbeat()
    if (stateTimer) {
      window.clearInterval(stateTimer)
      stateTimer = 0
    }
    if (reconnectTimer) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = 0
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
  })
})()
