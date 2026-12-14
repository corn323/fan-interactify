# Release Candidate 加固報告（2026-12-14）

狀態定義：`PASS` 有測試/實機證據；`IMPLEMENTED` 程式完成但缺完整環境驗證；`BLOCKED` 環境/權限阻礙；`NOT DONE` 本輪未做；`NOT APPLICABLE` 確認不需要。

> **後續更新（同一天，下一階段）**：本報告之後的修復與驗證（Linux CI port 釋放 flake 的結構性修復與 ephemeral ports、P2P Offer 排序/重複閘門、Relay 第二輪資安修復、VPS1 隔離 ARM64 Rust Relay 實機部署與 200 人 loopback 驗證、真實 Quick Tunnel 成功）彙總於 [`next-stage-hardening.md`](next-stage-hardening.md)。若內容與本報告衝突，以較新報告為準；本報告的歷史數字（如「ARM64 BLOCKED」「隔離環境不存在」）已由新報告取代。

## 0. 執行摘要

- 開始時 HEAD = `73f6c4ecb6f20c2792972321f05d1683c3040488`（main，工作樹乾淨），與上輪 CI 綠燈 commit 一致。結束時 HEAD 不變（依指示未 commit/push），變更全在工作樹，共 15 個已修改檔案 + 3 個新增檔案（見 §9）。
- 最高優先級三項皆有程式與測試：P2P `negotiationId` 協定（Rust + Audience 雙端、含舊版相容路徑）、Quick Tunnel/QR/OBS 一致性修復、Rust Relay 資安限流與資源修復。
- VPS 兩台完成唯讀稽核（SSH 實機指令，見 §6）；正式 Node Relay 健康運作中；隔離 Rust 環境**不存在**，依指示未擅自建立，改備可執行部署腳本（§7 / `docs/isolated-rust-relay-deployment.md`）。
- 真實 Quick Tunnel 被 Cloudflare 上游回 429（rate-limited），ARM64 本機無交叉 gcc 且無法在 VPS 實跑，兩項列 BLOCKED 並附證據。
- 指定 skills（careful-coding、engineering-security-engineer 等 10 項）於本機皆未安裝（僅 codexhost-delegation、develop-web-game、find-skills）；依指示未重新安裝，僅記錄。

## 1. 核心項目狀態總表

| 項目 | 狀態 | 證據 |
|---|---|---|
| Quick Tunnel 程式生命週期（啟動/逾時/重連/清理/防重複） | PASS | `crates/fi-core/tests/tunnel_fake.rs` 13 項 fake-cloudflared 測試全過（immediate/delayed/silent-timeout/early-exit/url-then-exit/stop-during-startup/noisy-flood/duplicate-start/stop-start-race/shutdown-terminal/spawn-failure/CREATE_NO_WINDOW 靜態守衛） |
| Quick Tunnel 真實外部網路 | BLOCKED | 真實 cloudflared 啟動後 provisioning 回 `429`（§3.2） |
| QR Code 設定頁/OBS/實際加入網址一致 | PASS（OBS 即時推送已實作） | `tunnel_url_change_keeps_qr_obs_and_short_url_consistent` 測試：同 URL 不變、換 URL 短網址失效+QR 換碼、down 時 join URL 消失、OBS url 幀序列正確；桌面 E2E `qr.svg on 3002` PASS |
| P2P new↔new negotiationId 完整性 | PASS | fi-protocol 協定測試、fi-transport 42 測試（含 webrtc-rs 互通驗證 Host 回顯 id）、`tests/browser/audience-negotiation-test.mjs` 行為測試、桌面 E2E 真實 P2P 直連 PASS |
| P2P 新舊相容 | IMPLEMENTED | serde 形狀測試（舊 JSON 解析、新版 None 不輸出欄位）+ Audience legacy 情境測試；未以 *實際舊版 binary* 互通（邏輯層證據，未跑舊 build） |
| Relay Fallback 不受舊訊號污染 | PASS | `stale_negotiation_fallback_does_not_kill_new_negotiation` 等測試 |
| Rust Relay 資安/限流/資源 | IMPLEMENTED | 程式 + `crates/fi-relay/tests/security.rs` 3 項整合測試 + 本機 bench；**未部署 VPS**（§5、§7） |
| VPS 兩台實際狀態 | PASS | SSH 唯讀稽核全數完成（§6） |
| VPS 安全修正 | NOT DONE（已提案） | 發現 v6 防火牆空規則、rpcbind 111 等，屬正式環境變更，本輪只提案未執行（§6.3） |
| DDoS 防護 | IMPLEMENTED（L1）/ NOT DONE（L3） | §8 分層結論 |
| 200 人連線 | PASS（本機 WS 負載） | 50/100/200 bench，200 人兩次 200/200、10/s motion、dropped=0、RSS 穩定（§4）；非 VPS、非真實手機/NAT |
| ARM64 | BLOCKED | 本機缺 `aarch64-linux-gnu-gcc`、無 WSL distro；VPS 未部署故未實跑（§4.3） |
| 效能數據 | IMPLEMENTED | bench RSS/latency 數據（§4）；無前後對照的嚴格 A/B |
| Windows 安裝程式 | PASS | NSIS 建置成功 + 靜默安裝→啟動→同版覆蓋→卸載循環（§4.4）；未做人工完整 GUI 漫步 |
| 長時間 soak（24h） | NOT DONE | 僅短時 bench；soak 指令備於隔離部署文件 §4 |

