(() => {
  'use strict'

  const PROTOCOL_VERSION = 1
  const QUICK_TOKEN_KEY = 'fan-interactify-interactive-quick'
  const VPS_SESSION_KEY = 'fan-interactify-interactive-session'
  const CLIENT_KEY_PREFIX = 'fan-interactify-interactive-client:'
  const PARTICIPANT_KEY_PREFIX = 'fan-interactify-interactive-participant:'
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
  const questionMeta = document.getElementById('activity-question-meta')
  const activityForm = document.getElementById('activity-form')
  const choiceFieldset = document.getElementById('choice-fieldset')
  const choiceLegend = document.getElementById('choice-legend')
  const choiceOptionsEl = document.getElementById('choice-options')
  const textAnswerRow = document.getElementById('text-answer-row')
  const textAnswerInput = document.getElementById('text-answer')
  const activitySubmit = document.getElementById('activity-submit')
  const mySubmissionEl = document.getElementById('my-submission')
  const revealedResultEl = document.getElementById('revealed-result')
  const activityResultsEl = document.getElementById('activity-results')
  const wordCloudPanel = document.getElementById('word-cloud-panel')
  const wordCloudInput = document.getElementById('word-cloud-input')
  const wordCloudSubmit = document.getElementById('word-cloud-submit')
  const wordCloudMine = document.getElementById('word-cloud-mine')
  const wordCloudEntriesEl = document.getElementById('word-cloud-entries')
  const qaPanel = document.getElementById('qa-panel')
  const qaInput = document.getElementById('qa-input')
  const qaSubmitButton = document.getElementById('qa-submit')
  const qaMineEl = document.getElementById('qa-mine')
  const qaListEl = document.getElementById('qa-list')
  const rafflePanel = document.getElementById('raffle-panel')
  const raffleStatusEl = document.getElementById('raffle-status')
  const raffleEnterButton = document.getElementById('raffle-enter')
  const raffleResultEl = document.getElementById('raffle-result')
  const raffleWinnersEl = document.getElementById('raffle-winners')
  const participantCountEl = document.getElementById('participant-count')
  const leaderboardEl = document.getElementById('leaderboard')
  const leaderboardEmpty = document.getElementById('leaderboard-empty')
  const goalCurrentEl = document.getElementById('goal-current')
  const goalTargetEl = document.getElementById('goal-target')
  const goalTrackEl = document.getElementById('goal-track')
  const goalFillEl = document.getElementById('goal-fill')
  const goalTitleEl = document.getElementById('goal-title')
  const goalDescEl = document.getElementById('goal-desc')
  const goalDoneEl = document.getElementById('goal-done')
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
  // Hand the same join identity to the embedded light-stick client
  // (audience.js, loaded after this script): it derives its own stick
  // device connection from these values instead of the ?t=/path it
  // would otherwise expect on the standalone stick page.
  if (target) {
    window.__FI_STICK_TOKEN__ = target.token
    if (target.sessionId) {
      window.__FI_STICK_SESSION_ID__ = target.sessionId
    }
  }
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
    revision: 0,
    viewer: null,
    viewerKey: null,
    formKey: null,
    selectedOptionIds: new Set(),
    pendingSubmit: false,
    pendingRevision: -1,
    imeComposing: false,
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

  function participantStorageKey() {
    return `${PARTICIPANT_KEY_PREFIX}${state.sessionId || 'quick'}`
  }

  function storedParticipantId() {
    const raw = storageGet(participantStorageKey())
    return typeof raw === 'string' && /^[0-9a-f]{24}$/.test(raw) ? raw : null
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
      const base = `${scheme}://${window.location.host}/interaction/ws?t=${encodeURIComponent(state.joinToken)}`
      const pid = storedParticipantId()
      return pid ? `${base}&pid=${encodeURIComponent(pid)}` : base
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
    storageSet(participantStorageKey(), message.participantId)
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

  function activityKeyOf(activity) {
    if (!activity || typeof activity.id !== 'string') {
      return null
    }
    const index = typeof activity.questionIndex === 'number' ? activity.questionIndex : ''
    return `${activity.id}:${index}`
  }

  function onRejected(message) {
    state.pendingSubmit = false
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
        case 'participant_blocked':
          text = '你已被本場次封鎖，無法再提交文字內容。'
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
    // Revisions are monotonic within a session; 0 is the reset marker.
    // A delayed older frame must never regress fresher state.
    if (snapshot.revision !== 0 && snapshot.revision < state.revision) {
      return
    }
    state.revision = snapshot.revision
    state.snapshot = snapshot
    // A fresh revision answers any in-flight phase-3 submit (the server
    // is authoritative for the outcome; rejections arrive separately).
    if (state.pendingSubmit && snapshot.revision > state.pendingRevision) {
      state.pendingSubmit = false
    }
    const key = activityKeyOf(snapshot.primaryActivity)
    if (snapshot.viewer && typeof snapshot.viewer === 'object') {
      state.viewer = snapshot.viewer
      state.viewerKey = key
      if (snapshot.viewer.submitted) {
        state.pendingSubmit = false
      }
    }
    else if (state.viewerKey !== key) {
      // Broadcast snapshots carry viewer: null (shared by design). Keep
      // the last targeted personal state only for the same activity.
      state.viewer = null
      state.viewerKey = key
    }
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
      return false
    }
    let activityId = 'global'
    if (['test', 'choice', 'multi_choice', 'text', 'word_cloud_submit', 'qa_ask', 'qa_like', 'qa_report', 'raffle_enter'].includes(action.kind)) {
      const activity = state.snapshot.primaryActivity
      if (!activity || !activity.id) {
        showNotice('目前沒有進行中的活動。', 'error')
        return false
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
    return sent
  }

  function onActivitySubmit(event) {
    event.preventDefault()
    // Never submit an unfinished IME composition as an answer.
    if (state.imeComposing) {
      return
    }
    if (state.pendingSubmit) {
      return
    }
    const activity = state.snapshot.primaryActivity
    if (!activity || activity.status !== 'open') {
      return
    }
    const isTextQuestion = activity.kind === 'quiz'
      && (activity.questionType === 'short-answer' || activity.questionType === 'song')
    let action = null
    if (isTextQuestion) {
      const text = textAnswerInput.value.trim()
      if (!text) {
        showNotice('請輸入答案。', 'error')
        textAnswerInput.focus()
        return
      }
      action = { kind: 'text', text }
    }
    else if (activity.kind === 'vote' && activity.selectionMode === 'multiple') {
      if (state.selectedOptionIds.size === 0) {
        showNotice('請至少選擇一個選項。', 'error')
        return
      }
      action = { kind: 'multi_choice', optionIds: [...state.selectedOptionIds] }
    }
    else {
      const [first] = [...state.selectedOptionIds]
      if (!first) {
        showNotice('請先選擇一個選項。', 'error')
        return
      }
      action = { kind: 'choice', optionId: first }
    }
    state.pendingSubmit = true
    const sent = sendAction(action)
    if (!sent) {
      state.pendingSubmit = false
    }
    renderActivity()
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

  function currentViewer(activity) {
    return state.viewerKey === activityKeyOf(activity) ? state.viewer : null
  }

  function normalizeClientAnswer(raw) {
    const nfc = String(raw || '').normalize('NFC')
    return nfc.replace(/\s+/g, ' ').trim().toLowerCase()
  }

  function localCorrect(activity, viewer) {
    if (viewer && typeof viewer.correct === 'boolean') {
      return viewer.correct
    }
    if (activity.kind === 'quiz' && (activity.questionType === 'single' || activity.questionType === 'true-false')) {
      const picked = [...state.selectedOptionIds][0]
      return Boolean(picked && activity.correctOptionId && picked === activity.correctOptionId)
    }
    if (activity.kind === 'quiz') {
      const mine = normalizeClientAnswer(textAnswerInput.value)
      if (!mine) {
        return false
      }
      const accepted = Array.isArray(activity.acceptedAnswers) && activity.acceptedAnswers.length > 0
        ? activity.acceptedAnswers
        : activity.correctText
          ? [activity.correctText]
          : []
      return accepted.some(text => normalizeClientAnswer(text) === mine)
    }
    if (activity.kind === 'prediction') {
      const picked = [...state.selectedOptionIds][0]
      return Boolean(picked && activity.correctOptionId && picked === activity.correctOptionId)
    }
    return null
  }

  function optionLabel(activity, optionId) {
    const found = (activity.options || []).find(opt => opt && opt.id === optionId)
    return found ? String(found.label) : String(optionId || '')
  }

  function remainingSeconds(activity) {
    if (activity.status !== 'open' || typeof activity.endsAt !== 'number') {
      return null
    }
    return Math.max(0, Math.ceil((activity.endsAt - Date.now()) / 1000))
  }

  function questionMetaText(activity) {
    const parts = []
    if (activity.kind === 'quiz') {
      const typeLabel = {
        'single': '單選題',
        'true-false': '是非題',
        'short-answer': '簡答題',
        'song': '猜歌題',
      }[activity.questionType] || ''
      if (typeLabel) parts.push(typeLabel)
      if (typeof activity.questionIndex === 'number' && typeof activity.totalQuestions === 'number') {
        parts.push(`第 ${activity.questionIndex + 1} / ${activity.totalQuestions} 題`)
      }
      if (activity.questionType === 'song' && activity.singer) {
        parts.push(`歌手：${activity.singer}`)
      }
    }
    else if (activity.kind === 'vote') {
      parts.push(activity.selectionMode === 'multiple' ? '多選投票' : '單選投票')
    }
    else if (activity.kind === 'prediction') {
      parts.push('預測')
    }
    else if (activity.kind === 'word-cloud') {
      parts.push('文字雲')
      if (typeof activity.submittedCount === 'number') {
        parts.push(`已通過 ${activity.submittedCount} 個詞語`)
      }
    }
    else if (activity.kind === 'qa') {
      parts.push('Q&A')
      if (typeof activity.submittedCount === 'number') {
        parts.push(`已公開 ${activity.submittedCount} 個問題`)
      }
    }
    else if (activity.kind === 'raffle') {
      parts.push('抽獎')
      if (typeof activity.entrantCount === 'number') {
        parts.push(`已收到 ${activity.entrantCount} 人參加`)
      }
    }
    const remaining = remainingSeconds(activity)
    if (remaining !== null) {
      parts.push(`剩餘 ${remaining} 秒`)
    }
    if ((activity.kind === 'quiz' || activity.kind === 'prediction') && typeof activity.submittedCount === 'number') {
      parts.push(`已收到 ${activity.submittedCount} 份`)
    }
    return parts.join(' · ')
  }

  function buildChoiceOptions(activity, viewer, interactive) {
    const multiple = activity.kind === 'vote' && activity.selectionMode === 'multiple'
    choiceOptionsEl.textContent = ''
    for (const opt of activity.options || []) {
      if (!opt || typeof opt.id !== 'string') {
        continue
      }
      const label = document.createElement('label')
      label.className = 'choice-option'
      const input = document.createElement('input')
      input.type = multiple ? 'checkbox' : 'radio'
      input.name = 'activity-choice'
      input.value = opt.id
      input.dataset.optionId = opt.id
      input.checked = state.selectedOptionIds.has(opt.id)
      input.disabled = !interactive
      label.appendChild(input)
      label.appendChild(document.createTextNode(String(opt.label || opt.id)))
      choiceOptionsEl.appendChild(label)
    }
    // Prefill from the server viewer on a fresh form (e.g. reconnect).
    if (viewer && state.selectedOptionIds.size === 0) {
      const ids = Array.isArray(viewer.optionIds) && viewer.optionIds.length > 0
        ? viewer.optionIds
        : viewer.optionId
          ? [viewer.optionId]
          : []
      for (const id of ids) {
        state.selectedOptionIds.add(id)
      }
      for (const input of choiceOptionsEl.querySelectorAll('input')) {
        input.checked = state.selectedOptionIds.has(input.dataset.optionId)
      }
    }
  }

  function renderActivityResults(activity) {
    const tallies = Array.isArray(activity.tallies) ? activity.tallies : []
    activityResultsEl.textContent = ''
    activityResultsEl.hidden = tallies.length === 0
    if (tallies.length === 0) {
      return
    }
    const total = Number(activity.submittedCount) || 0
    for (const tally of tallies) {
      if (!tally || typeof tally.optionId !== 'string') {
        continue
      }
      const count = Number(tally.count) || 0
      const item = document.createElement('li')
      item.className = activity.correctOptionId === tally.optionId
        ? 'activity-result-item correct'
        : 'activity-result-item'
      const label = document.createElement('span')
      label.className = 'activity-result-label'
      label.textContent = optionLabel(activity, tally.optionId)
      const track = document.createElement('span')
      track.className = 'activity-result-track'
      const fill = document.createElement('span')
      fill.className = 'activity-result-fill'
      fill.style.width = `${total > 0 ? Math.min(100, Math.round((count / total) * 100)) : 0}%`
      track.appendChild(fill)
      const countEl = document.createElement('strong')
      countEl.className = 'activity-result-count'
      countEl.textContent = String(count)
      item.appendChild(label)
      item.appendChild(track)
      item.appendChild(countEl)
      activityResultsEl.appendChild(item)
    }
  }

  function hideActivityFormParts() {
    activityForm.hidden = true
    questionMeta.hidden = true
    mySubmissionEl.hidden = true
    revealedResultEl.hidden = true
    activityResultsEl.hidden = true
    wordCloudPanel.hidden = true
    qaPanel.hidden = true
    rafflePanel.hidden = true
  }

  function markPending() {
    state.pendingSubmit = true
    state.pendingRevision = state.revision
  }

  function resetPhase3InputsIfFresh(key) {
    if (state.formKey !== key) {
      state.formKey = key
      state.pendingSubmit = false
      if (wordCloudInput) wordCloudInput.value = ''
      if (qaInput) qaInput.value = ''
    }
  }

  function renderWordCloud(activity, viewer, activityStatus, key) {
    resetPhase3InputsIfFresh(key)
    wordCloudPanel.hidden = false
    const meta = questionMetaText(activity)
    if (meta) {
      questionMeta.textContent = meta
      questionMeta.hidden = false
    }
    activityEmpty.hidden = activityStatus === 'open'
    activityEmpty.textContent = activityStatus === 'draft'
      ? '文字雲尚未開始，請等待直播主開始。'
      : '文字雲已結束，感謝參與。'
    const blocked = Boolean(viewer && viewer.blocked)
    const ownCount = viewer && typeof viewer.textSubmissionCount === 'number'
      ? viewer.textSubmissionCount
      : 0
    const canSubmit = activityStatus === 'open'
      && state.joined
      && isSocketOpen()
      && !blocked
      && ownCount < 10
      && !state.pendingSubmit
    wordCloudInput.disabled = !canSubmit
    wordCloudSubmit.disabled = !canSubmit
    wordCloudSubmit.textContent = state.pendingSubmit ? '送出中…' : '送出詞語'
    if (blocked) {
      wordCloudMine.hidden = false
      wordCloudMine.textContent = '你已被本場次封鎖，無法再提交詞語。'
    }
    else if (ownCount > 0) {
      wordCloudMine.hidden = false
      wordCloudMine.textContent = `已提交 ${ownCount} 個詞語，通過審核後會出現在下方文字雲。`
    }
    else {
      wordCloudMine.hidden = true
      wordCloudMine.textContent = ''
    }
    const entries = Array.isArray(activity.wordCloudEntries) ? activity.wordCloudEntries : []
    wordCloudEntriesEl.textContent = ''
    const maxCount = entries.reduce((max, e) => Math.max(max, Number(e.count) || 0), 0)
    for (const entry of entries) {
      if (!entry || typeof entry.text !== 'string') {
        continue
      }
      const count = Number(entry.count) || 0
      const chip = document.createElement('span')
      chip.className = 'word-cloud-chip'
      const ratio = maxCount > 0 ? count / maxCount : 0
      chip.style.fontSize = `${Math.round(13 + ratio * 13)}px`
      chip.textContent = entry.text
      const badge = document.createElement('span')
      badge.className = 'word-cloud-count'
      badge.textContent = String(count)
      chip.appendChild(badge)
      wordCloudEntriesEl.appendChild(chip)
    }
  }

  function renderQa(activity, viewer, activityStatus, key) {
    resetPhase3InputsIfFresh(key)
    qaPanel.hidden = false
    const meta = questionMetaText(activity)
    if (meta) {
      questionMeta.textContent = meta
      questionMeta.hidden = false
    }
    activityEmpty.hidden = activityStatus === 'open'
    activityEmpty.textContent = activityStatus === 'draft'
      ? 'Q&A 尚未開始，請等待直播主開始。'
      : 'Q&A 已結束，感謝參與。'
    const blocked = Boolean(viewer && viewer.blocked)
    const askedIds = viewer && Array.isArray(viewer.askedQuestionIds) ? viewer.askedQuestionIds : []
    const likedIds = viewer && Array.isArray(viewer.likedQuestionIds) ? viewer.likedQuestionIds : []
    const reportedIds = viewer && Array.isArray(viewer.reportedQuestionIds) ? viewer.reportedQuestionIds : []
    const canAsk = activityStatus === 'open'
      && state.joined
      && isSocketOpen()
      && !blocked
      && askedIds.length < 5
      && !state.pendingSubmit
    qaInput.disabled = !canAsk
    qaSubmitButton.disabled = !canAsk
    qaSubmitButton.textContent = state.pendingSubmit ? '送出中…' : '送出問題'
    const questions = Array.isArray(activity.qaQuestions) ? activity.qaQuestions : []
    const visibleIds = new Set(questions.map(q => q && q.id))
    const pendingOwn = askedIds.filter(id => !visibleIds.has(id)).length
    if (blocked) {
      qaMineEl.hidden = false
      qaMineEl.textContent = '你已被本場次封鎖，無法再提問、按讚或檢舉。'
    }
    else if (askedIds.length > 0) {
      qaMineEl.hidden = false
      qaMineEl.textContent = pendingOwn > 0
        ? `已提出 ${askedIds.length} 個問題，其中 ${pendingOwn} 個尚未公開（等待審核或已被隱藏）。`
        : `已提出 ${askedIds.length} 個問題。`
    }
    else {
      qaMineEl.hidden = true
      qaMineEl.textContent = ''
    }
    qaListEl.textContent = ''
    const canInteract = activityStatus === 'open' && state.joined && isSocketOpen() && !blocked
    for (const question of questions) {
      if (!question || typeof question.id !== 'string' || typeof question.text !== 'string') {
        continue
      }
      const item = document.createElement('li')
      item.className = 'qa-item'
      const textEl = document.createElement('span')
      textEl.className = 'qa-text'
      textEl.textContent = question.text
      item.appendChild(textEl)
      const badges = document.createElement('span')
      badges.className = 'qa-badges'
      if (question.pinned) {
        const b = document.createElement('span')
        b.className = 'qa-badge'
        b.textContent = '置頂'
        badges.appendChild(b)
      }
      if (question.answered) {
        const b = document.createElement('span')
        b.className = 'qa-badge answered'
        b.textContent = '已回答'
        badges.appendChild(b)
      }
      if (askedIds.includes(question.id)) {
        const b = document.createElement('span')
        b.className = 'qa-badge own'
        b.textContent = '你的問題'
        badges.appendChild(b)
      }
      if (badges.childNodes.length > 0) {
        item.appendChild(badges)
      }
      const actions = document.createElement('span')
      actions.className = 'qa-actions'
      const liked = likedIds.includes(question.id)
      const likeButton = document.createElement('button')
      likeButton.type = 'button'
      likeButton.className = 'qa-action-button'
      likeButton.textContent = `讚 ${Number(question.likeCount) || 0}`
      likeButton.setAttribute('aria-pressed', String(liked))
      likeButton.setAttribute('aria-label', `按讚這個問題，目前 ${Number(question.likeCount) || 0} 個讚`)
      likeButton.disabled = !canInteract || liked || state.pendingSubmit
      likeButton.addEventListener('click', () => {
        if (state.pendingSubmit) return
        markPending()
        const sent = sendAction({ kind: 'qa_like', questionId: question.id })
        if (!sent) state.pendingSubmit = false
        renderQa(activity, viewer, activityStatus, key)
      })
      actions.appendChild(likeButton)
      const reported = reportedIds.includes(question.id)
      const reportButton = document.createElement('button')
      reportButton.type = 'button'
      reportButton.className = 'qa-action-button'
      reportButton.textContent = reported ? '已檢舉' : '檢舉'
      reportButton.setAttribute('aria-label', '檢舉這個問題給主持人審核')
      reportButton.disabled = !canInteract || reported || state.pendingSubmit
      reportButton.addEventListener('click', () => {
        if (state.pendingSubmit) return
        markPending()
        const sent = sendAction({ kind: 'qa_report', questionId: question.id })
        if (!sent) state.pendingSubmit = false
        renderQa(activity, viewer, activityStatus, key)
      })
      actions.appendChild(reportButton)
      item.appendChild(actions)
      qaListEl.appendChild(item)
    }
  }

  function renderRaffle(activity, viewer, activityStatus, key) {
    resetPhase3InputsIfFresh(key)
    rafflePanel.hidden = false
    const meta = questionMetaText(activity)
    if (meta) {
      questionMeta.textContent = meta
      questionMeta.hidden = false
    }
    activityEmpty.hidden = true
    const entered = Boolean(viewer && viewer.raffleEntered)
    const won = Boolean(viewer && viewer.raffleWon)
    const entrantCount = typeof activity.entrantCount === 'number' ? activity.entrantCount : 0
    if (activityStatus === 'draft') {
      raffleStatusEl.textContent = '抽獎尚未開放，請等待直播主開始。'
    }
    else if (activityStatus === 'open') {
      raffleStatusEl.textContent = entered
        ? `你已參加抽獎（共 ${entrantCount} 人參加）。`
        : `抽獎參加中，已有 ${entrantCount} 人參加，每人只能登記一次。`
    }
    else if (activityStatus === 'locked') {
      raffleStatusEl.textContent = `參加已截止（共 ${entrantCount} 人參加），等待直播主抽獎。`
    }
    else if (activityStatus === 'revealed') {
      raffleStatusEl.textContent = '得獎者已抽出，請看下方名單。'
    }
    else {
      raffleStatusEl.textContent = '抽獎已結束。'
    }
    raffleEnterButton.hidden = activityStatus === 'ended'
    raffleEnterButton.disabled = activityStatus !== 'open'
      || !state.joined
      || !isSocketOpen()
      || entered
      || state.pendingSubmit
    raffleEnterButton.textContent = entered
      ? '已參加'
      : state.pendingSubmit
        ? '登記中…'
        : '參加抽獎'
    if (won) {
      raffleResultEl.hidden = false
      raffleResultEl.textContent = '恭喜你抽中了！請留意主持人在直播中的聯絡或公告方式。'
    }
    else if (activityStatus === 'revealed' && entered) {
      raffleResultEl.hidden = false
      raffleResultEl.textContent = '這次沒有抽中你，謝謝參與。'
    }
    else {
      raffleResultEl.hidden = true
      raffleResultEl.textContent = ''
    }
    const winners = Array.isArray(activity.winners) ? activity.winners : []
    raffleWinnersEl.textContent = ''
    raffleWinnersEl.hidden = winners.length === 0
    for (const winner of winners) {
      if (!winner || typeof winner.displayName !== 'string') {
        continue
      }
      const item = document.createElement('li')
      item.className = 'qa-item'
      const name = document.createElement('span')
      name.className = 'qa-text'
      name.textContent = winner.displayName
      item.appendChild(name)
      raffleWinnersEl.appendChild(item)
    }
  }

  function renderActivity() {
    const activity = state.snapshot.primaryActivity
    hideActivityFormParts()
    if (!activity) {
      state.formKey = null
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
        : activityStatus === 'locked'
          ? '已鎖定'
          : activityStatus === 'revealed'
            ? '已揭曉'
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

    if (activity.kind === 'test') {
      testButton.hidden = activityStatus !== 'open'
      activityEmpty.hidden = activityStatus === 'open'
      activityEmpty.textContent = activityStatus === 'draft'
        ? '活動尚未開始，請等待直播主開始。'
        : '活動已結束，感謝參與。'
      const count = Number(activity.testCount) || 0
      activityMeta.hidden = false
      activityMeta.textContent = `已收到 ${count} 次測試`
      return
    }

    const phaseViewer = currentViewer(activity)
    const phaseKey = activityKeyOf(activity)
    if (activity.kind === 'word-cloud') {
      renderWordCloud(activity, phaseViewer, activityStatus, phaseKey)
      return
    }
    if (activity.kind === 'qa') {
      renderQa(activity, phaseViewer, activityStatus, phaseKey)
      return
    }
    if (activity.kind === 'raffle') {
      renderRaffle(activity, phaseViewer, activityStatus, phaseKey)
      return
    }

    const viewer = currentViewer(activity)
    const key = activityKeyOf(activity)
    const freshForm = state.formKey !== key
    if (freshForm) {
      state.formKey = key
      state.selectedOptionIds = new Set()
      textAnswerInput.value = ''
      state.pendingSubmit = false
    }

    const meta = questionMetaText(activity)
    if (meta) {
      questionMeta.textContent = meta
      questionMeta.hidden = false
    }

    const isTextQuestion = activity.kind === 'quiz'
      && (activity.questionType === 'short-answer' || activity.questionType === 'song')
    const submitted = Boolean(viewer && viewer.submitted)
    const canSubmitNow = activityStatus === 'open' && state.joined && isSocketOpen()
    const inputsLocked = !canSubmitNow || (submitted && !activity.allowChange)

    if (activityStatus === 'draft') {
      activityForm.hidden = true
      activityEmpty.hidden = false
      activityEmpty.textContent = '活動尚未開始，請等待直播主開始。'
      activityMeta.hidden = true
      return
    }

    activityEmpty.hidden = true
    activityMeta.hidden = true

    // Form (hidden after vote ends; read-only in locked/revealed states).
    const showForm = activityStatus !== 'ended' || activity.kind !== 'vote'
    activityForm.hidden = !showForm
    if (showForm) {
      const optionsSignature = (activity.options || []).map(opt => opt && opt.id).join(',')
      const signature = `${key}:${activityStatus}:${optionsSignature}:${isTextQuestion ? 'text' : 'choice'}`
      if (state._formSignature !== signature) {
        state._formSignature = signature
        if (isTextQuestion) {
          choiceFieldset.hidden = true
          textAnswerRow.hidden = false
        }
        else {
          choiceFieldset.hidden = false
          textAnswerRow.hidden = true
          choiceLegend.textContent = activity.kind === 'vote'
            ? (activity.selectionMode === 'multiple' ? '可複選' : '請選擇一項')
            : activity.kind === 'prediction'
              ? '你的預測'
              : '請選擇答案'
          buildChoiceOptions(activity, viewer, !inputsLocked)
        }
      }
      else if (!isTextQuestion) {
        for (const input of choiceOptionsEl.querySelectorAll('input')) {
          input.disabled = inputsLocked
          if (document.activeElement !== input) {
            input.checked = state.selectedOptionIds.has(input.dataset.optionId)
          }
        }
      }
      textAnswerInput.disabled = inputsLocked
      activitySubmit.hidden = activityStatus !== 'open'
      activitySubmit.textContent = submitted && activity.allowChange
        ? '更新提交'
        : activity.kind === 'vote'
          ? '提交投票'
          : activity.kind === 'prediction'
            ? '提交預測'
            : '提交答案'
      activitySubmit.disabled = !canSubmitNow || inputsLocked || state.pendingSubmit
    }

    if (submitted) {
      mySubmissionEl.hidden = false
      if (activity.kind === 'vote' && activityStatus === 'ended') {
        const ids = viewer && Array.isArray(viewer.optionIds) && viewer.optionIds.length > 0
          ? viewer.optionIds
          : viewer && viewer.optionId
            ? [viewer.optionId]
            : [...state.selectedOptionIds]
        mySubmissionEl.textContent = ids.length > 0
          ? `你投了：${ids.map(id => optionLabel(activity, id)).join('、')}`
          : '你已投票。'
      }
      else if (isTextQuestion) {
        mySubmissionEl.textContent = activityStatus === 'open' && activity.allowChange
          ? '已提交答案，可以修改後重新送出。'
          : '已提交答案。'
      }
      else {
        mySubmissionEl.textContent = activityStatus === 'open' && activity.allowChange
          ? '已提交，可以更改後重新送出。'
          : '已提交。'
      }
    }
    else if (activityStatus === 'locked') {
      mySubmissionEl.hidden = false
      mySubmissionEl.textContent = '作答已鎖定，等待揭曉。'
    }

    const revealedish = activityStatus === 'revealed' || (activityStatus === 'ended' && activity.revealedAt)
    if (revealedish && activity.kind !== 'vote') {
      const correct = localCorrect(activity, viewer)
      revealedResultEl.hidden = false
      if (typeof correct === 'boolean') {
        revealedResultEl.dataset.correct = String(correct)
      }
      else {
        delete revealedResultEl.dataset.correct
      }
      let correctText = ''
      if (activity.correctOptionId) {
        correctText = optionLabel(activity, activity.correctOptionId)
      }
      else if (activity.correctText) {
        correctText = String(activity.correctText)
      }
      const points = viewer && typeof viewer.pointsEarned === 'number' ? viewer.pointsEarned : null
      const parts = []
      if (correctText) parts.push(`正確答案：${correctText}`)
      if (correct === true) parts.push(points !== null && points > 0 ? `你答對了（+${points} 分）` : '你答對了')
      else if (correct === false) parts.push('你答錯了')
      if (typeof activity.correctCount === 'number') parts.push(`共 ${activity.correctCount} 人答對`)
      revealedResultEl.textContent = parts.join('。') || '結果已揭曉。'
    }

    renderActivityResults(activity)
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
    if (goalTitleEl) {
      goalTitleEl.textContent = typeof goal.title === 'string' ? goal.title : ''
      goalTitleEl.hidden = !goalTitleEl.textContent
    }
    if (goalDescEl) {
      goalDescEl.textContent = typeof goal.description === 'string' ? goal.description : ''
      goalDescEl.hidden = !goalDescEl.textContent
    }
    if (goalDoneEl) {
      goalDoneEl.hidden = !(goalTarget > 0 && current >= goalTarget)
    }
    goalFillEl.style.width = `${percent}%`
    goalTrackEl.setAttribute('aria-valuemax', String(goalTarget))
    goalTrackEl.setAttribute('aria-valuenow', String(current))
    participantCountEl.textContent = String(Number(snapshot.participantCount) || 0)
    renderActivity()
    renderLeaderboard()
    syncButtons()
  }

  function submitWordCloud() {
    if (state.pendingSubmit) {
      return
    }
    const activity = state.snapshot.primaryActivity
    if (!activity || activity.kind !== 'word-cloud' || activity.status !== 'open') {
      return
    }
    const text = wordCloudInput.value.trim()
    if (!text) {
      showNotice('請輸入詞語或短句。', 'error')
      wordCloudInput.focus()
      return
    }
    if ([...text].length > 40) {
      showNotice('詞語不可超過 40 個字。', 'error')
      wordCloudInput.focus()
      return
    }
    markPending()
    const sent = sendAction({ kind: 'word_cloud_submit', text })
    if (!sent) {
      state.pendingSubmit = false
    }
    renderWordCloud(activity, currentViewer(activity), activity.status, activityKeyOf(activity))
  }

  function submitQaAsk() {
    if (state.pendingSubmit) {
      return
    }
    const activity = state.snapshot.primaryActivity
    if (!activity || activity.kind !== 'qa' || activity.status !== 'open') {
      return
    }
    const text = qaInput.value.trim()
    if (!text) {
      showNotice('請輸入問題。', 'error')
      qaInput.focus()
      return
    }
    if ([...text].length > 120) {
      showNotice('問題不可超過 120 個字。', 'error')
      qaInput.focus()
      return
    }
    markPending()
    const sent = sendAction({ kind: 'qa_ask', text })
    if (!sent) {
      state.pendingSubmit = false
    }
    renderQa(activity, currentViewer(activity), activity.status, activityKeyOf(activity))
  }

  function submitRaffleEnter() {
    if (state.pendingSubmit) {
      return
    }
    const activity = state.snapshot.primaryActivity
    if (!activity || activity.kind !== 'raffle' || activity.status !== 'open') {
      return
    }
    markPending()
    const sent = sendAction({ kind: 'raffle_enter' })
    if (!sent) {
      state.pendingSubmit = false
    }
    renderRaffle(activity, currentViewer(activity), activity.status, activityKeyOf(activity))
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
      // IME-safe Enter: never save while a composition is ongoing.
      if (event.key === 'Enter' && !event.isComposing && !state.imeComposing) {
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
    activityForm.addEventListener('submit', onActivitySubmit)
    choiceOptionsEl.addEventListener('change', (event) => {
      const input = event.target
      const optionId = input && input.dataset ? input.dataset.optionId : null
      if (!optionId) {
        return
      }
      if (input.type === 'checkbox') {
        if (input.checked) {
          state.selectedOptionIds.add(optionId)
        }
        else {
          state.selectedOptionIds.delete(optionId)
        }
      }
      else {
        state.selectedOptionIds.clear()
        state.selectedOptionIds.add(optionId)
      }
    })
    window.setInterval(() => {
      const current = state.snapshot.primaryActivity
      if (current && current.status === 'open') {
        const text = questionMetaText(current)
        if (text) {
          questionMeta.textContent = text
          questionMeta.hidden = false
        }
      }
    }, 500)
    wordCloudSubmit.addEventListener('click', submitWordCloud)
    qaSubmitButton.addEventListener('click', submitQaAsk)
    raffleEnterButton.addEventListener('click', submitRaffleEnter)
    for (const input of [wordCloudInput, qaInput, nicknameInput, textAnswerInput]) {
      input.addEventListener('compositionstart', () => {
        state.imeComposing = true
      })
      input.addEventListener('compositionend', () => {
        state.imeComposing = false
      })
    }
    for (const input of [wordCloudInput, qaInput]) {
      input.addEventListener('keydown', (event) => {
        // IME-safe Enter: never submit while a composition is ongoing.
        if (event.key === 'Enter' && !state.imeComposing && !event.isComposing) {
          event.preventDefault()
          if (input === wordCloudInput) {
            submitWordCloud()
          }
          else {
            submitQaAsk()
          }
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
