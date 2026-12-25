<script lang="ts">
  import { store } from '../lib/store.svelte'
  import StatusPill from '../components/StatusPill.svelte'

  interface Props {
    navigate: (route: 'home' | 'settings' | 'waving-items' | 'interaction') => void
  }
  let { navigate }: Props = $props()

  const OBS_URL = 'http://localhost:3001/interactivePage/'
  const REACTIONS = [
    { key: 'heart', label: '愛心' },
    { key: 'clap', label: '拍手' },
    { key: 'fire', label: '火焰' },
    { key: 'laugh', label: '笑聲' },
  ] as const

  const snapshot = $derived(store.interaction)
  const activity = $derived(snapshot.primaryActivity)
  const joinUrl = $derived(store.interactionJoinUrl)
  const canOperate = $derived(store.serviceRunning && store.bridgeReady)

  let title = $state('直播互動測試活動')
  let prompt = $state('')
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

  const statusLabel = $derived(
    (() => {
      switch (activity?.status) {
        case 'draft': return '草稿'
        case 'open': return '進行中'
        case 'ended': return '已結束'
        default: return '尚未建立'
      }
    })(),
  )

  const statusTone = $derived(
    activity?.status === 'open' ? 'ok' as const : activity ? 'neutral' as const : 'neutral' as const,
  )

  const goalPercent = $derived(
    (() => {
      if (snapshot.goal.target <= 0) {
        return 0
      }
      return Math.min(100, Math.round((snapshot.goal.current / snapshot.goal.target) * 100))
    })(),
  )

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : '這一階段只提供連線測試活動。'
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

  async function onCreate(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    const trimmedTitle = title.trim()
    if (!trimmedTitle) {
      return
    }
    const ok = await store.createInteractionActivity({
      kind: 'test',
      title: trimmedTitle,
      prompt: prompt.trim() ? prompt.trim() : null,
      options: [],
      allowChange: false,
      correctOptionId: null,
    })
    if (ok) {
      prompt = ''
    }
  }

  async function onSave(): Promise<void> {
    if (!editTitle.trim()) {
      return
    }
    await store.updateInteractionActivity(editTitle.trim(), editPrompt.trim())
  }

  async function startActivity(id: string): Promise<void> {
    await store.startInteractionActivity(id)
  }

  async function endActivity(): Promise<void> {
    await store.endInteractionActivity()
  }

  async function openJoin(): Promise<void> {
    if (!joinUrl) {
      return
    }
    try {
      await store.openExternal(joinUrl)
    }
    catch (error) {
      store.interactionError = errorText(error)
    }
  }
</script>