## 2. P2P negotiationId（任務 1）

### 2.1 流程追蹤結論（先確認後修改）

- Audience 是協商發起端：welcome 且 hostOnline 後建立 RTCPeerConnection、createOffer、送 offer/ICE，12s 逾時、最多 2 次重試後以 `fallbackDone` 單次切換 Relay 並通知 Host。
- Host（fi-transport answerer）原本只在內部以 generation 追蹤；Audience 的 Fallback 在線格上沒有身份，Host 只能綁定**收到當下**的 generation——舊協商的延遲 Fallback 因此可能誤殺新協商（Host 端 fallback 分支註解亦自承「wire signal carries no generation」）。
- Host→Audience 同理：過期的 host Fallback 會無條件 `switchToRelay`，過期 Answer 會被 `setRemoteDescription` 套到新 PC。

### 2.2 設計與實作

- `SignalData` 四變體各加選填 `negotiationId`（`Option<String>`，serde default + skip_serializing_if=None）：Offer/Answer/ICE/Fallback（`crates/fi-protocol/src/lib.rs`），附 `negotiation_id()` 正規化（trim、空/>64 字元視同無）與 `is_stale_for()`、`kind_str()`。
- Audience 每嘗試 mint 一個 id（randomUUID 優先，退回時間+計數+隨機），offer 與其 ICE、放棄時的 Fallback 都攜帶（pendingFallback 改為完整 signal 物件）；收到與目前 id 不符的 Answer/ICE/Fallback 直接丟棄；缺 id 的 legacy 訊號照收（`audience/audience.js`）。
- Host 在 `ClientLifecycleRegistry` 新增 `negotiation_ids`，與 generation 同進同退（begin/end/invalidate/shutdown/終止/fallback 皆同步）；分發層統一丟棄過期 ICE/Fallback（Offer 除外）；Answer 與 PeerHandler ICE 回顯該 generation 的 id；peer-cap 的 pre-generation fallback 由 offer 透傳 id 回顯（`crates/fi-transport/src/lib.rs`）。
- Relay 只是透傳 `SignalData`（serde 未知欄位忽略），新版欄位對舊版 Host/Audience 皆安全。

### 2.3 相容性

| 組合 | 行為 |
|---|---|
| 新↔新 | 完整防護：過期 Answer/ICE/Fallback 丟棄 |
| 新 Host + 舊 Audience | 舊端不送 id → legacy 綁定目前 generation；Host 回應不帶 id |
| 舊 Host + 新 Audience | 舊 Host 忽略新欄位照常協商；其無 id 回應被新 Audience 接受（不可證明過期，退回 peerToken 守衛） |
| 舊↔舊 | 原行為 |

