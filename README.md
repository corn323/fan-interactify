# Fan-Interactify

Fan-Interactify 是一款給實況主使用的免費直播觀眾互動應援工具。觀眾掃描 QR Code 後，可以用手機方向感測器揮舞螢光棒，動作會即時同步到 OBS 直播畫面。

## 三個分頁

桌面介面固定只有三個分頁，位於上方標題列：

| 分頁 | 路由 | 內容 |
|---|---|---|
| 首頁 | `/` | 產品介紹、版本資訊、免費使用與作者（玉米／corn323）、個人網站與 GitHub 網址 |
| 設定 | `/settings` | 直播服務啟動／停止、Cloudflare Quick Tunnel 或 VPS 中繼（P2P／Relay）、QR Code、原網址與短網址、觀眾人數、OBS 設定 |
| 螢光棒自訂 | `/waving-items` | 經典螢光棒或自訂圖片、顏色、大小、揮舞幅度、即時預覽 |

**Electron 啟動後會先進入首頁 `/`**，不論是 `npm run dev` 或正式打包版本。需要啟動直播服務時，再從標題列切換到「設定」。

桌面視窗預設大小為 1120 × 720，最小尺寸為 1120 × 650；視窗較小時頁面可以正常捲動。

舊網址仍可使用：`/obs` 導向 `/settings#obs`、`/preferences` 導向 `/waving-items`、`/data` 導向 `/settings`、`/about` 導向 `/#developer`。

## 系統需求

- Windows 10 以上（主要支援平台）
- macOS 可建立安裝檔，但尚未在實機完整測試
- OBS Studio（使用瀏覽器來源）
- 觀眾需使用支援方向感測器的行動裝置

## 使用流程

1. 開啟 Fan-Interactify；程式會先顯示首頁，切換到「設定」開始。
2. 服務預設為停止；按下「啟動服務」。
3. 等待公開連線建立，取得 QR Code 與公開網址。預設使用 Cloudflare Quick Tunnel；觀眾人數較多時，可在設定切換為 VPS 中繼模式（`vps-p2p` 優先直接連線，`vps-relay` 全部經中繼）。公開的 VPS 服務不需要額外設定；只有私有／自架的 Relay 才需要 `FAN_INTERACTIFY_RELAY_HOST_KEY`。
4. 需要短網址時，按下「產生短網址」；失敗時仍可分享原網址。
5. 觀眾掃描 QR Code，並允許瀏覽器的動作與方向權限。
6. 到「螢光棒自訂」選擇經典螢光棒或匯入自己的 PNG / WebP，調整顏色、大小與揮舞幅度。
7. 在 OBS 加入瀏覽器來源，顯示透明的互動畫面。
8. 結束互動後回到「設定」按下「停止服務」。

公開網址是臨時的，重新建立連線後 QR Code 與短網址都會改變，需要重新分享。

## OBS 設定

在 OBS 新增兩個「瀏覽器」來源，背景都保持透明：

| 來源 | 網址 | 建議尺寸 |
|---|---|---|
| 螢光棒 | `http://localhost:3001/interactionPage/?layer=sticks` | 1920 × 1080 |
| QR Code | `http://localhost:3001/interactionPage/?layer=qr` | 360 × 360 |

兩個來源可以各自移動、縮放、顯示或隱藏。QR Code 請避免縮得太小，以維持可掃描性。

舊的合併網址 `http://localhost:3001/interactionPage` 仍可使用，會在同一個來源同時顯示 QR Code 與螢光棒（QR Code 位於左上角，不需要時可裁切）。

## 開發

安裝依賴：

```bash
npm ci
```

啟動開發環境：

```bash
npm run dev
```

這個指令會依序建置 OBS 互動頁面、Electron 主程式與 preload，確認 cloudflared（缺少時只是無法建立公開連線），啟動 `127.0.0.1:3000` 的 Nuxt Renderer，等伺服器就緒後直接開啟 Electron，並載入首頁 `http://127.0.0.1:3000/`。若 3000 連接埠已被占用，指令會顯示錯誤並結束。

