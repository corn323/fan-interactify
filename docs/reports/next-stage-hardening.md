# 下一階段加固報告（2026-12-14）

狀態定義：`PASS` 有完整實際測試證據；`IMPLEMENTED` 程式完成但缺少完整環境驗證；
`BLOCKED` 環境/外部條件無法完成；`NOT DONE` 本輪未做；`NOT APPLICABLE` 已確認不適用。
不得把 `IMPLEMENTED` 寫成 `PASS`。

## A. Git 狀態

- 開始 HEAD：`064bb6e310b942e91095c057c18682550ad95549`（與 GitHub 最新 commit 一致）
- 結束 HEAD：同上（依指示未 commit / push / tag / 改版號）
- 分支：`main`（追蹤 `origin/main`）
- 工作樹：開始時乾淨；結束時 20 個已修改檔案（全部未提交，待審查），無新增檔案（本報告除外）
- 修改檔案：
  - 程式：`audience/audience.js`、`crates/fi-core/src/app_service.rs`、`crates/fi-core/src/servers.rs`、`crates/fi-core/src/tunnel.rs`、`crates/fi-core/tests/integration.rs`、`crates/fi-protocol/src/lib.rs`、`crates/fi-relay/src/app.rs`、`crates/fi-relay/src/internal.rs`、`crates/fi-relay/src/ratelimit.rs`、`crates/fi-relay/src/ws.rs`、`crates/fi-relay/tests/security.rs`、`crates/fi-transport/src/lib.rs`、`desktop/src-tauri/src/lib.rs`、`tests/browser/audience-negotiation-test.mjs`
  - 文件：`docs/isolated-rust-relay-deployment.md`、`docs/p2p-plan.md`、`docs/protocol.md`、`docs/relay-deployment.md`、`docs/reports/release-candidate-hardening.md`、`docs/security-model.md`、本報告
- 專案根目錄無 `AGENTS.md`（已確認不存在）。

## B. CI 修復（Linux port 清理 flake）

- **原始證據**：Run #10（`49264828049`）Ubuntu job 於 `integration.rs:365` 失敗
  （`shutdown()` 返回後 3001/3002 仍可連線）。同一 run 以 `gh run rerun --job`
  重跑該 Ubuntu job **通過** → 此為時序性 flake，非確定性失敗。Desktop E2E / NSIS
  在原 run 為 CANCELLED（未證明失敗），本輪已在本機另行完整驗證（見下）。
- **根因調查與排除**：
  - 在 VPS1 以 Python socket 實測 Linux 語意：listener 關閉後新連線立即被拒絕，
    已接受連線或 bare probe 連線在場也不會讓埠「看起來仍在監聽」→ assert 當下
    必有真正的 listener fd 未關。
  - CI log 時間序顯示 lifecycle 測試 panic 後，下一個測試隨即成功綁定 3001/3002
    → 該 listener 在 <~1 秒內自行消失，指向「shutdown 返回時尚有背景 task 未結束」。
  - 程式稽核找到三類與此吻合的結構弱點（無法在本機 Linux 重現出單一確切 holder，
    故根因歸屬為此類別而非單一行號）：(1) Tunnel supervisor 為 fire-and-forget
    `tokio::spawn`，退出依賴 200–250ms 輪詢 tick，`stop()` 返回時它可能仍在結束中；
    (2) 本機 servers 僅以 `abort()` 停止、無 graceful serve 完成路徑，`JoinError`
    被 `let _ =` 吞掉；(3) `server_tasks` 以整表覆寫註冊，舊 generation 的
    JoinHandle 若存在會被靜默 detach。另 integration tests 使用固定 3001/3002，
    與同機其他程序有埠衝突面（`serial_guard` 僅保護同一 test binary）。
