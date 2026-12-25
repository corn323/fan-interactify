# Fan-Interactify

Fan-Interactify 是一款給實況主使用的免費直播觀眾互動應援工具。直播主在電腦上啟動本程式，觀眾掃描 QR Code 後用手機的陀螺儀方向感測器揮舞螢光棒，動作即時同步到 OBS 直播畫面。

**Windows 使用者建議直接從 [Microsoft Store](https://apps.microsoft.com/detail/9pc5v0cfmt98) 安裝**（已上架，v2.0.0）：Store 版由 Microsoft 重新簽章交付，不會被 Smart App Control（SAC）當成未受信任程式擋下；GitHub Releases 的 NSIS 安裝包未簽章，可能被 SAC 直接阻擋（見下方「安裝」）。

目前的正式架構為 **Tauri 2（Rust）+ Svelte 5** 桌面程式、**Rust Relay** 與瀏覽器頁面（Audience / OBS）。專案結構：

| 範圍 | 位置 |
|---|---|
| 桌面程式（Tauri 2 + Svelte 5） | `desktop/` |
| 核心邏輯（本機 3001/3002 服務、隧道、資料庫） | `crates/fi-core` |
| VPS 中繼（雙節點故障轉移） | `crates/fi-relay` |
| 主播端傳輸層 | `crates/fi-transport` |
| 線上協定 | `crates/fi-protocol` |
| 觀眾頁面 | `audience/` |
| OBS 螢光棒互動頁面 | `interactionPage/`（建置產生 `liveStickInteractionPage/`，不入庫） |
| 直播互動觀眾頁 | `interactive/`（獨立於螢光棒） |
| OBS 直播互動圖層 | `interactivePage/`（獨立於螢光棒 OBS 頁） |

深入文件：[架構](docs/architecture.md)、[協定](docs/protocol.md)、[資訊安全模型](docs/security-model.md)、[直播互動架構](docs/interaction-architecture.md)、[直播互動協定](docs/interaction-protocol.md)、[直播互動資安模型](docs/interaction-security.md)、[Relay 部署](docs/relay-deployment.md)、[P2P 實施評估](docs/p2p-plan.md)、[簽章與下載來源說明](docs/signing.md)、[MSIX 與 Microsoft Store 手冊](docs/msix-store.md)、[隱私政策](docs/privacy-policy.md)。

**2.1.0（開發中、最終驗收階段，工作區版本仍標示 2.0.0，尚未正式發布）**：新增獨立於螢光棒的「直播互動」子系統七個模組——問答／猜歌、投票、預測、即時反應、文字雲、觀眾 Q&A、抽獎（含共同目標與排行榜）——均已完成程式實作與本機整合驗證，含文字雲／Q&A 的主持人審核（通過／隱藏／移除）、檢舉、置頂／已回答與本場次封鎖。Microsoft Store 目前仍為 **2.0.0**，未上架 2.1.0。正式 VPS 尚未部署新版 Relay，VPS 模式的互動功能須待 Relay 更新部署後才可在正式環境使用（本機雙節點 Relay 測試不受影響）。

## 主要功能

- 四個分頁：首頁（版本與作者資訊）、設定（啟動服務、連線模式、QR Code 與網址、觀眾人數、OBS 說明）、螢光棒自訂（經典螢光棒或自訂圖片、顏色、大小、揮舞幅度、即時預覽）、直播互動（加入連結、七模組活動管理：問答／猜歌、投票、預測、文字雲、Q&A、抽獎、連線測試，以及文字雲／Q&A 審核與抽獎排除／抽選的操作）
- 公開連線三種模式：Cloudflare Quick Tunnel（免設定、臨時網址）、VPS 中繼（雙節點故障轉移）、VPS P2P（WebRTC 直連，失敗自動改走 Relay）
- QR Code（常駐設定頁與 OBS 內皆可掃）、原網址與短網址（建立失敗時仍可分享原網址）
- 觀眾頁面支援方向感測器權限流程、斷線重連與跨節點故障轉移（含 Bootstrap 固定入口程式）
- 自訂應援物圖片上傳（PNG / WebP，經大小與尺寸驗證），觀眾端即時同步
- 系統匣常駐、單一實例、深淺色主題、1120×720 視窗（最小 1120×650）

## 系統需求

依你的系統下載對應檔案（2.0.0 起皆有提供）：

- Windows 10 以上 x64：建議從 [Microsoft Store](https://apps.microsoft.com/detail/9pc5v0cfmt98) 安裝（微軟重新簽章，不會被 Smart App Control 擋）；或 GitHub Releases 的 `Fan-Interactify_<版本>_x64-setup.exe`（NSIS，未簽章）
- Windows ARM64：`Fan-Interactify_<版本>_arm64-setup.exe`（NSIS；內含 amd64 版 cloudflared 以系統模擬執行）
- macOS（Apple Silicon / Intel）：`Fan-Interactify_<版本>_aarch64.dmg` / `_x64.dmg`（未公證，打開方式見下載頁的被擋處理說明）
- Linux x64：`Fan-Interactify_<版本>_amd64.AppImage` 或同版 `.deb`
- Linux ARM64（桌面）：`Fan-Interactify_<版本>_aarch64.AppImage` 或同版 `.deb`
- Linux ARM64 伺服器：`fi-relay`（Relay 中繼站程式，非桌面程式；桌面使用者不用下載）
- OBS Studio（瀏覽器來源）
- 觀眾端：支援方向感測器的行動裝置與現代瀏覽器；iPhone 需在提示時允許動作與方向權限
- Windows 桌面程式執行期需要 WebView2（NSIS 安裝包以 bootstrapper 下載安裝）；macOS/Linux 依賴系統 WebKit

## 安裝（一般使用者，Windows）

依下載來源不同，簽章狀態與安裝方式如下（詳細區分見 [`docs/signing.md`](docs/signing.md)）：

| 下載來源 | 簽章狀態 | 安裝方式 |
|---|---|---|
| [Microsoft Store](https://apps.microsoft.com/detail/9pc5v0cfmt98)（**建議 Windows 一般使用者用這個**） | 由 Microsoft Store 重新簽章交付 | 在商店頁面點安裝即可；已上架（v2.0.0，Store ID `9PC5V0CFMT98`）。上架主因就是避開 Smart App Control（SAC）：未簽章程式可能被 SAC 直接阻擋，Store 版經微軟簽章交付，不受此影響 |
| GitHub Releases 的 NSIS 安裝包 | 未經 Authenticode 簽章 | 下載 `Fan-Interactify_<版本>_x64-setup.exe` 執行安裝（目前使用者身分，不需管理員權限）；可用 `SHA256SUMS` 核對檔案。SmartScreen 可能跳警告；若被 Smart App Control 直接擋下，請改裝上方 Store 版 |
| GitHub Releases 附加的 MSIX（進階/開發驗證） | 開發自簽、**暫時身分**，非 Microsoft 受信任簽章 | 僅供側載驗證：須以管理員先信任其開發憑證才能安裝（步驟見 [`docs/msix-store.md`](docs/msix-store.md)）；一般使用者請改用上方 Store 版 |

NSIS 安裝包未簽章，Windows SmartScreen 可能跳出警告；確認檔案來自本專案官方來源（並核對 SHA256SUMS）後，可點「更多資訊」→「仍要執行」。**不需要、也不要為了安裝而關閉 Defender、SmartScreen 或 Smart App Control**；被 Smart App Control 阻擋時（SAC 是直接擋、沒有「仍要執行」可點），請改從 [Microsoft Store](https://apps.microsoft.com/detail/9pc5v0cfmt98) 安裝，Store 版由微軟重新簽章，不會被 SAC 擋。安裝程式會透過 bootstrapper 下載安裝 WebView2 執行期元件（需要網路；已安裝者不會重複安裝）。

## 使用方式

1. 開啟 Fan-Interactify，程式先顯示首頁；切換到「設定」分頁。
2. 按下「啟動服務」，等待公開連線建立，取得 QR Code 與公開網址（預設 Quick Tunnel；人數多時將連線模式切為 VPS）。
3. 需要短網址時按下「產生短網址」；失敗時仍可分享原網址。
4. 觀眾掃描 QR Code 加入，並允許瀏覽器的動作與方向權限。
5. 在「螢光棒自訂」選擇經典螢光棒或匯入 PNG / WebP，調整顏色、大小與揮舞幅度（即時同步，不需重啟）。
6. 在 OBS 加入瀏覽器來源顯示互動畫面（見下節）。
7. 結束後回「設定」按下「停止服務」。

公開網址是臨時的：重新建立連線後 QR Code 與短網址都會改變，需要重新分享。

### 直播互動使用方式（2.1.0，開發中）

1. 啟動服務（任一連線模式）後，切換到「直播互動」分頁，複製該頁的觀眾互動連結（與螢光棒加入連結不同）分享給觀眾；觀眾以瀏覽器開啟即可加入（可選設暱稱，不需帳號），重連會在同一瀏覽器工作階段恢復本人狀態。
2. 主持人在「直播互動」建立活動（草稿→開始；問答／預測可鎖定、揭曉，投票可結束公布，抽獎關閉參加後抽選），觀眾頁與 OBS 互動圖層會即時同步。
3. 文字雲與 Q&A 內容先經主持人審核（通過才公開）；主持人可隱藏／移除、置頂、標記已回答、查看檢舉與封鎖違規參與者（僅本場次）。抽獎由主持端隨機抽選（免費參加、無投注），排除名單與參加者完整名單僅主持端可見，觀眾與 OBS 只看到人數與得獎者顯示名稱。
4. OBS 互動圖層：`http://localhost:3001/interactivePage/`（透明背景，連本機 `127.0.0.1:3002/interaction/live`），只顯示公開資料，不含待審核內容與主持人專用資訊。

連線模式差異（互動同樣適用）：**Quick Tunnel** 由桌面程式附帶的 `cloudflared` 把本機服務臨時公開，觀眾流量經 Cloudflare 直達主持人電腦，網址每次重啟都改變；**VPS Relay** 經雙節點 Rust Relay 轉送與快取同步，適合較多觀眾。正式 VPS 目前仍為舊版 Relay、尚未部署 2.1.0 互動協定，因此正式環境的 VPS 互動功能不可用，須待部署更新後才可宣稱支援。

觀眾關閉頁面或斷線後，主播端會在約 15 至 20 秒內（每 4 秒心跳、逾時清理）自動把該裝置從互動畫面與在線人數中移除，不必等到服務重啟；觀眾重新掃描 QR Code 即可重新加入。

## 架構概覽

```text
觀眾手機 ──掃 QR──▶ Audience 頁面 ──WS──▶ ┌ Quick Tunnel：本機 3001（經 cloudflared 對外）
                     interactive/ ──WS──▶ └ VPS 模式：Rust Relay（雙節點，觀眾依分片落點，故障轉移）
直播主桌面程式（Tauri + Rust fi-core）
  ├─ 3001 本機公開服務：觀眾頁、WS、互動頁 /interactive/、/interaction/ws、顯示設定、應援物資產
  ├─ 3002 本機控制服務：OBS 資料（/live）、/interaction/live（互動 snapshot，僅 loopback）、/qr.svg、開發模擬器（僅 loopback）
  ├─ TunnelManager：管理 cloudflared 子程序（Quick Tunnel）
  └─ fi-transport：VPS Session/WS/display/asset/互動 snapshot 同步、故障轉移
OBS ──瀏覽器來源──▶ http://localhost:3001/interactionPage/?layer=sticks（或 ?layer=qr，螢光棒）
                  ▶ http://localhost:3001/interactivePage/（互動圖層，獨立）
```

連線模式說明：

- **Quick Tunnel**：桌面程式附帶 SHA256 釘選的 `cloudflared`，把本機 3001 臨時公開；免設定的免費方案，網址每次重啟都改變。
- **VPS Relay（`vps-relay`）**：經 Rust Relay 對外，雙節點分片與故障轉移，適合較多觀眾。
- **VPS P2P（`vps-p2p`）**：主播端 WebRTC 應答器已實作（`fi-transport` 的 `p2p-webrtc` feature，桌面版預設啟用）：觀眾建立 DataChannel 直連主播電腦，協商／連線失敗的觀眾自動改走 Relay（P2P 僅使用免費 STUN、無 TURN，在對稱型 NAT 等環境下常會失敗，自動備援到 Relay 是正常路徑、不是錯誤），畫面顯示的 `p2pCount` 為實際直連數。直連會增加主播電腦負擔，且連線雙方可能看到彼此的公網 IP 與網路位址，單場上限 500 人（設定上限，未做大規模實測承諾）。詳見 [`docs/p2p-plan.md`](docs/p2p-plan.md)。

## OBS 設定

在 OBS 新增「瀏覽器」來源，背景保持透明：

| 來源 | 網址 | 建議尺寸 |
|---|---|---|
| 螢光棒 | `http://localhost:3001/interactionPage/?layer=sticks` | 1920×1080 |
| QR Code | `http://localhost:3001/interactionPage/?layer=qr` | 360×360 |
| 直播互動圖層 | `http://localhost:3001/interactivePage/` | 1920×1080 |

前三者可分別移動與縮放；QR Code 勿縮太小以維持可掃描性。不帶參數的
`http://localhost:3001/interactionPage/` 為螢光棒合併圖層（QR 在左上角）；
`interactivePage/` 為獨立透明互動圖層，連 `127.0.0.1:3002/interaction/live`。

## 開發環境安裝

需求：Rust stable（rustup）、MSVC Build Tools（Windows 桌面建置需要 `link.exe`）、Node.js 24、WebView2。

```powershell
cd desktop
npm ci                      # 桌面前端與 Tauri CLI 依賴（本機唯一的桌面 npm 專案）
cd ..
# 下載並驗證 cloudflared（釘選版本 2026.12.0，寫入 desktop/resources/bin/）
node desktop/scripts/download-cloudflared.mjs
```

根目錄是 Cargo Workspace（`Cargo.toml`）；不再有根目錄 npm 專案。

## 開發啟動

```powershell
cd desktop
npm run tauri dev           # Vite（127.0.0.1:1420）+ Tauri 桌面程式
```

VS 環境提示：每個新 PowerShell 若 `cargo` 不在 PATH，先把
`%USERPROFILE%\.cargo\bin` 加入 PATH；若連結失敗，確認已用 vcvars64 步驟或
安裝含 VC++ 工作負載的 VS 2022 Build Tools。

開發時三個網址用途不同：

| 網址 | 用途 |
|---|---|
| `http://127.0.0.1:1420` | Vite 前端開發伺服器（僅桌面介面預覽，無桌面功能） |
| `http://127.0.0.1:3001` | 觀眾公開服務（桌面程式內啟動服務後生效；`interactionPage/` 螢光棒 OBS、`interactive/` 直播互動觀眾頁） |
| `http://127.0.0.1:3002` | 本機控制服務（OBS 資料 `/live`、互動 snapshot `/interaction/live`、QR、`tools/simulator` 方向感測器模擬器） |

正式打包前 `desktop/scripts/prepare-resources.mjs` 會從 `audience/`、`interactionPage/`（經 `liveStickInteractionPage/`）、`interactive/` 與 `interactivePage/` 準備打包資源（`desktop/resources/`，不入庫），並嚴格驗證
cloudflared 的 SHA256；缺少或不符即中止打包（Quick Tunnel 是核心模式，不允許
缺檔出貨）。開發冒煙可加 `--allow-missing-cloudflared`。

## 品質檢查

在 repo 根目錄：

```bash
cargo fmt --all --check
cargo clippy -p fi-protocol -p fi-core -p fi-relay -p fi-transport --locked --all-targets -- -D warnings
cargo test -p fi-protocol -p fi-core -p fi-relay -p fi-transport --locked
```

桌面 crate（Windows）：

```bash
cargo clippy -p fan-interactify-desktop --locked --all-targets -- -D warnings
```

在 `desktop/`：

```bash
npm ci
npm run check               # svelte-check
npm run build               # vite build
```

Audience 瀏覽器 E2E（需先建置 release Relay；它以兩個本機 Relay 行使故障轉移）：

```bash
cargo build --release -p fi-relay --locked
cd tests/browser
npm ci
npx playwright install chromium
node audience-failover-e2e.mjs
```

Relay 壓力冒煙（本機）：`cargo run --example bench -p fi-relay -- --url http://127.0.0.1:18787 --clients 200 --duration-secs 10`。

## 正式打包

```powershell
cd desktop
npm ci
npm run tauri build -- --bundles nsis
# 產物：target/release/bundle/nsis/Fan-Interactify_<version>_x64-setup.exe（repo 根 target/）
# 未簽章：Windows SmartScreen 可能出現提示。簽章預留方式見 docs/signing.md。
```

打包前置（CI 已自動執行）：下載並驗證 cloudflared、由 `interactionPage/` 產生
`liveStickInteractionPage/`、舞台化 audience/interactionPage/interactive/interactivePage 資源。附帶的
`desktop/scripts/verify-tunnel.mjs` 可單獨驗證 cloudflared Quick Tunnel 是否可達公開網址：
`node desktop/scripts/verify-tunnel.mjs`。

MSIX（Microsoft WinApp CLI，官方指引：<https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/guides/tauri>）：
本機以 `winget install Microsoft.WinAppCli --source winget` 安裝 WinApp CLI 後，在 `desktop/` 執行
`npm run pack:msix` 產生開發自簽套件（暫時身分，僅供側載驗證），`npm run pack:msix:store` 產出正式身分的未簽署商店提交套件（`--no-sign`；加 `--bundle` 可打雙架構 `.msixbundle`）。流程、限制、合規檢查與提交步驟見 [`docs/msix-store.md`](docs/msix-store.md)。

## GitHub Actions / Release

- **Rust CI**（`.github/workflows/rust-ci.yml`）：push 到 `main` 與 Pull Request 時執行
  `cargo fmt`、核心 crate 的 Clippy 與單元/整合測試（Windows + Ubuntu）、Svelte
  check/build、Tauri Windows 建置與 NSIS（含 cloudflared 驗證）、Relay ARM64
  交叉編譯、Audience 瀏覽器 E2E、Tauri Desktop E2E（Windows，官方 tauri-driver +
  本機雙 Relay，見 `tests/desktop/`）、`cargo audit`。只驗證目前正式架構。
- **MSIX Build**（`.github/workflows/msix-build.yml`）：獨立 workflow，以 Microsoft WinApp CLI 打包 MSIX：x64（windows-latest）與 ARM64（windows-11-arm）各產出開發自簽套件（暫時身分；驗證內容並在 runner 上實際安裝/啟動/解除安裝）與正式身分未簽署套件（驗證套件內 manifest 身分）後上傳 artifact；失敗不影響 Rust CI 與 Release。此 workflow 與下方 Release 的 MSIX 附加檔案皆非 Microsoft 受信任簽章。
- **Release**（`.github/workflows/release-rust.yml`）：僅手動觸發。輸入版本必須同時等於
  Cargo workspace 版本、`desktop/package.json` 版本、`desktop/src-tauri/tauri.conf.json` 版本與 MSIX manifest 四段式版本；預設只產出未簽章產物
  （Windows NSIS、Linux ARM64 Relay binary，以及可選的開發自簽 MSIX）與 SHA256SUMS，`publish=true` 才建立
  GitHub Release（不自動建立版本標籤）。MSIX 建置失敗時仍照常發布 NSIS 與 ARM64 Relay（MSIX 僅成功時附加）；未核准前不要執行 publish。

## 資料儲存位置

- 設定與裝置資料：SQLite 檔案 `fan-interactify.db`，Windows 預設在
  `%APPDATA%\fan-interactify\`（可用環境變數 `FI_USER_DATA_DIR` 覆寫）。以 MSIX 套件安裝時 `%APPDATA%` 由系統虛擬化至套件資料區，與 NSIS 版並不互通、也不自動遷移；轉換前請備份上述資料夾，解除安裝 MSIX 也會移除其套件資料（詳見 [`docs/msix-store.md`](docs/msix-store.md)）。既有
  `userData.db` 的觀眾裝置紀錄會在啟動時匯入並備份（`legacy_*` 表），可在設定頁清除。
- 自訂應援物圖片：資料目錄內的 `waving-items/`（隨機檔名，PNG/WebP）。
- 主題偏好儲存在 WebView 的 `localStorage`（`fan-interactify-theme`）。
- Session、Token 與觀眾裝置狀態只存在記憶體：程式或 Relay 重啟後全部失效，需重新建立並換發 QR Code。

## 環境變數

桌面程式（開發機/本機覆寫）：

| 變數 | 用途 |
|---|---|
| `FI_USER_DATA_DIR` | 覆寫使用者資料目錄 |
| `FAN_INTERACTIFY_RELAY_URL` | 單一 Relay 節點覆寫（公開預設清單之外） |
| `FAN_INTERACTIFY_RELAY_URLS` | Relay 節點清單覆寫（逗號分隔） |
| `FAN_INTERACTIFY_RELAY_HOST_KEY` | 存取私有 Relay 時的身分密鑰（公開發行版不含共用密鑰） |
| `FAN_INTERACTIFY_BOOTSTRAP_URL` | Bootstrap 固定入口網址（見限制；未設定時 QR 直指 Primary） |

Relay（伺服器端 `RELAY_*`）：完整清單、systemd 與 Caddy 設定見
[`docs/relay-deployment.md`](docs/relay-deployment.md)。本機雙節點範例：先設
`RELAY_NODE_ID`、`RELAY_PEERS`、`RELAY_INTERNAL_SECRET`、`RELAY_CREDENTIAL_SECRET`
（兩節點一致）再啟動 `cargo run -p fi-relay`。

## Relay 部署與維護入口

正式部署手冊：[`docs/relay-deployment.md`](docs/relay-deployment.md)（建置 ARM64
產物、環境變數、systemd、Caddy、雙節點同步、健康檢查、部署與回復步驟、安全清單）。
每個節點部署後以 `curl https://<node>/health` 確認 `ok`、`nodeId` 與
`build.commit`（部署時由 `RELAY_BUILD_COMMIT` 注入 Git SHA）。

## 已知限制

- **P2P 為機會型最佳化**：WebRTC 直連需穿透雙方 NAT（目前只有免費 STUN、無 TURN），部分觀眾會協商失敗並自動改走 Relay；直連成功時觀眾可能得知主播網路位址。跨網路成功率與大規模資源量測尚待實機驗證（見 [`docs/p2p-plan.md`](docs/p2p-plan.md)）。
- **Bootstrap 固定入口未部署**：`audience/bootstrap.html` 程式已備妥，但尚未部署到固定網域；未設定 `FAN_INTERACTIFY_BOOTSTRAP_URL` 前，QR 直指 Primary，Primary 在被掃描前故障時觀眾頁面無法載入。
- **簽章狀態**：GitHub 的 NSIS 安裝包未經 Authenticode 簽章（SmartScreen 可能提示）；GitHub 附加的 MSIX 為暫時身分的開發自簽（非受信任簽章）；Microsoft Store 版**已上架**（[商店頁面](https://apps.microsoft.com/detail/9pc5v0cfmt98)，v2.0.0），由微軟重新簽章交付，是避開 Smart App Control 阻擋的正式管道；SignPath Foundation 簽章**尚未核准**。各來源差異見 [`docs/signing.md`](docs/signing.md)，MSIX/上架步驟見 [`docs/msix-store.md`](docs/msix-store.md)。
- **Quick Tunnel 為臨時連線**：免費且網址易變，不保證穩定度；觀眾人數多時建議使用 VPS 模式。
- **2.1.0 未正式發布、正式 VPS 未部署新版 Relay**：互動七模組目前僅在本機（Quick Tunnel 或本機雙節點 Relay）驗證完成；正式 VPS 仍為舊版 Relay，部署更新前不要宣稱正式 VPS 已可使用互動功能。Microsoft Store 版仍為 2.0.0。
- **容量上限**：本機 LiveState 最多 1000 位裝置、Relay 每 Session 中繼 1000 位、P2P 直連上限 500 人（設定上限）；實際上限受直播主機器與上行頻寬限制。
- **平台驗收程度**：Windows x64 有完整桌面 E2E 自動驗證；macOS（arm64/x64）、Linux（x64/arm64）、Windows ARM64 目前僅 CI 建置出安裝包並驗證產物，尚未在各平台實機完整操作驗收（三種連線模式、OBS 畫面皆同），Windows ARM64 的 Quick Tunnel 亦未實測（內含 amd64 版 cloudflared 以模擬執行）。macOS 安裝包未經 Apple 公證，Gatekeeper 可能阻擋第一次打開。
- **兩節點非多數決共識**：靠 epoch fencing 與 primary-only 寫入安全降級，不宣稱 quorum HA，細節見 [`docs/architecture.md`](docs/architecture.md)。

## 疑難排解

- 桌面程式白屏/無反應：安裝腳本與 WebView2 是否完整；查看終端機輸出。
- 3001/3002 連接埠占用：以 `netstat -ano | findstr :3001` 找出占用程式後關閉再重試。
- Quick Tunnel 沒有公開網址：打包版須確認資源 `bin/cloudflared.exe` 存在（重新執行下載腳本後重打包）；開發版執行 `node desktop/scripts/download-cloudflared.mjs`，也可改用 VPS 模式。
- OBS 沒有畫面：確認服務正在運行、來源網址為 `http://localhost:3001/interactionPage/?layer=sticks|qr`，並在瀏覽器來源按重新整理。
- 手機沒有反應：允許瀏覽器動作與方向權限（iPhone 需點允許）；確認手機與電腦皆有網路。
- VPS 模式失敗：先以 `/health` 確認每個節點可達與版本一致；私有 Relay 需設 `FAN_INTERACTIFY_RELAY_HOST_KEY`。
- 關閉視窗後程式還在：程式會留在系統匣，點圖示即可重新開啟；右鍵可結束程式。

## 安全與隱私注意事項

- QR Code 與公開網址內含本次工作階段的加入權杖（Token）：請勿把完整網址、QR Code 畫面或截圖公開分享給無關人士，換發/重啟服務即可使舊權杖失效。
- 請勿分享主播端 Token、私有 Relay 的 Host Key、完整 SDP 或 ICE Candidate 等連線資訊；回報問題時也不需要提供這些內容。
- P2P 直連模式下，連線雙方可能看到彼此的公網 IP 與網路位址；不希望暴露時可改用 VPS Relay 模式。
- 本專案未宣稱完成大型直播壓力測試、滲透測試或 DDoS 防護驗證；容量數字為設定上限，實際上限受主播機器、網路與 NAT 環境限制。
- 完整隱私政策見 [Privacy Policy](docs/privacy-policy.md)（<https://github.com/corn323/fan-interactify/blob/main/docs/privacy-policy.md>），涵蓋本機處理、P2P（可能暴露雙方 IP 與 Google STUN 連線）、VPS Relay、Quick Tunnel/Cloudflare、短網址服務與第三方服務的資料流、保存期限與刪除方式；政策內容與目前程式行為一致性以該文件為準。

## 問題回報

請至 [GitHub Issues](https://github.com/corn323/fan-interactify/issues) 回報，並附上：程式版本、作業系統、使用的連線模式（Quick Tunnel / VPS P2P / VPS Relay）、重現步驟與畫面截圖。請勿貼上含權杖的完整公開網址、私有 Relay Host Key、完整 SDP/ICE 內容或公眾無法合理取得的敏感資訊；必要時請以私下管道聯絡維護者（見下方作者資訊）。

## 專案結構

```text
Cargo.toml                 Rust workspace（crates/* + desktop/src-tauri）
crates/fi-protocol         線上協定（權威形狀）
crates/fi-core             核心：3001/3002 服務、LiveState、SQLite、Tunnel、QR、短網址
crates/fi-relay            Rust Relay（雙節點分片/故障轉移，ARM64 目標）
crates/fi-transport        主播端 VPS 傳輸與故障轉移策略
desktop/                   Tauri 2 + Svelte 5 桌面程式
  src/                     前端頁面與元件
  src-tauri/               Tauri 殼（window/tray/IPC），commands 轉呼叫 fi-core/fi-transport
  scripts/                 資源舞台化、cloudflared 下載與 Tunnel 驗證
audience/                  觀眾頁（audience.*、bootstrap.*、lightStick.png、favicon.ico）
interactionPage/           OBS 頁唯一來源（建置產生 liveStickInteractionPage/）
tools/simulator/           開發用方向感測器模擬器（由 3002 供應，非打包資源）
tests/browser/             Audience 瀏覽器 E2E（獨立 npm 專案）
tests/desktop/             Tauri 桌面 E2E（WebdriverIO + tauri-driver，本機雙 Relay；獨立 npm 專案）
docs/                      架構、協定、安全、Relay 部署、P2P 評估、簽章文件
```

## 作者

**玉米（corn323）** — contact@corn323.com · [個人網站](https://web.corn323.com) · [GitHub](https://github.com/corn323/)

早期開發協助者：[R靈](https://github.com/necro-wbj)（打包技術支援）、[嗡嗡](https://github.com/tony2265)（fanInteraction 頁面設計）、夜緋羽（螢光棒美術與測試）、CClemon（測試支援）、[夜花櫻](https://github.com/tinyYana)（測試支援）（初版）。

### 感謝您使用 Fan-Interactify，讓我們一起為直播帶來更多互動與樂趣！