若要使用 VPS 模式，開發時可設定 `FAN_INTERACTIFY_RELAY_URL`（單一節點覆寫）或 `FAN_INTERACTIFY_RELAY_URLS`（以逗號分隔的節點清單）；未設定時使用內建的雙節點清單。只有私有／自架的 Relay 才需要 `FAN_INTERACTIFY_RELAY_HOST_KEY`；公開發行的版本不包含任何共用 Host Key。

開發時的三個網址用途不同，不能互相替代：

| 網址 | 用途 |
|---|---|
| `http://127.0.0.1:3000` | Nuxt Renderer 開發伺服器，只負責桌面介面 |
| `http://127.0.0.1:3001` | 觀眾服務（公開頁面與 WebSocket），需在應用程式中啟動服務 |
| `http://127.0.0.1:3002` | 本機控制服務、模擬器與 OBS 資料來源 |
| `http://localhost:3001/interactionPage` | OBS 透明互動畫面 |

觀眾頁面放在專案根目錄的 `audience/`，由觀眾服務直接提供；它不在 Nuxt 的 `server/public` 裡，因此 `http://127.0.0.1:3000/` 永遠是桌面 App 的首頁，不會變成觀眾的螢光棒頁面。

`npm run dev` 開啟的是 Electron；單獨用瀏覽器開啟 `localhost:3000` 只會看到沒有桌面功能的預覽。

開發模式另有方向感測器模擬器：

```text
http://127.0.0.1:3002/simulator
```

## 品質檢查

```bash
npm run lint
npm run typecheck
npx tsc -p tsconfig.electron.json
npm test
npm run test:e2e
```

E2E 測試會啟動真正的 Electron，並使用模擬 Tunnel，不需要網路或真實的 Cloudflare 連線。執行前請先完成：

```bash
npm run build:interaction
npm run build:renderer
npm run build:electron
```

Packaged Electron smoke test 需先執行 `npm run pack`，並設定 `FAN_INTERACTIFY_PACKAGED_EXE` 指向 `release/<version>/win-unpacked/Fan-Interactify.exe`。

驗證真實的 Cloudflare Quick Tunnel：

```bash
npm run verify:tunnel
```

## 打包

```bash
npm run build
```

流程為建置 OBS 頁面、Electron 主程式，再由 electron-builder 產生安裝檔。執行前請確認 `electron/bin` 已有 cloudflared。

## CI 與發布

GitHub Actions 會在 push 到 `main` 或建立 Pull Request 時執行 lint、型別檢查、單元測試、建置、Electron E2E 與 Windows 打包煙霧測試，並保留測試 artifact。CI 使用模擬 Tunnel，不會建立真實的 Cloudflare 連線。

不需要為每次 push 建立 Release。發布時請到 GitHub Actions 執行 `Release` workflow，輸入與 `package.json` 一致的版本（例如 `2.0.0`）。workflow 會驗證版本、執行測試、建置 Windows 與 macOS 安裝檔、建立 `v<version>` tag 與 GitHub Release，並附上 SHA256 校驗碼。

macOS 安裝檔目前未簽章，首次開啟可能需要在系統設定中允許。

## 專案結構

```text
app.vue                    桌面應用程式外殼
pages/                     首頁、設定、螢光棒自訂與舊路徑轉址頁
middleware/                舊路由導向
components/                共用介面元件（標題列、QR Code、OBS 說明、螢光棒設定）
plugins/appBridge.ts       Renderer 與 Electron 的橋接狀態
electron/                  Electron 主程式、preload、系統匣、本機／公開服務
electron/services/         觀眾與 OBS 伺服器、螢光棒資產、設定、資料庫
audience/                  觀眾手機端頁面與內建螢光棒圖片（Quick Tunnel 由 3001 提供，VPS 模式由中繼伺服器提供）
server/relay/              VPS 中繼伺服器（Session、WebSocket 信號、顯示設定與自訂圖片）
server/dev/simulator/      開發用方向感測器模擬器（不打包）
interactionPage/           OBS 頁面來源
scripts/                   建置、開發啟動、下載與驗證腳本
tests/                     單元測試與 Electron E2E 測試
types/                     共用型別
```

