<script lang="ts">
  import { store } from '../lib/store.svelte'
  import * as bridge from '../lib/bridge'

  interface Props {
    route: 'home' | 'settings' | 'waving-items' | 'interaction'
    navigate: (route: 'home' | 'settings' | 'waving-items' | 'interaction') => void
  }
  let { route, navigate }: Props = $props()

  const tabs = [
    { path: 'home' as const, label: '首頁' },
    { path: 'settings' as const, label: '設定' },
    { path: 'waving-items' as const, label: '螢光棒自訂' },
    { path: 'interaction' as const, label: '直播互動' },
  ] as const

  function minimize(): void {
    bridge.windowMinimize()
  }

  async function toggleMaximize(): Promise<void> {
    store.maximized = await bridge.windowToggleMaximize()
  }

  function close(): void {
    bridge.windowClose()
  }
</script>

<header class="titlebar">
  <div class="titlebar-brand">
    <svg class="brand-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M11 21h2M12 17v4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
      <path d="M12 3v11" stroke="currentColor" stroke-width="4.6" stroke-linecap="round" opacity=".28" />
      <path d="M12 3v11" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
      <circle cx="17.4" cy="5.4" r="1.15" fill="currentColor" />
      <circle cx="20" cy="8.4" r=".8" fill="currentColor" opacity=".65" />
      <circle cx="6.2" cy="4.6" r=".85" fill="currentColor" opacity=".65" />
    </svg>
    <span class="brand-name">Fan-Interactify</span>
  </div>

  <nav class="titlebar-nav" aria-label="主要頁面">
    {#each tabs as tab (tab.path)}
      <button
        type="button"
        class="nav-tab"
        class:active={route === tab.path}
        aria-current={route === tab.path ? 'page' : undefined}
        onclick={() => navigate(tab.path)}
      >
        {tab.label}
      </button>
    {/each}
  </nav>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="titlebar-drag" data-tauri-drag-region ondblclick={toggleMaximize}></div>

  <div class="titlebar-actions">
    <button
      class="titlebar-button"
      type="button"
      title={store.themeIsDark ? '切換為淺色主題' : '切換為深色主題'}
      aria-label={store.themeIsDark ? '切換為淺色主題' : '切換為深色主題'}
      disabled={store.busy}
      onclick={() => void store.toggleTheme()}
    >
      {#if store.themeIsDark}
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="4.2" stroke="currentColor" stroke-width="1.7" />
          <path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
      {:else}
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M20 14.2A8.2 8.2 0 0 1 9.8 4a8.2 8.2 0 1 0 10.2 10.2Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
        </svg>
      {/if}
    </button>

    <div class="window-controls">
      <button class="window-button" type="button" title="隱藏至系統匣" aria-label="隱藏至系統匣" onclick={minimize}>
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" /></svg>
      </button>
      <button
        class="window-button"
        type="button"
        title={store.maximized ? '還原視窗' : '最大化'}
        aria-label={store.maximized ? '還原視窗' : '最大化'}
        onclick={() => void toggleMaximize()}
      >
        {#if store.maximized}
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <rect x="2.4" y="3.6" width="5.4" height="5.4" rx=".6" stroke="currentColor" stroke-width="1.1" />
            <path d="M4.2 3.4V2.6c0-.4.3-.7.7-.7h4.5c.4 0 .7.3-.7.7v4.5c0 .4-.3.7-.7.7h-.8" stroke="currentColor" stroke-width="1.1" />
          </svg>
        {:else}
          <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2.6" y="2.6" width="6.8" height="6.8" rx=".7" stroke="currentColor" stroke-width="1.2" /></svg>
        {/if}
      </button>
      <button class="window-button close" type="button" title="關閉視窗（背景執行）" aria-label="關閉視窗（背景執行）" onclick={close}>
        <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" /></svg>
      </button>
    </div>
  </div>
</header>

<style>
  .titlebar {
    position: relative;
    z-index: 50;
    display: flex;
    flex: none;
    align-items: center;
    height: var(--titlebar-height);
    border-bottom: 1px solid var(--line);
    background: var(--titlebar);
    user-select: none;
  }

  .titlebar-brand {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    padding-left: 16px;
    color: var(--accent-strong);
  }

  .brand-mark {
    width: 20px;
    height: 20px;
  }

  .brand-name {
    color: var(--text);
    font-size: 13px;
    font-weight: 700;
    letter-spacing: -0.005em;
    white-space: nowrap;
  }

  .titlebar-nav {
    display: flex;
    flex: none;
    align-items: center;
    gap: 2px;
    height: 100%;
    padding-left: 16px;
  }

  .nav-tab {
    display: inline-flex;
    align-items: center;
    height: 30px;
    padding: 0 12px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--muted);
    font-size: 12.5px;
    font-weight: 650;
    text-decoration: none;
    white-space: nowrap;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  .nav-tab:hover {
    background: var(--surface-2);
    color: var(--text);
  }

  .nav-tab.active {
    background: var(--accent-soft);
    color: var(--accent-strong);
  }

  .titlebar-drag {
    flex: 1;
    height: 100%;
  }

  .titlebar-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    padding-right: 4px;
  }

  .titlebar-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 38px;
    height: 34px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--muted);
  }

  .titlebar-button:hover:not(:disabled) {
    background: var(--surface-2);
    color: var(--text);
  }

  .titlebar-button svg {
    width: 17px;
    height: 17px;
  }

  .window-controls {
    display: flex;
    margin-left: 4px;
  }

  .window-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: var(--titlebar-height);
    border: none;
    background: transparent;
    color: var(--muted);
  }

  .window-button:hover {
    background: var(--surface-2);
    color: var(--text);
  }

  .window-button.close:hover {
    background: var(--danger);
    color: var(--accent-ink);
  }

  .window-button svg {
    width: 12px;
    height: 12px;
  }

  @media (max-width: 820px) {
    .brand-name {
      display: none;
    }

    .titlebar-nav {
      padding-left: 8px;
    }

    .nav-tab {
      padding: 0 8px;
      font-size: 12px;
    }
  }
</style>
