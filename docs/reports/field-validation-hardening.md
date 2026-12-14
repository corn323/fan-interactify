# Release Candidate 實機驗證與協定收尾報告（2026-12-14）

本報告記錄本輪（P2P negotiation identity 收尾、Relay 連線會計與冪等加固、
VPS1 最新 ARM64 artifact 實機驗證、外部 Tunnel 與真人驗收準備）的實際執行
結果。狀態詞彙嚴格區分：`PASS`＝有執行證據通過；`IMPLEMENTED`＝已實作但
未有完整驗證證據；`BLOCKED`＝受外部環境限制；`NOT DONE`＝本輪未執行。
不同驗證層級（本機 / CI / VPS ARM64 / Tunnel / 真人手機）不互相混淆。

> 重要邊界：VPS1 部署的是 GitHub Actions Run #11 的 artifact
> （commit `b6f182e`），**不包含本輪在工作樹中的新程式碼**
> （RAII lease、idempotency singleflight、v2 negotiation）。新程式碼的
> ARM64 實機驗證須等使用者推送後由下一輪 CI artifact 部署，本報告不宣稱
> 已驗。本輪結束僅留下本機未提交修改，未 commit / push / tag。

## A. Git 狀態

- 開始 HEAD：`b6f182e0a7d859c0f4063334058ed9cf981152d5`（branch `main`，與 origin 同步、工作樹乾淨）
- 結束 HEAD：同上（未建立新 commit）
- 是否 commit / push / tag / 發 Release：**否**（依指示）
- 修改檔案：
  - `audience/audience.js`（v2 negotiation seq 配置/輪換、async startP2p、診斷日誌）
  - `crates/fi-protocol/src/lib.rs`（`NegotiationOrderKey` + parser、相容測試）
  - `crates/fi-transport/src/lib.rs`（seen 記錄雙鍵空間化、stale 以 max/集合判定、
    ClientLeft 後 Fallback epoch 閘門、新狀態機測試）
  - `crates/fi-relay/src/app.rs`（per-key idempotency singleflight、計數表改 std mutex）
  - `crates/fi-relay/src/ws.rs`（`ConnectionLease` RAII、membership Drop guards）
  - `crates/fi-relay/tests/security.rs`（global/host-IP 限流、異常斷線、20 併發冪等）
  - `tests/browser/audience-negotiation-test.mjs`（scenario 4–8：reload/clock/multi-tab/locks/損毀/輪換）
  - `docs/{protocol,p2p-plan,security-model,relay-deployment,isolated-rust-relay-deployment}.md`
  - 新增：`docs/reports/field-validation-hardening.md`（本報告）、
    `docs/testing/real-network-acceptance.md`、`tools/soak/relay-soak.mjs`
- 未改版號、未改 UI 視覺、未刪測試、未放寬驗收條件。

## B. P2P 協定

### B.1 新 negotiation identity 設計

- 新格式：`n2-<seq>-<random>`；`seq` 為 per-client-identity 的持久化嚴格遞增
  字串，**正確性不再依賴 wall clock**（`Date.now()` 不參與發號或排序）。
- 分配層級（`audience/audience.js`）：
  1. IndexedDB readwrite transaction（get→+1→put，交易完成後才發出 offer）；
  2. Web Locks + localStorage 備援（lock 內同步 read-modify-write）；
  3. 皆不可用時：本頁面載入改取新 client identity（略過持久化 cid/credential），
     以頁面內單調計數發號；
  4. 中途分配失敗（損毀/溢位/逾時）：不 mint，改走 Relay（`negotiation_seq_unavailable`）。
- Host（`fi-transport`）：seen 記錄改為「最近已接受 id 有界集合（16）＋ v2 seq 最大值
  ＋ legacy `(epochMs,counter)` 最大值」雙鍵空間；Offer 閘門以同空間比較丟棄
  duplicate/stale-order；stale 判定在無 live id 時以 max/集合 proved-not-newer 判定。
- `PROTOCOL_VERSION` 維持 1；解析權威在 `fi_protocol::parse_negotiation_order_key`，
  溢位 seq/timestamp 解析為 unordered（`None`）不 wrap。