驗證情境覆蓋：舊 Answer/ICE/Fallback 延遲（Audience 行為測試 + Host registry/處理測試）、Audience 重加/快速重連（peerToken + lifecycle epoch 既有機制 + id 隨 closePeer 失效）、Host 主動新協商（新 offer 定義新 id）、P2P 失敗回 Relay（matching fallback 路徑）、舊新互通（§1 表格中 IMPLEMENTED 者除外）。`docs/protocol.md` 已新增 negotiationId 章節與矩陣，`docs/p2p-plan.md` §7/§9 同步。

## 3. Quick Tunnel 與 QR（任務 2）

### 3.1 程式稽核

- cloudflared 定位：Tauri 殼依序找 bundle 資源 `bin/cloudflared(.exe)` → repo fallback → PATH 裸名；正式打包經 `prepare-resources.mjs` SHA256 釘選驗證（本輪 NSIS 建置實測輸出 `cloudflared verified sha256=d0e5ea55d46d…`）。Windows spawn 與 taskkill 皆設 `CREATE_NO_WINDOW` 且 stdio 保持 piped（fake 測試含靜態守衛）。
- TunnelManager 本身的生命週期保證（逾時 deadline、持續排空 pipe、有界 log ring、generation 防舊 supervisor、terminal shutdown、二段 killTree）經 13 項 fake 測試全過，含「無法啟動」新案例。
- 發現並修復兩個 URL 一致性缺口：
  1. `handle_tunnel_update` 原本只在 `disabled` 清 `ctx.public_url`，`reconnecting/error/starting` 時底層仍服務舊 join URL（設定頁 QR 已隱藏、OBS/QR 卻可能是舊碼）。改為非 online 一律清 URL、失效短網址，並經單一寫入點 `set_public_url` 同步清 QR cache 與推送 OBS（`crates/fi-core/src/app_service.rs`）。
  2. OBS `/live` 從未收到 URL 變更推送（server 從不送 `type:"url"` 幀，obs.js 的處理支路形同虛設），OBS QR 只能靠重連或 10 分鐘輪詢，Tunnel 換網址時與設定頁不一致長達數分鐘。LiveState 新增 url 訂閱/發布，`/live` socket 新增 url 分支；OBS 收到後既有邏輯即重載 `/qr.svg`（`live_state.rs`、`servers.rs`）。順帶修剪斷線訂閱者（snapshot 與 url 兩種註冊表原本都不修剪，OBS 重連會無限累積）。
- 短網址與 QR：現行實作 `generate_short_url` 只以 `get_join_url()` 為 target，不觸碰 QR cache/公開 URL，前端收到狀態後也不 refreshQr——「產生短網址不應換 QR」已成立，本輪以一致性測試明確鎖定（同 URL 重發 online 不失效短網址、QR 位元組不變）。
- OBS 的 `/qr.svg` 與設定頁 QR 皆由同一 `ctx.join_url()` 派生，單一來源不變。

### 3.2 真實 Tunnel 驗證（BLOCKED 證據）

以打包 cloudflared 直接執行 `tunnel --url http://127.0.0.1:3001 --no-autoupdate`，輸出：

```text
INF Requesting new quick Tunnel on trycloudflare.com...
quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed
```

`desktop/scripts/verify-tunnel.mjs` 亦同樣以 cloudflared 退出作結。結論：本機網路/IP 被 Cloudflare 暫時限流，**實際公開網址驗證未完成**；建立失敗時程式的錯誤呈現路徑由 fake 測試覆蓋（early-exit 錯誤訊息路徑），不冒充通過。

## 4. 壓力、ARM64 與安裝驗證（任務 7 部分）

### 4.1 Relay 本機壓力（release binary，loopback，bench harness）

環境：本機 release `fi-relay`（127.0.0.1:18787）+ `examples/bench`（每 client 10 motion/s，50ms batch 聚合）：

| clients | connected | motions sent | host events | latency p50/p95/max | dropped | RSS (idle→after) | exit |
|---|---|---|---|---|---|---|---|
| 50 | 50/50 | 4,600 | 4,618 | 31/61/63 ms | 0/0 | 8.0→10.2 MB | 0 |
| 100 | 100/100 | 9,200 | 9,242 | 31/62/63 ms | 0/0 | →10.5 MB | 0 |
| 200（初測） | 147/200 | 13,524 | 13,589 | 31/62/64 ms | 0/0 | →10.8 MB | 2（53×429） |
| 200（修正後 ×2，15s） | 200/200 | 27,600 | 27,686 / 27,679 | 32/62/65、31/60/64 ms | 0/0 | →10.8 / 11.1 MB | 0 |

