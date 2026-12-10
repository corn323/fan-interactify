<script setup lang="ts">
definePageMeta({
  middleware: [
    () => navigateTo('/settings', { replace: true }),
  ],
})
</script>

<template>
  <div class="page">
    <p class="page-subtitle">
      正在開啟連線設定…
    </p>
  </div>
</template>
