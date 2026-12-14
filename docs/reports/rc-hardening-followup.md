# Fan Interactify 2.0 RC：Relay 正確性收尾、ARM64 實機驗證與場測準備（2026-12-14）

本報告記錄 `7accab2` 已推送 binary 的 ARM64 實機驗證，以及在此之後的本機
程式碼修正。**兩者證據嚴格分開**：Phase 1 的結果只屬於 CI artifact
`b5aa54e5…`；Phase 2 的修改尚未包含在任何已部署 binary 中，未經新一輪
CI artifact 的 ARM64 驗證。本輪未 commit、未 push、未 tag，修改僅在本機
工作樹等待審查。

狀態詞彙：`PASS`（有實際指令與結果證據）｜`IMPLEMENTED`（已實作且本機測試
通過，但未部署/未經 ARM64 實機）｜`BLOCKED`（外部阻擋）｜`NOT DONE`（未執行）
｜`MANUAL REQUIRED`（需真人）。

## A. 基準與 Git 狀態

- 開始時 HEAD：`7accab2fdd1b7a524ec6b90239f82aecef3860cd`（「2.0.0製作中-架構更換」），
  parent `b6f182e…`，與任務基準一致；branch `main`，工作樹起始為乾淨。
- 結束時 HEAD：同上（本輪無任何 commit）。工作樹有未提交修改（見下），
  等使用者審查後自行決定是否推送。
- 修改檔案（10）：
  - `audience/audience.js`（IndexedDB partial-reset recovery）
  - `crates/fi-relay/src/app.rs`（idempotency composite key、cancellation-safe singleflight + 測試）
  - `crates/fi-relay/src/ws.rs`（Membership Drop 通知、ConnectionLease 契約 + 測試）
  - `crates/fi-transport/src/lib.rs`（跨空間 incumbent 保護 + 測試）
  - `tests/browser/audience-negotiation-test.mjs`（scenarios 9–12）
  - `tools/soak/relay-soak.mjs`（loopback/commit/參數強制、判定與清理）
  - `docs/isolated-rust-relay-deployment.md`（目前 binary 狀態、soak 指令同步）
  - `docs/testing/real-network-acceptance.md`（狀態與 B 路徑 BLOCKED 明確化）
  - `docs/reports/field-validation-hardening.md`（文末 post-push addendum，歷史保留）
  - `docs/reports/rc-hardening-followup.md`（本檔，新增）

## B. ARM64 實機驗證（僅 `7accab2`，Phase 1，修改程式碼之前完成）

- GitHub Run：`49296642538`（Run #12，9/9 success），head SHA
  `7accab2fdd1b7a524ec6b90239f82aecef3860cd`（以 `gh run view` 複驗）。
- Artifact：`fi-relay-linux-arm64`，ID `16756131920`。舊 Run #11 的
  `b6f182e` artifact 未使用。
- 開發機 raw binary SHA256：
  `b5aa54e5764bfe463bd78323fed044eba3f0ed6882590a8dc443cb7159fae440`
  （解壓後 ELF 本體；與 artifact archive digest 為不同對象，不混用）。
- ELF 架構：`file` 顯示 `ELF 64-bit LSB pie executable, ARM aarch64`；
  ELF header `e_machine=183`（AArch64）複驗一致。
- VPS1 隔離服務（`fan-relay-rust-test.service`，`127.0.0.1:18787`）：
  上傳至暫存後 VPS 端 SHA256 與開發機完全相同；舊 binary 備份為
  `bin/fi-relay.bak-before-7accab2`（`027aaf57…`，`b6f182e`）；
  僅同步 `RELAY_BUILD_COMMIT`，secrets/unit/owner/permissions 未動；
  停的只有隔離服務。啟動後 `/health` 回 `ok=true`、
  `build.commit=7accab2…`、只監聽 `127.0.0.1:18787`、`NRestarts=0`；
  VPS 端 SHA256 與 `/health` 再次複驗一致。
