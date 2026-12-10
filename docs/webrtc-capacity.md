# WebRTC 觀眾容量驗證

本文件說明目前已驗證與尚未驗證的容量，以及如何重複量測。

## 容量上限（程式設定）

| 模式 | 單場上限 | 設定位置 |
|---|---:|---|
| Quick Tunnel | 建議 150 人以下（非硬性上限） | 設定頁提示與 `viewerCountNotice` |
| VPS P2P | 500 | `P2P_VIEWER_LIMIT`、Relay `RELAY_MAX_P2P_CLIENTS_PER_SESSION`、Host 端 Peer 上限 |
| VPS 中繼 | 1,000 | `RELAY_VIEWER_LIMIT`、Relay `RELAY_MAX_CLIENTS_PER_SESSION` |

P2P 失敗而 fallback 到中繼的觀眾仍然佔用同一場的 P2P 名額。P2P 的上限會在
Relay Session 與 Host 兩側同時檢查，不是只在 UI 隱藏按鈕。

其他相關預設值：單一 IP WebSocket 1,500、整個 Relay 節點 5,000、
每 IP 每分鐘 Credential 1,500、LiveState 裝置數 1,000。

## 已驗證（本機）

測試日期：2026-12-13。測試機為 AMD Ryzen 7 9800X3D、31 GB RAM，
**不是**文件中的參考硬體（i5-12400 / RTX 3060 Ti / 32 GB / 300 Mbps），
且使用本機 Relay 與 loopback 網路，OBS 與遊戲未同時運行。

| 項目 | 結果 | 驗證方式 |
|---|---|---|
| Relay 單一 IP 150 條 WebSocket | 通過 | `tests/relaySecurity.test.ts` |
| P2P 50 / 100 / 200 / 300 / 400 / 500 位觀眾 | 全部進入 P2P，Relay fallback 0 | `playwright.stress.config.ts` + 多個 Chromium 實例 |
| P2P 500 人時 Host 記憶體 | 約 515 MB（Electron 程序工作集總和） | 同上 |
| 中繼單節點 1,000 位觀眾（同一個 NAT IP） | 通過，全部保持連線 | `tests/stress/relay-viewers.spec.ts` |
| 中繼單節點 1,000 位觀眾（分散 10 個 IP） | 通過 | 同上，`DISTRIBUTED_IPS=1` |
| 1,000 人持續傳送動作 | 已送出的 91,000 筆全部送達 Host | 同上（10 Hz × 10 秒） |
| 1,000 人斷線後重新連線 | 通過，Session 人數歸零後可再連 | 同上 |
| 正式 VPS `relay.corn323.com` 單場 1,000 人 | 通過，7 秒內連上，96,291 筆動作全部送達 | 同上，`RELAY_URL=https://relay.corn323.com` |
| 正式 VPS `relay2.corn323.com` 單場 1,000 人 | 通過，7 秒內連上，97,000 筆動作全部送達 | 同上，`RELAY_URL=https://relay2.corn323.com` |
| 正式 VPS 壓測時 Relay RSS | 約 125～127 MB（每台 2 OCPU / 11 GiB） | `/health` 的 `resources.rssBytes` |
| Electron Host + LiveState + OBS，1,000 人中繼 | 通過：LiveState 1,000 位、OBS 只繪製可見上限 | `tests/stress/relay-host.spec.ts`（本機與 `relay2.corn323.com` 各一次） |
| 1,000 人、30 分鐘 Soak | 通過：16,451,000 筆動作全部送達，RSS 在 160～324 MB 間隨 GC 波動、無持續成長 | `SOAK_SECONDS=1800`（本機 Relay） |
| 真實 WebRTC P2P（Electron Host ↔ Chromium 觀眾） | 通過 | `tests/e2e/webrtc-p2p.spec.ts` |
| P2P 於 Signaling 中斷時維持 | 通過 | 同上 |
| Retry 耗盡後切換 Relay | 通過 | 同上 |
| 正式 VPS Session、WSS Signaling 與 P2P | 通過 | 對 `relay.corn323.com` 的正式環境 E2E（單一觀眾，不帶 Host Key） |
| 正式 VPS Relay 備援 | 通過 | 同上，強制 P2P 協商失敗後改走 Relay |
| 關閉 App 後 Session 清除 | 通過 | Join 頁 404、Connect Credential 401、`/health` 回到基線 |

