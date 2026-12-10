<script setup lang="ts">
</script>

<template>
  <div class="page">
    <header class="page-head">
      <div>
        <p class="eyebrow">
          OBS 設定
        </p>
        <h1 class="page-title">
          把互動畫面加進直播
        </h1>
        <p class="page-subtitle">
          Fan-Interactify 會透過本機網址提供透明的互動畫面，讓 OBS 直接擷取螢光棒動畫。
        </p>
      </div>
    </header>

    <div class="grid grid-2">
      <ObsGuide />

      <div class="stack">
        <section class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">
                建議設定
              </h2>
            </div>
          </div>
          <div class="meta-list">
            <div class="meta-row">
              <span>解析度</span>
              <strong>1920 × 1080</strong>
            </div>
            <div class="meta-row">
              <span>背景</span>
              <strong>透明</strong>
            </div>
            <div class="meta-row">
              <span>顯示內容</span>
              <strong>觀眾螢光棒動畫</strong>
            </div>
            <div class="meta-row">
              <span>QR Code</span>
              <strong>左上角，可裁切</strong>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">
                小提示
              </h2>
            </div>
          </div>
          <ul class="bullet-list">
            <li>OBS 瀏覽器來源請保持「關閉來源時關閉」的預設行為。</li>
            <li>此網址只在本機使用，不需要公開到網際網路。</li>
            <li>如果畫面沒有更新，先在連線設定確認服務是否仍在運行。</li>
          </ul>
        </section>
      </div>
    </div>
  </div>
</template>