### B.2 測試結果（本機）

- Rust 協定層：`negotiation_order_key_parsing_v2_and_legacy`、
  `negotiation_id_v2_wire_compatible_with_old_peers`（含舊形狀 peer 讀新線格）PASS。
- Rust Host 狀態機：既有 `offer_gate_duplicate_and_out_of_order`、
  `delayed_duplicate_and_old_offers_do_not_rebuild_peer`、
  `stale_negotiation_fallback_does_not_kill_new_negotiation`、
  `malformed_negotiation_id_signals_are_dropped` 仍 PASS；新增
  `v2_sequence_ordering_independent_of_wall_clock_and_legacy_space`（同 seq 不同
  random、跨空間不互比、溢位不丟棄）、
  `ended_n1_signals_stay_stale_through_termination_and_legacy_n3`（N1/N2 接受後
  N2 結束，N1/N2 延遲 ICE+Fallback 不污染 legacy N3；legacy 無 id Fallback 仍適用）、
  `delayed_signals_after_client_left_do_not_resurrect`（ClientLeft 後延遲
  Fallback/ICE 不復活 ghost；同 id 重新加入的新 epoch 正常接受）PASS。
- Audience 行為（Node vm + stub DOM/WS/RTC）：scenario 1–3 既有情境（stale 丟棄、
  matching 套用、legacy 接受、malformed 丟棄）PASS；新增 scenario 4（reload＋
  時鐘前後跳 seq 仍單調）、5（雙分頁共享 fake IndexedDB 併發分配不重號且連續）、
  6（Web Locks 層 reload 連續）、7（持久化值損毀→不 mint、走 Relay）、
  8（無持久層→輪換 identity；有 IndexedDB→重用 identity 且 seq 續接）PASS。
- 桌面 E2E（真實瀏覽器 Audience ↔ 桌面 Host）：50/50 PASS，含
  「browser audience connected via P2P (direct)」「host UI reports P2P 1」
  （本機同機路徑，非跨 NAT）。
- 完整清單見 §G。

### B.3 Legacy 相容與邊界

- 新 Host + 中間版 Audience（`<epochMs>-<counter>-<random>`）：legacy 鍵空間維持舊判定。
- 新 Host + 舊 Audience（UUID / 無 id）：UUID 僅 exact/最近集合抑制；無 id 走 legacy
  generation 路徑（既有測試 PASS）。
- 舊 Host + 新 Audience（v2）：舊 Host 解析 `n2-` 為 unordered 僅做重複抑制；
  線格層證據為 `fi-protocol` 舊形狀 struct 讀取測試（**實際舊 binary 互通未驗**，
  不宣稱 PASS）。
- 誠實邊界：真正無 id 的 legacy 訊號無法證明順序，只能靠 epoch/generation 限制；
  純 UUID 且已退出最近集合（16 個）之外者同理。

### B.4 未完成風險

- 跨 NAT / 手機行動網路未驗（見 §F）；Host 200 個 WebRTC Peer 資源未量測；
  24h soak 未跑（30 分鐘 relay soak 已跑，見 §D）。

## C. Relay 安全

### C.1 RAII Connection Lease（`crates/fi-relay/src/ws.rs`）

- `ConnectionLease::try_acquire` 取得全域＋per-IP 額度（超限回滚並分流 503），
  `track_host_limited` 單一遞增並由 lease 持有 host-IP 額度；`release` 同步冪等
  （saturating、歸零刪條目），`Drop` 保底；計數表改 `std::sync::Mutex`
  （poison-tolerant），Drop 不 await。
- 涵蓋路徑：正常關閉、TCP reset/異常 close、task abort、task panic/unwind、
  session 刪除/過期、host/client 被替換、upgrade 途中失敗（拒絕時 handler 內
  lease 直接 Drop 歸還）、runtime shutdown。
- Host/Client socket task 另有 membership Drop guard：異常退出時靜默註銷
  session 註冊（host 以 generation、client 以 `same_channel` 核對，不誤刪新連線）；
  正常路徑 disarm 並維持原有 broadcast 行為。
