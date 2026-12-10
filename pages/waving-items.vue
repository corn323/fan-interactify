<script setup lang="ts">
useHead({ title: 'Fan-Interactify・螢光棒自訂' })
</script>

<template>
  <div class="page waving-page">
    <div class="waving-group">
      <header class="waving-head">
        <p class="eyebrow">
          Fan-Interactify
        </p>
        <h1 class="page-title">
          螢光棒自訂
        </h1>
        <p class="page-subtitle">
          選擇經典螢光棒或匯入自己的圖片，調整顏色、大小與揮舞幅度。觀眾手機與 OBS 會同步顯示。
        </p>
      </header>

      <WavingItemPanel />
    </div>
  </div>
</template>

<style scoped>
.waving-page {
  display: flex;
  flex-direction: column;
  padding-block: 22px;
}

@supports (justify-content: safe center) {
  .waving-page {
    justify-content: safe center;
  }
}

.waving-group {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.waving-head {
  padding: 0 2px;
}
</style>
