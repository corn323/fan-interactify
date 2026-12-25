<script lang="ts">
  import { onMount } from 'svelte'
  import { store } from './lib/store.svelte'
  import TitleBar from './components/TitleBar.svelte'
  import Home from './pages/Home.svelte'
  import Settings from './pages/Settings.svelte'
  import WavingItems from './pages/WavingItems.svelte'
  import Interaction from './pages/Interaction.svelte'

  type Route = 'home' | 'settings' | 'waving-items' | 'interaction'

  function routeFromHash(hash: string): Route {
    const h = hash.replace(/^#\/?/, '').split(/[?#]/)[0] ?? ''
    if (h === 'settings' || h === 'obs' || h === 'data') {
      return 'settings'
    }
    if (h === 'waving-items' || h === 'preferences') {
      return 'waving-items'
    }
    if (h === 'interaction' || h === 'live-interaction') {
      return 'interaction'
    }
    return 'home'
  }

  function scrollTargetFromHash(hash: string): string | null {
    if (hash.includes('#/obs') || hash.endsWith('#obs') || hash.includes('settings#obs')) {
      return '#obs'
    }
    if (hash.includes('#/about') || hash.endsWith('#developer')) {
      return '#developer'
    }
    const m = hash.match(/#([a-zA-Z][\w-]*)$/)
    return m ? `#${m[1]}` : null
  }

  let route = $state<Route>(routeFromHash(window.location.hash))

  function navigate(next: Route): void {
    route = next
    const path = next === 'home' ? '#/' : `#/${next}`
    if (window.location.hash !== path) {
      history.replaceState(null, '', path)
    }
  }

  function applyHash(): void {
    route = routeFromHash(window.location.hash)
    const target = scrollTargetFromHash(window.location.hash)
    if (target) {
      requestAnimationFrame(() => {
        try {
          document.querySelector(target)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
        }
        catch {
          // Ignore malformed hashes from old links.
        }
      })
    }
  }

  onMount(() => {
    void store.init()
    applyHash()
    const onHash = () => applyHash()
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  })
</script>

<div class="app-shell">
  <TitleBar {route} {navigate} />
  {#if store.initialized && !store.bridgeReady}
    <div class="browser-banner" role="status">
      目前是瀏覽器開發預覽，桌面功能尚未連線。請在 <code>desktop/</code> 執行 <code>npm run tauri dev</code> 開啟桌面程式。
    </div>
  {/if}
  <main class="app-content">
    {#if route === 'home'}
      <Home {navigate} />
    {:else if route === 'settings'}
      <Settings />
    {:else if route === 'interaction'}
      <Interaction {navigate} />
    {:else}
      <WavingItems />
    {/if}
  </main>
</div>

<style>
  .browser-banner {
    padding: 8px 16px;
    border-bottom: 1px solid var(--line);
    background: color-mix(in srgb, var(--warn) 14%, var(--surface));
    color: var(--text);
    font-size: 12px;
    text-align: center;
  }

  .browser-banner code {
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--surface-2);
    font-size: 11.5px;
  }
</style>