- 實作過程由整合測試抓到並修正一處 host-IP 重複計數（手動遞增＋track 各一次、
  釋放只扣一次），修正後全數通過。

### C.2 Idempotency singleflight（`crates/fi-relay/src/app.rs`）

- 同 IP＋同 `Idempotency-Key` 的併發建立：先查 completed 記錄，未命中取得
  per-key flight lock 後再查一次；等待者重放贏家回應（同 session id、
  hostToken、joinUrl），不重複消耗建立配額；flight registry 以 refcount
  回收（不跨 await 持鎖、不阻塞其他 key），建立失敗不寫記錄。
- 測試：20 併發同 key → 恰 1 個 session、回應三元組一致；異 key 新建；
  循序重放一致（`concurrent_idempotent_creates_make_one_session`）PASS。

### C.3 測試結果（本機 x86_64）

- Lease 單元：release 冪等/drop 歸還/host track 與歸還/global＋per-IP 拒絕不洩漏、
  spawned task abort 歸還、spawned task panic（unwind）歸還三種計數 PASS。
- `fi-relay` 整合：既有 8 項（含 user sync/origin）PASS；`security` 11 項 PASS，
  新增 global limit 拒絕與恢復、host per-IP 拒絕與關閉後歸還、異常斷線
  （drop socket 無 close frame）後 connections/clients 歸零、20 併發冪等。
- Malformed frame、session delete cleanup、half-open deadline、handshake flood
  等既有安全測試全數通過（11/11）。
- **ARM64 邊界**：§D 的實機抽驗對象是 Run #11 binary（含既有 release 路徑的
  會計正確性），**不含**本節 RAII/singleflight 新程式碼；新程式碼的 ARM 驗證
  待下一輪 artifact（見 §G `NOT DONE`）。

## D. VPS1 最新 Binary（隔離環境）

### D.1 部署證據

- Artifact：`fi-relay-linux-arm64`（Run `49280326630`，#11；
  `gh run view` 確認 headSha=`b6f182e0a7d859c0f4063334058ed9cf981152d5`、completed success；
  Artifact ID 依任務簡報為 `16748267721`，本輪以 run id + 名稱下載成功）
- SHA256（開發機下載後計算 = 上傳 VPS 後複驗，完全相同）：
  `027aaf57229972d59c38e75df045b2bf260d625a1242f4110d0ad9f5105576d7`
- ELF：`ELF 64-bit LSB pie executable, ARM aarch64`（開發機解析 e_machine=183、
  VPS `file` 複驗一致）
- 備份：前版 binary 備份為 `/opt/fan-interactify-rust-test/bin/fi-relay.bak-064bb6e`
  （SHA256 `986bf164…`，與 Run #10 記錄一致）
- 更新方式：只停 `fan-relay-rust-test.service`、原子換位（`.new` → `mv`），
  保留原 env（secrets/使用者/unit 不變），僅同步非機密的 `RELAY_BUILD_COMMIT`
  一列為 `b6f182e…`（binary 不內嵌 commit 字串，`/health` 讀 env）後重啟該服務。
- 驗證：`GET 127.0.0.1:18787/health` → `build.commit=b6f182e…`；
  `ss` 顯示 `127.0.0.1:18787` 監聽；`systemctl is-active` 兩服務皆 active。

### D.2 正式服務未受影響（每次檢查皆然）

- `fan-relay.service` 全程 active，`/health` 的 `build.commit` 始終為
  `253445786c5039bc8d4bec85cdc0f10fbeb7a975`（Node Relay），sessions/clients
  在檢查點皆為 0；未停止/重啟正式服務，未改正式 env、Caddy、DNS、VCN、防火牆。

### D.3 ARM64 安全抽驗（Run #11 binary，VPS loopback）

- auth-reject 會計：30 假 credential + 10 假 host token 全拒絕，結束後
  `connections=0` PASS
- malformed frame：垃圾 JSON/壞 signal/壞 gamma 後 heartbeat 仍達 host PASS
- session delete cleanup：刪除後 live sockets 關閉、四項計數歸零 PASS
- SIGTERM：`systemctl stop` 優雅停止、start 後 health 正常 PASS
- SIGKILL：`kill -9` 主程序後 systemd `Restart=on-failure` 自動重啟
  （新 PID、`NRestarts=1`、`build.commit` 正確）PASS