- **修改內容**（`crates/fi-core`）：
  - Servers 改為 graceful shutdown：每代 server 共用一個 watch 訊號，
    `axum::serve(...).with_graceful_shutdown(...)`；`stop_server_tasks` 先發訊號
    並限時 await（2s/task），逾時才 abort 並仍 await；JoinError 不再被吞（warn log）。
  - Server task 註冊改為「先 terminate 舊 generation 再註冊新 generation」，
    並在覆寫時 warn；snapshot task 同時監看 shutdown 訊號。
  - TunnelManager 追蹤所有 supervisor JoinHandle；`stop()`/`shutdown()` 在殺
    child 後 drain 並限時 await 全部 supervisor（abort 兜底），pumps 覆寫前先結束舊 pumps。
  - Ports 可注入：`AppPaths.public_port/local_port`（正式預設仍 3001/3002，
    `0` = ephemeral）；實際 bind 埠寫回 `ServiceState`/`ServerCtx`，Tunnel 目標
    埠同步。桌面端傳入常數埠，行為不變。
- **新增測試**：integration tests 全面改用 ephemeral ports（不再綁固定埠）；
  失敗訊息逐埠列出（哪個埠未釋放、service state、Unix `ss -ltnp` / Windows
  `netstat -ano` 擁有者提示）；新增 `start_racing_shutdown_settles_with_no_listeners`；
  既有測試補 tunnel restart 後 ports/child 與 start→stop→start、重複 stop/shutdown、
  start+stop 競態、VPS 模式 rollback 後 shutdown 覆蓋。
- **本機結果**：Windows `cargo test -p fi-core` integration 3/3、tunnel_fake 13/13
  多輪重複通過（含完整 core suite，見 §G 測試表）。
- **Linux 是否成功重現**：`BLOCKED`（本機無 WSL distro / Docker；未為測試在正式
  VPS 安裝工具鏈）。修復已消除上述三類 detached-task 類別並留下逐埠診斷，
  **Linux CI 需在使用者 push 本輪修改後重新驗證**才能宣稱 PASS。
- **Port 是否能確實釋放**：Windows 本機為是（stop/shutdown 後立即拒絕連線，best-effort
  graceful + abort fallback 並 await 到 task 結束）；Linux 待 CI 複驗。
- 狀態：**IMPLEMENTED**（程式與本機證據完成；Linux CI 複驗待 push）。

## C. P2P（negotiationId 完整性）

- **完整性**：Offer/Answer/ICE/Fallback 四訊號皆綁定 negotiationId。Host 對
  ICE/Fallback 以 live id（或已終止時的 last-accepted id）判 stale；Audience 對
  Host 的 Answer/ICE/Fallback 同邏輯。
- **Offer 亂序風險（已確認存在並修復）**：舊版 Offer 豁免 stale 檢查且無排序資訊，
  延遲舊 Offer（relay failover / 雙節點亂序）在新 Offer 之後抵達時會覆蓋 live
  generation、關閉新 peer、以舊 id 回 Answer（Audience 丟棄後逾時重試/fallback）。
  同 id 重複 Offer（雙節點投遞）亦會重建 peer 並二次回 Answer。修復：
  Audience id 改為 `<epochMs>-<counter>-<random>` 可排序前綴；Host 新增
  per-client `negotiation_seen`（最後被接受 id + 最大排序鍵，活至 epoch 結束）與
  Offer 閘門：完全重複 → 丟棄；排序鍵不新於已接受最大 → 丟棄。UUID 無序 id 僅有
  完全重複抑制。ClientLeft/epoch 重建會重置閘門記憶（舊 lifecycle Offer 無法
  污染重加入的 client；同 epoch 內依排序鍵判定）。
- **過期訊號處理**：present-but-malformed id（trim 後空 / >64 字元）新增
  `SignalData::has_invalid_negotiation_id()`，Host 與 Audience 皆直接丟棄，
  不再退回 legacy「套用至目前協商」。真正缺席 id 才走 legacy。
