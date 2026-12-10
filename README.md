# Fan-Interactify

Fan-Interactify 是給直播主使用的觀眾互動應援工具。觀眾掃描 QR Code 後，手機的方向感測器會即時控制直播畫面中的螢光棒。

## 專案介紹

直播主啟動桌面應用程式後，工具會在本機建立互動服務，並透過 Cloudflare Quick Tunnel 產生一個臨時公開網址。觀眾用手機掃描 QR Code 就能加入；OBS 則從本機頁面擷取所有觀眾的螢光棒畫面。

整個流程不需要申請 Cloudflare 帳號，也不需要輸入 Token。若偏好使用 Ngrok，仍可在設定中改為 Ngrok 並填入自己的 Token。

## 主要功能

- 一鍵啟動觀眾連線服務。
- 自動產生公開網址與 QR Code。
- 觀眾手機方向感測器即時控制螢光棒。
- OBS 瀏覽器來源直接擷取透明背景畫面。
- 自動清除逾時離線的觀眾。
- 淺色、深色與跟隨系統三種主題。
- 舊版資料庫自動備份與匯入。

## 系統需求

- Windows 10 以上（主要支援平台）。
- macOS 版本提供安裝檔，但尚未經過完整實機測試。
- OBS Studio（使用瀏覽器來源）。
- 觀眾需使用支援方向感測器的手機或平板。

## 使用流程

1. 開啟 Fan-Interactify。
2. 按下「啟動服務」，等待公開連線建立。
3. 將畫面上的 QR Code 提供給觀眾掃描。
4. 觀眾在手機上允許「動作與方向」權限。
5. OBS 會同步顯示觀眾揮舞的螢光棒。

公開網址是臨時產生的。重新產生網址後，舊的 QR Code 會失效，需要重新提供給觀眾。

## OBS 設定

在 OBS 新增「瀏覽器」來源，填入：

```text
http://localhost:3001/interactionPage
```

建議尺寸為 1920 × 1080。頁面背景會保持透明，QR Code 顯示在左上角；若不想讓 QR Code 出現在直播中，可裁切來源或將它移到畫面外。

## 開發

安裝依賴：

```bash
npm install
```

下載對應平台的 Cloudflare Tunnel 執行檔（會驗證 SHA256）：

```bash
npm run fetch:cloudflared
```

啟動開發模式：

```bash
npm run dev
```

這個指令會建置 OBS 頁面、Electron 主程序與 preload，確認 cloudflared（缺少時僅停用公開通道），接著在 `127.0.0.1:3000` 啟動 Nuxt 並開啟 Electron。若 3000 連接埠已被占用，指令會直接顯示原因並結束。

開發模式另外提供僅限 `npm run dev` 的感測器模擬器：

```text
http://127.0.0.1:3002/simulator
```

模擬器會自動取得本次執行階段的加入權杖，使用與觀眾手機相同的公開 WebSocket 協定，可拖動角度並觀察 OBS 畫面變化。此頁面不會包含在打包後的應用程式中。

品質檢查：

```bash
npm run lint
npm run typecheck
npx tsc -p tsconfig.electron.json
npm test
npm run test:e2e
```

E2E 會啟動本機 Electron 並使用模擬通道，不需要網路或真實 Cloudflare 連線。首次執行前請先完成 `npm run build:interaction`、`npm run build:renderer` 與 `npm run build:electron`。打包版的煙霧測試需先執行 `npm run pack`，再設定 `FAN_INTERACTIFY_PACKAGED_EXE` 指向 `release/<version>/win-unpacked/Fan-Interactify.exe`。

驗證真實的 Cloudflare Quick Tunnel：

```bash
npm run verify:tunnel
```

打包安裝檔：

```bash
npm run build
```

打包流程會建置觀眾頁、OBS 頁、Electron 主程序，最後由 electron-builder 產生安裝檔。執行前請先確認 `electron/bin` 內已有 cloudflared。

## CI 與發佈

GitHub Actions 會在 push 到 `main` 或建立 Pull Request 時執行 lint、型別檢查、單元測試、建置、Electron E2E 與打包版煙霧測試，並保留測試 artifact。CI 使用模擬通道，不會建立真實的 Cloudflare 連線。

發佈採手動觸發，不會在 push 時自動建立 Release。到 GitHub Actions 執行 `Release` workflow，輸入與 `package.json` 一致的版本號（例如 `1.1.0`）。流程會驗證版本、執行測試、建置 Windows 與 macOS 安裝檔，建立 `v<version>` tag 與 GitHub Release，並附上 SHA256 校驗碼。

```text
Actions → Release → Run workflow → version: 1.1.0
```

macOS 安裝檔目前為未簽名版本，首次開啟可能需要在系統設定中允許。

## 專案結構

```text
app.vue                    桌面應用程式版面
pages/                     主頁與設定頁
components/                共用介面元件
plugins/appBridge.ts       renderer 與 Electron 的狀態橋接
electron/                  Electron 主程序、preload 與本機服務
server/public/             觀眾手機頁面
server/dev/simulator/      開發用感測器模擬器（不會打包）
interactionPage/           OBS 畫面來源
scripts/                   建置、開發與隧道驗證腳本
tests/                     單元與 Electron E2E 測試
types/                     共用型別
```

## 連線與隱私

- 公開服務只綁定 `127.0.0.1:3001`，再經由 Cloudflare Quick Tunnel 對外。
- 本機控制與 OBS 服務只綁定 `127.0.0.1:3002`，不會對外開放。
- 觀眾必須透過帶有一次性加入權杖的 QR Code 或連結進入；權杖在服務啟動時產生、停止時失效，未帶權杖的連線會被拒絕。
- 觀眾頁只送出方向角度與心跳，不收集個人資料。
- 裝置狀態只保存在記憶體中，逾時會自動清除。
- Ngrok Token 使用系統加密儲存；若系統不支援加密，Token 只保留在本次執行期間。

Cloudflare Quick Tunnel 是免費的臨時通道，不保證長期穩定或固定網址。若需要更穩定的連線，建議改用 Ngrok 或自訂通道服務。

## 疑難排解

- 觀眾無法掃描：確認手機與電腦都有網路，並重新產生 QR Code。
- 手機沒有反應：確認瀏覽器已允許「動作與方向」權限，且不是使用電腦開啟。
- OBS 沒有畫面：重新整理瀏覽器來源，或確認 `http://localhost:3001/interactionPage` 可正常開啟。
- 連接埠被占用：關閉占用 3000、3001 或 3002 的程式後重新啟動。
- 開發時 Electron 沒有開啟：查看終端機的 `[dev]` 訊息；`npm run dev` 會在建置、連接埠檢查或 Electron 提前結束時顯示原因。
- 公開連線失敗：檢查防火牆或防毒軟體是否阻擋 cloudflared。

## 致謝

- [R靈](https://github.com/necro-wbj)：打包等技術支援
- [嗡嗡](http://github.com/tony2265)：fanInteraction 頁面設計與製作支援
- 夜緋羽：螢光棒美術與測試支援
- CClemon：測試支援
- [夜花櫻](https://github.com/tinyYana)：測試支援

聯絡方式：contact@corn323.com
