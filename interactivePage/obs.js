(() => {
  'use strict'

  const PROTOCOL_VERSION = 1
  const MAX_LEADERBOARD = 5

  const connectionEl = document.getElementById('connection')
  const connectionTextEl = document.getElementById('connection-text')
  const activityBadge = document.getElementById('activity-badge')
  const activityTitle = document.getElementById('activity-title')
  const activityPrompt = document.getElementById('activity-prompt')
  const activityMeta = document.getElementById('activity-meta')
  const activityResultsEl = document.getElementById('activity-results')
  const activityOptionsEl = document.getElementById('activity-options')
  const reactionLayerEl = document.getElementById('reaction-layer')
  const goalLabelEl = document.getElementById('goal-label')
  const goalDescEl = document.getElementById('goal-desc')
  const goalDoneEl = document.getElementById('goal-done')
  const activityCorrectEl = document.getElementById('activity-correct')
  const wordCloudEl = document.getElementById('word-cloud')
  const qaListEl = document.getElementById('qa-list')
  const raffleWinnersEl = document.getElementById('raffle-winners')
  const MAX_OBS_QUESTIONS = 12
  const participantCountEl = document.getElementById('participant-count')
  const leaderboardBlock = document.getElementById('leaderboard-block')
  const leaderboardEl = document.getElementById('leaderboard')
  const goalCurrentEl = document.getElementById('goal-current')
  const goalTargetEl = document.getElementById('goal-target')
  const goalTrackEl = document.getElementById('goal-track')
  const goalFillEl = document.getElementById('goal-fill')
  const reactionCountEls = {
    heart: document.getElementById('count-heart'),
    clap: document.getElementById('count-clap'),
    fire: document.getElementById('count-fire'),
    laugh: document.getElementById('count-laugh'),
  }

  const state = {
    ws: null,
    connecting: false,
    stopped: false,
    attempts: 0,
    reconnectTimer: 0,
    reconnectDelay: 800,
    revision: 0,
    snapshot: null,
  }

  function liveSocketUrl() {
    if (window.location.port === '3002') {
      return `ws://${window.location.host}/interaction/live`
    }
    return 'ws://127.0.0.1:3002/interaction/live'
  }

  function setConnection(status, text) {
    connectionEl.dataset.state = status
    connectionTextEl.textContent = text
  }

  function isEmptySnapshot(snapshot) {
    return snapshot.revision === 0
      && !snapshot.primaryActivity
      && (Number(snapshot.reactions && snapshot.reactions.heart) || 0) === 0
      && (Number(snapshot.reactions && snapshot.reactions.clap) || 0) === 0
      && (Number(snapshot.reactions && snapshot.reactions.fire) || 0) === 0
      && (Number(snapshot.reactions && snapshot.reactions.laugh) || 0) === 0
      && (Number(snapshot.goal && snapshot.goal.current) || 0) === 0
      && (!Array.isArray(snapshot.leaderboard) || snapshot.leaderboard.length === 0)
      && (Number(snapshot.participantCount) || 0) === 0
  }

  function optionLabel(activity, optionId) {
    const found = (activity.options || []).find(opt => opt && opt.id === optionId)
    return found ? String(found.label) : String(optionId || '')
  }

  function metaTextFor(activity) {
    const parts = []
    if (activity.kind === 'quiz') {
      if (typeof activity.questionIndex === 'number' && typeof activity.totalQuestions === 'number') {
        parts.push(`第 ${activity.questionIndex + 1} / ${activity.totalQuestions} 題`)
      }
      if (activity.singer) {
        parts.push(`歌手：${activity.singer}`)
      }
      if (typeof activity.submittedCount === 'number') {
        parts.push(`已收到 ${activity.submittedCount} 份`)
      }
    }
    else if (activity.kind === 'vote') {
      parts.push(activity.selectionMode === 'multiple' ? '多選投票' : '單選投票')
      if (Array.isArray(activity.tallies) && activity.tallies.length > 0 && typeof activity.submittedCount === 'number') {
        parts.push(`已收到 ${activity.submittedCount} 票`)
      }
    }
    else if (activity.kind === 'prediction') {
      parts.push('預測')
      if (typeof activity.submittedCount === 'number') {
        parts.push(`已收到 ${activity.submittedCount} 份預測`)
      }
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
      const winners = Array.isArray(activity.winners) ? activity.winners : []
      if (winners.length > 0) {
        parts.push(`已抽出 ${winners.length} 位得獎者`)
      }
    }
    if (activity.status === 'open' && typeof activity.endsAt === 'number') {
      parts.push(`剩餘 ${Math.max(0, Math.ceil((activity.endsAt - Date.now()) / 1000))} 秒`)
    }
    return parts.join(' · ')
  }

  // Option labels are always public (the audience filter only strips
  // tallies/correct answers pre-reveal), so the stream can show the
  // actual choices being voted on / answered even while results are
  // hidden. The correct mark appears only when the server publishes
  // `correctOptionId` (post-reveal).
  function renderActivityOptions(activity) {
    const options = Array.isArray(activity.options) ? activity.options : []
    activityOptionsEl.textContent = ''
    activityOptionsEl.hidden = options.length === 0
    for (const opt of options) {
      if (!opt || typeof opt.id !== 'string') {
        continue
      }
      const item = document.createElement('li')
      const correct = activity.correctOptionId === opt.id
      item.className = correct ? 'obs-activity-option correct' : 'obs-activity-option'
      item.textContent = correct ? `${String(opt.label || opt.id)} ✓` : String(opt.label || opt.id)
      activityOptionsEl.appendChild(item)
    }
  }

  const REACTION_GLYPHS = {
    heart: '♥',
    clap: '👏',
    fire: '🔥',
    laugh: '😄',
  }
  const REACTION_FLOAT_MS = 2300
  const MAX_FLOATING_REACTIONS = 18
  let prevReactionCounts = null

  // Transient stream feedback for new reactions: the snapshot only
  // carries cumulative counters, so each increase spawns a short-lived
  // floating glyph (capped, coalesced) that removes itself; multiple
  // simultaneous reactions stack in separate lanes instead of
  // overwriting each other.
  function spawnReactionFloat(kind) {
    if (!reactionLayerEl || reactionLayerEl.childElementCount >= MAX_FLOATING_REACTIONS) {
      return
    }
    const el = document.createElement('span')
    el.className = `obs-reaction-float float-${kind}`
    el.textContent = REACTION_GLYPHS[kind] || ''
    // Spawn over the centred board area instead of the old
    // top-left-anchored board's right edge.
    el.style.left = `${30 + Math.random() * 40}%`
    // Rise from just above the reaction strip so floats never sit on
    // the goal bar or leaderboard at the bottom of the board.
    el.style.bottom = `${33 + Math.random() * 6}%`
    reactionLayerEl.appendChild(el)
    window.setTimeout(() => el.remove(), REACTION_FLOAT_MS)
  }

  function noteReactionCounts(reactions) {
    const current = {}
    for (const key of Object.keys(REACTION_GLYPHS)) {
      current[key] = Number(reactions[key]) || 0
    }
    if (prevReactionCounts) {
      for (const key of Object.keys(REACTION_GLYPHS)) {
        const delta = current[key] - prevReactionCounts[key]
        if (delta > 0) {
          const burst = Math.min(delta, 3)
          for (let i = 0; i < burst; i += 1) {
            spawnReactionFloat(key)
          }
          const card = document.querySelector(`.obs-reaction[data-reaction="${key}"]`)
          if (card) {
            card.classList.remove('bump')
            void card.offsetWidth
            card.classList.add('bump')
          }
        }
      }
    }
    prevReactionCounts = current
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
        ? 'obs-activity-result correct'
        : 'obs-activity-result'
      const label = document.createElement('span')
      label.className = 'obs-activity-result-label'
      label.textContent = optionLabel(activity, tally.optionId)
      const track = document.createElement('span')
      track.className = 'obs-activity-result-track'
      const fill = document.createElement('span')
      fill.className = 'obs-activity-result-fill'
      fill.style.width = `${total > 0 ? Math.min(100, Math.round((count / total) * 100)) : 0}%`
      track.appendChild(fill)
      const countEl = document.createElement('strong')
      countEl.className = 'obs-activity-result-count'
      countEl.textContent = String(count)
      item.appendChild(label)
      item.appendChild(track)
      item.appendChild(countEl)
      activityResultsEl.appendChild(item)
    }
  }

  function renderPhase3(activity) {
    wordCloudEl.hidden = true
    wordCloudEl.textContent = ''
    qaListEl.hidden = true
    qaListEl.textContent = ''
    raffleWinnersEl.hidden = true
    raffleWinnersEl.textContent = ''
    if (!activity) {
      return
    }
    if (activity.kind === 'word-cloud') {
      const entries = Array.isArray(activity.wordCloudEntries) ? activity.wordCloudEntries : []
      const maxCount = entries.reduce((max, e) => Math.max(max, Number(e.count) || 0), 0)
      for (const entry of entries) {
        if (!entry || typeof entry.text !== 'string') {
          continue
        }
        const count = Number(entry.count) || 0
        const chip = document.createElement('span')
        chip.className = 'obs-word-chip'
        const ratio = maxCount > 0 ? count / maxCount : 0
        // Scale with the browser-source size (1920 baseline) instead
        // of fixed px sized for the old 520px board.
        const scale = Math.max(0.55, window.innerWidth / 1920)
        chip.style.fontSize = `${Math.max(14, Math.round((24 + ratio * 18) * scale))}px`
        chip.textContent = entry.text
        const badge = document.createElement('span')
        badge.className = 'obs-word-count'
        badge.textContent = String(count)
        chip.appendChild(badge)
        wordCloudEl.appendChild(chip)
      }
      wordCloudEl.hidden = wordCloudEl.childNodes.length === 0
    }
    else if (activity.kind === 'qa') {
      const questions = Array.isArray(activity.qaQuestions) ? activity.qaQuestions : []
      for (const question of questions.slice(0, MAX_OBS_QUESTIONS)) {
        if (!question || typeof question.id !== 'string' || typeof question.text !== 'string') {
          continue
        }
        const item = document.createElement('li')
        item.className = 'obs-qa-item'
        const textEl = document.createElement('span')
        textEl.className = 'obs-qa-text'
        textEl.textContent = question.text
        item.appendChild(textEl)
        const meta = document.createElement('span')
        meta.className = 'obs-qa-meta'
        const labels = []
        if (question.pinned) labels.push('置頂')
        if (question.answered) labels.push('已回答')
        labels.push(`讚 ${Number(question.likeCount) || 0}`)
        meta.textContent = labels.join(' · ')
        item.appendChild(meta)
        qaListEl.appendChild(item)
      }
      qaListEl.hidden = qaListEl.childNodes.length === 0
    }
    else if (activity.kind === 'raffle') {
      const winners = Array.isArray(activity.winners) ? activity.winners : []
      for (const winner of winners) {
        if (!winner || typeof winner.displayName !== 'string') {
          continue
        }
        const item = document.createElement('li')
        item.className = 'obs-raffle-winner'
        item.textContent = winner.displayName
        raffleWinnersEl.appendChild(item)
      }
      raffleWinnersEl.hidden = raffleWinnersEl.childNodes.length === 0
    }
  }

  function renderActivity(snapshot) {
    const activity = snapshot.primaryActivity
    activityResultsEl.hidden = true
    activityResultsEl.textContent = ''
    activityOptionsEl.hidden = true
    activityOptionsEl.textContent = ''
    activityCorrectEl.hidden = true
    activityCorrectEl.textContent = ''
    if (!activity) {
      activityBadge.textContent = '無活動'
      activityBadge.dataset.status = 'none'
      activityTitle.textContent = isEmptySnapshot(snapshot) ? '等待直播互動開始' : '等待下一個活動'
      activityPrompt.hidden = true
      activityPrompt.textContent = ''
      activityMeta.hidden = true
      activityMeta.textContent = ''
      renderPhase3(null)
      return
    }
    const status = activity.status || 'draft'
    activityBadge.dataset.status = status
    activityBadge.textContent = status === 'open'
      ? '進行中'
      : status === 'draft'
        ? '尚未開始'
        : status === 'locked'
          ? '已鎖定'
          : status === 'revealed'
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
      const count = Number(activity.testCount) || 0
      activityMeta.textContent = `已收到 ${count} 次測試`
      activityMeta.hidden = false
    }
    else {
      const meta = metaTextFor(activity)
      activityMeta.textContent = meta
      activityMeta.hidden = !meta
    }
    // Results/correct answers arrive only when the server publishes them
    // (revealed quiz/prediction, ended or live-visible vote). The OBS
    // layer never derives counts from hidden data.
    renderActivityOptions(activity)
    renderActivityResults(activity)
    renderPhase3(activity)
    const revealedish = status === 'revealed' || (status === 'ended' && activity.revealedAt)
    if (revealedish && activity.kind !== 'vote') {
      let correctText = ''
      if (activity.correctOptionId) {
        correctText = optionLabel(activity, activity.correctOptionId)
      }
      else if (activity.correctText) {
        correctText = String(activity.correctText)
      }
      if (correctText) {
        activityCorrectEl.textContent = `正確答案：${correctText}`
        activityCorrectEl.hidden = false
      }
    }
  }

  function renderLeaderboard(snapshot) {
    const entries = Array.isArray(snapshot.leaderboard)
      ? snapshot.leaderboard.slice(0, MAX_LEADERBOARD)
      : []
    leaderboardEl.textContent = ''
    leaderboardBlock.hidden = entries.length === 0
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      if (!entry || typeof entry !== 'object') {
        continue
      }
      const participantId = typeof entry.participantId === 'string' ? entry.participantId : ''
      const nickname = typeof entry.nickname === 'string' ? entry.nickname : ''
      const item = document.createElement('li')
      item.className = 'obs-leaderboard-item'

      const rank = document.createElement('span')
      rank.className = 'obs-leaderboard-rank'
      rank.textContent = String(index + 1)

      const name = document.createElement('span')
      name.className = 'obs-leaderboard-name'
      name.textContent = nickname || `觀眾 ${participantId.slice(0, 6) || '匿名'}`

      const score = document.createElement('strong')
      score.className = 'obs-leaderboard-score'
      score.textContent = String(Number(entry.score) || 0)

      item.appendChild(rank)
      item.appendChild(name)
      item.appendChild(score)
      leaderboardEl.appendChild(item)
    }
  }

  function renderSnapshot(snapshot) {
    state.snapshot = snapshot
    const reactions = snapshot.reactions && typeof snapshot.reactions === 'object'
      ? snapshot.reactions
      : {}
    for (const key of Object.keys(reactionCountEls)) {
      const target = reactionCountEls[key]
      if (target) {
        target.textContent = String(Number(reactions[key]) || 0)
      }
    }
    noteReactionCounts(reactions)
    const goal = snapshot.goal && typeof snapshot.goal === 'object'
      ? snapshot.goal
      : { current: 0, target: 100 }
    const current = Number(goal.current) || 0
    const goalTarget = Number(goal.target) || 0
    const percent = goalTarget > 0 ? Math.min(100, Math.round((current / goalTarget) * 100)) : 0
    goalCurrentEl.textContent = String(current)
    goalTargetEl.textContent = String(goalTarget)
    if (goalLabelEl) {
      goalLabelEl.textContent = typeof goal.title === 'string' && goal.title
        ? `共同目標：${goal.title}`
        : '共同目標'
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
    renderActivity(snapshot)
    renderLeaderboard(snapshot)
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
    if (message.type !== 'snapshot' && message.type !== 'welcome') {
      return
    }
    const snapshot = message.snapshot
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.revision !== 'number') {
      return
    }
    if (snapshot.protocolVersion !== undefined && snapshot.protocolVersion !== PROTOCOL_VERSION) {
      return
    }
    // Monotonic revision guard (0 = session reset, always accepted).
    if (snapshot.revision !== 0 && snapshot.revision < state.revision) {
      return
    }
    state.revision = snapshot.revision
    renderSnapshot(snapshot)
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
    state.reconnectDelay = Math.min(10000, Math.round(state.reconnectDelay * 1.7))
  }

  async function connect() {
    if (state.stopped || state.connecting) {
      return
    }
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return
    }
    if (state.reconnectTimer) {
      window.clearTimeout(state.reconnectTimer)
      state.reconnectTimer = 0
    }
    state.connecting = true
    try {
      setConnection(state.attempts > 0 ? 'reconnecting' : 'connecting', state.attempts > 0 ? '重新連線中…' : '連線中…')
      let ws
      try {
        ws = new WebSocket(liveSocketUrl())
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
        state.attempts = 0
        state.reconnectDelay = 800
        setConnection('online', '已連線')
      })
      ws.addEventListener('message', (event) => {
        if (state.ws !== ws) {
          return
        }
        if (typeof event.data === 'string') {
          handleFrame(event.data)
        }
      })
      ws.addEventListener('close', () => {
        if (state.ws !== ws) {
          return
        }
        state.ws = null
        if (state.stopped) {
          return
        }
        state.attempts += 1
        setConnection('reconnecting', '重新連線中…')
        scheduleReconnect()
      })
      ws.addEventListener('error', () => {
        // The close event performs cleanup and reconnect scheduling.
      })
    }
    finally {
      state.connecting = false
    }
  }

  function init() {
    if (window.location.protocol === 'https:') {
      state.stopped = true
      setConnection('error', '僅供本機使用')
      return
    }
    setConnection('connecting', '連線中…')
    window.setInterval(() => {
      const snapshot = state.snapshot
      const current = snapshot && snapshot.primaryActivity
      if (current && current.status === 'open' && typeof current.endsAt === 'number') {
        const meta = metaTextFor(current)
        if (meta) {
          activityMeta.textContent = meta
          activityMeta.hidden = false
        }
      }
    }, 500)
    void connect()
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || state.stopped || state.connecting) {
        return
      }
      if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
        return
      }
      if (state.reconnectTimer) {
        window.clearTimeout(state.reconnectTimer)
        state.reconnectTimer = 0
      }
      void connect()
    })
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  }
  else {
    init()
  }
})()
