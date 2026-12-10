# Fan-Interactify

Fan-Interactify 是給直播主使用的觀眾互動應援工具。觀眾掃描 QR Code 後，手機的方向感測器會即時控制直播畫面中的應援物。

## 專案介紹

直播主啟動桌面應用程式後，服務預設為停止。準備開始互動時，按下「啟動服務」，工具會在本機建立互動服務，並透過 Cloudflare Quick Tunnel 產生一個臨時公開網址。觀眾用手機掃描 QR Code 就能加入；OBS 則從本機頁面擷取所有觀眾的應援畫面。

整個流程不需要申請 Cloudflare 帳號，也不需要輸入 Token。連線建立後，可以選擇將完整加入連結轉成 `shorten.corn323.com` 短網址，讓觀眾更容易輸入或分享。

2.0.0 起，桌面介面整合成單一工作區：連線、應援物與 OBS 設定都在同一頁完成，不再有左側導覽。

## 主要功能

- 手動啟動與停止觀眾連線服務，開啟程式時不會自動啟動。
- 自動產生 Cloudflare 公開網址與 QR Code。
- 可選的短網址服務；短網址失敗時仍可分享原始連結。
- 關閉或最小化視窗時隱藏至 Windows 系統匣，服務不中斷。
- 觀眾手機方向感測器即時控制應援物。
- OBS 瀏覽器來源直接擷取透明背景畫面。
- 自動清除逾時離線的觀眾。
- 單一工作區介面：直播連線、應援物自訂與 OBS 設定。
- 四種內建應援物（經典螢光棒、愛心應援棒、星星魔法棒、應援扇）與自訂 PNG / WebP 圖片。
- 應援物設定即時同步到觀眾手機與 OBS，不需要重啟服務。
- 櫻花風格的淺色與深色主題，可跟隨系統。
- 舊版資料庫自動備份與匯入。

## 系統需求

- Windows 10 以上（主要支援平台）。
- macOS 版本提供安裝檔，但尚未經過完整實機測試。
- OBS Studio（使用瀏覽器來源）。
- 觀眾需使用支援方向感測器的手機或平板。

## 使用流程

1. 開啟 Fan-Interactify，程式直接進入控制台首頁。
2. 按下「啟動服務」，等待 Cloudflare 公開連線建立。
3. 將畫面上的 QR Code 提供給觀眾掃描；需要短網址時，按下「產生短網址」。
4. 觀眾在手機上允許「動作與方向」權限。
5. 在「應援物」區塊選擇樣式、顏色、大小與揮舞幅度，或匯入自己的圖片。
6. 在 OBS 加入瀏覽器來源，同步顯示觀眾揮舞的應援物。
7. 結束互動後按下「停止服務」。

公開網址是臨時產生的。重新建立連線後，舊的 QR Code 與短網址都會失效，需要重新提供給觀眾。

## 系統匣

視窗右上角的最小化與關閉按鈕都會將程式隱藏到 Windows 系統匣，服務與公開連線會繼續運作。點擊系統匣圖示，或從選單選擇「開啟 Fan-Interactify」即可重新顯示視窗；要真正結束程式與釋放連線資源，請選擇「結束程式」。

## OBS 設定

在 OBS 新增「瀏覽器」來源，填入：

```text
http://localhost:3001/interactionPage
```

建議尺寸為 1920 × 1080。頁面背景會保持透明，QR Code 顯示在左上角；若不想讓 QR Code 出現在直播中，可裁切來源或將它移到畫面外。

## 介面導覽

主視窗是單一垂直工作區：

- **直播連線**：啟動／停止服務、Cloudflare 連線狀態、QR Code、短網址與觀眾數。
- **應援物**：內建樣式選擇、顏色、大小、揮舞幅度、自訂圖片匯入與即時預覽。
- **OBS 設定**：瀏覽器來源網址、複製按鈕、建議解析度與透明背景說明。
- **頁尾**：版本、作者、GitHub 連結與「關於」對話框。

主題切換在標題列。舊版路徑（`/settings`、`/obs`、`/preferences`、`/data`、`/about`）會自動導回對應區塊。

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