- **Legacy compatibility**：協定形狀層有雙向證據——舊 JSON fixtures 於新版解析、
  新版 `None` 不輸出欄位、舊版 struct 形狀（本地模擬）可讀新版 frame（未知欄位忽略）。
  實際舊版 binary 互通未執行 → **IMPLEMENTED**（不得宣稱完整互通 PASS）。
- **新增測試**：`negotiation_id_order_key_parsing`、`offer_gate_duplicate_and_out_of_order`、
  `malformed_negotiation_id_signals_are_dropped`、
  `delayed_duplicate_and_old_offers_do_not_rebuild_peer`（走完整 on_offer 並觀察 wire）、
  fi-protocol malformed/legacy fixture 與 old-shape 測試、Audience scenario 3
  （malformed id 丟棄）與 id 前綴格式斷言。`p2p-webrtc` 46/46 通過；Desktop E2E
  真實 P2P DataChannel 直連通過（見測試表）。
- **仍未驗證**：舊版實際 binary 互通、跨 NAT/手機 4G-5G 的 P2P 成功率、真實網路
  延遲下的舊封包亂序（以狀態機測試取代）、同毫秒重載下排序鍵歧義的殘餘風險
  （同鍵不同 random 時 incumbent 勝出，真重試會 mint 較新鍵）。

## D. Relay 安全（第二輪）

- **新增/修正防護**：
  1. `X-Forwarded-Proto` 與 XFF 統一信任：僅 `RELAY_TRUST_PROXY=true` 且直連 peer
     為 loopback 時採信，且白名單 `http|https`；Host 標頭截為裸 authority。
     （修復原先 XFP 不驗 peer、任意 token 寫入 join URL 的不一致）
  2. RateLimiter 全表 sweep 節流（≤1 次/秒）：滿載（50k keys）時拒絕新 key，
     避免 IP churn 把 O(n) retain 變成持鎖 CPU 放大；既有 key 不受影響。
  3. Client 容量複檢：WS 插入時於同一鎖臨界區複檢 session 上限（修 upgrade 階段
     檢查的併發 overshoot 競態）。
  4. Session 刪除/過期後，存活 host/client socket 於下一個入站幀關閉
     （不再留 ghost task/額度至 pong deadline）；廣播路徑丟棄計入 `droppedFrames`。
  5. Internal sync：session insert 受 `max_sessions` 約束（429 並誠實降級）、
     asset sync/fetch 受 `max_asset_bytes` 約束。
  6. `RELAY_HOST_KEY` 未設定時啟動警告（session 建立未經認證僅受限流約束）。
- **Connection accounting**：既有「拒絕不洩漏」修復維持；新增 per-IP 連線上限
  拒絕→計數不變→釋放後可重連、session 容量 429、刪除後 sockets 關閉且歸零的整合測試。
- **Rate limit**：新增 limiter 單元測試（window/limit/max_keys/sweep 恢復）。
  預設值未改（handshake 3000/60s/IP、connect 1500/60s/IP），200 人場次不受影響。
- **Proxy trust**：XFF/XFP 同規則 + 單元測試；未唯讀檢查 Caddy 實際設定
  （本輪未登入讀取 Caddyfile，維持 trust=false 的 loopback 隔離部署）。
- **DoS 測試**：`crates/fi-relay/tests/security.rs` 新增 4 項（per-IP 上限記帳、
  session 容量、malformed 幀不楔住、刪除 session 關閉 sockets），共 7/7 通過；
  既有半開/洪水/洩漏測試維持通過。
- **尚存限制**：單一 NAT 共用 IP 的公平性（connect 1500/min/IP）未變；idempotency
  併發重複請求可能建兩個 session（受建立限流約束）；socket task 若 panic 計數無
  RAII 兜底（無已知 panic 路徑）；L3/L4 體積攻擊仍無上游防護（見 G）。

## E. VPS1 隔離測試（ARM64 Rust Relay 實機）

