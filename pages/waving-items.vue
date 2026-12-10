<script setup lang="ts">
useHead({ title: 'Fan-Interactify・螢光棒自訂' })
</script>

<template>
  <div class="page workspace waving-page">
    <div class="waving-group">
      <header class="workspace-head">
        <div>
          <p class="eyebrow">
            Fan-Interactify
          </p>
          <h1 class="page-title">
            螢光棒自訂
          </h1>
          <p class="page-subtitle">
            選擇經典螢光棒或匯入自己的圖片，調整顏色、大小與揮舞幅度。觀眾手機與 OBS 會同步顯示。
          </p>
        </div>
      </header>

      <WavingItemPanel />
    </div>
  </div>
</template>

<style scoped>
.waving-page {
  justify-content: center;
  min-height: 100%;
  padding-block: 24px;
}

.waving-group {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
</style>
