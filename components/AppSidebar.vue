<script setup lang="ts">
import { useAppBridge } from '~/plugins/appBridge'

const { version, state } = useAppBridge()

const navItems = [
  { to: '/settings', label: '連線設定', icon: 'link' },
  { to: '/obs', label: 'OBS 設定', icon: 'monitor' },
  { to: '/preferences', label: '介面偏好', icon: 'palette' },
  { to: '/data', label: '資料管理', icon: 'database' },
  { to: '/about', label: '關於', icon: 'info' },
] as const

const serviceRunning = computed(() => state.value.service.status === 'running')
const serviceLabel = computed(() => {
  if (state.value.service.status === 'starting') {
    return '服務啟動中'
  }
  if (state.value.service.status === 'stopping') {
    return '服務停止中'
  }
  return serviceRunning.value ? '服務運行中' : '服務未啟動'
})
const deviceLabel = computed(() => `${state.value.deviceCount} 位觀眾在線`)
</script>

<template>
  <aside class="sidebar">
    <nav class="sidebar-nav" aria-label="主要導覽">
      <p class="nav-heading">
        設定
      </p>
      <NuxtLink
        v-for="item in navItems"
        :key="item.to"
        :to="item.to"
        class="nav-item"
        active-class="active"
      >
        <svg v-if="item.icon === 'link'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M10 13.6a4.2 4.2 0 0 0 6 0l2.4-2.4a4.2 4.2 0 0 0-6-6l-1.3 1.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          <path d="M14 10.4a4.2 4.2 0 0 0-6 0l-2.4 2.4a4.2 4.2 0 0 0 6 6l1.3-1.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
        <svg v-else-if="item.icon === 'monitor'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="4.5" width="17" height="11.5" rx="1.6" stroke="currentColor" stroke-width="1.7" />
          <path d="M9 20h6M12 16v4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
        </svg>
        <svg v-else-if="item.icon === 'palette'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.3 0 2-.8 2-1.8 0-.6-.3-1-.6-1.4-.3-.4-.6-.8-.6-1.3 0-1 .8-1.7 1.9-1.7h1.5a4.3 4.3 0 0 0 4.3-4.3c0-3.6-3.7-6.5-8.5-6.5Z" stroke="currentColor" stroke-width="1.6" />
          <circle cx="8" cy="9" r="1.1" fill="currentColor" />
          <circle cx="12" cy="7" r="1.1" fill="currentColor" />
          <circle cx="16" cy="9" r="1.1" fill="currentColor" />
        </svg>
        <svg v-else-if="item.icon === 'database'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <ellipse cx="12" cy="6" rx="7.5" ry="3" stroke="currentColor" stroke-width="1.7" />
          <path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6" stroke="currentColor" stroke-width="1.7" />
        </svg>
        <svg v-else viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.7" />
          <path d="M12 10.6v6M12 7.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        </svg>
        <span>{{ item.label }}</span>
      </NuxtLink>
    </nav>

    <div class="sidebar-footer">
      <div class="live-note">
        <span class="live-dot" :data-online="serviceRunning" />
        <span>{{ serviceLabel }}</span>
      </div>
      <p class="device-note">
        {{ deviceLabel }}
      </p>
      <p v-if="version" class="version">
        v{{ version.app }}
      </p>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  display: flex;
  flex: none;
  width: var(--sidebar-width);
  flex-direction: column;
  justify-content: space-between;
  padding: 16px 12px;
  border-right: 1px solid var(--line);
  background: var(--sidebar);
}

.sidebar-nav {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.nav-heading {
  padding: 0 11px 8px;
  color: var(--muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.09em;
  text-transform: uppercase;
}

.nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 11px;
  border-radius: 9px;
  color: var(--muted);
  font-size: 13.5px;
  font-weight: 650;
  text-decoration: none;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.nav-item:hover {
  background: var(--surface-2);
  color: var(--text);
  text-decoration: none;
}

.nav-item.active {
  background: var(--accent-soft);
  color: var(--accent);
}

.nav-item svg {
  width: 18px;
  height: 18px;
  flex: none;
}

.sidebar-footer {
  padding: 12px 11px 4px;
  border-top: 1px solid var(--line);
}

.device-note {
  margin-top: 4px;
  color: var(--muted);
  font-size: 11.5px;
}

.version {
  margin-top: 6px;
  color: var(--muted);
  font-size: 11px;
  opacity: 0.8;
}

@media (max-width: 980px) {
  .sidebar {
    width: 64px;
    padding-inline: 9px;
  }

  .nav-heading,
  .nav-item span,
  .sidebar-footer {
    display: none;
  }

  .nav-item {
    justify-content: center;
    padding: 0;
  }
}
</style>