- 註：per-IP/session 容量上限的拒絕行為由本機整合測試覆蓋（同版程式碼）；
  ARM 上以 200 clients 壓測覆蓋容量面（下）。

### D.4 壓力與 soak（VPS 本機 loopback，隔離 instance）

驅動：VPS 本機 Node 腳本（global WebSocket、無第三方套件），host 計 relay-batch
motion 與端到端 latency（client ts → host 接收，同機時鐘）。

| 測試 | clients | 結果 | motions sent→host 收到 | latency p50/p95/max | dropped | 結束回收 |
|---|---|---|---|---|---|---|
| smoke | 50 | 50/50 連線 | 9,970 → 9,950 | 20 / 49 / 51 ms | 0 / 0 | connections=0, clients=0 |
| run100 | 100（30s） | 100/100 | 29,903 → 29,900 | 30 / 50 / 52 ms | 0 / 0 | 同上 |
| run200 | 200（30s） | 200/200 | 60,032 → 59,979 | 26 / 49 / 70 ms | 0 / 0 | 同上；RSS 約 33 MiB、CPU 約 1.6% |
| soak 30m | 200（1800s，10/s） | 200/200、0 connect errors | 3,588,702 → 3,588,656（99.999%） | 26 / 49 / 53 ms | 全程 360 次採樣皆 0 | connections=0, clients=0（session 依 TTL/idle 清理） |

- Soak 資源：RSS 採樣範圍 9.8–33.2 MiB（負載下進入平台後平穩，無單調上升）；
  期間多次量測 load average ≤0.45、可用 RAM 約 11 GiB、正式 Node health 正常，
  未觸發中止條件。測試前重啟隔離服務清空先前壓測 session 殘留（3 個）；
  soak 為有人值守背景執行並定期查詢，結束後進程已退出、無殘留背景壓測程序。
- 24h soak：未執行；可重複腳本與日誌格式已備
  （`tools/soak/relay-soak.mjs`：每 5 秒採樣、RSS >512 MiB 自動中止、
  結束輸出 JSON 總結；Docker/指令見 isolated 部署文件 §4）。
- 測量限制：latency 為同機 loopback（不代表跨網路）；經 SSH tunnel 的 200 人
  路徑先前輪次為 181–182/200（tunnel 連線風暴，非 relay 錯誤），本輪改採
  VPS 本機直連 loopback 以隔離量測 relay 本體。

## E. 外部網路（Quick Tunnel）

- cloudflared：repo 內 pinned 版本 `2026.12.0`，開發機以
  `desktop/resources/bin/cloudflared.exe` 執行並驗證 SHA256
  `d0e5ea55…` 與 `download-cloudflared.mjs` 的 win32-x64 釘選值完全相同。
- 為符合公開測試要求，在 VPS1 建立第二個**臨時隔離 instance**
  （`fan-relay-rust-test2.service`，127.0.0.1:18888，獨立隨機
  internal/credential secrets（VPS 本機產生不印出）、非空 `RELAY_HOST_KEY`
  （開發機產生後上傳，已自本機刪除明文檔）、`RELAY_TRUST_PROXY=false`）；
  注意：此 instance **未**覆蓋 18787 與正式服務。
- Provisioning：透過 SSH 本地轉發（127.0.0.1:18888）執行
  `cloudflared tunnel --url http://127.0.0.1:18888` 兩次（間隔約 90 秒），
  兩次皆回 `quick tunnel provisioning failed with status 429`，
  cloudflared 程式皆自行退出（無殘留進程）。依規則不再大量重試：
  - provisioning：**BLOCKED**（429）
  - 公開 HTTPS /health 與 Audience 頁面/assets：**NOT DONE**
  - 公開 WebSocket（Host/Audience/Motion/Signal）：**NOT DONE**
- 清理：SSH 轉發已停止（本機 18888 不再監聽）；測試 instance2 已
  `disable --now`（unit/env/binary 保留供日後 Tunnel 恢復時依
  `docs/testing/real-network-acceptance.md` §6 重試，18888 目前無監聽）。
