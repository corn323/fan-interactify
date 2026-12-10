<script setup lang="ts">
withDefaults(defineProps<{
  tone?: 'neutral' | 'ok' | 'warn' | 'danger' | 'busy'
  label: string
}>(), {
  tone: 'neutral',
})
</script>

<template>
  <span class="status-pill" :data-tone="tone">
    <span class="status-dot" />
    <span>{{ label }}</span>
  </span>
</template>