初測 200 的 53 個 429 已定位為新加的 handshake limiter 預設（300/min/IP）無法容納同 IP 多輪加入風暴；預設改為 3000/min/IP 後兩次滿連線。結束後 `connections` 均回到 0（清理有效）。此為「本機 WebSocket 負載」證據，不代表 VPS 容量或真實觀眾：bench client 與 relay 同機、無網路 RTT、無瀏覽器 WebRTC。CPU 採樣未取得（health 無 CPU 欄位），不宣稱 CPU 結論。

### 4.2 長時間測試

未執行 24h soak（NOT DONE）。短時多輪 bench 後 RSS 無單調增長跡象、連線歸零；soak 執行方式已寫入 `docs/isolated-rust-relay-deployment.md` §4。

### 4.3 ARM64

- 本機：`aarch64-unknown-linux-gnu` target 已安裝，但缺 `aarch64-linux-gnu-gcc`（cc-rs 找不到交叉編譯器而失敗）；WSL 無任何已安裝 distro。**交叉編譯本機 BLOCKED**。
- VPS：隔離環境不存在（§7），未在 ARM64 實機執行。結論：**既無本機 cross-compile 證據、亦無實機執行證據**；CI 的 relay-arm64 job 在 push 時會覆蓋交叉編譯，但本輪不宣稱通過。

### 4.4 Windows 安裝程式

- `npm run tauri build -- --bundles nsis`：成功，產物 `Fan-Interactify_2.0.0_x64-setup.exe`（19.84 MiB），prepare 階段驗證 cloudflared SHA256。
- 靜默安裝（exit 0）→ 安裝目錄含主程式、cloudflared.exe（55,584,112 bytes）、uninstall.exe → 啟動後主視窗標題 `Fan-Interactify` 正常處理中 → 同版覆蓋安裝 exit 0 → 靜默卸載 exit 0、目錄清除。
- 未做：人工完整 GUI 漫步（啟動服務/Quick Tunnel/VPS 模式切換）在實機安裝版上的逐項操作；桌面 E2E（50/50，含 P2P）係以 release exe 在自動化中驗證。

## 5. Rust Relay 資安與流量控管（任務 3）

### 5.1 發現並修復

1. **連線額度洩漏（高危）**：`/signal` 先計數（total/per-IP）才在 role handler 驗證 token/credential；401/容量拒絕直接回 HTTP 錯誤，所有 decrement 只在 socket task 結束時執行。未授權洪水即可永久吃光 5000 連線預算（DoS）。修復：握手限流前置、role handler 回非 101 時由入口統一歸還額度（client/host 共用）；host-per-IP 超限拒絕路徑亦正確歸還。
2. **無握手限流**：新增 per-IP `RELAY_HANDSHAKE_*`（預設 3000/60s，理由見 §4.1：須容納單一 NAT 的 200 人加入風暴）於認證前攔截洪水。
3. **X-Forwarded-For 盲目信任（與文件矛盾）**：原碼 trust_proxy=true 時取**最左** entry 且不論 peer 來源。直連部署時任意人可偽造首位址規避 per-IP 限流/嫁禍。改為：僅 loopback peer（同機 Caddy）才採信、只取**最右**合法 IP entries，與 `relay-deployment.md` 原本聲明一致。
4. **IP 計數表無界增長**：ip/host-ip map 到 0 不刪條目，隨歷史地址無限增長；改為歸零刪除（`bump_ip` 與拒絕路徑）。
5. **半開連線無逾時**：原本只單向 ping、沒有 pong deadline，死 peer 可長期佔額度。新增 inbound-activity deadline（30s ping / 90s 無任何幀關閉，可設定整定），host/client 迴圈皆然。
6. **丟棄不可觀測**：有界佇列滿載的靜默丟棄新增 `droppedFrames` 計數與 health 欄位（additive）。
7. **無優雅關閉**：main 新增 SIGTERM/Ctrl-C graceful shutdown（systemd stop 不再粗暴斷線）。
8. **日誌面**：稽核 relay 全部 tracing 點，不記錄 token/credential/SDP/ICE；無需新增遮罩層。host 訊息已有 20k/s limiter；client 60/5s 軟限+4× 硬關維持原行為；signal/ws 訊息上限 16KB、event 2KB 維持；channels 有界（256/1024）且 try_send 背壓維持。