- 實機檢查（經 VPS loopback 的受控腳本，37 項，結果 `37 passed, failed=[]`）：
  health/commit、session create、host/client credential、host WS welcome、
  雙向 signal（offer/answer 與 negotiationId 透傳）、motion relay-batch、
  heartbeat 透傳、duplicate 以外路徑的 malformed JSON/signal 容忍且連線存活、
  過大 frame（20,000 bytes）被伺服器終止連線、錯誤 host token / join token /
  client credential 拒絕、ClientLeft、HostStatus(false/true)、host offline
  signal 錯誤、session delete 授權與 socket cleanup、20 個同
  Idempotency-Key 併發只建一個 session（回應 ID/token/URL 一致）、sequential
  replay、不同 key 各自建 session、結束後 connections/clients/sessions 回到
  基準 0。此 binary 尚不含 Phase 2 修正（例如跨 IP 共用 key 的覆蓋問題
  在此 binary 仍存在，屬預期）。
- 正式 Node Relay 全程未受影響：`/health` commit 始終為
  `253445786c5039bc8d4bec85cdc0f10fbeb7a975`、服務 active、uptime 連續
  （未重啟）。正式 Caddy/DNS/防火牆/VCN/secrets 均未觸碰；第二個隔離
  instance（`18888`）保持停用，未公開。
- 揭露事項：soak SIGINT 測試期間曾重啟一次**隔離**測試服務以清除累積的
  測試 session（記憶體 store 屬預期設計），重啟後 counters 歸零、正式服務
  未受影響；5 分鐘 smoke 的基準 counters 即重啟後數值。

## C. 程式碼修正（Phase 2，僅本機，`IMPLEMENTED`）

### C1. Idempotency composite key（`crates/fi-relay/src/app.rs`）

Cache 與 flight registry 的 key 改為 tuple `(IP, Idempotency-Key)`
（`IdemKey`），不用字串拼接。同一 IP 同一 key 的 20 併發只建一個
session 且回應一致；不同 IP 同一 key 文字各自建立並重放自己的 session，
不互相覆蓋、也不互相等待；不同 key 並行。TTL/cache 上限/過期清除保留，
entry 內的 IP 驗證保留為防禦性檢查。Handler 層測試直接呼叫
`create_session` 驗證（`idem_same_ip_concurrent_creates_one_session`、
`idem_same_key_different_ips_do_not_collide`、
`idem_different_keys_create_distinct_sessions_concurrently`、
`idem_flight_different_ip_same_key_not_blocked`）。

### C2. Cancellation-safe singleflight（同上）

Refcount 註冊改為 RAII `IdemFlightRegistration`：在等待 per-key lock
**之前**建立，等待期間被 cancel/abort 時由 Drop 歸還 refcount；
成功取得 lock 後 disarm 並轉交 `IdemFlightGuard`（只減一次）。
Registry 與 guard 的 Drop 均為 poison-tolerant，不在 registry lock 內
跨 await。測試 `idem_flight_waiter_cancellation_releases_refcount`：
holder 持有期間 3 個 waiter 排隊（registry refcount 可直接觀察），
abort 其中 2 個後 refcount 正確降為 2，holder 釋放、存活 waiter abort
後 registry 歸零，同 key 與其他 key 均可立即再取得。

### C3. WebSocket Membership Drop 通知（`crates/fi-relay/src/ws.rs`）

- `HostMembershipGuard`：僅當 store 的 `host_generation` 仍等於 guard 的
  generation 才移除並 bump；移除後 best-effort 以 `try_send` 通知該
  session 全部 clients `HostStatus(false)`（送出在 store lock 釋放後
  進行，避免 deadlock），失敗計入 `droppedFrames`。舊 guard 不會誤刪
  新 host 或誤報離線。
- `ClientMembershipGuard`：僅當 entry 的 sender 仍是同一 channel
  （`same_channel`）才移除，移除後 `try_send` 通知 host `ClientLeft`，
  失敗計入 `droppedFrames`；舊 guard 不刪同 clientId 新連線。
- 正常 cleanup 路徑保留，完成後 disarm guard，不重複通知。
- 測試：匹配/過期 generation、匹配/過期 channel、佇列滿時 dropped 計數、
  disarm 無副作用、host guard 於實際 task abort 時的通知，共 7 項新測試。

### C4. ConnectionLease released-state 契約（同上）

`track_host_limited`（與測試用 `track_host` 同步）: `released==true` 回
false 且不註冊；`host_tracked==true` 且未 release 回 true 不重複計數。
新增測試覆蓋 acquire→track→release 歸零、release 後再 track 被拒、
重複 release 不負數、limit 拒絕不洩漏、global/per-IP/host-IP 三份計數
一致。既有 RAII/panic/abort 測試全數保留通過。

