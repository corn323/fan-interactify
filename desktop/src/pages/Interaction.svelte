<script lang="ts">
  import { store } from '../lib/store.svelte'
  import StatusPill from '../components/StatusPill.svelte'
  import type {
    InteractionActivityInput,
    InteractionActivityView,
    InteractionOption,
    InteractionSelectionMode,
    QuizQuestionType,
  } from '../lib/types'

  interface Props {
    navigate: (route: 'home' | 'settings' | 'waving-items' | 'interaction') => void
  }
  let { navigate }: Props = $props()

  const OBS_URL = 'http://127.0.0.1:3002/interactivePage/'
  const REACTIONS = [
    { key: 'heart', label: '愛心' },
    { key: 'clap', label: '拍手' },
    { key: 'fire', label: '火焰' },
    { key: 'laugh', label: '笑聲' },
  ] as const

  type ModuleKind = 'quiz' | 'vote' | 'prediction' | 'test' | 'word-cloud' | 'qa' | 'raffle'

  interface QuestionDraft {
    questionType: QuizQuestionType
    prompt: string
    options: InteractionOption[]
    correctOptionId: string
    acceptedText: string
    durationSecs: number
    singer: string
    songTitle: string
  }

  const snapshot = $derived(store.interaction)
  const activity = $derived(snapshot.primaryActivity)
  const queuedActivities = $derived(snapshot.queuedActivities ?? [])
  const primaryBusy = $derived(
    Boolean(activity && activity.status !== 'ended'),
  )

  function kindLabelFor(item: InteractionActivityView): string {
    switch (item.kind) {
      case 'quiz': return '問答／猜歌'
      case 'vote': return item.selectionMode === 'multiple' ? '投票（多選）' : '投票（單選）'
      case 'prediction': return '預測'
      case 'word-cloud': return '文字雲'
      case 'qa': return 'Q&A 提問'
      case 'raffle': return '抽獎'
      case 'test': return '連線測試'
      default: return ''
    }
  }

  // Shared-goal editor (synced from the server snapshot until edited).
  let goalTitle = $state('')
  let goalDescription = $state('')
  let goalTargetInput = $state(100)
  let goalDirty = $state(false)
  $effect(() => {
    if (!goalDirty) {
      goalTitle = store.interaction.goal.title ?? ''
      goalDescription = store.interaction.goal.description ?? ''
      goalTargetInput = store.interaction.goal.target || 100
    }
  })

  async function onSaveGoal(): Promise<void> {
    const target = Math.trunc(Number(goalTargetInput))
    if (!Number.isInteger(target) || target < 1 || target > 1_000_000) {
      store.interactionError = '共同目標數值需為 1 到 1000000。'
      return
    }
    const ok = await store.setInteractionGoal(
      goalTitle.trim() ? goalTitle.trim() : null,
      goalDescription.trim() ? goalDescription.trim() : null,
      target,
    )
    if (ok) {
      goalDirty = false
    }
  }
  const joinUrl = $derived(store.interactionJoinUrl)
  // Audience entry status (single source: joinUrl + interactionQrCode
  // both derive from the backend interaction_join_url()).
  const entryStatus = $derived(
    !store.serviceRunning
      ? '服務尚未啟動'
      : joinUrl
        ? (store.interactionQrCode ? '觀眾可掃描 QR 加入' : '連線已建立，QR 產生中…')
        : store.tunnelPending
          ? '公開連線建立中…'
          : '等待公開連線',
  )
  const reactionSummary = $derived(
    REACTIONS.map(r => `${r.label} ${snapshot.reactions[r.key] ?? 0}`).join(' · '),
  )
  const canOperate = $derived(store.serviceRunning && store.bridgeReady)
  const busy = $derived(store.interactionBusy)

  let copied = $state<string | null>(null)
  let copyTimer = 0

  let editActivityId = $state<string | null>(null)
  let editUpdatedAt = $state(0)
  let editTitle = $state('')
  let editPrompt = $state('')

  $effect(() => {
    const current = store.interaction.primaryActivity
    if (!current) {
      editActivityId = null
      editUpdatedAt = 0
      return
    }
    if (current.id !== editActivityId || current.updatedAt !== editUpdatedAt) {
      editActivityId = current.id
      editUpdatedAt = current.updatedAt
      editTitle = current.title
      editPrompt = current.prompt ?? ''
    }
  })

  // Local countdown clock (display only; the server deadline is authoritative).
  let nowTick = $state(Date.now())
  $effect(() => {
    const timer = window.setInterval(() => {
      nowTick = Date.now()
    }, 500)
    return () => window.clearInterval(timer)
  })
  const remainingSecs = $derived(
    activity?.endsAt ? Math.max(0, Math.ceil((activity.endsAt - nowTick) / 1000)) : null,
  )

  const statusLabel = $derived(
    (() => {
      switch (activity?.status) {
        case 'draft': return '草稿'
        case 'open': return '進行中'
        case 'locked': return '已鎖定'
        case 'revealed': return '已揭曉'
        case 'ended': return '已結束'
        default: return '尚未建立'
      }
    })(),
  )

  const statusTone = $derived(
    activity?.status === 'open' || activity?.status === 'revealed'
      ? 'ok' as const
      : 'neutral' as const,
  )

  const kindLabel = $derived(
    (() => {
      switch (activity?.kind) {
        case 'quiz': return '問答／猜歌'
        case 'vote': return activity.selectionMode === 'multiple' ? '投票（多選）' : '投票（單選）'
        case 'prediction': return '預測'
        case 'word-cloud': return '文字雲'
        case 'qa': return 'Q&A 提問'
        case 'raffle': return '抽獎'
        case 'test': return '連線測試'
        default: return ''
      }
    })(),
  )

  function questionTypeLabel(type: QuizQuestionType | undefined): string {
    switch (type) {
      case 'single': return '單選題'
      case 'true-false': return '是非題'
      case 'short-answer': return '簡答題'
      case 'song': return '猜歌題'
      default: return ''
    }
  }

  const goalPercent = $derived(
    (() => {
      if (snapshot.goal.target <= 0) {
        return 0
      }
      return Math.min(100, Math.round((snapshot.goal.current / snapshot.goal.target) * 100))
    })(),
  )

  function tallyCount(optionId: string): number {
    return activity?.tallies.find(t => t.optionId === optionId)?.count ?? 0
  }

  // Phase 3 host views. Arrays may be absent on the wire when empty,
  // so every access goes through these guards.
  const wordSubmissions = $derived(activity?.wordCloudSubmissions ?? [])
  const wordEntries = $derived(activity?.wordCloudEntries ?? [])
  const qaQuestionsAll = $derived(activity?.qaQuestions ?? [])
  const raffleEntrants = $derived(activity?.raffleEntrants ?? [])
  const raffleWinners = $derived(activity?.winners ?? [])
  const blockedIds = $derived(snapshot.blockedParticipantIds ?? [])
  const wordPending = $derived(wordSubmissions.filter(s => s.status === 'pending'))
  const wordApprovedSubs = $derived(wordSubmissions.filter(s => s.status === 'approved'))
  const wordHiddenSubs = $derived(wordSubmissions.filter(s => s.status === 'hidden'))
  const qaPending = $derived(qaQuestionsAll.filter(q => q.status === 'pending'))
  const qaApproved = $derived(qaQuestionsAll.filter(q => q.status === 'approved'))
  const qaHidden = $derived(qaQuestionsAll.filter(q => q.status === 'hidden'))
  const raffleWinnerIdSet = $derived(new Set(raffleWinners.map(w => w.participantId ?? '')))
  const raffleEligibleCount = $derived(
    raffleEntrants.filter(e => !e.excluded && !raffleWinnerIdSet.has(e.participantId)).length,
  )

  function participantDisplay(nickname: string | undefined, participantId: string): string {
    return nickname || `觀眾 ${participantId.slice(0, 6) || '匿名'}`
  }

  function tallyPercent(optionId: string): number {
    const total = activity?.submittedCount ?? 0
    if (total <= 0) {
      return 0
    }
    // Multi-choice votes can exceed 100% in aggregate; cap per-option bar.
    return Math.min(100, Math.round((tallyCount(optionId) / total) * 100))
  }

  async function copy(key: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
    }
    catch {
      const input = document.createElement('textarea')
      input.value = text
      input.setAttribute('readonly', '')
      input.style.position = 'fixed'
      input.style.opacity = '0'
      document.body.appendChild(input)
      input.select()
      try {
        document.execCommand('copy')
      }
      catch {
        // Ignore.
      }
      document.body.removeChild(input)
    }
    copied = key
    window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => {
      copied = null
    }, 1800)
  }

  async function openJoin(): Promise<void> {
    if (!joinUrl) {
      return
    }
    try {
      await store.openExternal(joinUrl)
    }
    catch (error) {
      store.interactionError = error instanceof Error ? error.message : '無法開啟互動連結。'
    }
  }

  // ---- module builder state ----
  let builderOpen = $state(false)
  let editingDraft = $state(false)
  let moduleKind = $state<ModuleKind>('quiz')
  let builderTitle = $state('')
  let builderPrompt = $state('')
  let builderAllowChange = $state(false)
  let builderHint = $state<string | null>(null)

  let optCounter = 0
  function newOptionId(): string {
    optCounter += 1
    return `opt-${optCounter}`
  }
  function blankOption(label = ''): InteractionOption {
    return { id: newOptionId(), label }
  }
  function blankQuestion(type: QuizQuestionType = 'single'): QuestionDraft {
    return {
      questionType: type,
      prompt: '',
      options: type === 'single' ? [blankOption(), blankOption()] : [],
      correctOptionId: '',
      acceptedText: '',
      durationSecs: 0,
      singer: '',
      songTitle: '',
    }
  }
  let quizQuestions = $state<QuestionDraft[]>([blankQuestion()])
  let voteOptions = $state<InteractionOption[]>([blankOption(), blankOption()])
  let voteSelection = $state<InteractionSelectionMode>('single')
  let voteShowLive = $state(false)
  let voteDuration = $state(0)
  let predOptions = $state<InteractionOption[]>([blankOption(), blankOption()])
  let predDuration = $state(0)
  let textDuration = $state(0)
  let raffleWinnerCount = $state(1)
  let raffleExcludedText = $state('')
  let raffleDuration = $state(0)

  function resetBuilderFor(kind: ModuleKind): void {
    moduleKind = kind
    builderHint = null
    if (kind === 'quiz' && (quizQuestions.length === 0)) {
      quizQuestions = [blankQuestion()]
    }
    if (kind === 'vote' && voteOptions.length === 0) {
      voteOptions = [blankOption(), blankOption()]
    }
    if (kind === 'prediction' && predOptions.length === 0) {
      predOptions = [blankOption(), blankOption()]
    }
  }

  function loadBuilderFromActivity(current: InteractionActivityView): void {
    editingDraft = true
    builderOpen = true
    builderHint = null
    moduleKind = current.kind === 'quiz' || current.kind === 'vote' || current.kind === 'prediction' || current.kind === 'test' || current.kind === 'word-cloud' || current.kind === 'qa' || current.kind === 'raffle'
      ? current.kind
      : 'quiz'
    builderTitle = current.title
    builderAllowChange = current.allowChange
    builderPrompt = current.kind === 'quiz' ? '' : (current.prompt ?? '')
    if (current.kind === 'quiz') {
      quizQuestions = (current.questions.length > 0 ? current.questions : []).map(q => ({
        questionType: q.questionType,
        prompt: q.prompt,
        options: (q.options ?? []).map(o => ({ ...o })),
        correctOptionId: q.correctOptionId ?? '',
        acceptedText: (q.acceptedAnswers ?? []).join('\n'),
        durationSecs: q.durationSecs ?? 0,
        singer: q.singer ?? '',
        songTitle: q.songTitle ?? '',
      }))
      if (quizQuestions.length === 0) {
        quizQuestions = [blankQuestion()]
      }
    }
    else if (current.kind === 'vote') {
      voteOptions = current.options.map(o => ({ ...o }))
      voteSelection = current.selectionMode ?? 'single'
      voteShowLive = current.showLiveResults ?? false
      voteDuration = current.durationSecs ?? 0
    }
    else if (current.kind === 'prediction') {
      predOptions = current.options.map(o => ({ ...o }))
      predDuration = current.durationSecs ?? 0
    }
    else if (current.kind === 'word-cloud' || current.kind === 'qa') {
      textDuration = current.durationSecs ?? 0
    }
    else if (current.kind === 'raffle') {
      raffleWinnerCount = current.winnerCount ?? 1
      raffleExcludedText = (current.excludedParticipantIds ?? []).join('\n')
      raffleDuration = current.durationSecs ?? 0
    }
  }

  function cleanOptions(list: InteractionOption[]): InteractionOption[] | null {
    if (list.length < 2 || list.length > 12) {
      return null
    }
    const cleaned: InteractionOption[] = []
    for (const opt of list) {
      const label = opt.label.trim()
      if (!label || label.length > 80) {
        return null
      }
      cleaned.push({ id: opt.id, label })
    }
    return cleaned
  }

  function buildInput(): InteractionActivityInput | null {
    const title = builderTitle.trim()
    if (!title || title.length > 80) {
      builderHint = '請輸入活動標題（最多 80 字）。'
      return null
    }
    const prompt = builderPrompt.trim() ? builderPrompt.trim() : null
    if (moduleKind === 'test') {
      return {
        kind: 'test',
        title,
        prompt,
        options: [],
        allowChange: false,
        correctOptionId: null,
      }
    }
    if (moduleKind === 'quiz') {
      if (quizQuestions.length < 1 || quizQuestions.length > 20) {
        builderHint = '問答活動需要 1 到 20 題。'
        return null
      }
      const questions = []
      for (const q of quizQuestions) {
        const qPrompt = q.prompt.trim()
        if (!qPrompt) {
          builderHint = '每一題都需要題目文字。'
          return null
        }
        if (q.durationSecs !== 0 && (q.durationSecs < 5 || q.durationSecs > 3600)) {
          builderHint = '作答時間需為 0（不限時）或 5 到 3600 秒。'
          return null
        }
        if (q.questionType === 'single') {
          const opts = cleanOptions(q.options)
          if (!opts) {
            builderHint = '單選題需要 2 到 12 個有文字的選項。'
            return null
          }
          if (!q.correctOptionId || !opts.some(o => o.id === q.correctOptionId)) {
            builderHint = '單選題需要選擇正確答案。'
            return null
          }
          questions.push({
            questionType: q.questionType,
            prompt: qPrompt,
            options: opts,
            correctOptionId: q.correctOptionId,
            acceptedAnswers: [],
            durationSecs: q.durationSecs,
          })
        }
        else if (q.questionType === 'true-false') {
          if (q.correctOptionId !== 'true' && q.correctOptionId !== 'false') {
            builderHint = '是非題需要選擇正確答案。'
            return null
          }
          questions.push({
            questionType: q.questionType,
            prompt: qPrompt,
            options: [],
            correctOptionId: q.correctOptionId,
            acceptedAnswers: [],
            durationSecs: q.durationSecs,
          })
        }
        else {
          const accepted = q.acceptedText.split('\n').map(s => s.trim()).filter(Boolean)
          if (accepted.length < 1 || accepted.length > 20) {
            builderHint = '文字作答題至少需要一個可接受答案（每行一個，最多 20 個）。'
            return null
          }
          questions.push({
            questionType: q.questionType,
            prompt: qPrompt,
            options: [],
            correctOptionId: null,
            acceptedAnswers: accepted,
            durationSecs: q.durationSecs,
            singer: q.questionType === 'song' && q.singer.trim() ? q.singer.trim() : null,
            songTitle: q.questionType === 'song' && q.songTitle.trim() ? q.songTitle.trim() : null,
          })
        }
      }
      return {
        kind: 'quiz',
        title,
        prompt,
        options: [],
        allowChange: builderAllowChange,
        correctOptionId: null,
        questions,
      }
    }
    if (moduleKind === 'vote') {
      const opts = cleanOptions(voteOptions)
      if (!opts) {
        builderHint = '投票需要 2 到 12 個有文字的選項。'
        return null
      }
      if (voteDuration !== 0 && (voteDuration < 5 || voteDuration > 3600)) {
        builderHint = '投票時間需為 0（不限時）或 5 到 3600 秒。'
        return null
      }
      return {
        kind: 'vote',
        title,
        prompt,
        options: opts,
        allowChange: builderAllowChange,
        correctOptionId: null,
        selectionMode: voteSelection,
        showLiveResults: voteShowLive,
        durationSecs: voteDuration,
      }
    }
    if (moduleKind === 'word-cloud' || moduleKind === 'qa') {
      if (textDuration !== 0 && (textDuration < 5 || textDuration > 3600)) {
        builderHint = '活動時間需為 0（不限時）或 5 到 3600 秒。'
        return null
      }
      return {
        kind: moduleKind,
        title,
        prompt,
        options: [],
        allowChange: false,
        correctOptionId: null,
        durationSecs: textDuration,
      }
    }
    if (moduleKind === 'raffle') {
      if (!Number.isInteger(raffleWinnerCount) || raffleWinnerCount < 1 || raffleWinnerCount > 25) {
        builderHint = '每批得獎人數需為 1 到 25 人。'
        return null
      }
      if (raffleDuration !== 0 && (raffleDuration < 5 || raffleDuration > 3600)) {
        builderHint = '參加開放時間需為 0（由主持人手動關閉）或 5 到 3600 秒。'
        return null
      }
      const excluded = raffleExcludedText.split('\n').map(s => s.trim()).filter(Boolean)
      if (excluded.length > 100) {
        builderHint = '排除名單最多 100 人。'
        return null
      }
      for (const id of excluded) {
        if (id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id)) {
          builderHint = '排除名單只能填參與者識別（英數字、-、_，每行一個）。'
          return null
        }
      }
      return {
        kind: 'raffle',
        title,
        prompt,
        options: [],
        allowChange: false,
        correctOptionId: null,
        durationSecs: raffleDuration,
        winnerCount: raffleWinnerCount,
        excludedParticipantIds: excluded,
      }
    }
    // prediction
    const opts = cleanOptions(predOptions)
    if (!opts) {
      builderHint = '預測需要 2 到 12 個有文字的選項。'
      return null
    }
    if (predDuration !== 0 && (predDuration < 5 || predDuration > 3600)) {
      builderHint = '鎖定時間需為 0（不自動鎖定）或 5 到 3600 秒。'
      return null
    }
    return {
      kind: 'prediction',
      title,
      prompt,
      options: opts,
      allowChange: builderAllowChange,
      correctOptionId: null,
      selectionMode: 'single',
      durationSecs: predDuration,
    }
  }

  async function onBuildSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const input = buildInput()
    if (!input) {
      return
    }
    builderHint = null
    const ok = editingDraft
      ? await store.replaceDraftInteractionActivity(input)
      : await store.createInteractionActivity(input)
    if (ok) {
      builderOpen = false
      editingDraft = false
      builderTitle = ''
      builderPrompt = ''
    }
  }

  async function onSaveTitlePrompt(): Promise<void> {
    if (!editTitle.trim()) {
      return
    }
    await store.updateInteractionActivity(editTitle.trim(), editPrompt.trim())
  }

  // Prediction reveal / correction selections
  let revealCorrectId = $state('')
  let correctionCorrectId = $state('')
  $effect(() => {
    if (activity?.status !== 'locked') {
      revealCorrectId = ''
    }
    if (activity?.status !== 'revealed' && activity?.status !== 'ended') {
      correctionCorrectId = ''
    }
  })

  interface RevealedStat {
    submitted: number
    correct: number | null
    tallies: { optionId: string, label: string, count: number }[]
  }
  let revealedHistory = $state<Record<string, RevealedStat>>({})

  async function onLock(): Promise<void> {
    await store.lockInteractionActivity()
  }

  async function onReveal(): Promise<void> {
    const correct = activity?.kind === 'prediction' ? (revealCorrectId || null) : null
    const ok = await store.revealInteractionActivity(correct)
    if (ok) {
      const current = store.interaction.primaryActivity
      if (current?.kind === 'quiz' && current.status === 'revealed') {
        const key = `${current.id}:${current.questionIndex ?? 0}`
        revealedHistory = {
          ...revealedHistory,
          [key]: {
            submitted: current.submittedCount,
            correct: current.correctCount ?? null,
            tallies: current.tallies.map(t => ({
              optionId: t.optionId,
              label: current.options.find(o => o.id === t.optionId)?.label ?? t.optionId,
              count: t.count,
            })),
          },
        }
      }
    }
  }

  async function onCorrectPrediction(): Promise<void> {
    if (!correctionCorrectId) {
      return
    }
    await store.correctInteractionPrediction(correctionCorrectId)
  }
