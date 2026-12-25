(() => {
  'use strict'

  const PROTOCOL_VERSION = 1
  const QUICK_TOKEN_KEY = 'fan-interactify-interactive-quick'
  const VPS_SESSION_KEY = 'fan-interactify-interactive-session'
  const CLIENT_KEY_PREFIX = 'fan-interactify-interactive-client:'
  const NICKNAME_KEY = 'fan-interactify-interactive-nickname'
  const NICKNAME_MAX_CHARS = 24

  const statusEl = document.getElementById('status')
  const statusTextEl = document.getElementById('status-text')
  const noticeEl = document.getElementById('notice')
  const nicknameInput = document.getElementById('nickname')
  const nicknameSave = document.getElementById('nickname-save')
  const identityHint = document.getElementById('identity-hint')
  const activityBadge = document.getElementById('activity-badge')
  const activityTitle = document.getElementById('activity-title')
  const activityPrompt = document.getElementById('activity-prompt')
  const activityEmpty = document.getElementById('activity-empty')
  const activityMeta = document.getElementById('activity-meta')
  const testButton = document.getElementById('test-button')
  const participantCountEl = document.getElementById('participant-count')
  const leaderboardEl = document.getElementById('leaderboard')
  const leaderboardEmpty = document.getElementById('leaderboard-empty')
  const goalCurrentEl = document.getElementById('goal-current')
  const goalTargetEl = document.getElementById('goal-target')
  const goalTrackEl = document.getElementById('goal-track')
  const goalFillEl = document.getElementById('goal-fill')
  const reactionButtons = Array.from(document.querySelectorAll('[data-reaction]'))
  const goalButtons = Array.from(document.querySelectorAll('[data-goal]'))
  const reactionCountEls = {
    heart: document.getElementById('count-heart'),
    clap: document.getElementById('count-clap'),
    fire: document.getElementById('count-fire'),
    laugh: document.getElementById('count-laugh'),
  }

  let noticeTimer = 0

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

  function storageRemove(key) {
    try {
      window.sessionStorage.removeItem(key)
    }
    catch {
      // Ignore.
    }
  }

  function readJson(key) {
    const raw = storageGet(key)
    if (!raw) {
      return null
    }
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : null
    }
    catch {
      return null
    }
  }

  function stripQueryString() {
    try {
      window.history.replaceState(null, '', window.location.pathname)
    }
    catch {
      // Keep the query string if history cannot be rewritten.
    }
  }

  function resolveTarget() {
    const params = new URLSearchParams(window.location.search)
    const querySession = params.get('s')
    const queryToken = params.get('t')
    if (querySession) {
      let token = queryToken
      if (!token) {
        const stored = readJson(VPS_SESSION_KEY)
        if (stored && stored.sessionId === querySession && typeof stored.token === 'string') {
          token = stored.token
        }
      }
      if (!token) {
        return null
      }
      storageSet(VPS_SESSION_KEY, JSON.stringify({ sessionId: querySession, token }))
      storageRemove(QUICK_TOKEN_KEY)
      stripQueryString()
      return { mode: 'vps', sessionId: querySession, token }
    }
    if (queryToken) {
      storageSet(QUICK_TOKEN_KEY, queryToken)
      storageRemove(VPS_SESSION_KEY)
      stripQueryString()
      return { mode: 'quick', sessionId: null, token: queryToken }
    }
    const storedVps = readJson(VPS_SESSION_KEY)
    if (
      storedVps
      && typeof storedVps.sessionId === 'string' && storedVps.sessionId
      && typeof storedVps.token === 'string' && storedVps.token
    ) {
      return { mode: 'vps', sessionId: storedVps.sessionId, token: storedVps.token }
    }
    const storedQuick = storageGet(QUICK_TOKEN_KEY)
    if (storedQuick) {
      return { mode: 'quick', sessionId: null, token: storedQuick }
    }
    return null
  }

  const target = resolveTarget()
  const state = {
    mode: target ? target.mode : null,
    sessionId: target ? target.sessionId : null,
    joinToken: target ? target.token : null,
    ws: null,
    connecting: false,
    stopped: false,
    joined: false,
    participantId: null,
    attempts: 0,
    reconnectTimer: 0,
    reconnectDelay: 800,
    credential: null,
    signalHosts: [],
    hostIndex: 0,
    requestCounter: 0,
    snapshot: {
      protocolVersion: PROTOCOL_VERSION,
      revision: 0,
      updatedAt: 0,
      primaryActivity: null,
      reactions: { heart: 0, clap: 0, fire: 0, laugh: 0 },
      goal: { current: 0, target: 100 },
      leaderboard: [],
      participantCount: 0,
    },
  }

  function clientStorageKey() {
    return `${CLIENT_KEY_PREFIX}${state.sessionId}`
  }

  function hostFromUrl(raw) {
    if (typeof raw !== 'string' || !raw) {
      return ''
    }
    try {
      return new URL(raw, window.location.href).host
    }
    catch {
      return ''
    }
  }

  function restoreClient() {
    const stored = readJson(clientStorageKey())
    if (
      !stored
      || typeof stored.clientId !== 'string' || !stored.clientId
      || typeof stored.credential !== 'string' || !stored.credential
    ) {
      return
    }
    state.credential = { clientId: stored.clientId, credential: stored.credential }
    const hosts = Array.isArray(stored.signalHosts)
      ? stored.signalHosts.filter(item => typeof item === 'string' && item)
      : []
    if (hosts.length === 0) {
      hosts.push(window.location.host)
    }
    state.signalHosts = hosts
    state.hostIndex = 0
  }

  async function obtainCredential() {
    if (state.mode !== 'vps' || !state.sessionId || !state.joinToken) {
      return { status: 'invalid' }
    }
    const stored = readJson(clientStorageKey())
    const reuseCid = stored && typeof stored.clientId === 'string' && /^[0-9a-f]{24}$/.test(stored.clientId)
      ? stored.clientId
      : null
    let url = `${window.location.origin}/v1/sessions/${encodeURIComponent(state.sessionId)}/connect?t=${encodeURIComponent(state.joinToken)}`
    if (reuseCid) {
      url += `&cid=${encodeURIComponent(reuseCid)}`
    }
    let response
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timer = controller ? window.setTimeout(() => controller.abort(), 6000) : 0
      try {
        response = await fetch(url, {
          method: 'POST',
          cache: 'no-store',
          signal: controller ? controller.signal : undefined,
        })
      }
      finally {
        if (timer) {
          window.clearTimeout(timer)
        }
      }
    }
    catch {
      return { status: 'unavailable' }
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      return { status: 'invalid' }
    }
    if (!response.ok) {
      return { status: 'unavailable' }
    }
    let body
    try {
      body = await response.json()
    }
    catch {
      return { status: 'unavailable' }
    }
    if (typeof body.clientId !== 'string' || typeof body.credential !== 'string') {
      return { status: 'unavailable' }
    }
    const hosts = []
    const pushHost = (host) => {
      if (host && !hosts.includes(host)) {
        hosts.push(host)
      }
    }
    pushHost(hostFromUrl(body.shardUrl))
    if (Array.isArray(body.failoverUrls)) {
      for (const raw of body.failoverUrls) {
        pushHost(hostFromUrl(raw))
      }
    }
    pushHost(window.location.host)
    if (hosts.length === 0) {
      hosts.push(window.location.host)
    }
    state.credential = { clientId: body.clientId, credential: body.credential }
    state.signalHosts = hosts
    state.hostIndex = 0
    storageSet(clientStorageKey(), JSON.stringify({
      clientId: body.clientId,
      credential: body.credential,
      signalHosts: hosts,
    }))
    return { status: 'ok' }
  }

  function buildWebSocketUrl() {
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
    if (state.mode === 'quick') {
      return `${scheme}://${window.location.host}/interaction/ws?t=${encodeURIComponent(state.joinToken)}`
    }
    const hosts = state.signalHosts.length > 0 ? state.signalHosts : [window.location.host]
    const host = hosts[state.hostIndex % hosts.length]
    return `${scheme}://${host}/signal?session=${encodeURIComponent(state.sessionId)}&role=client&v=${PROTOCOL_VERSION}&cid=${encodeURIComponent(state.credential.clientId)}&credential=${encodeURIComponent(state.credential.credential)}`
  }

  function setStatus(status, text) {
    statusEl.dataset.state = status
    statusTextEl.textContent = text
  }

  function showNotice(text, tone, persistent) {
    window.clearTimeout(noticeTimer)
    noticeEl.textContent = text
    noticeEl.dataset.tone = tone || 'error'
    noticeEl.hidden = false
    if (!persistent) {
      noticeTimer = window.setTimeout(() => {
        noticeEl.hidden = true
      }, 4200)
    }
  }

  function clearNotice() {
    window.clearTimeout(noticeTimer)
    noticeEl.hidden = true
  }

  function stopWithError(message) {
    state.stopped = true
    if (state.reconnectTimer) {
      window.clearTimeout(state.reconnectTimer)
      state.reconnectTimer = 0
    }
    const ws = state.ws
    state.ws = null
    if (ws) {
      try {
        ws.close()
      }
      catch {
        // Ignore.
      }
    }
    state.joined = false
    state.participantId = null
    setStatus('invalid', '無法連線')
    showNotice(message, 'error', true)
    updateIdentityHint()
    syncButtons()
  }

  function scheduleReconnect() {
    if (state.stopped || state.reconnectTimer) {
      return
    }
    const delay = state.reconnectDelay
    state.reconnectTimer = window.setTimeout(() => {
      state.reconnectTimer = 0
      void connect()
    }, delay)
    state.reconnectDelay = Math.min(12000, Math.round(state.reconnectDelay * 1.7))
  }

  function isSocketOpen() {
    return Boolean(state.ws && state.ws.readyState === WebSocket.OPEN)
  }

  function isSocketActive() {
    return Boolean(
      state.ws
      && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING),
    )
  }

  async function connect() {
    if (state.stopped || state.connecting || isSocketActive()) {
      return
    }
    if (state.reconnectTimer) {
      window.clearTimeout(state.reconnectTimer)
      state.reconnectTimer = 0
    }
    if (!state.mode) {
      return
    }
    state.connecting = true
    try {
      if (state.mode === 'vps') {
        if (!state.credential || state.attempts >= 2) {
          const result = await obtainCredential()
          if (state.stopped) {
            return
          }
          if (result.status === 'invalid') {
            stopWithError('直播連線已更新或結束，請重新掃描 QR Code。')
            return
          }
          if (result.status !== 'ok') {
            setStatus('reconnecting', '重新連線中…')
            scheduleReconnect()
            return
          }
        }
      }
      const url = buildWebSocketUrl()
      if (state.attempts >= 3) {
        setStatus('reconnecting', '無法連線，重試中…')
      }
      else {
        setStatus(state.attempts > 0 ? 'reconnecting' : 'connecting', state.attempts > 0 ? '重新連線中…' : '正在連線…')
      }
      let ws
      try {
        ws = new WebSocket(url)
      }
      catch {
        state.attempts += 1
        scheduleReconnect()
        return
      }
      state.ws = ws
      ws.addEventListener('open', () => {
        if (state.ws !== ws) {
          return
        }
        setStatus('connecting', '正在加入互動…')
      })
      ws.addEventListener('message', (event) => {
        if (state.ws !== ws) {
          return
        }
        if (typeof event.data === 'string') {
          handleFrame(event.data)
        }
      })
      ws.addEventListener('close', (event) => {
        if (state.ws !== ws) {
          return
        }
        handleClose(event)
      })
      ws.addEventListener('error', () => {
        // The close event performs cleanup and reconnect scheduling.
      })
    }
    catch {
      state.attempts += 1
      scheduleReconnect()
    }
    finally {
      state.connecting = false
    }
  }

  function handleClose(event) {
    state.ws = null
    state.joined = false
    state.participantId = null
    updateIdentityHint()
    syncButtons()
    if (state.stopped) {
      return
    }
    if (event.code === 1008) {
      stopWithError('操作太頻繁，連線已中斷。請稍後重新整理頁面。')
      return
    }
    if (event.code === 1009) {
      stopWithError('訊息超過大小限制，連線已中斷。')
      return
    }
    state.attempts += 1
    if (state.mode === 'vps' && state.signalHosts.length > 1) {
      state.hostIndex = (state.hostIndex + 1) % state.signalHosts.length
    }
    scheduleReconnect()
  }

  function handleFrame(raw) {
    let frame
    try {
      frame = JSON.parse(raw)
    }
    catch {
      return
    }
    if (!frame || typeof frame !== 'object' || frame.type !== 'interaction') {
      return
    }
    const message = frame.message
    if (!message || typeof message !== 'object') {
      return
    }
    switch (message.type) {
      case 'welcome':
        onWelcome(message)
        break
      case 'snapshot':
        applySnapshot(message.snapshot)
        break
      case 'rejected':
        onRejected(message)
        break
      default:
        break
    }
  }

  function onWelcome(message) {
    if (message.protocolVersion !== PROTOCOL_VERSION) {
      stopWithError('互動版本不相容，請重新整理頁面後再試。')
      return
    }
    if (typeof message.participantId !== 'string' || !message.participantId) {
      stopWithError('無法取得互動身分，請稍後再試。')
      return
    }
    state.participantId = message.participantId
    state.joined = true
    state.attempts = 0
    state.reconnectDelay = 800
    clearNotice()
    setStatus('online', '已連線')
    applySnapshot(message.snapshot)
    sendJoin()
    updateIdentityHint()
    syncButtons()
  }

  function onRejected(message) {
    let text = typeof message.message === 'string' ? message.message : ''
    if (!text) {
      switch (message.code) {
        case 'rate_limited':
          text = '操作太頻繁，請稍後再試。'
          break
        case 'not_joined':
          text = '請重新加入直播互動後再試。'
          break
        case 'host_offline':
          text = '直播主持人目前離線。'
          break
        default:
          text = '操作未成功，請稍後再試。'
          break
      }
    }
    showNotice(text, 'error')
  }

  function applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') {
      return
    }
    if (typeof snapshot.revision !== 'number') {
      return
    }
    if (snapshot.protocolVersion !== undefined && snapshot.protocolVersion !== PROTOCOL_VERSION) {
      showNotice('互動版本不相容，請重新整理頁面後再試。', 'error')
      return
    }
    state.snapshot = snapshot
    render()
  }

  function nicknameValue() {
    return nicknameInput.value.trim().slice(0, NICKNAME_MAX_CHARS)
  }

  function sendEnvelope(message) {
    if (!isSocketOpen()) {
      return false
    }
    try {
      state.ws.send(JSON.stringify({ type: 'interaction', message }))
      return true
    }
    catch {
      return false
    }
  }

  function sendJoin() {
    const message = { type: 'join' }
    const nickname = nicknameValue()
    if (nickname) {
      message.nickname = nickname
    }
    sendEnvelope(message)
  }

  function makeRequestId() {
    if (typeof window.crypto !== 'undefined' && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID()
    }
    state.requestCounter += 1
    return `r-${Date.now().toString(36)}-${state.requestCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }

  function sendAction(action) {
    if (!state.joined || !isSocketOpen()) {
      showNotice('尚未連線，請稍候再試。', 'error')
      return
    }
    let activityId = 'global'
    if (action.kind === 'test') {
      const activity = state.snapshot.primaryActivity
      if (!activity || !activity.id) {
        showNotice('目前沒有進行中的測試活動。', 'error')
        return
      }
      activityId = activity.id
    }
    const sent = sendEnvelope({
      type: 'action',
      activityId,
      requestId: makeRequestId(),
      action,
    })
    if (!sent) {
      showNotice('連線暫時中斷，請稍後再試。', 'error')
    }
  }

  function updateIdentityHint() {
    if (state.joined) {
      const nickname = nicknameValue()
      identityHint.textContent = nickname
        ? `已以「${nickname}」加入直播互動。`
        : '已以匿名觀眾加入直播互動。'
      return
    }
    if (state.mode) {
      identityHint.textContent = '連線後會自動以匿名身分加入，也可以設定暱稱。'
      return
    }
    identityHint.textContent = '尚未取得加入連結。'
  }

  function syncButtons() {
    const canAct = Boolean(state.joined && isSocketOpen())
    for (const button of reactionButtons) {
      button.disabled = !canAct
    }
    for (const button of goalButtons) {
      button.disabled = !canAct
    }
    if (!testButton.hidden) {
      testButton.disabled = !canAct
    }
  }

  function renderActivity() {
    const activity = state.snapshot.primaryActivity
    if (!activity) {
      activityBadge.textContent = '無活動'
      activityBadge.dataset.status = 'none'
      activityTitle.textContent = '等待直播主建立活動'
      activityPrompt.hidden = true
      activityPrompt.textContent = ''
      testButton.hidden = true
      activityEmpty.hidden = false
      activityEmpty.textContent = '你仍然可以送出即時反應，也能為共同目標加分。'
      activityMeta.hidden = true
      activityMeta.textContent = ''
      return
    }
    const activityStatus = activity.status || 'draft'
    activityBadge.dataset.status = activityStatus
    activityBadge.textContent = activityStatus === 'open'
      ? '進行中'
      : activityStatus === 'draft'
        ? '尚未開始'
        : '已結束'
    activityTitle.textContent = typeof activity.title === 'string' && activity.title
      ? activity.title
      : '未命名活動'
    if (typeof activity.prompt === 'string' && activity.prompt) {
      activityPrompt.textContent = activity.prompt
      activityPrompt.hidden = false
    }
    else {
      activityPrompt.textContent = ''
      activityPrompt.hidden = true
    }
    if (activity.kind !== 'test') {
      testButton.hidden = true
      activityEmpty.hidden = false
      activityEmpty.textContent = '此活動類型尚未在目前階段開放，仍可使用即時反應與共同目標。'
      activityMeta.hidden = true
      activityMeta.textContent = ''
      return
    }
    if (activityStatus === 'open') {
      testButton.hidden = false
      activityEmpty.hidden = true
      activityEmpty.textContent = ''
    }
    else {
      testButton.hidden = true
      activityEmpty.hidden = false
      activityEmpty.textContent = activityStatus === 'draft'
        ? '活動尚未開始，請等待直播主開始。'
        : '活動已結束，感謝參與。'
    }
    const count = Number(activity.testCount) || 0
    activityMeta.hidden = false
    activityMeta.textContent = `已收到 ${count} 次測試`
  }

  function renderLeaderboard() {
    const entries = Array.isArray(state.snapshot.leaderboard)
      ? state.snapshot.leaderboard.slice(0, 10)
      : []
    leaderboardEl.textContent = ''
    leaderboardEl.hidden = entries.length === 0
    leaderboardEmpty.hidden = entries.length > 0
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      if (!entry || typeof entry !== 'object') {
        continue
      }
      const participantId = typeof entry.participantId === 'string' ? entry.participantId : ''
      const nickname = typeof entry.nickname === 'string' ? entry.nickname : ''
      const isSelf = Boolean(participantId && participantId === state.participantId)
      const item = document.createElement('li')
      item.className = isSelf ? 'leaderboard-item self' : 'leaderboard-item'

      const rank = document.createElement('span')
      rank.className = 'leaderboard-rank'
      rank.textContent = String(index + 1)

      const name = document.createElement('span')
      name.className = 'leaderboard-name'
      const displayName = nickname || `觀眾 ${participantId.slice(0, 6) || '匿名'}`
      name.textContent = isSelf ? `${displayName}（你）` : displayName

      const score = document.createElement('strong')
      score.className = 'leaderboard-score'
      score.textContent = String(Number(entry.score) || 0)

      item.appendChild(rank)
      item.appendChild(name)
      item.appendChild(score)
      leaderboardEl.appendChild(item)
    }
  }

  function render() {
    const snapshot = state.snapshot
    const reactions = snapshot.reactions && typeof snapshot.reactions === 'object'
      ? snapshot.reactions
      : {}
    for (const key of Object.keys(reactionCountEls)) {
      const targetEl = reactionCountEls[key]
      if (targetEl) {
        targetEl.textContent = String(Number(reactions[key]) || 0)
      }
    }
    const goal = snapshot.goal && typeof snapshot.goal === 'object'
      ? snapshot.goal
      : { current: 0, target: 100 }
    const current = Number(goal.current) || 0
    const goalTarget = Number(goal.target) || 0
    const percent = goalTarget > 0 ? Math.min(100, Math.round((current / goalTarget) * 100)) : 0
    goalCurrentEl.textContent = String(current)
    goalTargetEl.textContent = String(goalTarget)
    goalFillEl.style.width = `${percent}%`
    goalTrackEl.setAttribute('aria-valuemax', String(goalTarget))
    goalTrackEl.setAttribute('aria-valuenow', String(current))
    participantCountEl.textContent = String(Number(snapshot.participantCount) || 0)
    renderActivity()
    renderLeaderboard()
    syncButtons()
  }

  function saveNickname() {
    const raw = nicknameValue()
    nicknameInput.value = raw
    if (raw) {
      storageSet(NICKNAME_KEY, raw)
    }
    else {
      storageRemove(NICKNAME_KEY)
    }
    updateIdentityHint()
    if (state.joined && isSocketOpen()) {
      sendJoin()
      showNotice('已更新暱稱。', 'info')
    }
    else {
      showNotice(raw ? '已儲存暱稱，連線後會自動套用。' : '已清除暱稱，將以匿名加入。', 'info')
    }
  }

  function init() {
    nicknameInput.value = storageGet(NICKNAME_KEY) || ''
    nicknameSave.addEventListener('click', saveNickname)
    nicknameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        saveNickname()
      }
    })
    for (const button of reactionButtons) {
      button.addEventListener('click', () => {
        sendAction({ kind: 'reaction', reaction: button.dataset.reaction })
      })
    }
    for (const button of goalButtons) {
      button.addEventListener('click', () => {
        const amount = Number(button.dataset.goal)
        if (Number.isInteger(amount) && amount >= 1 && amount <= 5) {
          sendAction({ kind: 'goal', amount })
        }
      })
    }
    testButton.addEventListener('click', () => {
      const activity = state.snapshot.primaryActivity
      if (!activity || activity.kind !== 'test' || activity.status !== 'open') {
        return
      }
      sendAction({ kind: 'test' })
    })
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || state.stopped || !state.mode || state.connecting || isSocketActive()) {
        return
      }
      if (state.reconnectTimer) {
        window.clearTimeout(state.reconnectTimer)
        state.reconnectTimer = 0
      }
      void connect()
    })
    window.addEventListener('online', () => {
      if (state.stopped || !state.mode || state.connecting || isSocketActive()) {
        return
      }
      if (state.reconnectTimer) {
        window.clearTimeout(state.reconnectTimer)
        state.reconnectTimer = 0
      }
      void connect()
    })

    render()
    updateIdentityHint()
    if (!state.mode) {
      state.stopped = true
      setStatus('invalid', '無法加入')
      showNotice('請掃描直播主提供的 QR Code，或使用互動連結加入。', 'error', true)
      syncButtons()
      return
    }
    if (state.mode === 'vps') {
      restoreClient()
    }
    setStatus('connecting', '正在連線…')
    void connect()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  }
  else {
    init()
  }
})()