### C5. IndexedDB partial-storage-reset recovery（`audience/audience.js`）

問題：counter 在 IndexedDB、identity/credential 在 sessionStorage，
只清除 IndexedDB 時 counter 從 1 重來，host 的舊最大值會把後續協商全判 stale。

方案（不使用任何 wall-clock 推斷序號）：
- 每個 identity 首次成功持久化配置後，在 sessionStorage（與 identity
  相同生命週期）寫入 per-(session, identity) history marker。
- Page load 首次取得 credential 前偵測：marker 存在但 active layer
  （IndexedDB 唯讀查或 locks-layer localStorage）counter 缺失/不可讀
  → 判定 partial reset，本 load 輪換為新 identity（不重用舊 cid、不採用
  stored credential shortcut）。偵測錯誤 fail-safe 向輪換。
- 配置時第二道防線：IndexedDB transaction 與 Web Lock callback 在
  「counter 缺失但 marker 存在」時拒絕配置（中途被清除/雙分頁競態），
  mint 失敗 → 走 Relay，不送不可靠 Offer。
- 全部儲存皆不存在時 marker 亦不存在，新 identity 安全從 1 開始；
  counter 存在時 marker 不改變正常遞增路徑。

測試（`tests/browser/audience-negotiation-test.mjs` scenarios 9–12，
套裝共 12/12 PASS）：marker+counter 存在→重用並遞增；只清 IndexedDB
→ 輪換；全部新鮮→安全開始；兩分頁同時面對清除→各自輪換到不同新
identity；配置期偵測→零 Offer；locks layer 清除→同樣輪換。

### C6. P2P 跨空間延遲 Offer（`crates/fi-transport/src/lib.rs`）

結論與實作：v2 sequence 與 legacy `(epochMs, counter)` 是不可比較的
不同排序空間，不做跨空間數字比較。新增 incumbent 政策：當 peer 已
**P2P-active（已建立）** 時，跨空間或無 key 的 Offer 無法證明較新，
以 `cross-space-incumbent` 丟棄，不得取代已建立連線；僅 negotiating
中（尚未建立）不套用此保護，以保留 audience 升級/重載時跨空間接替的
既有路徑。generation 已結束、無 incumbent 的跨空間延遲 Offer 仍被
接受——它與「剛結束後到來的真升級」在資訊上不可區分（residual
limitation 已寫入程式碼註解與測試）：此類 Offer 無法完成協商（audience
已移動到別的 negotiation，host answer 會被其 stale 檢查丟棄），
僅短暫佔用一個 negotiation slot，不會取代任何 live peer。
Delayed ICE/Fallback 在有 live negotiation id 時由既有 exact-id 檢查
判 stale（含跨空間 id）。

新增測試：`cross_space_delayed_offer_after_generation_end_admitted_as_documented_residual`
（雙向 + 同空間對照仍 stale）、`cross_space_offer_cannot_replace_active_incumbent`
（negotiating 可接替/active 不可接替/同空間較新可接替，雙向）、
`cross_space_delayed_after_rejoin_does_not_pollute_live`（ClientLeft→
rejoin 後舊跨空間 Offer/ICE/Fallback 不污染新 live negotiation）。
PROTOCOL_VERSION 未變更，legacy 支援未刪除。

## D. 壓測工具與實測（Phase 3）

### D1. `tools/soak/relay-soak.mjs` 硬化（`IMPLEMENTED`，工具本身已實測）

- 地址強制：`RELAY_BASE_URL` 必須為 plain-http loopback
  （`localhost` / `127.0.0.0/8` / `::1`），拒絕公開 host、hostname、
  https、URL 內嵌 credential 與非根 path，違規於任何連線前 exit 2。
- 版本強制：`FI_SOAK_EXPECTED_COMMIT` 必填且須與 `/health`
  `build.commit` 完全一致，health `ok`/必要 counters/RSS 缺一即不建
  session（commit 僅為 metadata，binary SHA 須另以 artifact 驗證）。
- 參數驗證：clients 1–1000 整數、duration 1–90000 整數、motionPerSec
  (0, 1000]，環境 overrides 亦驗證範圍。
- 監控：每 5 秒記錄 connections/clients/sessions/dropped*/RSS 與
  connected/sent/received；health 連續 3 次失敗中止（有界，不無限忽略）。
