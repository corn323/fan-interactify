(() => {
  const statusEl = document.getElementById('status')
  const statusTextEl = document.getElementById('status-text')
  const permissionEl = document.getElementById('permission')
  const permissionButton = document.getElementById('permission-button')
  const hintEl = document.getElementById('hint')
  const noteEl = document.getElementById('note')
  const stickEl = document.getElementById('stick')

  const TOKEN_STORAGE_KEY = 'fan-interactify-session'
  const CLIENT_STORAGE_KEY = 'fan-interactify-client'
  const CREDENTIAL_STORAGE_KEY = 'fan-interactify-credential'
  const PROTOCOL_VERSION = 1
  const MAX_P2P_ATTEMPTS = 2
  const PEER_TIMEOUT_MS = 12_000
  const STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ]
  const ICE_SERVERS = {
    iceServers: STUN_SERVERS,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  }
  const wsProtocol = location.protocol === 'https:'
    ? 'wss'
    : 'ws'
  const pathMatch = /^\/j\/([\w-]{8,64})\/?$/.exec(location.pathname)
  const vpsSessionId = pathMatch
    ? pathMatch[1]
    : null
  const isVps = Boolean(vpsSessionId)
  const storageSuffix = vpsSessionId
    ? `:${vpsSessionId}`
    : ''

  function storageGet(key) {
    try {
      return window.sessionStorage.getItem(key)
    }
    catch {
      return null
    }
  }

  function storageSet(key, value) {
    try {
      window.sessionStorage.setItem(key, value)
    }
    catch {
      // Storage may be unavailable in private mode.
    }
  }

  function readSessionToken() {
    const fromUrl = new URLSearchParams(location.search).get('t')
    const key = `${TOKEN_STORAGE_KEY}${storageSuffix}`
    if (fromUrl) {
      storageSet(key, fromUrl)
      try {
        history.replaceState(null, '', location.pathname)
      }
      catch {
        // Keep the query string if history cannot be rewritten.
      }
      return fromUrl
    }
    return storageGet(key)
  }

  const sessionToken = readSessionToken()
  const supportsOrientation = typeof window.DeviceOrientationEvent !== 'undefined'
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const canUseSensor = supportsOrientation && navigator.maxTouchPoints > 0
  const needsPermission = isIOS
    && supportsOrientation
    && typeof window.DeviceOrientationEvent.requestPermission === 'function'

  // Two independent lifecycles: the signaling WebSocket and the P2P data path.
  const SIGNAL = {
    IDLE: 'idle',
    CONNECTING: 'connecting',
    OPEN: 'open',
    RECONNECTING: 'reconnecting',
    ENDED: 'ended',
  }
  const DATA = {
    NONE: 'none',
    NEGOTIATING: 'negotiating',
    P2P: 'p2p',
    RELAY: 'relay',
  }

  let signalState = SIGNAL.IDLE
  let dataState = DATA.NONE
  let socket = null
  let reconnectTimer = 0
  let reconnectDelay = 800
  let failedConnects = 0
  let welcomeSeen = false
  let credential = null
  let heartbeatTimer = 0
  let heartbeatMs = 4000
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
  let sessionMode = isVps
    ? 'unknown'
    : 'quick'
  let hostOnline = false
  let peerConnection = null
  let dataChannel = null
  let peerTimer = 0
  let retryTimer = 0
  let p2pAttempts = 0
  let fallbackDone = false
  let pendingFallback = null
  let peerCreated = false
  let iceQueue = []
  let seq = 0
  let terminalClose = false
  let peerToken = 0

  function nextSeq() {
    seq += 1
    return seq
  }

  function eventPayload(type, gamma) {
    const event = {
      type,
      seq: nextSeq(),
      ts: Date.now(),
    }
    if (type === 'motion') {
      event.gamma = typeof gamma === 'number'
        ? Math.round(Math.max(-180, Math.min(180, gamma)) * 10) / 10
        : 0
    }
    return event
  }

  function assetUrl(raw) {
    if (!raw || !isVps || !sessionToken) {
      return raw
    }
    try {
      const url = new URL(raw, location.origin)
      if (url.origin !== location.origin || !url.pathname.startsWith('/v1/sessions/')) {
        return raw
      }
      url.searchParams.set('t', sessionToken)
      return `${url.pathname}${url.search}`
    }
    catch {
      return raw
    }
  }

  function applyDisplay(next) {
    if (!next || typeof next !== 'object') {
      return
    }
    swingAmplitude = typeof next.swingAmplitude === 'number'
      ? Math.max(0.4, Math.min(1.8, next.swingAmplitude))
      : 1
    if (stickEl) {
      const imageUrl = assetUrl(next.imageUrl)
      if (typeof imageUrl === 'string' && imageUrl && stickEl.getAttribute('src') !== imageUrl) {
        imageFallback = false
        stickEl.src = imageUrl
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
    if (isVps) {
      return
    }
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

  function dataChannelOpen() {
    return dataChannel !== null && dataChannel.readyState === 'open'
  }

  function p2pActive() {
    return dataState === DATA.P2P && dataChannelOpen()
  }

  function sendRaw(payload) {
    if (!socketOpen()) {
      return false
    }
    try {
      socket.send(JSON.stringify(payload))
      return true
    }
    catch {
      return false
    }
  }

  function sendSignal(data) {
    sendRaw({ type: 'signal', data })
  }

  function sendRelay(event) {
    sendRaw({ type: 'relay', event })
  }

  function sendEvent(type, gamma) {
    const event = eventPayload(type, gamma)
    if (dataChannelOpen()) {
      try {
        dataChannel.send(JSON.stringify(event))
        return
      }
      catch {
        // Fall through to the WebSocket path below.
      }
    }
    if (isVps) {
      sendRelay(event)
    }
    else {
      sendRaw(event)
    }
  }

  function relayStatusText() {
    if (sessionMode === 'vps-relay') {
      return '已連線（Relay）'
    }
    return p2pActive()
      ? '已連線'
      : '已連線（Relay 備援）'
  }

  function refreshStatus() {
    if (terminalClose) {
      return
    }
    if (signalState === SIGNAL.OPEN) {
      if (isVps && !hostOnline) {
        setStatus('online', '等待直播主上線')
        return
      }
      setStatus('online', isVps
        ? relayStatusText()
        : '已連線')
      return
    }
    if (signalState === SIGNAL.RECONNECTING || signalState === SIGNAL.CONNECTING) {
      if (p2pActive()) {
        setStatus('online', '已連線（P2P）')
        return
      }
      setStatus('offline', '連線中斷，正在重新連線…')
      return
    }
    if (signalState === SIGNAL.ENDED || terminalClose) {
      return
    }
    setStatus('offline', '連線中斷，正在重新連線…')
  }

  function startHeartbeat() {
    stopHeartbeat()
    heartbeatTimer = window.setInterval(() => {
      sendEvent('heartbeat')
    }, heartbeatMs)
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      window.clearInterval(heartbeatTimer)
      heartbeatTimer = 0
    }
  }

  function clearPeerTimers() {
    if (peerTimer) {
      window.clearTimeout(peerTimer)
      peerTimer = 0
    }
    if (retryTimer) {
      window.clearTimeout(retryTimer)
      retryTimer = 0
    }
  }

  // Closes only the P2P objects. Never touches the signaling socket.
  function closePeer() {
    clearPeerTimers()
    peerToken += 1
    iceQueue = []
    if (dataChannel) {
      try {
        dataChannel.onopen = null
        dataChannel.onclose = null
        dataChannel.onmessage = null
        dataChannel.close()
      }
      catch {
        // Ignore.
      }
      dataChannel = null
    }
    if (peerConnection) {
      try {
        peerConnection.onicecandidate = null
        peerConnection.onconnectionstatechange = null
        peerConnection.close()
      }
      catch {
        // Ignore.
      }
      peerConnection = null
    }
    if (dataState === DATA.P2P || dataState === DATA.NEGOTIATING) {
      dataState = fallbackDone
        ? DATA.RELAY
        : DATA.NONE
    }
    refreshStatus()
  }

  // Single-shot fallback: after this, no new PeerConnection is created until a
  // fresh session welcome resets the guard.
  function switchToRelay(reason, notifyHost) {
    const hadPeer = peerCreated
    fallbackDone = true
    closePeer()
    dataState = DATA.RELAY
    if (notifyHost && hadPeer) {
      if (socketOpen()) {
        sendSignal({ kind: 'fallback', reason })
      }
      else {
        // Deliver it once the signaling socket is back.
        pendingFallback = reason
      }
    }
    refreshStatus()
  }

  function retryOrFallback(reason, token) {
    if (token !== peerToken) {
      return
    }
    if (terminalClose || fallbackDone) {
      return
    }
    if (!isVps || sessionMode !== 'vps-p2p') {
      closePeer()
      dataState = DATA.RELAY
      refreshStatus()
      return
    }
    if (p2pAttempts < MAX_P2P_ATTEMPTS && socketOpen()) {
      p2pAttempts += 1
      closePeer()
      dataState = DATA.NEGOTIATING
      setStatus('connecting', '正在重新建立 P2P 連線…')
      retryTimer = window.setTimeout(() => {
        retryTimer = 0
        startP2p()
      }, 600)
      return
    }
    switchToRelay(reason, true)
  }

  function schedulePeerTimeout(token) {
    if (peerTimer) {
      window.clearTimeout(peerTimer)
    }
    peerTimer = window.setTimeout(() => {
      peerTimer = 0
      if (token !== peerToken || p2pActive()) {
        return
      }
      retryOrFallback('p2p_timeout', token)
    }, PEER_TIMEOUT_MS)
  }

  function addRemoteIce(candidate) {
    if (!peerConnection || !candidate || !candidate.candidate) {
      return
    }
    const init = {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid ?? null,
      sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    }
    if (peerConnection.remoteDescription === null) {
      iceQueue.push(init)
      return
    }
    peerConnection.addIceCandidate(init).catch(() => {})
  }

  function flushIceQueue(pc) {
    const queued = iceQueue
    iceQueue = []
    for (const candidate of queued) {
      if (peerConnection !== pc) {
        return
      }
      pc.addIceCandidate(candidate).catch(() => {})
    }
  }

  function startP2p() {
    if (!isVps || sessionMode !== 'vps-p2p' || !hostOnline
      || fallbackDone || terminalClose) {
      return
    }
    // Without WebRTC there is nothing to negotiate: go straight to the relay
    // once instead of waiting for a peer timeout that can never fire.
    if (!window.RTCPeerConnection) {
      switchToRelay('webrtc_unsupported', false)
      return
    }
    if (!socketOpen()) {
      return
    }
    if (peerConnection || dataState === DATA.P2P) {
      return
    }
    closePeer()
    const token = ++peerToken
    peerCreated = true
    dataState = DATA.NEGOTIATING
    const pc = new RTCPeerConnection(ICE_SERVERS)
    peerConnection = pc
    const channel = pc.createDataChannel('fan-interactify', { ordered: true })
    dataChannel = channel

    channel.onopen = () => {
      if (token !== peerToken || peerConnection !== pc) {
        return
      }
      dataState = DATA.P2P
      p2pAttempts = 0
      fallbackDone = false
      clearPeerTimers()
      refreshStatus()
      sendEvent('heartbeat')
    }
    channel.onclose = () => {
      if (token !== peerToken || peerConnection !== pc) {
        return
      }
      if (dataState === DATA.P2P) {
        retryOrFallback('datachannel_closed', token)
      }
    }

    pc.onicecandidate = (event) => {
      if (token !== peerToken || !event.candidate) {
        return
      }
      sendSignal({
        kind: 'ice',
        candidate: {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      })
    }

    pc.onconnectionstatechange = () => {
      if (token !== peerToken || peerConnection !== pc) {
        return
      }
      if (pc.connectionState === 'connected') {
        if (channel.readyState === 'open' && dataState !== DATA.P2P) {
          dataState = DATA.P2P
          p2pAttempts = 0
          clearPeerTimers()
          refreshStatus()
        }
      }
      else if (pc.connectionState === 'failed') {
        retryOrFallback('p2p_failed', token)
      }
      else if (pc.connectionState === 'disconnected') {
        schedulePeerTimeout(token)
      }
    }

    pc.createOffer()
      .then((offer) => {
        if (token !== peerToken || peerConnection !== pc) {
          return null
        }
        return pc.setLocalDescription(offer).then(() => {
          if (token !== peerToken || peerConnection !== pc) {
            return
          }
          const sdp = pc.localDescription?.sdp ?? offer.sdp
          if (!sdp) {
            throw new Error('empty_offer')
          }
          sendSignal({ kind: 'offer', sdp })
          setStatus('connecting', '正在建立 P2P 連線…')
          schedulePeerTimeout(token)
        })
      })
      .catch(() => {
        retryOrFallback('offer_failed', token)
      })
  }

  function handleSignal(data) {
    if (!data || typeof data !== 'object') {
      return
    }
    if (data.kind === 'fallback') {
      switchToRelay('host_fallback', false)
      return
    }
    const pc = peerConnection
    if (!pc) {
      return
    }
    const token = peerToken
    if (data.kind === 'answer' && typeof data.sdp === 'string') {
      pc.setRemoteDescription({ type: 'answer', sdp: data.sdp })
        .then(() => {
          if (token !== peerToken || peerConnection !== pc) {
            return
          }
          flushIceQueue(pc)
        })
        .catch(() => {
          retryOrFallback('answer_failed', token)
        })
      return
    }
    if (data.kind === 'ice' && data.candidate) {
      addRemoteIce(data.candidate)
    }
  }

  function resetSessionState(message) {
    sessionMode = message.mode === 'vps-relay'
      ? 'vps-relay'
      : 'vps-p2p'
    hostOnline = message.hostOnline === true
    if (typeof message.heartbeatMs === 'number' && message.heartbeatMs >= 1000) {
      heartbeatMs = message.heartbeatMs
    }
    applyDisplay(message.display)
    startHeartbeat()
    p2pAttempts = 0
    fallbackDone = false
    peerCreated = false
    refreshStatus()
  }

  function handleVpsMessage(message) {
    if (!message || typeof message !== 'object') {
      return
    }
    if (message.type === 'welcome') {
      welcomeSeen = true
      failedConnects = 0
      resetSessionState(message)
      if (pendingFallback) {
        sendSignal({ kind: 'fallback', reason: pendingFallback })
        pendingFallback = null
        fallbackDone = true
        dataState = DATA.RELAY
        refreshStatus()
        return
      }
      if (sessionMode === 'vps-p2p' && hostOnline && !p2pActive()) {
        startP2p()
      }
      else if (sessionMode === 'vps-relay') {
        dataState = DATA.RELAY
      }
      return
    }
    if (message.type === 'display') {
      applyDisplay(message.display)
      return
    }
    if (message.type === 'relay' && message.event && message.event.type === 'display') {
      applyDisplay(message.event.display)
      return
    }
    if (message.type === 'host-status') {
      hostOnline = message.online === true
      if (!hostOnline) {
        closePeer()
        dataState = DATA.NONE
        fallbackDone = false
        peerCreated = false
        setStatus('online', '等待直播主上線')
        return
      }
      refreshStatus()
      if (sessionMode === 'vps-p2p' && !p2pActive() && !fallbackDone) {
        p2pAttempts = 0
        startP2p()
      }
      return
    }
    if (message.type === 'signal') {
      handleSignal(message.data)
      return
    }
    if (message.type === 'error') {
      switchToRelay('server_error', false)
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer || terminalClose) {
      return
    }
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = 0
      void connect()
    }, reconnectDelay)
    reconnectDelay = Math.min(10000, Math.round(reconnectDelay * 1.6))
  }

  async function obtainCredential(force) {
    if (!isVps || !vpsSessionId || !sessionToken) {
      return { status: 'invalid' }
    }
    const idKey = `${CLIENT_STORAGE_KEY}:${vpsSessionId}`
    const credentialKey = `${CREDENTIAL_STORAGE_KEY}:${vpsSessionId}`
    if (!force) {
      const storedId = storageGet(idKey)
      const storedCredential = storageGet(credentialKey)
      if (storedId && storedCredential) {
        return { status: 'ok', clientId: storedId, credential: storedCredential }
      }
    }
    try {
      const response = await fetch(
        `/v1/sessions/${encodeURIComponent(vpsSessionId)}/connect?t=${encodeURIComponent(sessionToken)}`,
        { method: 'POST', cache: 'no-store' },
      )
      if (response.status === 401 || response.status === 404) {
        // The session or token no longer exists (for example after a VPS
        // restart wiped the in-memory store).
        return { status: 'invalid' }
      }
      if (!response.ok) {
        return { status: 'unavailable' }
      }
      const body = await response.json()
      if (typeof body.clientId !== 'string' || typeof body.credential !== 'string') {
        return { status: 'unavailable' }
      }
      storageSet(idKey, body.clientId)
      storageSet(credentialKey, body.credential)
      return { status: 'ok', clientId: body.clientId, credential: body.credential }
    }
    catch {
      return { status: 'unavailable' }
    }
  }

  function showSessionEnded() {
    setStatus('token', '直播連線已更新')
    if (hintEl) {
      hintEl.textContent = '請重新掃描直播主提供的 QR Code。'
    }
  }

  async function connect() {
    if (!sessionToken) {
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
    let url
    if (isVps && vpsSessionId) {
      // Repeated failures refresh the credential: the relay may have restarted
      // and invalidated everything it had in memory.
      if (!credential || failedConnects >= 2) {
        const result = await obtainCredential(failedConnects >= 2)
        if (result.status === 'invalid') {
          signalState = SIGNAL.RECONNECTING
          showSessionEnded()
          scheduleReconnect()
          return
        }
        if (result.status !== 'ok') {
          signalState = SIGNAL.RECONNECTING
          scheduleReconnect()
          return
        }
        credential = result
      }
      url = `${wsProtocol}://${location.host}/signal?session=${encodeURIComponent(vpsSessionId)}&role=client&v=${PROTOCOL_VERSION}&cid=${encodeURIComponent(credential.clientId)}&credential=${encodeURIComponent(credential.credential)}`
    }
    else {
      url = `${wsProtocol}://${location.host}/ws?t=${encodeURIComponent(sessionToken)}`
    }
    if (!needsPermission || attached) {
      setStatus('connecting', '正在連線…')
    }
    signalState = SIGNAL.CONNECTING
    let ws = null
    try {
      ws = new WebSocket(url)
    }
    catch {
      scheduleReconnect()
      return
    }
    socket = ws
    welcomeSeen = false
    ws.addEventListener('open', () => {
      reconnectDelay = 800
      signalState = SIGNAL.OPEN
      if (!isVps) {
        setStatus('online', '已連線')
        startHeartbeat()
        return
      }
      // A DataChannel that survived the outage must not be downgraded by a
      // late WebSocket open event.
      if (p2pActive()) {
        refreshStatus()
      }
    })
    ws.addEventListener('message', (event) => {
      let message = null
      try {
        message = JSON.parse(event.data)
      }
      catch {
        return
      }
      if (isVps) {
        handleVpsMessage(message)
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
    ws.addEventListener('close', (event) => {
      if (socket === ws) {
        socket = null
      }
      if (isVps && (event.code === 4000 || event.code === 4004 || event.code === 4001)) {
        terminalClose = true
        signalState = SIGNAL.ENDED
        stopHeartbeat()
        closePeer()
        dataState = DATA.NONE
        const text = event.code === 4001
          ? '此頁已由其他視窗接手。'
          : '直播連線已結束。'
        setStatus('token', text)
        if (hintEl) {
          hintEl.textContent = '請重新掃描直播主提供的 QR Code。'
        }
        return
      }
      // The signaling socket dropped, but an established DataChannel keeps
      // working. Only the WebSocket lifecycle is affected here.
      signalState = SIGNAL.RECONNECTING
      if (!welcomeSeen) {
        failedConnects += 1
      }
      refreshStatus()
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
      sendEvent('motion', gamma)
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
        void connect()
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
        void connect()
      }
      else {
        sendEvent('heartbeat')
      }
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
    // Try the DataChannel first, then the WebSocket, whichever still works.
    sendEvent('bye')
    closePeer()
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
    void connect()
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('online', () => {
    if (!canUseSensor || (needsPermission && !attached)) {
      return
    }
    if (!socketOpen()) {
      void connect()
    }
  })
})()