- 替代人工驗收：見 `docs/testing/real-network-acceptance.md`
  （A 路徑：正式中繼跨網路真人測試今天即可執行；B 路徑：Tunnel 恢復後以
  instance2 驗收）。

## F. 真人驗收準備

- 已建立 `docs/testing/real-network-acceptance.md`：基本流程、8 個情境
  （同 Wi-Fi、不同網路、4G/5G、雙行動網路、斷網恢復、失敗轉 Relay、
  節點失效、背景/鎖定/重開）、每情境的通過標準與回報欄位、診斷蒐集方式
  （不記錄 token/credential/SDP/ICE 內容）、以及沒有 TURN 時 fallback 屬
  合格結果的判讀原則。本輪補充的診斷輸出：Audience console
  （`[fan-interactify] p2p negotiation attempt / stale signal dropped /
  p2p fallback to relay`，含 seq 標籤、reason、attempt 次數）與 Host 既有
  stale/fallback debug 日誌。
- 未完成：8 個情境皆未由真人執行（Agent 無法操作使用者手機，不標 PASS）；
  跨 NAT 的 P2P 成功率、手機瀏覽器相容性、Host 200 WebRTC Peer 資源皆待
  真人數據。

## G. 最終測試摘要及殘餘風險

| 項目 | 層級 | 結果 | 證據 |
|---|---|---|---|
| `cargo fmt --all --check` | 本機 | PASS | exit 0 |
| Core clippy（protocol/core/relay/transport，`-D warnings`） | 本機 | PASS | exit 0 |
| Desktop clippy（含 p2p-webrtc 特性面） | 本機 | PASS | exit 0 |
| Core crates 測試（unit+integration） | 本機 | PASS | protocol/core/relay/transport 全室，exit 0 |
| `fi-transport --features p2p-webrtc` 測試 | 本機 | PASS | 49 passed |
| Desktop crate 測試 | 本機 | PASS | exit 0 |
| `cargo audit` | 本機 | PASS | exit 0（3 個既有 unmaintained warning，非本輪引入） |
| Svelte check / frontend build | 本機 | PASS | 0 errors；Vite build 成功 |
| `npm ci`（乾淨安裝複驗） | 本機 | NOT DONE | 使用既有 node_modules；CI 將執行 npm ci |
| Negotiation 行為測試（8 scenarios） | 本機 Node | PASS | reload/clock/multi-tab/locks/損毀/輪換 |
| Audience failover 瀏覽器 E2E | 本機 Chromium | PASS | 16/16（雙 Rust relay） |
| Tauri Desktop E2E（P2P DataChannel） | 本機 | PASS | 50/50（真實瀏覽器 ↔ 桌面 Host，本機路徑） |
| NSIS 建置 + Installer 含 cloudflared | 本機 | PASS | installer 19.85 MiB；7-Zip 清單含 bin\cloudflared.exe |
| P2P stale/舊 Offer/ClientLeft 狀態機 | 本機 Rust | PASS | 新增 3 項 + 既有全室通過 |
| Connection RAII（panic/abort 歸還） | 本機 x86_64 | PASS | 單元測試 6 項（含 spawned panic/abort） |
| Idempotency 併發（同 key ×20 只建一 session） | 本機 | PASS | 整合測試 |
| Run #11 artifact 下載/SHA256/ELF | VPS/開發機 | PASS | 兩端 SHA256 一致、AArch64 |
| 隔離 Relay 更新至 b6f182e + health commit | VPS1 ARM64 | PASS | `/health build.commit=b6f182e…`，僅 loopback |
| ARM 安全抽驗（auth/malformed/delete/SIGTERM/SIGKILL） | VPS1 ARM64 | PASS | 見 §D.3（對象為 Run #11 binary） |
| VPS 50/100/200 clients 壓測（loopback） | VPS1 ARM64 | PASS | 見 §D.4 |
| VPS 30 分鐘 bounded soak（200×10/s） | VPS1 ARM64 | PASS | 358 萬 motion、零 dropped、結束歸零 |
| 24h soak | VPS1 | NOT DONE | 腳本已備（`tools/soak/relay-soak.mjs`），未執行 |
| 新程式碼（lease/singleflight/v2）的 ARM64 實機驗證 | VPS1 | NOT DONE | Run #11 binary 不含本輪修改；待推送後新 artifact |
| Quick Tunnel provisioning | 外部 | BLOCKED | 兩次 429（低頻），cloudflared pinned SHA 已驗 |
| 公開 URL HTTP / WebSocket 端到端 | 外部 | NOT DONE | Tunnel 未建立（見 §E 替代路徑） |
| 真人手機 / 跨 NAT 實測（8 情境） | 真人 | NOT DONE | 指南已備（§F），未回報數據 |
| 推送後 GitHub Actions 9 jobs | CI | NOT DONE | 依指示未 push；等待使用者推送後由 CI 複驗（本機已跑 CI-equivalent 項目如上） |