- 判定：全部 client 連上、`connectErrors=0`、無非預期斷線、host 未意外
  關閉、delivery ratio ≥0.999（可調整）、dropped 增量 ≤ 上限（預設 0）、
  RSS 未超標、結束後 connections/clients 於 timeout（預設 30s）內回基準；
  任一不符 exit 非 0，JSON 含 `verdict.failures`。
- 中斷清理：SIGINT/SIGTERM/fatal 時停送、清 timer、關閉全部 sockets 與
  host、等待回收、輸出單一 JSON summary 並 exit 1（once-guard 避免
  重複輸出，實測驗證）。

負向驗證（本機）：缺 commit、公開 IP、https 正式域名、clients=0/abc、
duration 負數皆 exit 2 並於連線前拒絕。VPS 上錯誤 commit 驗證：中止且
未建立任何 session（sessions 維持基準）。

### D2. 實測數字（對象：隔離 VPS 上的 `7accab2` binary，非 Phase 2 程式碼）

- 短測 20 clients / 20s / 10 per sec：20/20、delivery 1.0、verdict pass。
- **5 分鐘 smoke：200 clients / 300s / 10 motions/sec**：
  connected 200、connectErrors 0、非預期斷線 0、host 未意外關閉；
  sent 598,369 = received 598,369（**delivery ratio 1.0**）；
  joins/leaves 200/200；latency p50 26ms / p95 49ms / max 69ms
  （37,399 samples，client ts → host 接收）；droppedMotions/Frames 增量
  0/0；relay RSS 樣本峰值約 35 MiB（上限守衛 512 MiB）；結束後
  connections/clients 1 秒內回基準；exit code 0。期間 load average
  ≤0.16、可見記憶體充裕，未觸發任何中止條件；正式 Node Relay 全程
  active、commit 不變。此結果驗證「硬化後工具 + `7accab2` binary 的
  負載行為」，**不**代表 Phase 2 修改已在 ARM64 驗證。
- SIGINT 實測：run 中送 SIGINT → 停止送出、全部關閉、回收完成、
  單一 JSON、`aborted: signal:SIGINT`、verdict fail、exit 1、無殘留程序。
- 24 小時 soak：`NOT DONE`（本輪不執行無人值守長測）。下一個已驗證
  binary 的 30 分鐘測試指令與判讀格式預先備妥：

  ```bash
  # VPS loopback（先以 artifact SHA256 複驗部署 binary，再執行）：
  FI_SOAK_EXPECTED_COMMIT=<部署後 /health 的 full commit> \
    node /tmp/relay-soak.mjs 200 1800 10 soak30min-<shortsha>
  # 合格判讀：exit 0 且 verdict.pass=true（failures 為空），
  # deliveryRatio ≥0.999、dropped 增量 0、latency p95 記錄在案、
  # recovery.ok=true；JSON 供下輪報告引用，勿含任何 token。
  ```

## E. 未完成項目（明確分類，不冒充通過）

| 項目 | 狀態 | 說明 |
|---|---|---|
| `7accab2` artifact 部署與 37 項 ARM64 實機檢查 | PASS | 見 §B |
| 5 分鐘 200-client smoke（硬化工具 × `7accab2`） | PASS | 見 §D2 |
| 本機測試矩陣（fmt/clippy 全 crate 含 desktop/e2e feature、core+transport+p2p 測試、negotiation 12 情境、failover E2E 16/16、desktop E2E 50/50、前端 check/build、NSIS+cloudflared hash、cargo audit exit 0） | PASS（本機） | 指令與結果見 §F |
| Idempotency composite key / cancellation-safe singleflight / Membership 通知 / Lease 契約 / IndexedDB recovery / 跨空間 incumbent 政策 | IMPLEMENTED | 已實作且本機測試通過；未包含於已部署 binary，待推送後新 artifact 重新部署驗證 |
| Soak 工具硬化 | IMPLEMENTED（工具已實測） | 負向驗證、SIGINT、短測與 5 分鐘 smoke 已對 `7accab2` 執行 |
| Quick Tunnel 公開 HTTP/WS | BLOCKED | 兩次 provisioning 429；不連續重試、不改公開 port 繞過；instance2 保持停用 |
| 真人手機 / 跨 NAT 8 情境 | MANUAL REQUIRED | 指南已更新（`docs/testing/real-network-acceptance.md`）；未執行不得標 PASS |
| Node Relay 路徑真人驗收 | MANUAL REQUIRED | 可由使用者自行操作；只證明 Host/Audience 跨網路行為，不證明 Rust Relay 公開路徑 |
| 24 小時 soak | NOT DONE | 未執行 |
| Phase 2 程式碼的 ARM64 實機複驗 | NOT DONE | 待使用者審查推送 → CI 新 artifact → 依 §B 程序重新部署與 §D 指令複驗 |