發佈採手動觸發，不會在 push 時自動建立 Release。到 GitHub Actions 執行 `Release` workflow，輸入與 `package.json` 一致的版本號（例如 `2.0.0`）。流程會驗證版本、執行測試、建置 Windows 與 macOS 安裝檔，建立 `v<version>` tag 與 GitHub Release，並附上 SHA256 校驗碼。

```text
Actions → Release → Run workflow → version: 2.0.0
```

macOS 安裝檔目前為未簽名版本，首次開啟可能需要在系統設定中允許。

## 專案結構

```text
app.vue                    桌面應用程式版面
pages/                     單一工作區首頁與舊版路徑的相容導向
middleware/                舊版路徑導回主畫面區塊
components/                共用介面元件（連線、應援物、OBS、關於）
plugins/appBridge.ts       renderer 與 Electron 的狀態橋接
electron/                  Electron 主程序、preload、系統匣與本機服務
electron/services/         觀眾／OBS 伺服器、應援物資產、設定與資料庫
server/public/             觀眾手機頁面與內建應援物素材
server/dev/simulator/      開發用感測器模擬器（不會打包）
interactionPage/           OBS 畫面來源
scripts/                   建置、開發與隧道驗證腳本
tests/                     單元與 Electron E2E 測試
types/                     共用型別
```

自訂應援物圖片會複製到 `%APPDATA%\fan-interactify\waving-items`，設定只保存受控的資產檔名；公開伺服器只提供目前選用的圖片。

## 連線與隱私

- 公開服務只綁定 `127.0.0.1:3001`，再經由 Cloudflare Quick Tunnel 對外。
- 本機控制與 OBS 服務只綁定 `127.0.0.1:3002`，不會對外開放。
- 觀眾必須透過帶有一次性加入權杖的 QR Code 或連結進入；權杖在服務啟動時產生、停止時失效，未帶權杖的連線會被拒絕。
- 觀眾頁只送出方向角度與心跳，不收集個人資料。
- 裝置狀態只保存在記憶體中，逾時會自動清除。
- 應用程式設定只保存主題與應援物設定；不再保存任何隧道供應商 Token 或公開網址。
- 自訂應援物只接受 PNG / WebP，經格式、大小與尺寸驗證後以隨機檔名存放；不接受外部網址或任意本機路徑。
- 按下「產生短網址」時，含本次加入權杖的完整連結會傳送給 `shorten.corn323.com`。不想使用時，直接分享原始連結即可。

Cloudflare Quick Tunnel 是免費的臨時通道，不保證長期穩定或固定網址。若需要更穩定的連線，可改用自訂通道服務。

## 疑難排解

- 觀眾無法掃描：確認手機與電腦都有網路，並重新產生 QR Code。
- 手機沒有反應：確認瀏覽器已允許「動作與方向」權限，且不是使用電腦開啟。
- OBS 沒有畫面：重新整理瀏覽器來源，或確認 `http://localhost:3001/interactionPage` 可正常開啟。
- 連接埠被占用：關閉占用 3000、3001 或 3002 的程式後重新啟動。
- 開發時 Electron 沒有開啟：查看終端機的 `[dev]` 訊息；`npm run dev` 會在建置、連接埠檢查或 Electron 提前結束時顯示原因。
- 公開連線失敗：檢查防火牆或防毒軟體是否阻擋 cloudflared。
- 短網址建立失敗：原始連結仍可正常使用；稍後再試，或直接分享原始連結。
- 關閉視窗後找不到程式：程式仍在系統匣中，點擊通知區域的圖示即可重新開啟。

## 致謝(V1.1.0版本前，2.0.0後為獨立開發與製作)

- [R靈](https://github.com/necro-wbj)：打包等技術支援
- [嗡嗡](http://github.com/tony2265)：fanInteraction 頁面設計與製作支援
- 夜緋羽：螢光棒美術與測試支援
- CClemon：測試支援
- [夜花櫻](https://github.com/tinyYana)：測試支援

聯絡方式：contact@corn323.com