<div class="page interaction-page">
  <header class="interaction-head">
    <div>
      <p class="eyebrow">
        第一階段・連線測試
      </p>
      <h1 class="page-title">
        直播互動
      </h1>
      <p class="page-subtitle">
        管理獨立於螢光棒的互動狀態，先以測試活動驗證觀眾連線、即時反應與共同目標。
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

  <section class="panel join-panel" aria-labelledby="interaction-join-heading">
    <div class="panel-head">
      <h2 id="interaction-join-heading" class="panel-title">
        觀眾互動連結
      </h2>
      <span class="panel-hint">與螢光棒分開的加入頁</span>
    </div>

    {#if joinUrl}
      <div class="join-row">
        <code class="share-url">{joinUrl}</code>
        <div class="share-actions">
          <button class="btn sm" type="button" onclick={() => void copy('join', joinUrl)}>
            {copied === 'join' ? '已複製' : '複製連結'}
          </button>
          <button class="btn sm" type="button" onclick={() => void openJoin()}>
            在瀏覽器開啟
          </button>
        </div>
      </div>
    {:else if !store.serviceRunning}
      <div class="empty-row">
        <p class="empty-text">
          互動頁會跟著直播服務的公開連線提供。請先啟動服務並建立公開連線。
        </p>
        <button class="btn primary sm" type="button" onclick={() => navigate('settings')}>
          前往設定
        </button>
      </div>
    {:else}
      <div class="empty-row">
        <p class="empty-text">
          正在等待公開連線就緒；建立完成後，互動連結會自動出現在這裡。
        </p>
        <button class="btn sm" type="button" onclick={() => navigate('settings')}>
          查看連線狀態
        </button>
      </div>
    {/if}

    {#if !store.bridgeReady && store.initialized}
      <p class="bridge-hint">
        桌上型應用程式功能尚未連線；以上操作需要在桌面程式中使用。
      </p>
    {/if}
  </section>

  <div class="grid interaction-grid">
    <section class="panel" aria-labelledby="test-activity-heading">
      <div class="panel-head">
        <h2 id="test-activity-heading" class="panel-title">
          測試活動
        </h2>
        <span class="panel-hint">目前只開放 Test 類型</span>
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
          <dl class="metric-grid">
            <div>
              <dt>參與人數</dt>
              <dd>{snapshot.participantCount}</dd>
            </div>
            <div>
              <dt>測試點擊數</dt>
              <dd>{activity.testCount}</dd>
            </div>
            <div>
              <dt>狀態版本</dt>
              <dd>#{snapshot.revision}</dd>
            </div>
          </dl>
        </div>

        {#if activity.status !== 'ended'}
          <div class="edit-form">
            <label class="field">
              <span class="field-label">標題</span>
              <input
                class="text-input" type="text" maxlength="80" bind:value={editTitle}
                disabled={store.interactionBusy}
              />
            </label>
            <label class="field">
              <span class="field-label">說明文字</span>
              <input
                class="text-input" type="text" maxlength="240" bind:value={editPrompt}
                placeholder="選填，最多 240 字" disabled={store.interactionBusy}
              />
            </label>
            <div class="form-actions">
              <button
                class="btn sm" type="button"
                disabled={store.interactionBusy || !canOperate || !editTitle.trim()}
                onclick={() => void onSave()}
              >
                儲存變更
              </button>
              {#if activity.status === 'draft'}
                <button
                  class="btn primary sm" type="button"
                  disabled={store.interactionBusy || !canOperate}
                  onclick={() => activity && void startActivity(activity.id)}
                >
                  開始活動
                </button>
              {:else}
                <button
                  class="btn danger sm" type="button"
                  disabled={store.interactionBusy || !canOperate}
                  onclick={() => void endActivity()}
                >
                  結束活動
                </button>
              {/if}
            </div>
          </div>
        {:else}
          <p class="ended-note">
            此活動已結束且無法重新開始或更新；建立新的測試活動即可重新開始。
          </p>
        {/if}
      {:else}
        <p class="empty-text">
          還沒有測試活動。建立後即可在觀眾頁測試連線與即時狀態同步。
        </p>
      {/if}

      {#if !activity || activity.status === 'ended'}
        <form class="create-form" onsubmit={onCreate}>
          <label class="field">
            <span class="field-label">新活動標題</span>
            <input
              class="text-input" type="text" maxlength="80" bind:value={title}
              placeholder="例如：直播互動連線測試" disabled={store.interactionBusy}
            />
          </label>
          <label class="field">
            <span class="field-label">說明文字</span>
            <input
              class="text-input" type="text" maxlength="240" bind:value={prompt}
              placeholder="選填，最多 240 字" disabled={store.interactionBusy}
            />
          </label>
          <div class="form-actions">
            <button
              class="btn primary sm" type="submit"
              disabled={store.interactionBusy || !canOperate || !title.trim()}
            >
              建立測試活動
            </button>
            {#if !store.serviceRunning}
              <span class="form-hint">需先啟動直播服務</span>
            {/if}
          </div>
        </form>
      {/if}
    </section>

    <section class="panel" aria-labelledby="live-state-heading">
      <div class="panel-head">
        <h2 id="live-state-heading" class="panel-title">
          即時互動狀態
        </h2>
        <span class="panel-hint">同步自觀眾頁</span>
      </div>

      <div class="reaction-grid" aria-label="即時反應">
        {#each REACTIONS as reaction (reaction.key)}
          <div class="reaction-card">
            <span class="reaction-label">{reaction.label}</span>
            <strong class="reaction-count">{snapshot.reactions[reaction.key]}</strong>
          </div>
        {/each}
      </div>

      <div class="goal-block">
        <div class="goal-head">
          <span class="goal-label">共同目標</span>
          <span class="goal-value">{snapshot.goal.current} / {snapshot.goal.target}</span>
        </div>
        <div
          class="goal-track" role="progressbar" aria-label="共同目標進度"
          aria-valuemin="0" aria-valuemax={snapshot.goal.target} aria-valuenow={snapshot.goal.current}
        >
          <div class="goal-fill" style={`width: ${goalPercent}%`}></div>
        </div>
        <p class="goal-hint">
          觀眾頁的「加一分」會推進共同目標，每次增加 1 至 5 分。
        </p>
      </div>

      <div class="leaderboard">
        <div class="leaderboard-head">
          <span class="goal-label">排行榜前 10 名</span>
          <span class="leaderboard-meta">{snapshot.leaderboard.length} 位上榜</span>
        </div>
        {#if snapshot.leaderboard.length === 0}
          <p class="empty-text">
            尚無分數。觀眾加入並參與後，分數會顯示在這裡。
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
      在 OBS 新增「瀏覽器」來源並貼上網址，背景保持透明；此圖層只接收本機服務的互動狀態。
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

  .empty-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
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

  .interaction-grid {
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
    align-items: start;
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

  .metric-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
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

  .form-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .form-hint {
    color: var(--muted);
    font-size: var(--fs-xs);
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

  .reaction-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
  }

  .reaction-card {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .reaction-label {
    color: var(--muted);
    font-size: var(--fs-xs);
  }

  .reaction-count {
    font-size: var(--fs-lg);
    font-weight: 700;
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

  @media (max-width: 900px) {
    .interaction-grid {
      grid-template-columns: 1fr;
    }
  }

  @media (max-width: 560px) {
    .reaction-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .metric-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