## F. 本機測試矩陣與文件更新（Phase 5）

依 `.github/workflows/rust-ci.yml` 原指令執行，結果（皆 exit 0 除註明者）：

- `cargo fmt --all --check`（先以 `cargo fmt --all` 格式化新程式碼後複驗）：PASS
- `cargo clippy -p fi-protocol -p fi-core -p fi-relay -p fi-transport --locked --all-targets -- -D warnings`：PASS
- `cargo clippy -p fi-transport --features p2p-webrtc …`、`cargo clippy -p fan-interactify-desktop …`、`--features desktop-e2e`：PASS
- `cargo test -p fi-protocol -p fi-core -p fi-relay -p fi-transport --locked`：
  fi-relay 30 unit + 8 integration + 11 security、fi-transport 14，及其他 crate 全過（exit 0）
- `cargo test -p fi-transport --features p2p-webrtc --locked`：52 passed
- `cargo test -p fan-interactify-desktop --locked`：PASS（1 test）
- `cargo audit`：exit 0（3 項 allowed unmaintained 警告為 Tauri 傳遞依賴 `zbus_names`/`zvariant` 家族，無 fixed upgrade；本輪未新增依賴）
- `node tests/browser/audience-negotiation-test.mjs`：12/12 scenarios PASS，exit 0
- `node tests/browser/audience-failover-e2e.mjs`（本機 release fi-relay，含 Phase 2 修改）：16/16 PASS
- Desktop E2E（`--features desktop-e2e` release build + `npm run e2e --prefix tests/desktop`）：50/50 PASS，含真實瀏覽器 P2P 舞台
- 前端 `npm run check`（0 errors）+ `npm run build`：PASS；未更動 `desktop/` 任何檔案
- `node desktop/scripts/prepare-resources.mjs`：cloudflared SHA256 嚴格驗證通過並 staged
- NSIS build（`npm run tauri build -- --bundles nsis`）：PASS，7-Zip 清單確認安裝包內含 `bin\cloudflared.exe`（55,584,112 bytes）

文件更新：本報告新增；`field-validation-hardening.md` 文末追加 post-push
addendum（歷史不回寫）；`real-network-acceptance.md` 更新狀態表、Node 路徑
警示與 B 路徑 BLOCKED；`isolated-rust-relay-deployment.md` 更新目前部署
binary 與 soak 指令（`FI_SOAK_EXPECTED_COMMIT`）。文件不含任何
token/credential/secret/env 值。

**邊界提醒**：本機測試全過不等於 ARM64 通過。Phase 2 修改目前僅存在於
本機工作樹；是否推送、推送後的新 CI artifact 與再次實機驗證，待使用者
審查決定。在此之前，隔離 VPS 上運行的是 `7accab2` binary。

---

## Post-push addendum（2026-12-14，`7c03cf5` 推送後 + 後續輪次）

上文為當時狀態的歷史紀錄，不回寫。僅追加後續狀態：

- 使用者已將 Phase 2 修改推送為 `7c03cf5a6031aefb04b918d1b90f6821f5e4f20c`；
  GitHub Actions Run #13（`49311220533`）9/9 jobs success。
- VPS1 隔離 Rust Relay 仍運行 `7accab2` binary（Run #12 artifact）；
  `7c03cf5` 未證明已部署到 VPS，待新 artifact 的 ARM64 驗證
  （程序見 §B 與 isolated 部署文件）補齊後才得宣稱。
- Cloudflare 橘雲 Stage A 已於 2026-12-14 套用兩台 VPS（Caddy @cf
  真實 IP、官方 ranges、nft 規則檔備妥未套用）；橘雲尚未啟用、
  Stage B 未執行（見 `docs/cloudflare-proxy-deployment.md`）。
- 其後一輪的 Relay 競態/安全修正、soak 工具更新與 CI 最佳化見
  `docs/reports/final-rc-cloudflare-vps-ci-review.md`（未提交、待審查）。