</script>

<div class="page interaction-page">
  <header class="interaction-head">
    <div>
      <p class="eyebrow">
        問答・投票・預測・文字雲・Q&A・抽獎
      </p>
      <h1 class="page-title">
        直播互動
      </h1>
      <p class="page-subtitle">
        觀眾入口 → 目前活動 → 共同目標與排行榜 → OBS 圖層
      </p>
    </div>
    <StatusPill tone={statusTone} label={statusLabel} />
  </header>

  {#if store.interactionError}
    <div class="alert" role="alert">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7" />
        <path d="M12 7.5v5.2M12 16.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
      </svg>
      <span>{store.interactionError}</span>
    </div>
  {/if}

  <section class="panel join-panel entry-panel" aria-labelledby="interaction-join-heading">
    <div class="panel-head">
      <h2 id="interaction-join-heading" class="panel-title">
        觀眾入口
      </h2>
      <span class="panel-hint">掃描後開啟互動頁（活動與螢光棒同一頁）</span>
    </div>

    <div class="qr-layout entry-layout">
      <div class="qr-frame entry-qr">
        {#if joinUrl && store.interactionQrCode}
          <img src={store.interactionQrCode} alt="觀眾互動頁 QR Code" />
        {:else if store.serviceRunning && (store.tunnelPending || joinUrl)}
          <div class="qr-placeholder">
            <span class="qr-spinner"></span>
          </div>
        {:else}
          <div class="qr-placeholder">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="3.5" y="3.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
              <rect x="14.5" y="3.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
              <rect x="3.5" y="14.5" width="6" height="6" rx="1.2" stroke="currentColor" stroke-width="1.5" />
              <path d="M14.5 14.5h2.6v2.6h-2.6zM18.9 18.9h1.6v1.6h-1.6zM14.5 20.5h2.6M20.5 14.5v2.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
            <span>啟動服務後，這裡會出現 QR Code</span>
          </div>
        {/if}
      </div>

      <div class="qr-info">
        <p class="entry-status" role="status">
          {entryStatus}
          {#if store.serviceRunning}
            · {store.state.deviceCount} 位觀眾在線
          {/if}
        </p>
        {#if joinUrl}
          <div class="share-field">
            <span class="share-label">觀眾互動網址（QR 與此網址相同）</span>
            <div class="share-url" title={joinUrl}>{joinUrl}</div>
          </div>
          <div class="share-actions">
            <button class="btn sm primary" type="button" onclick={() => void copy('join', joinUrl)}>
              {copied === 'join' ? '已複製' : '複製網址'}
            </button>
            <button class="btn sm" type="button" onclick={() => void openJoin()}>
              在瀏覽器開啟
            </button>
          </div>
        {:else if !store.serviceRunning}
          <p class="empty-text">按下「啟動服務」建立公開連線，觀眾就能掃描 QR 加入。</p>
          <div class="share-actions">
            <button
              class="btn primary sm" type="button"
              disabled={store.busy || store.servicePending || !store.bridgeReady}
              onclick={() => void store.startService()}
            >
              {store.state.service.status === 'starting' ? '啟動中…' : '啟動服務'}
            </button>
            <button class="btn sm ghost" type="button" onclick={() => navigate('settings')}>
              連線設定
            </button>
          </div>
        {:else}
          <p class="empty-text">公開連線建立完成後，QR Code 與網址會自動出現在這裡。</p>
          <div class="share-actions">
            <button class="btn sm" type="button" onclick={() => navigate('settings')}>
              查看連線狀態
            </button>
          </div>
        {/if}
        <p class="entry-note">
          此頁同時提供螢光棒。OBS 圖層網址在下方「互動 OBS 圖層」，請勿將觀眾網址貼到 OBS。
        </p>
        <p class="entry-reactions" aria-label="即時反應概況">
          即時反應：{reactionSummary}
        </p>
      </div>
    </div>

    {#if !store.bridgeReady && store.initialized}
      <p class="bridge-hint">
        這是瀏覽器開發預覽；QR Code 與活動操作需在桌面程式中使用。
      </p>
    {/if}
  </section>

  <div class="interaction-main">
    <section class="panel" aria-labelledby="activity-heading">
      <div class="panel-head">
        <h2 id="activity-heading" class="panel-title">
          活動管理
        </h2>
        <span class="panel-hint">{kindLabel || '選擇模組建立活動'}</span>
      </div>

      {#if activity}
        <div class="activity-summary">
          <div class="activity-summary-head">
            <p class="activity-title">
              {activity.title}
            </p>
            <StatusPill tone={statusTone} label={statusLabel} />
          </div>
          {#if activity.prompt}
            <p class="activity-prompt">
              {activity.prompt}
            </p>
          {/if}
          {#if activity.kind === 'quiz'}
            <p class="activity-meta-line">
              {questionTypeLabel(activity.questionType)}
              {#if activity.questionIndex !== undefined && activity.totalQuestions}
                · 第 {activity.questionIndex + 1} / {activity.totalQuestions} 題
              {/if}
              {#if activity.singer}
                · 歌手：{activity.singer}
              {/if}
            </p>
          {/if}
          {#if activity.kind === 'vote' && activity.status !== 'ended' && !activity.showLiveResults}
            <p class="activity-meta-line">
              即時結果已隱藏，觀眾端不會收到票數資料；結束投票後公布。
            </p>
          {/if}
          {#if activity.kind === 'word-cloud'}
            <p class="activity-meta-line">
              待審核 {wordPending.length} 個詞語；通過後才會出現在觀眾頁與 OBS 文字雲。
            </p>
          {/if}
          {#if activity.kind === 'qa'}
            <p class="activity-meta-line">
              待審核 {qaPending.length} 個問題；通過後才會公開，檢舉只會顯示在主持端。
            </p>
          {/if}
          {#if activity.kind === 'raffle'}
            <p class="activity-meta-line">
              每批抽出 {activity.winnerCount ?? 1} 人；符合資格 {raffleEligibleCount} 人，已抽出 {raffleWinners.length} 人。參加以參與者身分登記一次，不辨識同一個人的多個裝置。
            </p>
          {/if}
          <dl class="metric-grid">
            <div>
              <dt>參與人數</dt>
              <dd>{snapshot.participantCount}</dd>
            </div>
            <div>
              <dt>{activity.kind === 'test'
                ? '測試點擊數'
                : activity.kind === 'raffle'
                  ? '抽獎參加人數'
                  : activity.kind === 'word-cloud'
                    ? '詞語提交數'
                    : activity.kind === 'qa'
                      ? '問題總數'
                      : '已提交'}</dt>
              <dd>{activity.kind === 'test' ? activity.testCount : activity.submittedCount}</dd>
            </div>
          </dl>
          {#if activity.status === 'open' && remainingSecs !== null}
            <p class="countdown-line" aria-live="polite">
              剩餘時間 {remainingSecs} 秒（以伺服器時間為準）
            </p>
          {/if}
          {#if activity.status === 'revealed' && activity.correctCount !== undefined}
            <p class="activity-meta-line">
              答對 {activity.correctCount} 人
              {#if activity.correctOptionId && activity.options.length > 0}
                · 正確答案：{activity.options.find(o => o.id === activity.correctOptionId)?.label ?? activity.correctOptionId}
              {:else if activity.correctText}
                · 正確答案：{activity.correctText}
              {/if}
            </p>
          {/if}
        </div>

        {#if (activity.kind === 'vote' || activity.kind === 'prediction' || (activity.kind === 'quiz' && activity.questionType === 'single')) && activity.options.length > 0}
          <div class="result-bars" aria-label="目前結果">
            {#each activity.options as opt (opt.id)}
              <div class="result-row">
                <span class="result-label">
                  {opt.label}
                  {#if activity.status === 'revealed' && activity.correctOptionId === opt.id}
                    <span class="correct-mark">正確</span>
                  {/if}
                </span>
                <span class="result-track" aria-hidden="true">
                  <span class="result-fill" style={`width: ${tallyPercent(opt.id)}%`}></span>
                </span>
                <strong class="result-count">{tallyCount(opt.id)}</strong>
              </div>
            {/each}
          </div>
        {/if}

        {#if Object.keys(revealedHistory).length > 0}
          <div class="history-block">
            <p class="field-label">
              問答歷題結果
            </p>
            {#each Object.entries(revealedHistory).filter(([key]) => key.startsWith(`${activity.id}:`)) as [key, stat] (key)}
              <p class="activity-meta-line">
                第 {Number(key.split(':')[1]) + 1} 題：提交 {stat.submitted} 份
                {#if stat.correct !== null}
                  · 答對 {stat.correct} 人
                {/if}
              </p>
            {/each}
          </div>
        {/if}

        {#if activity.kind === 'word-cloud'}
          <div class="moderation-block">
            <p class="field-label">
              已通過詞語（觀眾頁與 OBS 公開內容）
            </p>
            {#if wordEntries.length === 0}
              <p class="empty-text">尚無通過審核的詞語。</p>
            {:else}
              <div class="word-chips">
                {#each wordEntries as entry (entry.text)}
                  <span class="word-chip">{entry.text} <strong>{entry.count}</strong></span>
                {/each}
              </div>
            {/if}
            {#each [
              { label: '待審核', rows: wordPending },
              { label: '已通過', rows: wordApprovedSubs },
              { label: '已隱藏', rows: wordHiddenSubs },
            ] as group (group.label)}
              {#if group.rows.length > 0}
                <p class="field-label moderation-group-label">{group.label}（{group.rows.length}）</p>
                <div class="moderation-scroll">
                  {#each group.rows as sub (sub.id)}
                    <div class="moderation-row">
                      <span class="moderation-text">{sub.text}</span>
                      <span class="activity-meta-line">
                        {participantDisplay(sub.nickname, sub.participantId)}
                        {#if blockedIds.includes(sub.participantId)}
                          <span class="correct-mark">已封鎖</span>
                        {/if}
                      </span>
                      <span class="mod-actions">
                        {#if sub.status !== 'approved'}
                          <button class="btn sm primary" type="button" disabled={busy || !canOperate} onclick={() => void store.moderateWordCloud(sub.id, 'approve')}>通過</button>
                        {/if}
                        {#if sub.status !== 'hidden'}
                          <button class="btn sm" type="button" disabled={busy || !canOperate} onclick={() => void store.moderateWordCloud(sub.id, 'hide')}>隱藏</button>
                        {/if}
                        <button class="btn sm danger" type="button" disabled={busy || !canOperate} onclick={() => void store.moderateWordCloud(sub.id, 'remove')}>移除</button>
                      </span>
                    </div>
                  {/each}
                </div>
              {/if}
            {/each}
            {#if wordSubmissions.length === 0}
              <p class="empty-text">觀眾尚未提交詞語。</p>
            {/if}
          </div>
        {/if}

        {#if activity.kind === 'qa'}
          <div class="moderation-block">
            {#each [
              { label: '待審核', rows: qaPending },
              { label: '已公開', rows: qaApproved },
              { label: '已隱藏', rows: qaHidden },
            ] as group (group.label)}
              {#if group.rows.length > 0}
                <p class="field-label moderation-group-label">{group.label}（{group.rows.length}）</p>
                <div class="moderation-scroll">
                  {#each group.rows as question (question.id)}
                    <div class="moderation-row qa-row">
                      <span class="moderation-text">
                        {question.text}
                        {#if question.pinned}<span class="correct-mark">置頂</span>{/if}
                        {#if question.answered}<span class="correct-mark">已回答</span>{/if}
                      </span>
                      <span class="activity-meta-line">
                        {participantDisplay(question.nickname, question.participantId ?? '')}
                        · 讚 {question.likeCount}
                        {#if (question.reportCount ?? 0) > 0}
                          · 檢舉 {question.reportCount}（{question.reports.map(r => participantDisplay(undefined, r.participantId)).join('、')}）
                        {/if}
                        {#if question.participantId && blockedIds.includes(question.participantId)}
                          <span class="correct-mark">提問者已封鎖</span>
                        {/if}
                      </span>
                      <span class="mod-actions">
                        {#if question.status !== 'approved'}
                          <button class="btn sm primary" type="button" disabled={busy || !canOperate} onclick={() => void store.moderateQa(question.id, 'approve')}>通過</button>
                        {/if}
                        {#if question.status !== 'hidden'}
                          <button class="btn sm" type="button" disabled={busy || !canOperate} onclick={() => void store.moderateQa(question.id, 'hide')}>隱藏</button>
                        {/if}
                        <button class="btn sm danger" type="button" disabled={busy || !canOperate} onclick={() => void store.moderateQa(question.id, 'remove')}>移除</button>
                        <button class="btn sm" type="button" disabled={busy || !canOperate} onclick={() => void store.setQaPinned(question.id, !question.pinned)}>{question.pinned ? '取消置頂' : '置頂'}</button>
                        <button class="btn sm" type="button" disabled={busy || !canOperate} onclick={() => void store.setQaAnswered(question.id, !question.answered)}>{question.answered ? '取消已回答' : '標記已回答'}</button>
                        {#if question.participantId}
                          {#if blockedIds.includes(question.participantId)}
                            <button class="btn sm" type="button" disabled={busy || !canOperate} onclick={() => void store.setParticipantBlocked(question.participantId ?? '', false)}>解除封鎖提問者</button>
                          {:else}
                            <button class="btn sm danger" type="button" disabled={busy || !canOperate} onclick={() => void store.setParticipantBlocked(question.participantId ?? '', true)}>封鎖提問者</button>
                          {/if}
                        {/if}
                      </span>
                    </div>
                  {/each}
                </div>
              {/if}
            {/each}
            {#if qaQuestionsAll.length === 0}
              <p class="empty-text">觀眾尚未提出問題。</p>
            {/if}
            {#if blockedIds.length > 0}
              <p class="activity-meta-line">
                本場次已封鎖 {blockedIds.length} 人，只能在主持端解除，不會出現在觀眾頁或 OBS。
              </p>
            {/if}
          </div>
        {/if}

        {#if activity.kind === 'raffle'}
          <div class="moderation-block">
            {#if raffleWinners.length > 0}
              <p class="field-label moderation-group-label">得獎者（{raffleWinners.length}）</p>
              <ol class="leaderboard-list">
                {#each raffleWinners as winner, index (winner.displayName + index)}
                  <li>
                    <span class="leaderboard-rank">{index + 1}</span>
                    <span class="leaderboard-name">{winner.displayName}</span>
                    {#if winner.participantId}
                      <span class="mono-id">{winner.participantId.slice(0, 8)}</span>
                    {/if}
                  </li>
                {/each}
              </ol>
            {/if}
            <p class="field-label moderation-group-label">參加者（{raffleEntrants.length}）</p>
            {#if raffleEntrants.length === 0}
              <p class="empty-text">尚無觀眾參加抽獎。</p>
            {:else}
              <div class="moderation-scroll">
                {#each raffleEntrants as entrant (entrant.participantId)}
                  <div class="moderation-row">
                    <span class="moderation-text">
                      {participantDisplay(entrant.nickname, entrant.participantId)}
                      {#if raffleWinnerIdSet.has(entrant.participantId)}
                        <span class="correct-mark">已抽中</span>
                      {:else if entrant.excluded}
                        <span class="correct-mark">已排除</span>
                      {/if}
                    </span>
                    <span class="mono-id">{entrant.participantId}</span>
                    <span class="mod-actions">
                      {#if !raffleWinnerIdSet.has(entrant.participantId)}
                        <button
                          class="btn sm"
                          type="button"
                          disabled={busy || !canOperate}
                          onclick={() => void store.setRaffleExcluded(entrant.participantId, !entrant.excluded)}
                        >
                          {entrant.excluded ? '取消排除' : '排除'}
                        </button>
                      {/if}
                    </span>
                  </div>
                {/each}
              </div>
            {/if}
          </div>
        {/if}

        {#if activity.status !== 'ended'}
          <div class="edit-form">
            <label class="field">
              <span class="field-label">標題</span>
              <input
                class="text-input" type="text" maxlength="80" bind:value={editTitle}
                disabled={busy}
              />
            </label>
            <label class="field">
              <span class="field-label">{activity.kind === 'quiz' ? '目前題目' : '說明文字'}</span>
              <input
                class="text-input" type="text" maxlength="240" bind:value={editPrompt}
                placeholder="選填，最多 240 字" disabled={busy}
              />
            </label>
            <div class="form-actions">
              <button
                class="btn sm" type="button"
                disabled={busy || !canOperate || !editTitle.trim()}
                onclick={() => void onSaveTitlePrompt()}
              >
                儲存變更
              </button>

              {#if activity.status === 'draft'}
                <button
                  class="btn sm" type="button"
                  disabled={busy || !canOperate}
                  onclick={() => loadBuilderFromActivity(activity)}
                >
                  修改題目設定
                </button>
                <button
                  class="btn primary sm" type="button"
                  disabled={busy || !canOperate}
                  onclick={() => void store.startInteractionActivity(activity.id)}
                >
                  開始活動
                </button>
                <button
                  class="btn danger sm" type="button"
                  disabled={busy || !canOperate}
                  onclick={() => void store.endInteractionActivity()}
                >
                  放棄草稿
                </button>
              {:else if activity.status === 'open'}
                {#if activity.kind === 'quiz' || activity.kind === 'prediction'}
                  <button
                    class="btn primary sm" type="button"
                    disabled={busy || !canOperate}
                    onclick={() => void onLock()}
                  >
                    {activity.kind === 'quiz' ? '鎖定答案' : '鎖定預測'}
                  </button>
                {/if}
                {#if activity.kind === 'raffle'}
                  <button
                    class="btn primary sm" type="button"
                    disabled={busy || !canOperate}
                    onclick={() => void store.lockInteractionActivity()}
                  >
                    關閉參加
                  </button>
                {/if}
                <button
                  class="btn danger sm" type="button"
                  disabled={busy || !canOperate}
                  onclick={() => void store.endInteractionActivity()}
                >
                  {activity.kind === 'vote' ? '結束目前題目（投票）' : '結束目前題目'}
                </button>
              {:else if activity.status === 'locked'}
                {#if activity.kind === 'prediction'}
                  <label class="field inline-field">
                    <span class="field-label">正確選項</span>
                    <select class="text-input select-input" bind:value={revealCorrectId} disabled={busy}>
                      <option value="">請選擇</option>
                      {#each activity.options as opt (opt.id)}
                        <option value={opt.id}>{opt.label}</option>
                      {/each}
                    </select>
                  </label>
                {/if}
                {#if activity.kind === 'raffle'}
                  <button
                    class="btn primary sm" type="button"
                    disabled={busy || !canOperate}
                    onclick={() => void store.drawRaffle()}
                  >
                    執行抽獎
                  </button>
                {:else}
                  <button
                    class="btn primary sm" type="button"
                    disabled={busy || !canOperate || (activity.kind === 'prediction' && !revealCorrectId)}
                    onclick={() => void onReveal()}
                  >
                    {activity.kind === 'prediction' ? '揭曉並計分' : '揭曉答案'}
                  </button>
                {/if}
                <button
                  class="btn danger sm" type="button"
                  disabled={busy || !canOperate}
                  onclick={() => void store.endInteractionActivity()}
                >
                  結束目前題目
                </button>
              {:else if activity.status === 'revealed'}
                {#if activity.kind === 'raffle'}
                  <button
                    class="btn primary sm" type="button"
                    disabled={busy || !canOperate}
                    onclick={() => void store.drawRaffle()}
                  >
                    再抽一批（不重複得獎者）
                  </button>
                {/if}
                {#if activity.kind === 'quiz' && activity.questionIndex !== undefined && activity.totalQuestions && activity.questionIndex + 1 < activity.totalQuestions}
                  <button
                    class="btn primary sm" type="button"
                    disabled={busy || !canOperate}
                    onclick={() => void store.nextInteractionQuestion()}
                  >
                    下一題
                  </button>
                {/if}
                {#if activity.kind === 'prediction'}
                  <label class="field inline-field">
                    <span class="field-label">修正為</span>
                    <select class="text-input select-input" bind:value={correctionCorrectId} disabled={busy}>
                      <option value="">請選擇</option>
                      {#each activity.options as opt (opt.id)}
                        <option value={opt.id}>{opt.label}</option>
                      {/each}
                    </select>
                  </label>
                  <button
                    class="btn sm" type="button"
                    disabled={busy || !canOperate || !correctionCorrectId || correctionCorrectId === activity.correctOptionId}
                    onclick={() => void onCorrectPrediction()}
                  >
                    修正結果並重新計分
                  </button>
                {/if}
                <button
                  class="btn danger sm" type="button"
                  disabled={busy || !canOperate}
                  onclick={() => void store.endInteractionActivity()}
                >
                  結束目前題目
                </button>
              {/if}
            </div>
            {#if activity.kind === 'prediction' && activity.status === 'revealed'}
              <p class="form-hint">
                結果揭曉後只能用上方「修正結果」更動，分數會依新結果重新計算。
              </p>
            {/if}
          </div>
        {:else}
          <p class="ended-note">
            此活動已結束且無法重新開始或更新；建立新活動即可重新進行。已揭曉的問答與預測分數已累積到排行榜。
          </p>
          {#if activity.kind === 'prediction' && activity.revealedAt}
            <div class="form-actions correction-ended">
              <label class="field inline-field">
                <span class="field-label">修正為</span>
                <select class="text-input select-input" bind:value={correctionCorrectId} disabled={busy}>
                  <option value="">請選擇</option>
                  {#each activity.options as opt (opt.id)}
                    <option value={opt.id}>{opt.label}</option>
                  {/each}
                </select>
              </label>
              <button
                class="btn sm" type="button"
                disabled={busy || !canOperate || !correctionCorrectId || correctionCorrectId === activity.correctOptionId}
                onclick={() => void onCorrectPrediction()}
              >
                修正結果並重新計分
              </button>
            </div>
          {/if}
        {/if}
      {:else}
        <p class="empty-text">
          還沒有活動。選擇下方模組建立問答、投票、預測、文字雲、Q&A 或抽獎，開始後觀眾頁會同步顯示正在進行的操作。
        </p>
      {/if}

      {#if queuedActivities.length > 0 || primaryBusy}
        <div class="queue-block" aria-label="下一題佇列">
          <p class="field-label">題目流程</p>
          <p class="activity-meta-line">
            目前題目：{activity ? `${activity.title}（${kindLabelFor(activity)}・${statusLabel}）` : '無'}
          </p>
          <p class="activity-meta-line">
            下一題：{queuedActivities[0] ? `${queuedActivities[0].title}（${kindLabelFor(queuedActivities[0])}）` : '尚未預建'}
            · 佇列 {queuedActivities.length} 題
          </p>
          {#if queuedActivities.length > 0}
            <ol class="queue-list">
              {#each queuedActivities as queued, index (queued.id)}
                <li class="queue-row">
                  <span class="queue-index">{index + 1}</span>
                  <span class="queue-title">{queued.title}</span>
                  <span class="activity-meta-line">{kindLabelFor(queued)}</span>
                  <button
                    class="btn sm danger" type="button"
                    disabled={busy || !canOperate}
                    onclick={() => void store.removeQueuedInteractionActivity(queued.id)}
                  >
                    移除
                  </button>
                </li>
              {/each}
            </ol>
          {/if}
          <div class="form-actions">
            <button
              class="btn primary sm" type="button"
              disabled={busy || !canOperate || queuedActivities.length === 0}
              onclick={() => void store.advanceInteractionActivity()}
            >
              結束目前題目並切下一題
            </button>
            <button
              class="btn danger sm" type="button"
              disabled={busy || !canOperate || !activity}
              onclick={() => {
                if (window.confirm('結束整個活動並清除佇列中的預建題目？排行榜分數會保留。此操作無法復原。')) {
                  void store.endAllInteractionActivities()
                }
              }}
            >
              結束整個活動（清除佇列）
            </button>
          </div>
          <p class="form-hint">
            在目前題目進行時可預先建立下一題加入佇列，不會影響目前作答與分數；切換後，下一題會以草稿狀態等待按下「開始活動」。
          </p>
        </div>
      {/if}

      {#if !builderOpen}
        <div class="module-entry">
          <p class="field-label">
            {primaryBusy ? '預建下一題（加入佇列）' : '建立活動'}
          </p>
          <div class="form-actions" role="group" aria-label="選擇活動類型">
            <button class="btn sm" type="button" onclick={() => { resetBuilderFor('quiz'); builderOpen = true }}>
              問答／猜歌
            </button>
            <button class="btn sm" type="button" onclick={() => { resetBuilderFor('vote'); builderOpen = true }}>
              投票
            </button>
            <button class="btn sm" type="button" onclick={() => { resetBuilderFor('prediction'); builderOpen = true }}>
              預測
            </button>
            <button class="btn sm" type="button" onclick={() => { resetBuilderFor('word-cloud'); builderOpen = true }}>
              文字雲
            </button>
            <button class="btn sm" type="button" onclick={() => { resetBuilderFor('qa'); builderOpen = true }}>
              Q&A 提問
            </button>
            <button class="btn sm" type="button" onclick={() => { resetBuilderFor('raffle'); builderOpen = true }}>
              抽獎
            </button>
            <button class="btn sm" type="button" onclick={() => { resetBuilderFor('test'); builderOpen = true }}>
              連線測試
            </button>
          </div>
        </div>
      {/if}

      {#if builderOpen && (!editingDraft || activity?.status === 'draft')}
        <form class="create-form builder-form" onsubmit={onBuildSubmit} aria-labelledby="builder-heading">
          <div class="panel-head builder-head">
            <h3 id="builder-heading" class="panel-title builder-title">
              {editingDraft ? '修改題目設定' : primaryBusy ? '預建下一題' : '建立活動'}
            </h3>
            <div class="module-tabs" role="tablist" aria-label="活動類型">
              {#each (['quiz', 'vote', 'prediction', 'word-cloud', 'qa', 'raffle', 'test'] as ModuleKind[]) as kind (kind)}
                <button
                  class="module-tab" type="button" role="tab"
                  aria-selected={moduleKind === kind}
                  class:active={moduleKind === kind}
                  disabled={busy}
                  onclick={() => resetBuilderFor(kind)}
                >
                  {kind === 'quiz' ? '問答' : kind === 'vote' ? '投票' : kind === 'prediction' ? '預測' : kind === 'word-cloud' ? '文字雲' : kind === 'qa' ? 'Q&A' : kind === 'raffle' ? '抽獎' : '測試'}
                </button>
              {/each}
            </div>
          </div>

          <label class="field">
            <span class="field-label">活動標題</span>
            <input
              class="text-input" type="text" maxlength="80" bind:value={builderTitle}
              placeholder={moduleKind === 'quiz' ? '例如：期末考' : moduleKind === 'vote' ? '例如：今晚唱哪首' : moduleKind === 'prediction' ? '例如：今晚會唱晴天嗎' : moduleKind === 'word-cloud' ? '例如：今晚的心情' : moduleKind === 'qa' ? '例如：提問時間' : moduleKind === 'raffle' ? '例如：本場抽獎' : '例如：直播互動連線測試'}
              disabled={busy}
            />
          </label>
          <label class="field">
            <span class="field-label">說明文字（選填）</span>
            <input
              class="text-input" type="text" maxlength="240" bind:value={builderPrompt}
              placeholder="最多 240 字" disabled={busy}
            />
          </label>
          {#if moduleKind === 'quiz' || moduleKind === 'vote' || moduleKind === 'prediction'}
            <label class="check-field">
              <input type="checkbox" bind:checked={builderAllowChange} disabled={busy} />
              <span>允許觀眾修改已提交的作答（鎖定或結束後不可修改）</span>
            </label>
          {/if}

          {#if moduleKind === 'quiz'}
            {#each quizQuestions as question, qi (qi)}
              <fieldset class="question-box">
                <legend>第 {qi + 1} 題</legend>
                <div class="question-row">
                  <label class="field grow">
                    <span class="field-label">題型</span>
                    <select class="text-input select-input" bind:value={question.questionType} disabled={busy}>
                      <option value="single">單選題</option>
                      <option value="true-false">是非題</option>
                      <option value="short-answer">簡答題</option>
                      <option value="song">猜歌題</option>
                    </select>
                  </label>
                  <label class="field duration-field">
                    <span class="field-label">作答秒數（0 不限時）</span>
                    <input class="text-input" type="number" min="0" max="3600" bind:value={question.durationSecs} disabled={busy} />
                  </label>
                  {#if quizQuestions.length > 1}
                    <button
                      class="btn sm danger ghost-remove" type="button" disabled={busy}
                      onclick={() => { quizQuestions = quizQuestions.filter((_, i) => i !== qi) }}
                    >
                      移除本題
                    </button>
                  {/if}
                </div>
                <label class="field">
                  <span class="field-label">題目</span>
                  <input class="text-input" type="text" maxlength="240" bind:value={question.prompt} disabled={busy} />
                </label>

                {#if question.questionType === 'single'}
                  <p class="field-label">
                    選項（勾選正確答案）
                  </p>
                  {#each question.options as opt, oi (opt.id)}
                    <div class="option-row">
                      <input
                        type="radio" name={`correct-${qi}`} value={opt.id}
                        bind:group={question.correctOptionId} disabled={busy}
                        aria-label={`第 ${oi + 1} 項為正確答案`}
                      />
                      <input
                        class="text-input grow" type="text" maxlength="80" bind:value={opt.label}
                        placeholder={`選項 ${oi + 1}`} disabled={busy}
                      />
                      {#if question.options.length > 2}
                        <button
                          class="btn sm ghost-remove" type="button" disabled={busy}
                          onclick={() => {
                            const removed = question.options[oi]
                            question.options = question.options.filter((_, i) => i !== oi)
                            if (question.correctOptionId === removed.id) {
                              question.correctOptionId = ''
                            }
                          }}
                        >
                          移除
                        </button>
                      {/if}
                    </div>
                  {/each}
                  {#if question.options.length < 12}
                    <button class="btn sm" type="button" disabled={busy} onclick={() => { question.options = [...question.options, blankOption()] }}>
                      新增選項
                    </button>
                  {/if}
                {:else if question.questionType === 'true-false'}
                  <label class="field">
                    <span class="field-label">正確答案</span>
                    <select class="text-input select-input" bind:value={question.correctOptionId} disabled={busy}>
                      <option value="">請選擇</option>
                      <option value="true">是</option>
                      <option value="false">否</option>
                    </select>
                  </label>
                {:else if question.questionType === 'song'}
                  <div class="question-row">
                    <label class="field grow">
                      <span class="field-label">歌手（顯示給觀眾）</span>
                      <input class="text-input" type="text" maxlength="80" bind:value={question.singer} disabled={busy} />
                    </label>
                    <label class="field grow">
                      <span class="field-label">歌曲名稱（主持人專用，揭曉前觀眾看不到）</span>
                      <input class="text-input" type="text" maxlength="80" bind:value={question.songTitle} disabled={busy} />
                    </label>
                  </div>
                  <label class="field">
                    <span class="field-label">可接受答案（每行一個）</span>
                    <textarea class="text-input text-area" rows="3" bind:value={question.acceptedText} disabled={busy}></textarea>
                  </label>
                {:else}
                  <label class="field">
                    <span class="field-label">可接受答案（每行一個）</span>
                    <textarea class="text-input text-area" rows="3" bind:value={question.acceptedText} disabled={busy}></textarea>
                  </label>
                {/if}
              </fieldset>
            {/each}
            {#if quizQuestions.length < 20}
              <button
                class="btn sm" type="button" disabled={busy}
                onclick={() => { quizQuestions = [...quizQuestions, blankQuestion()] }}
              >
                新增題目
              </button>
            {/if}
            <p class="form-hint">
              簡答與猜歌以正規化後完全一致判定（前後空白、大小寫與 Unicode 形式會被正規化，不做模糊比對）。
            </p>
          {:else if moduleKind === 'vote'}
            <p class="field-label">
              選項
            </p>
            {#each voteOptions as opt, oi (opt.id)}
              <div class="option-row">
                <input class="text-input grow" type="text" maxlength="80" bind:value={opt.label} placeholder={`選項 ${oi + 1}`} disabled={busy} />
                {#if voteOptions.length > 2}
                  <button class="btn sm ghost-remove" type="button" disabled={busy} onclick={() => { voteOptions = voteOptions.filter((_, i) => i !== oi) }}>
                    移除
                  </button>
                {/if}
              </div>
            {/each}
            {#if voteOptions.length < 12}
              <button class="btn sm" type="button" disabled={busy} onclick={() => { voteOptions = [...voteOptions, blankOption()] }}>
                新增選項
              </button>
            {/if}
            <fieldset class="inline-options">
              <legend>投票方式</legend>
              <label class="check-field">
                <input type="radio" name="vote-selection" value="single" bind:group={voteSelection} disabled={busy} />
                <span>單選</span>
              </label>
              <label class="check-field">
                <input type="radio" name="vote-selection" value="multiple" bind:group={voteSelection} disabled={busy} />
                <span>多選</span>
              </label>
            </fieldset>
            <div class="question-row">
              <label class="field duration-field">
                <span class="field-label">投票秒數（0 由主持人手動結束）</span>
                <input class="text-input" type="number" min="0" max="3600" bind:value={voteDuration} disabled={busy} />
              </label>
              <label class="check-field align-end">
                <input type="checkbox" bind:checked={voteShowLive} disabled={busy} />
                <span>公開即時結果</span>
              </label>
            </div>
            <p class="form-hint">
              未公開即時結果時，觀眾收到的資料不會包含票數；投票不計入個人排行榜。
            </p>
          {:else if moduleKind === 'prediction'}
            <p class="field-label">
              預測選項
            </p>
            {#each predOptions as opt, oi (opt.id)}
              <div class="option-row">
                <input class="text-input grow" type="text" maxlength="80" bind:value={opt.label} placeholder={`選項 ${oi + 1}`} disabled={busy} />
                {#if predOptions.length > 2}
                  <button class="btn sm ghost-remove" type="button" disabled={busy} onclick={() => { predOptions = predOptions.filter((_, i) => i !== oi) }}>
                    移除
                  </button>
                {/if}
              </div>
            {/each}
            {#if predOptions.length < 12}
              <button class="btn sm" type="button" disabled={busy} onclick={() => { predOptions = [...predOptions, blankOption()] }}>
                新增選項
              </button>
            {/if}
            <label class="field duration-field">
              <span class="field-label">自動鎖定秒數（0 由主持人手動鎖定）</span>
              <input class="text-input" type="number" min="0" max="3600" bind:value={predDuration} disabled={busy} />
            </label>
            <p class="form-hint">
              預測不涉及投注或分數下注；答對者每題獲得固定分數，計入排行榜。
            </p>
          {:else if moduleKind === 'word-cloud'}
            <label class="field duration-field">
              <span class="field-label">活動秒數（0 不限時）</span>
              <input class="text-input" type="number" min="0" max="3600" bind:value={textDuration} disabled={busy} />
            </label>
            <p class="form-hint">
              觀眾每人最多提交 10 個詞語（40 字內），經主持人逐筆通過後才會出現在觀眾頁、OBS 與文字雲統計中；相同詞語只以大小寫與空白差異判定合併。
            </p>
          {:else if moduleKind === 'qa'}
            <label class="field duration-field">
              <span class="field-label">活動秒數（0 不限時）</span>
              <input class="text-input" type="number" min="0" max="3600" bind:value={textDuration} disabled={busy} />
            </label>
            <p class="form-hint">
              問題經主持人通過後才公開（每人最多 5 題、120 字）；公開後可置頂與標記已回答，檢舉只顯示在主持端，違規參與者可被封鎖至本場結束。
            </p>
          {:else if moduleKind === 'raffle'}
            <div class="question-row">
              <label class="field duration-field">
                <span class="field-label">每批得獎人數（1 到 25）</span>
                <input class="text-input" type="number" min="1" max="25" bind:value={raffleWinnerCount} disabled={busy} />
              </label>
              <label class="field duration-field">
                <span class="field-label">參加開放秒數（0 手動關閉）</span>
                <input class="text-input" type="number" min="0" max="3600" bind:value={raffleDuration} disabled={busy} />
              </label>
            </div>
            <label class="field">
              <span class="field-label">排除名單（選填，每行一個參與者識別）</span>
              <textarea class="text-input text-area" rows="3" bind:value={raffleExcludedText} disabled={busy} placeholder="例如：開台前已排除的參與者識別"></textarea>
            </label>
            <p class="form-hint">
              開始活動後開放參加，關閉參加後由伺服器隨機抽出得獎者；再次抽選不會重複抽中同一場次已得獎的人。名單與得獎結果只以本場參與者身分為準，不辨識同一個人的多個裝置。
            </p>
          {/if}

          {#if builderHint}
            <p class="builder-error" role="alert">{builderHint}</p>
          {/if}
          <div class="form-actions">
            <button
              class="btn primary sm" type="submit"
              disabled={busy || !canOperate || !builderTitle.trim()}
            >
              {editingDraft ? '儲存設定' : primaryBusy ? '加入下一題佇列' : '建立活動'}
            </button>
            <button
              class="btn sm" type="button" disabled={busy}
              onclick={() => { builderOpen = false; editingDraft = false; builderHint = null }}
            >
              取消
            </button>
            {#if !store.serviceRunning}
              <span class="form-hint">需先啟動直播服務</span>
            {/if}
          </div>
        </form>
      {/if}
    </section>

    <!-- Former right rail dissolved: reaction counts are a one-line
         summary in the entry panel; goal + leaderboard (the parts a
         host actually acts on) sit below the activity flow. -->
    <section class="panel goal-board-panel" aria-labelledby="goal-board-heading">
      <div class="panel-head goal-board-head">
        <h2 id="goal-board-heading" class="panel-title">
          共同目標與排行榜
        </h2>
        <span class="panel-hint">觀眾在互動頁參與</span>
      </div>

      <div class="goal-block">
        <div class="goal-head">
          <span class="goal-label">
            {snapshot.goal.title ? `共同目標：${snapshot.goal.title}` : '共同目標'}
            {#if snapshot.goal.target > 0 && snapshot.goal.current >= snapshot.goal.target}
              <span class="correct-mark">已達成</span>
            {/if}
          </span>
          <span class="goal-value">{snapshot.goal.current} / {snapshot.goal.target}</span>
        </div>
        <div
          class="goal-track" role="progressbar" aria-label="共同目標進度"
          aria-valuemin="0" aria-valuemax={snapshot.goal.target} aria-valuenow={snapshot.goal.current}
        >
          <div class="goal-fill" style={`width: ${goalPercent}%`}></div>
        </div>
        {#if snapshot.goal.description}
          <p class="goal-hint">{snapshot.goal.description}</p>
        {:else}
          <p class="goal-hint">
            觀眾在互動頁點「為共同目標加分」按鈕推進進度，每次增加 1 至 5 分，達標後顯示完成。
          </p>
        {/if}
        <div class="goal-editor">
          <label class="field">
            <span class="field-label">目標名稱（選填）</span>
            <input
              class="text-input" type="text" maxlength="80" bind:value={goalTitle}
              placeholder="例如：今晚衝破 100 分" disabled={busy || !canOperate}
              oninput={() => { goalDirty = true }}
            />
          </label>
          <label class="field">
            <span class="field-label">如何參與（選填）</span>
            <input
              class="text-input" type="text" maxlength="240" bind:value={goalDescription}
              placeholder="例如：點互動頁的加分按鈕，每次 +1 到 +5 分" disabled={busy || !canOperate}
              oninput={() => { goalDirty = true }}
            />
          </label>
          <label class="field duration-field">
            <span class="field-label">目標數值</span>
            <input
              class="text-input" type="number" min="1" max="1000000" bind:value={goalTargetInput}
              disabled={busy || !canOperate} oninput={() => { goalDirty = true }}
            />
          </label>
          <button
            class="btn sm" type="button"
            disabled={busy || !canOperate}
            onclick={() => void onSaveGoal()}
          >
            儲存共同目標
          </button>
        </div>
      </div>

      <div class="leaderboard">
        <div class="leaderboard-head">
          <span class="goal-label">排行榜前 10 名</span>
          <span class="leaderboard-meta">{snapshot.leaderboard.length} 位上榜</span>
        </div>
        {#if snapshot.leaderboard.length === 0}
          <p class="empty-text">
            尚無分數。觀眾答對問答或預測後，分數會顯示在這裡。
          </p>
        {:else}
          <ol class="leaderboard-list">
            {#each snapshot.leaderboard as entry, index (entry.participantId)}
              <li>
                <span class="leaderboard-rank">{index + 1}</span>
                <span class="leaderboard-name">{entry.nickname || `觀眾 ${entry.participantId.slice(0, 6)}`}</span>
                <strong class="leaderboard-score">{entry.score}</strong>
              </li>
            {/each}
          </ol>
        {/if}
      </div>
    </section>
  </div>

  <section class="panel obs-panel" aria-labelledby="interaction-obs-heading">
    <div class="panel-head">
      <h2 id="interaction-obs-heading" class="panel-title">
        互動 OBS 圖層
      </h2>
      <span class="panel-hint">透明背景・獨立於螢光棒來源</span>
    </div>
    <div class="join-row">
      <code class="share-url">{OBS_URL}</code>
      <div class="share-actions">
        <button class="btn sm" type="button" onclick={() => void copy('obs', OBS_URL)}>
          {copied === 'obs' ? '已複製' : '複製網址'}
        </button>
      </div>
    </div>
    <p class="obs-hint">
      在 OBS 新增「瀏覽器」來源，寬度 1920、高度 1080，背景保持透明。此圖層只接收本機服務的互動狀態，隱藏票數與未揭曉答案不會出現。
      請勿把上方觀眾互動網址貼到 OBS；螢光棒與 QR 來源設定在「設定」頁的 OBS 設定區。
    </p>
  </section>
</div>

<style>
  .interaction-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding-block: 22px;
  }

  .interaction-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
  }

  .join-panel .panel-head,
  .obs-panel .panel-head {
    margin-bottom: 12px;
  }

  .join-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .join-row .share-url {
    flex: 1 1 320px;
    min-width: 0;
    white-space: nowrap;
  }

  .empty-text {
    color: var(--muted);
    font-size: var(--fs-sm);
    line-height: 1.65;
  }

  .bridge-hint {
    margin-top: 10px;
    color: var(--warn);
    font-size: var(--fs-xs);
  }

  /* Single-column task flow: entry -> activity -> goal/leaderboard.
     The former two-column rail squeezed the activity builder and
     gave vanity reaction counters half the window. */
  .interaction-main {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-width: 0;
  }

  .entry-layout {
    align-items: flex-start;
  }

  .entry-qr {
    width: 176px;
    height: 176px;
  }

  .entry-status {
    color: var(--text);
    font-size: var(--fs-base);
    font-weight: 700;
  }

  .entry-note {
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.6;
  }

  .entry-reactions {
    color: var(--muted);
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
  }

  /* Goal + leaderboard share one row on wide windows; the panel head
     spans both columns. */
  .goal-board-panel {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: var(--space-6);
    align-items: start;
  }

  .goal-board-head {
    grid-column: 1 / -1;
  }

  .goal-board-panel .goal-block {
    margin-top: 0;
  }

  .goal-board-panel .leaderboard {
    margin-top: 0;
    padding-top: 0;
    border-top: none;
  }

  @media (max-width: 900px) {
    .goal-board-panel {
      grid-template-columns: minmax(0, 1fr);
    }

    .goal-board-panel .leaderboard {
      margin-top: var(--space-5);
      padding-top: var(--space-4);
      border-top: 1px solid var(--line);
    }
  }

  .activity-summary {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 14px;
  }

  .activity-summary-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .activity-title {
    font-size: var(--fs-md);
    font-weight: 700;
    line-height: 1.4;
  }

  .activity-prompt {
    color: var(--text-soft);
    font-size: var(--fs-sm);
    line-height: 1.65;
  }

  .activity-meta-line {
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.6;
  }

  .countdown-line {
    color: var(--text-soft);
    font-size: var(--fs-sm);
    font-weight: 650;
  }

  .metric-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin: 4px 0 0;
  }

  .metric-grid > div {
    padding: 9px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .metric-grid dt {
    color: var(--muted);
    font-size: var(--fs-xs);
  }

  .metric-grid dd {
    margin: 2px 0 0;
    font-size: var(--fs-lg);
    font-weight: 700;
  }

  .edit-form,
  .create-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .create-form {
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--line);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .field.grow {
    flex: 1;
    min-width: 0;
  }

  .inline-field {
    flex: 1 1 180px;
  }

  .field-label {
    color: var(--text-soft);
    font-size: var(--fs-xs);
    font-weight: 650;
  }

  .text-input {
    width: 100%;
    height: 36px;
    padding: 0 11px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius);
    background: var(--input-bg);
    color: var(--text);
    font-size: var(--fs-base);
  }

  .text-input:disabled {
    background: var(--disabled-bg);
    color: var(--disabled-ink);
  }

  .text-area {
    height: auto;
    min-height: 64px;
    padding-block: 8px;
    resize: vertical;
  }

  .select-input {
    appearance: auto;
  }

  .form-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  /* Destructive lifecycle actions (end/discard) sit at the far end of
     the row, away from the primary advance action, to prevent
     mis-taps between 結束目前題目 and 開始/鎖定/揭曉. */
  .form-actions .btn.danger {
    margin-left: auto;
  }

  .form-actions.correction-ended {
    margin-top: 10px;
  }

  .form-hint {
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.6;
  }

  .ended-note {
    margin-top: 12px;
    padding: 9px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface-2);
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.6;
  }

  .goal-block {
    margin-top: 16px;
  }

  .goal-head,
  .leaderboard-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .goal-label {
    color: var(--text-soft);
    font-size: var(--fs-sm);
    font-weight: 650;
  }

  .goal-value {
    color: var(--accent-strong);
    font-family: "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
    font-size: var(--fs-sm);
    font-weight: 700;
  }

  .goal-track {
    height: 10px;
    margin-top: 8px;
    overflow: hidden;
    border-radius: var(--radius-pill);
    background: var(--surface-3);
  }

  .goal-fill {
    height: 100%;
    border-radius: inherit;
    background: linear-gradient(90deg, var(--accent), var(--accent-strong));
    transition: width 0.25s ease;
  }

  .goal-hint {
    margin-top: 6px;
    color: var(--muted);
    font-size: var(--fs-xs);
  }

  .leaderboard {
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid var(--line);
  }

  .leaderboard-meta {
    color: var(--muted);
    font-size: var(--fs-xs);
  }

  .leaderboard-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 8px;
    padding: 0;
    list-style: none;
  }

  .leaderboard-list li {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 9px;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: var(--fs-sm);
  }

  .leaderboard-rank {
    display: grid;
    flex: none;
    width: 20px;
    height: 20px;
    place-items: center;
    border-radius: 50%;
    background: var(--accent-soft);
    color: var(--accent-strong);
    font-size: 10.5px;
    font-weight: 700;
  }

  .leaderboard-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .leaderboard-score {
    font-weight: 700;
  }

  .obs-hint {
    margin-top: 9px;
    color: var(--muted);
    font-size: var(--fs-xs);
    line-height: 1.6;
  }

  .module-entry {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--line);
  }

  .builder-head {
    align-items: center;
  }

  .builder-title {
    font-size: var(--fs-base);
  }

  .module-tabs {
    display: flex;
    gap: 4px;
  }

  .module-tab {
    min-height: 32px;
    padding: 0 12px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-pill);
    background: var(--surface-2);
    color: var(--text-soft);
    font-size: var(--fs-sm);
    font-weight: 650;
    cursor: pointer;
  }

  .module-tab.active {
    border-color: var(--accent-strong);
    background: var(--accent-soft);
    color: var(--accent-strong);
  }

  .module-tab:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .question-box {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin: 0;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .question-box legend {
    padding: 0 4px;
    color: var(--text-soft);
    font-size: var(--fs-sm);
    font-weight: 700;
  }

  .question-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 10px;
  }

  .duration-field {
    flex: 0 1 190px;
  }

  .ghost-remove {
    flex: none;
  }

  .option-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .option-row .grow {
    flex: 1;
    min-width: 0;
  }

  .check-field {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text-soft);
    font-size: var(--fs-sm);
    line-height: 1.5;
  }

  .check-field.align-end {
    padding-bottom: 8px;
  }

  .inline-options {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    margin: 0;
    padding: 0;
    border: 0;
  }

  .inline-options legend {
    color: var(--text-soft);
    font-size: var(--fs-xs);
    font-weight: 650;
    margin-bottom: 4px;
  }

  .builder-error {
    color: var(--danger, #b42318);
    font-size: var(--fs-xs);
    font-weight: 650;
  }

  .result-bars {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: 14px;
  }

  .result-row {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: var(--fs-sm);
  }

  .result-label {
    flex: 0 0 120px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-soft);
  }

  .correct-mark {
    margin-inline-start: 6px;
    padding: 1px 6px;
    border-radius: var(--radius-pill);
    background: var(--accent-soft);
    color: var(--accent-strong);
    font-size: var(--fs-xs);
    font-weight: 700;
  }

  .result-track {
    flex: 1;
    height: 8px;
    overflow: hidden;
    border-radius: var(--radius-pill);
    background: var(--surface-3);
  }

  .result-fill {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 0.25s ease;
  }

  .result-count {
    flex: none;
    min-width: 28px;
    text-align: end;
  }

  .history-block {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 12px;
  }

  .moderation-block {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 14px;
    padding-top: 12px;
    border-top: 1px solid var(--line);
  }

  .moderation-group-label {
    margin-top: 6px;
  }

  .moderation-scroll {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 320px;
    overflow-y: auto;
    padding-inline-end: 2px;
  }

  .moderation-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .moderation-text {
    font-size: var(--fs-sm);
    font-weight: 650;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }

  .mod-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .word-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .word-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding: 2px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-pill);
    background: var(--surface-2);
    font-size: var(--fs-sm);
  }

  .mono-id {
    color: var(--muted);
    font-family: "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
  }

  .queue-block {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: 14px;
    padding: 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .queue-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 4px 0;
    padding: 0;
    list-style: none;
  }

  .queue-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .queue-index {
    display: grid;
    flex: none;
    width: 22px;
    height: 22px;
    place-items: center;
    border-radius: 50%;
    background: var(--surface);
    color: var(--muted);
    font-size: 11px;
    font-weight: 700;
  }

  .queue-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow-wrap: anywhere;
    font-size: var(--fs-sm);
    font-weight: 650;
  }

  .goal-editor {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--line);
  }

  @media (max-width: 560px) {
    .metric-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