- **是否部署**：是。VPS1（`relay.corn323.com` / 129.225.217.66，Oracle A1 ARM64）
  已建立隔離環境：`/opt/fan-interactify-rust-test/`、`fanrelaytest` 系統使用者、
  `/etc/fan-interactify-rust-test.env`（0600、獨立隨機 internal/credential secrets，
  未輸出內容）、`fan-relay-rust-test.service`（systemd sandbox：NoNewPrivileges、
  PrivateTmp、ProtectSystem=strict、ProtectHome、RestrictAddressFamilies 等）。
  部署前置全數複驗通過（正式 service active、8787 health commit `2534457…` 未變、
  18787 空閒、三項目標皆不存在）；未修改 Caddy/DNS/VCN/防火牆/正式 env。
- **Binary**：GitHub Actions Run #10 artifact `fi-relay-linux-arm64`，
  commit `064bb6e310b942e91095c057c18682550ad95549`，
  SHA256 `986bf1641873959ba878ec2ebdba90ff89f71ff3869a84ec922f3b83f00f1ddd`
  （本機下載後與 VPS `/tmp` 複驗一致；`file`：ELF ARM aarch64）。
  注意：此為 CI artifact 的 commit，本輪工作樹的安全修復**不在**此 binary 內。
- **Service/Port/Health**：active；僅 `127.0.0.1:18787`（`ss -ltnp` 確認，
  未暴露公網）；`/health` ok，`build.commit=064bb6e…`，RSS 約 10–13MB（基線）。
- **功能驗證**：經 SSH tunnel 完成 session 建立、credential 發行、host/client WS
  連線、motion 批次送達 host、雙向 signal、clientLeft、計數歸零（腳本全 PASS）；
  `systemctl stop/start` graceful（log `fi-relay shut down`、port 釋放）；
  SIGKILL 後 `Restart=on-failure` 自動重啟（NRestarts=1）。
- **負載（受控，逐步）**：
  - 經 SSH tunnel（Windows bench）：50 clients 50/50 exit 0；100 clients 100/100 exit 0。
  - 經 SSH tunnel 200 clients 兩次：181/200、182/200，失敗為 tunnel 連線風暴的
    IO `connection refused`（非 relay 429/5xx），elapsed ~65s，relay droppedFrames=0。
  - **VPS 本機 loopback 直連**（Python stdlib WS 載入器，排除 tunnel 瓶頸）：
    200 clients **200/200 connected、0 errors**，host 見 200 joins，
    15 秒內 190 batches / 29,800 events（聚合後），結束後 connections/clients 歸零、
    droppedFrames/Motions=0、RSS 12.8MB。每次結束後正式節點 health 正常、load 低。
- **正式 Node Relay 是否受影響**：否。全程 `fan-relay.service` active、
  8787 health/commit/uptime 連續、sessions/clients 維持 0；未停止/重啟/改設定。
  VPS2 僅唯讀確認（active + health 正常、18787 空閒、無隔離環境）。
- 隔離服務保留運行供下一輪測試（仍僅 loopback）。移除方式見
  `docs/isolated-rust-relay-deployment.md` §5。
- 狀態：**PASS**（隔離環境；正式流量切換不在本輪範圍，維持 NOT DONE 且需另行核准）。

## F. Quick Tunnel

- **fake 測試**：`crates/fi-core/tests/tunnel_fake.rs` 13/13 通過（含上一輪修復：
  非 online 不保留舊 URL、OBS `/live` URL 推送、短網址/QR 一致性單元測試通過）。
- **打包 binary**：`desktop/resources/bin/cloudflared.exe` SHA256 =
  `D0E5EA55D46D0D28E5B55029F5A960B08751594634EB75E43652AEEB0082BCBA`，與釘選一致。