### 5.2 測試證據

- 單元：`xff_only_trusted_from_loopback_peer_and_rightmost_wins`、`xff_ignored_for_direct_peers_and_when_proxy_trust_off`。
- 整合（spawn 真實 binary，`crates/fi-relay/tests/security.rs`）：12×偽 credential + 6×錯 host token 後 `connections==0`；握手限流觸發 429；raw-TCP 半開 host 在 pong deadline 內被關且額度回收。
- 既有 8 項雙節點整合測試仍全過。

### 5.3 未改動/保留限制

- 預設數字皆在 `config.rs` 依 `RELAY_*` 統一整定，未散落。
- `RELAY_CONNECT_LIMIT`（1500/min/IP，認證後）維持：需有效 join token 才能消耗，單一 NAT 超過 1500 人/分鐘加入才會受影響（產品目標 200–500 不受影響），但誠實記錄為大場次共用 IP 的殘餘限制。
- 房間 ID 為 32-byte 隨機 token 的 hash 儲存，clientId 24-hex 隨機，會話授權維持既有模型（不新增帳號）。

## 6. VPS 稽核（任務 4，唯讀，2026-12-14 約 01:56 UTC 時點）

以 repo 本地 `ssh about/` 金鑰（未輸出內容、未入 git）以 `ubuntu` 使用者登入，僅唯讀指令，未停止/重啟/修改任何服務、設定或防火牆。

### 6.1 兩台共通事實

| 項目 | VPS1 `relay.corn323.com`（129.225.217.66，a1-osaka） | VPS2 `relay2.corn323.com`（161.33.39.213，a1-osaka-2） |
|---|---|---|
| 規格 | ARM64、2 OCPU、11 GiB、45G 磁碟已用 3.0G（7%） | 同左 |
| Uptime/load | 1d 8h，load ~0.09 | 1d 2h，load ~0.05 |
| 記憶體 | 654Mi used / 11Gi available（無 swap） | 672Mi used |
| 正式服務 | `fan-relay` active（Node `/opt/fan-interactify/server.cjs`，user fanrelay）、`caddy` active、NRestarts=0 | 同左 |
| Health（127.0.0.1:8787 與公開 https 一致） | ok，commit `2534457…`，uptime ~19.8h，RSS ~97MB，sessions/clients 0，capacity 30/1000/500/5000/1500 | ok，同 commit，RSS ~92MB |
| 監聽 | 22（v4+v6）、80/443（Caddy）、111（rpcbind，v4+v6）、8787 loopback、2019 loopback（Caddy admin）、53 loopback (resolved) | 同左 |
| env 權限 | `/etc/fan-interactify/relay.env` 600 root | 同左 |
| SSH | pubkey-only（passwordauthentication no）、permitrootlogin prohibit-password、port 22 | 同左 |
| 更新 | unattended-upgrades active | active |
| systemd 權限 | fan-relay：Restart=on-failure、NoNewPrivileges/PrivateTmp/ProtectSystem=strict/ProtectHome 皆 yes | 同左 |
| journal | 24h 無 err 等級條目；journal 磁碟 28.7M（VPS1） | 未見異常（short 觀察） |
| 隔離 Rust 環境 | **不存在**（目錄/env/service/18787 皆無） | **不存在** |

公開 health 顯示正式版是 Node relay（`service: fan-interactify-relay`、heap/loadAverage 欄位），**不是** Rust relay；Rust 版尚未切換任何正式流量。

### 6.2 重要發現（僅提案，未執行修正）