### 殘餘風險（誠實邊界）

1. **跨 NAT / TURN**：無 TURN 時對稱 NAT 無法直連屬預期；真人成功率未量測，
   不得宣稱涵蓋率。Fallback 路徑已以本機 + loopback 證據支持，跨網路延遲
   未量測。
2. **Legacy 順序資訊**：無 id 的 legacy 訊號與已退出最近集合的 UUID 無法
   證明新舊，只能靠 epoch/generation 限制影響面；舊 Host + 新 Audience 的
   實際舊 binary 互通僅有線格層證據。
3. **儲存降級**：IndexedDB/Locks 皆不可用時改走新 identity（同裝置多頁面
   身份重複登入 relay 的短暫殘留由 socket 關閉清理）；分配中途失敗時本次
   改走 Relay（可用性降級、不造成錯誤協商）。
4. **ARM 新程式碼**：RAII/singleflight/v2 的 ARM64 實機證據待下一輪 artifact；
   本輪 VPS 證據僅覆蓋 Run #11 binary 本身。
5. **外部入口**：Quick Tunnel 429 未解除前，Rust Relay 無公開場測入口；
   真人驗收可先走正式中繼路徑（A），Tunnel 恢復後再以 instance2 補 B 路徑。
6. **容量宣稱**：Relay 200 人 loopback 數字不等於 Host 端 200 WebRTC Peer
   資源數字；`p2p_max_peers=500` 維持設定值。

---

## Post-push addendum（2026-12-14，`7accab2` 推送後）

上文是前一輪工作樹狀態下的歷史紀錄（當時未推送），內容不回寫。本節僅追加
推送後的狀態，完整細節見
[`rc-hardening-followup.md`](rc-hardening-followup.md)：

- 使用者已將前一輪修改推送為 `7accab2fdd1b7a524ec6b90239f82aecef3860cd`
  （parent `b6f182e`）；GitHub Actions Run #12（`49296642538`）9/9 jobs success，
  並產生 `fi-relay-linux-arm64` artifact（ID `16756131920`）。
- 本輪已把該 artifact 部署到 VPS1 隔離測試服務（`fan-relay-rust-test`，
  `127.0.0.1:18787`）：開發機與 VPS 的 raw binary SHA256 均為
  `b5aa54e5764bfe463bd78323fed044eba3f0ed6882590a8dc443cb7159fae440`、ELF
  AArch64，`/health` commit 為 `7accab2…`；舊 binary 備份為
  `fi-relay.bak-before-7accab2`。功能/安全實機檢查 37/37 PASS，200 clients
  5 分鐘 smoke soak（硬化後工具）PASS。正式 Node Relay（`2534457…`）全程未變。
- 本輪本機新修改（idempotency composite key、cancellation-safe singleflight、
  Membership Drop 通知、ConnectionLease released 契約、IndexedDB
  partial-reset recovery、跨空間 incumbent 保護、soak 工具硬化）**未包含於
  上述 binary**，尚未經新 CI artifact 的 ARM64 實機驗證；本機測試矩陣見
  followup 報告。仍未完成：Quick Tunnel（BLOCKED，兩次 429）、真人手機/跨 NAT
  8 情境（MANUAL REQUIRED）、24 小時 soak（NOT DONE）。
