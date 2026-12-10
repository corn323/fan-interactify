<script setup lang="ts">
import { useAppBridge } from '~/plugins/appBridge'

const { version, state } = useAppBridge()

const navItems = [
  {
    to: '/',
    label: '互動主頁',
    icon: 'home',
  },
  {
    to: '/settings',
    label: '設定',
    icon: 'settings',
  },
] as const

const deviceLabel = computed(() => `${state.value.deviceCount} 位觀眾在線`)
</script>

<template>
  <aside class="sidebar">
    <nav class="sidebar-nav" aria-label="主要導覽">
      <NuxtLink
        v-for="item in navItems"
        :key="item.to"
        :to="item.to"
        class="nav-item"
        active-class="active"
      >
        <svg v-if="item.icon === 'home'" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4 10.4 12 4l8 6.4V19a1 1 0 0 1-1 1h-4.4v-5.2H9.4V20H5a1 1 0 0 1-1-1v-8.6Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
        </svg>
        <svg v-else viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.7" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9a1.7 1.7 0 0 0 1.56 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
        </svg>
        <span>{{ item.label }}</span>
      </NuxtLink>
    </nav>

    <div class="sidebar-footer">
      <div class="live-note">
        <span class="live-dot" :data-online="state.service.status === 'running'" />
        <span>{{ deviceLabel }}</span>
      </div>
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
  background: var(--surface);
}

.sidebar-nav {
  display: flex;
  flex-direction: column;
  gap: 3px;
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
  padding: 10px 10px 4px;
}

.live-note {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 600;
}

.live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--line-strong);
}

.live-dot[data-online="true"] {
  background: var(--ok);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok) 18%, transparent);
}

.version {
  margin-top: 6px;
  color: var(--muted);
  font-size: 11px;
  opacity: 0.75;
}

@media (max-width: 980px) {
  .sidebar {
    width: 64px;
    padding-inline: 9px;
  }

  .nav-item {
    justify-content: center;
    padding: 0;
  }

  .nav-item span,
  .sidebar-footer {
    display: none;
  }
}
</style>