1. **IPv6 INPUT 鏈 policy accept 且無規則**：`table ip6 filter` 三鏈全 accept、無任何 accept/reject 規則。v4 由 Oracle iptables 腳本嚴格限縮（22/80/443+established+lo，其餘 host-prohibited reject），但 v6 若 VCN Security List 放行，111 等服務在 v6 面直接暴露。建議：比照 v4 補齊 ip6 規則（預設 reject + 明確放行），需在確認 VCN v6 政策後另行核准執行（對正式環境有斷線風險，本輪不動）。
2. **rpcbind 111 監聽 0.0.0.0/[::]:111**：無業務需求，v4 被防火牆擋、v6 未擋（見上）。建議 disable rpcbind 或綁 loopback。
3. **無 fail2ban / SSH 限速**：金鑰-only 已大幅降風險，但 22 埠可被無限嘗試。建議評估 fail2ban 或 VCN 層來源限制（控制台操作，另案）。
4. **無 ufw**：Oracle 形像以 iptables-nft 管理，非缺失；文件/維運手冊應明載「防火牆 = Oracle iptables + VCN Security List」，避免誤判。
5. Caddy admin 2019 與 8787 皆 loopback，良好；relay.env 600，良好。

### 6.3 本輪未執行的正式環境變更

依指示，以下皆**未執行**，僅提案：停止/重啟/修改 `fan-relay`、`/opt/fan-interactify`、正式 secrets、Caddyfile、DNS、VCN、安全清單、SSH 設定、防火牆規則的任何變更。正規修正順序建議：先補 ip6 規則並驗證（低峰時段、先備份 ruleset），再關 rpcbind，最後評估 SSH 限速。

## 7. 隔離 Rust Relay 部署（任務 4 後半）

兩台 VPS 皆無隔離環境 → 依任務書「若隔離環境不存在…不要自行建立，改備腳本與文件」執行：

- `docs/isolated-rust-relay-deployment.md`：隔離邊界表、主機端可執行 bash 腳本（事前檢查中止條件、獨立使用者 `fanrelaytest`、獨立目錄/env/secrets 0600 生成、加固 systemd unit、啟動驗證）、SSH tunnel 整合測試與 soak 指令、完整回復程序。
- 腳本刻意不做：不寫 Caddy、不開公網 port、不讀寫正式 env（audience 以唯讀複製取得）、目標存在即中止。
- 狀態：**BLOCKED（待操作者核准執行）**。執行後才能驗證 ARM64 binary 實機行為、/health 形狀與 VPS 資源曲線。

## 8. DDoS 防護分層（任務 5）

| 層 | 已實作 | 已驗證 | 未具備/殘餘 |
|---|---|---|---|
| L1 應用層（Rust Relay） | 全域/per-IP 連線上限、per-IP 握手限流、per-client 訊息限流、訊息大小上限、有界佇列+背壓丟棄計數、ping/pong 半開回收、額度洩漏修復、XFF 嚴格信任、優雅關閉 | 整合測試（洪水拒絕不洩漏、429、半開回收）+ 200 人 bench 無丟棄 | L1 只能緩解應用層耗盡；慢速攻擊（每 IP 低速長連線）仍受 per-IP 連線數自然上限約束，無法進辯 |
| L2 VPS 作業系統 | 稽核完成（§6） | 實機唯讀證據 | ip6 空規則、rpcbind、SSH 限速**待核准修正**；log 方面 systemd journal 無顯式上限，建議設 SystemMaxUse |
| L3 網路/上游 | 無新增 | — | **直接暴露的 VPS IP 面向體積型攻擊無上游防護**：Cloudflare 只保護 Quick Tunnel 路徑與網站/短網址；`relay*.corn323.com` 經 Caddy TLS 但源站 IP 公開，DNS A 記錄直達 VPS。Oracle 雲端僅基礎網路防護。需額外方案（付費 anycast/Spectrum、或隱藏源站的架構變更）才能宣稱 L3，列後續決策項，**不得以 Cloudflare Tunnel 的存在宣稱 relay 流量受保護** |

## 9. 修改檔案清單