- **真實網路**：本輪以打包 cloudflared 對本機靜態伺服器執行**一次**真實
  Quick Tunnel：成功取得 `https://…trycloudflare.com` 網址並完成邊緣註冊
  （QUIC connIndex 註冊、precheck 全 pass），未再出現 429。擷取網址後即終止
  （尊重「不大量重試」），未額外經公開 URL 抓取頁面內容。
  狀態：**PASS（provisioning + 邊緣註冊）**，公開 URL 內容端到端抓取未做（誠實註記）。
- **QR/OBS 一致性**：單元測試覆蓋同 URL 不換 QR、換 URL 短網址失效、down 時
  join URL 消失、OBS url 幀序列；Desktop E2E 含 `qr.svg on 3002` 與 UI stop 後 QR 消失。
- **真人驗收流程（Windows）**：
  1. 安裝新版後啟動桌面程式，選「一般模式 (Quick Tunnel)」並啟動服務。
  2. 等待狀態 online，確認設定頁 QR 與 OBS 來源（`http://localhost:3001/interactionPage/`）QR 相同且可掃描。
  3. 手機掃描加入，傾斜手機確認螢光棒即時擺動；按「產生短網址」確認 QR 不變、短網址可加入。
  4. 停止服務再啟動，確認網址已換、三處（設定頁/OBS/短網址目標）一致一致、舊網址失效。
  5. 斷網再恢復，確認不顯示舊加入網址且重新 online 後才恢復。
  6. 關閉桌面程式，確認 cloudflared 程序已結束、本機 3001/3002 釋放。

## G. 尚未完成事項

- 跨 NAT P2P 成功率、手機 4G/5G、真實手機加入：**NOT DONE**（無實機/網路樣本）。
- 舊版 binary 實際互通：**IMPLEMENTED**（僅協定形狀證據）。
- Linux CI 複驗本輪修改：**BLOCKED** 待使用者 push 後 CI 執行（診斷已備）。
- 真實 Quick Tunnel 公開 URL 內容端到端：**IMPLEMENTED**（provisioning/註冊已 PASS）。
- 24h soak、公網 200 人實測：**NOT DONE**（本輪僅 loopback/tunnel 受控負載）。
- L3/L4 DDoS 上游防護：**NOT DONE**（需付費 anycast/隱藏源站等產品決策）。
- VPS 防火牆修正（IPv6 空規則、rpcbind 111、SSH 限速）：**NOT DONE**（僅提案，
  需另行核准並挑低峰時段；本輪未更動）。
- Windows 真人 GUI 驗收（安裝版完整漫步）：**NOT DONE**（自動化 E2E 50/50 通過，
  但非真人逐項操作；流程見 F）。
- 正式流量由 Node Relay 切換至 Rust Relay：**NOT DONE**（需隔離長穩 + 核准）。

### 測試總表（本輪實際執行）

| 項目 | 結果 |
|---|---|
| `cargo fmt --all --check` | PASS |
| `cargo clippy` core crates + desktop + `p2p-webrtc`（-D warnings） | PASS |
| `cargo test` fi-protocol/fi-core/fi-relay/fi-transport | PASS（integration 3、tunnel_fake 13、relay security 7、relay integration 8 等全過） |
| `cargo test -p fi-transport --features p2p-webrtc` | PASS（46） |
| `cargo audit` | PASS（0 vulnerabilities；3 allowed unmaintained warnings，既有） |
| Desktop `npm run check` / `npm run build` | PASS（0 errors / 0 warnings） |
| `node tests/browser/audience-negotiation-test.mjs` | PASS（3 scenarios） |
| Audience failover E2E（Chromium + 雙 Rust relay） | PASS 16/16 |
| Desktop E2E（Tauri + 真實 P2P） | PASS 50/50 |
| NSIS build + 靜默安裝/啟動/卸載 | PASS（19.85 MiB，cloudflared.exe 入安裝目錄且大小一致） |
| ARM64 CI artifact → VPS1 實機 | PASS（見 §E） |
| 真實 Quick Tunnel | PASS（provisioning/註冊；見 §F 註記） |
