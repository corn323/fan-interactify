# OBS 畫面

`interactionPage` 是給 OBS「瀏覽器」來源使用的靜態頁面原始碼（唯一來源）。

- `index.html`：透明背景舞台與 QR Code 容器。
- `obs.css`：螢光棒排列、進出場動畫與 QR Code 樣式。
- `obs.js`：連線到 `ws://127.0.0.1:3002/live`，即時繪製觀眾螢光棒。

修改後執行：

```bash
node desktop/scripts/build-interaction-page.mjs
```

輸出會複製到 `liveStickInteractionPage`，供開發與打包使用。OBS 網址維持為：

```text
http://localhost:3001/interactionPage
```