單一 Chromium 實例在數百個分頁時會卡住部分 WebSocket 連線，這是測試瀏覽器的
限制；壓力測試因此把觀眾分散到多個 Chromium 實例（每 100 人一個），更接近
500 台不同裝置的情境。

## 尚未驗證

- **在參考硬體上，同時運行遊戲、OBS 與直播編碼時的 500 人 P2P 表現。**
- **P2P 500 人經正式 VPS Signaling 的表現**（P2P 500 人測試使用本機 Relay；
  正式 VPS 的中繼 1,000 人已另行驗證）。
- 30 分鐘 Soak 只在單機 Relay 執行，尚未在正式 VPS 長時間運行。
- 真實手機、行動網路、不同電信 NAT 與高延遲／抖動環境。
- 500 人以上同時使用同一個 Wi-Fi 的觀眾端裝置極限。
- 「螢幕上可見螢光棒數」在 1920 × 1080 OBS 實機的視覺可讀性調校（目前以
  畫面面積計算，1920 × 1080 約 80 支、900 × 700 視窗約 24 支）。

`electron/services/vpsTransport.ts` 與 `electron/webrtcAgent.ts` 設有 P2P Peer
上限；`LiveState` 預設最多 1,000 位裝置。超過上限時，Relay 會在 Credential
端點回傳 429，Host 端則把多餘的 P2P 協商降級為 Relay。

## 壓力測試工具

### P2P（真正的 Electron Host 與 Chromium 觀眾）

```bash
# 預設 20 位觀眾；每 100 人自動增加一個 Chromium 實例
npx playwright test --config playwright.stress.config.ts tests/stress/webrtc-peers.spec.ts

# 指定人數與連線等待時間
$env:STRESS_VIEWERS='500'; $env:STRESS_CONNECT_TIMEOUT_MS='600000'
npx playwright test --config playwright.stress.config.ts tests/stress/webrtc-peers.spec.ts
```

工具會啟動真正的 Relay 與 Electron App（`vps-p2p` 模式）、開啟 N 個觀眾分頁、
等待所有分頁進入 P2P、取樣 Host 各程序的 CPU／記憶體，並寫出
`test-results/webrtc-stress.json`。

### 中繼（單節點 1,000 位觀眾）

```bash
$env:VIEWERS='1000'; $env:MOTION_SECONDS='10'
npx playwright test --config playwright.stress.config.ts tests/stress/relay-viewers.spec.ts

# 模擬觀眾分散在多個 IP（經 X-Forwarded-For 的 trusted proxy 路徑）
$env:DISTRIBUTED_IPS='1'
npx playwright test --config playwright.stress.config.ts tests/stress/relay-viewers.spec.ts
```

### P2P 報告格式

```json
{
  "generatedAt": "2026-12-13T00:00:00.000Z",
  "viewersRequested": 500,
  "viewersConnected": 500,
  "timeToConnectMs": 86831,
  "hostProcesses": [
    { "type": "Browser", "cpuPercent": 2.1, "memoryMB": 160 },
    { "type": "Tab", "cpuPercent": 14.5, "memoryMB": 420 }
  ],
  "hostMemoryMB": 900,
  "hostCpuPercent": 18.3,
  "peakHostCpuPercent": 25.4,
  "peakHostMemoryMB": 920,
  "transport": "P2P 500 · Relay 0",
  "notes": []
}
```

| 欄位 | 意義 |
|---|---|
| `viewersConnected` | 成功進入 P2P 的觀眾數；必須等於 `viewersRequested` |
| `timeToConnectMs` | 第一個觀眾開啟到全部進入 P2P 的時間 |
| `hostProcesses` | Electron 各程序（Browser、GPU、Tab、Utility）的 CPU 與記憶體 |
| `hostMemoryMB` | 上述程序工作集總和 |
| `hostCpuPercent` | 最終取樣區間的平均 CPU |
| `peakHostCpuPercent` | 連線過程中每秒取樣的最大 CPU |
| `peakHostMemoryMB` | 連線過程中每秒取樣的最大記憶體 |
| `transport` | Host 端統計的 P2P／Relay 人數 |
| `notes` | 不一致、逾時或頁面狀態分布的說明 |

## 判讀方式

- 若 `viewersConnected < viewersRequested`，先看 `notes` 的頁面狀態分布：
  「正在連線…」大量出現通常代表測試瀏覽器或網路，而非 Host。
- `transport` 中 Relay 人數不應在正常 P2P 下持續增加。
- 只有在目標實況主規格上完成量測後，才可以對外宣稱該人數在該環境順暢。