自訂應援物圖片會複製到 `%APPDATA%\fan-interactify\waving-items`，設定則保存在本機 SQLite 資料庫。兩者都只留在自己的電腦上。

## 資料與隱私

- 觀眾服務只綁定 `127.0.0.1:3001`；Quick Tunnel 經 Cloudflare 對外，VPS 模式經中繼伺服器對外。
- VPS 模式的自訂應援物圖片會上傳到中繼伺服器，僅在 Session 期間提供給加入的觀眾。
- 本機控制服務與 OBS 資料來源只綁定 `127.0.0.1:3002`，不對外開放。
- 觀眾透過帶一次性驗證碼的 QR Code 或短網址加入；驗證碼只在服務期間有效，停止後失效。
- 觀眾只送出方向角度，不會跳過驗證、也不收集個人資料。
- 裝置資料只保存在記憶體中，關閉後不會留存。
- 應用程式設定只儲存主題與應援物設定，不保存任何第三方服務 Token 或公開網址。
- 自訂應援物只接受 PNG / WebP，經過大小與尺寸驗證後以隨機檔名存放；不接受外部網址或任意本機路徑。
- 產生短網址時，含本次加入權限的網址會上傳到 `shorten.corn323.com`；不想使用時，直接分享原網址即可。

Cloudflare Quick Tunnel 是免費且臨時的連線，不保證穩定或固定網址。VPS 中繼同為臨時 Session，直播結束或程式關閉後會刪除 Session；`vps-p2p` 會嘗試以 WebRTC 直接傳輸動作，失敗時自動退回中繼。

VPS 中繼伺服器位於 `server/relay/`，使用 `npm run build:relay` 建置，輸出在 `dist-relay/`。一般使用 Quick Tunnel 時不需要 VPS，也不會呼叫中繼伺服器。部署方式（systemd、Caddy、環境變數、更新與回復）請見 [`docs/relay-deployment.md`](docs/relay-deployment.md)。部署後可用 `curl https://relay.corn323.com/health` 確認 `build.commit` 與 `dirty` 是否符合預期。

## 疑難排解

- 觀眾無法加入：確認手機與電腦都有網路，並重新產生 QR Code。
- 手機沒有反應：確認瀏覽器已允許動作與方向權限；iPhone 需要在提示時按下允許。
- OBS 沒有畫面：確認瀏覽器來源網址是 `http://localhost:3001/interactionPage/?layer=sticks` 或 `?layer=qr`，且應用程式的服務正在運行。
- 連接埠被占用：關閉使用 3000、3001 或 3002 的程式後再重新啟動。
- Electron 沒有開啟：查看終端機的 `[dev]` 訊息；`npm run dev` 會在建置失敗或連接埠衝突時顯示原因。
- cloudflared 遺失：檢查防火牆或防毒軟體是否阻擋，或重新執行 `npm run fetch:cloudflared`。
- 短網址建立失敗：原網址仍可正常使用，稍後再試或直接分享原網址。
- VPS 模式無法啟動：確認中繼伺服器可連線；若是私有 Relay，確認已設定 `FAN_INTERACTIFY_RELAY_HOST_KEY`。
- 關閉視窗後找不到程式：程式會留在系統匣，按一下圖示即可重新開啟。

## 協助者(2.0.0版本後為獨立開發)

- [R靈](https://github.com/necro-wbj)：打包等技術支援(初版)
- [嗡嗡](http://github.com/tony2265)：fanInteraction 頁面設計與製作支援(初版)
- 夜緋羽：螢光棒美術與測試支援(初版)
- CClemon：測試支援(初版)
- [夜花櫻](https://github.com/tinyYana)：測試支援(初版)

### 感謝您使用 Fan-Interactify，讓我們一起為直播帶來更多互動與樂趣！

聯絡方式：contact@corn323.com  
[玉米（corn323）](https://github.com/corn323/)・[個人網站](https://web.corn323.com) ・[本專案原始碼](https://github.com/corn323/fan-interactify)