已修改：`audience/audience.js`、`crates/fi-protocol/src/lib.rs`、`crates/fi-transport/src/lib.rs`、`crates/fi-core/src/app_service.rs`、`crates/fi-core/src/live_state.rs`、`crates/fi-core/src/servers.rs`、`crates/fi-core/tests/tunnel_fake.rs`、`crates/fi-relay/src/app.rs`、`crates/fi-relay/src/config.rs`、`crates/fi-relay/src/ws.rs`、`crates/fi-relay/src/main.rs`、`docs/protocol.md`、`docs/p2p-plan.md`、`docs/security-model.md`、`docs/relay-deployment.md`。

新增：`crates/fi-relay/tests/security.rs`、`tests/browser/audience-negotiation-test.mjs`、`docs/isolated-rust-relay-deployment.md`、本報告。

未 commit、未 push、未建 tag、未改版號（依指示）。

## 10. 測試指令與實際結果（任務 7）

| 指令 | 結果 |
|---|---|
| `cargo fmt --all --check` | PASS（套用 fmt 後 0 diff） |
| `cargo clippy -p fi-protocol -p fi-core -p fi-relay -p fi-transport --locked --all-targets -- -D warnings` | PASS |
| `cargo clippy -p fi-transport --locked --all-targets --features p2p-webrtc -- -D warnings` | PASS |
| `cargo clippy -p fan-interactify-desktop --locked --all-targets -- -D warnings` | PASS |
| `cargo test -p fi-protocol -p fi-core -p fi-relay -p fi-transport --locked` | PASS（11 個 test binary 全 ok；含 tunnel_fake 13、relay integration 8、security 3） |
| `cargo test -p fi-transport --locked --features p2p-webrtc` | PASS（42） |
| `cargo audit` | exit 0：0 vulnerabilities，3 allowed warnings（傳遞依賴 unmaintained，既有） |
| `node tests/browser/audience-negotiation-test.mjs` | PASS（2 情境） |
| `node --check audience/audience.js` | PASS |
| `desktop: npm run check` | PASS（svelte-check 0 errors/0 warnings） |
| `desktop: npm run build` | PASS |
| `cargo build --release -p fi-relay --locked`（+ bench example） | PASS |
| `tests/browser: node audience-failover-e2e.mjs`（16 checks） | PASS 16/16 |
| `tests/desktop: npm run e2e`（50 checks，含真實 P2P） | PASS 50/50 |
| `desktop: npm run tauri build -- --bundles nsis` | PASS（19.84 MiB，cloudflared SHA 驗證輸出） |
| 靜默安裝→啟動→覆蓋安裝→卸載 | PASS（全 exit 0，目錄清除） |
| Relay bench 50/100/200（§4.1） | PASS（修正預設後 200×2 滿連線） |
| ARM64 cross build | BLOCKED（缺交叉 gcc，§4.3） |
| 真實 Quick Tunnel | BLOCKED（Cloudflare 429，§3.2） |

## 11. 發現但尚未處理的風險與後續真人驗收（任務 8 / 閱讀後事項）

1. 正式流量仍是 Node Relay；Rust Relay 切換前須走隔離部署+ARM64 實跑+soak（§7）。
2. VPS：ip6 防火牆空規則、rpcbind 111、SSH 無限速、journal 上限未設——提案見 §6.2，執行需另行核准並挑低峰時段。
3. L3 體積型 DDoS 無上游防護（§8），是否採付費方案屬產品決策。
4. 真實環境未驗證：跨 NAT/手機 4G-5G 的 P2P 成功率（無 TURN 的邊界）、真實 200 名觀眾、Quick Tunnel 在非限流網路的公開到達、OBS 人眼確認 QR 更新即時性。
5. 24 小時 soak 未跑；200 人在 VPS（ARM64）上的 RSS/CPU 曲線未量（本機數字不等同 VPS）。
6. `RELAY_CONNECT_LIMIT` 對單一 NAT 超大場次（>1500 cred/min）的殘餘限制（§5.3）。
7. P2P 直連暴露主播 IP 為既有產品取捨（`vps-relay` 模式可避免），維持文件警示即可。
8. 建議交接前由使用者閱讀本輪 diff，決定是否 commit；CI push 後應確認 relay-arm64 job 與完整 9 jobs。
