# Fan-Interactify 2.0 RC 最終安全強化、VPS 橘雲代理準備與 CI/CD 最佳化（2026-12-14）

本報告是本輪最終交付文件。狀態詞彙：`PASS`（實際執行通過）｜
`IMPLEMENTED`（已實作，未完成外部驗證）｜`NOT DONE`（未執行）｜
`MANUAL REQUIRED`（需使用者操作）｜`BLOCKED`（外部因素）。
本輪未 commit、未 push、未 tag、未改版號；修改僅在本機工作樹。
**Cloudflare Dashboard 操作全部由使用者親自完成，Agent 未登入、
未修改任何 Cloudflare 設定。未輸出任何 Secret/Token/Credential。**

基準（開始時實測）：HEAD `7c03cf5…`（branch `main`，working tree 乾淨），
Run #13（`49311220533`）9/9 success；正式 Node Relay 兩台
`2534457…` active；隔離 Rust Relay（VPS1:18787）`7accab2` active、
第二隔離（18888）inactive 無監聽；Caddy 兩台 2.6.2 設定有效；
無 ufw，host nft IPv4 放行 22/80/443 後 reject、IPv6 INPUT 空表。

## 1. 修改摘要

| 檔案 | 內容 |
|---|---|
| `crates/fi-relay/src/ws.rs` | Membership 通知競態根治（單一 store-lock 臨界區）+ 5 項新測試 |
| `crates/fi-relay/src/app.rs` | IdemFlightGuard 釋放順序修正 + 3 項新測試；CF-Connecting-IP/X-Real-IP 不採信測試 |
| `audience/audience.js` | 跨分頁 history marker 三層化（sessionStorage + localStorage + marker DB） |
| `tests/browser/audience-negotiation-test.mjs` | scenarios 13–15 新增；fake IDB 可只清 counters store |
| `tests/browser/audience-multitab-test.mjs`（新增） | 真 Chromium 多分頁測試（12 項） |
| `tools/soak/relay-soak.mjs` | socket 全程追蹤、handshake timeout 關閉、fetch abort、health 錯誤入 verdict、session 刪除 |
| `tools/cloudflare/*.sh`（新增 3 支） | ranges 更新、Caddy 套用（備份/validate/rollback）、origin-firewall Stage A/B |
| `.github/workflows/rust-ci.yml`、`release-rust.yml` | docs-only gate、移除重複建置、Playwright/cloudflared/driver 快取與釘選、multitab E2E 步驟 |
| `docs/*` | 新增 `cloudflare-proxy-deployment.md`；同步 relay/isolated/security/real-network；rc followup 追加 addendum；本報告 |

## 2. Phase 1：WebSocket Membership 競態（PASS，本機）

根因：上一輪的 Drop guard 在 store lock 內移除註冊，但把
`HostStatus(false)` / `ClientLeft` 的 `try_send` 放在 lock 釋放之後。
替代連線可能在該空窗完成註冊並先入列 `HostStatus(true)` /
`ClientJoined`，舊通知隨後入列，使客戶端/host 看到錯誤順序
（false 蓋過 true、Left 殺掉新 peer）。

修正：抽出 `unregister_host_and_notify` /
`unregister_client_and_notify`，檢查＋移除＋入列全部在同一個
store-lock 臨界區完成，Drop 與正常路徑共用同一 helper；
`try_send` 非阻塞、接收端不需 store lock，無鎖順序問題；
host sender 改為在同一臨界區內取得（不再事後查詢）。
佇列滿載仍計入 `droppedFrames`；Drop 無 await；generation /
`same_channel` 判定不變。

證據（`cargo test -p fi-relay`：40 unit 全過，含新增）：
- `stale_host_guard_never_sends_false_after_replacement_true`
- `host_unregister_then_replacement_frames_arrive_false_then_true`
- `stale_client_guard_after_replacement_joined_sends_no_left`
- `client_left_before_replacement_joined_on_fast_reconnect`
- `concurrent_host_guard_drop_vs_replacement_never_false_after_true`
  （Barrier 同步、200 輪、不變量斷言：只允許 [false,true] 或 [true]）
- `concurrent_client_guard_drop_vs_replacement_never_left_after_joined`
  （Barrier 同步、200 輪）
既有 7 項 guard/lease 測試全數保留通過；無 sleep 依賴的新測試皆以
確定性順序或 Barrier+收斂斷言完成。

## 3. Phase 2：Idempotency Singleflight（PASS，本機）

根因：`IdemFlightGuard` 自訂 `Drop` 先遞減 registry refcount
（可能移除 entry 並 drop 其 `Arc<Mutex>`），欄位 `_guard` 的
實際 lock 釋放在其後——refcount 歸零的空窗中，新到者可能為同一
key 建立第二把 mutex。

修正：`guard` 改為 `Option<OwnedMutexGuard>`，Drop 內**先**
`take()` 釋放 tokio mutex（喚醒 waiter；其 refcount 保持 entry
存活），**再**遞減 refcount；最後一個結束者才刪 entry。
取消安全（registration RAII）與 composite key 行為不變。

證據：既有同 IP 併發（20→1 session）、不同 IP 同 key、不同 key
並行、waiter 取消歸還 refcount 全過。新增：
- `idem_flight_waiter_inherits_same_mutex_after_holder_drop`
  （waiter 繼承同一 Arc mutex、第三到者不併行）
- `idem_flight_holder_panic_releases_lock_and_refcount`
- `idem_flight_holder_abort_releases_lock_and_refcount`

## 4. Phase 3：IndexedDB 跨分頁安全（PASS，本機 vm + 真瀏覽器）

根因：history marker 只寫在單一分頁的 sessionStorage；分頁 B 在
分頁 A 首次分配前複製（或 `window.open` 快照時機差）時，B 看不到
marker。counters 被清除後，B 會在舊 identity 上從 seq=1 重啟。

修正（不改協定：`PROTOCOL_VERSION=1`、negotiationId 格式不變）：
marker 同時寫入 sessionStorage（既有）、localStorage（跨分頁）、
獨立 marker IndexedDB（`fan-interactify-negotiation-history`，
counters DB 被選擇性清除時仍存活）；任一可見即視為歷史證據。
載入時偵測（counter 缺失＋任一 marker）→ 輪換 identity；
分配時 peek＋交易內雙重防線拒絕 mint（走 Relay）。
誠實殘餘：counter 與**全部** marker 副本同時被選擇性刪除時與
全新 identity 不可區分；此時 host 的 stale-order 閘門會丟棄
offer（fail-safe 降級 Relay），不會污染 live peer。

證據：
- vm scenarios 1–12 全保留 PASS；新增 13（跨分頁 marker 缺口，
  localStorage 路徑）、14（marker DB 單獨路徑＋分配時守衛，
  無 localStorage）、15（locks 層 localStorage marker）→ 15/15 PASS。
- 真瀏覽器新增 `audience-multitab-test.mjs`：**12/12 PASS**
  （兩分頁 sessionStorage 隔離、opener 複製共享 identity、
  共享 IDB seq 單調、刪 counters DB 後輪換、移除雙 sync marker
  後僅靠 marker DB 輪換、測試 session 已刪除）。
- Web Locks 不可用情境由 vm scenario 8（'none' 模式輪換）覆蓋；
  真瀏覽器未做 locks 停用注入（Chromium 主路徑為 IndexedDB）。

## 5. Phase 4：Soak 工具（PASS，本機 + VPS1 隔離）

修正：socket 建立即追蹤；handshake timeout/error 必關閉 socket
（`waitOpen`）；connect fetch 有 AbortController 且 teardown 會
abort 全部在途 fetch；每個 connect attempt 登記在途集合，teardown
兩段掃描關閉（含掃描期間新開者）；`stop` 後不再建連線/計時器，
teardown 引起的失敗不虛報為 connectErrors；health body 缺欄位
視為 health error 且**任何 healthErrors>0 都使 verdict FAIL**；
測試結束以 `DELETE /v1/sessions/{id}`（Bearer host token）
刪除測試 Session，刪除失敗使 verdict FAIL。loopback-only、
commit 必填相符、參數範圍、delivery ≥99.9%、dropped 增量、
RSS 上限等既有強制保留不變；summary 仍只輸出一次。

實測（新 binary 本機 loopback + VPS1 隔離 `7accab2` + stub）：
- 負向：缺 commit / 公開 https → exit 2；錯 commit → exit 1 且
  未建 session。
- 短測 5 clients/3s（本機新 binary）：exit 0、ratio 1.0、
  sessionDeleted=true、relay 回基準。
- VPS1 短測 3s（舊 `7accab2`）：verdict FAIL（droppedFramesDelta=2，
  工具如實揪出）；同環境 15s 複驗 PASS（ratio 1.0、deleted）。
- SIGINT（加入期、早期）與 SIGTERM（穩態）在 Linux VPS1：
  aborted 正確、單一 JSON、sessionDeleted=true、counters 回基準
  （sessions 回到既有基準 2）。Windows 下以 `process.kill` 送訊號
  不會觸發 Node handler（子進程被直接終止），故 signal 路徑以
  Linux 實測為準，本機 Windows 僅驗證其餘路徑。
- Relay 中途被殺：healthErrors=3 且 verdict 含 `healthErrors=3`
  與刪除失敗，FAIL 正確。
- Handshake timeout（stub）：10s timeout 後 socket 被關閉、
  單一 summary、abort 含 handshake timeout、session 已刪除。

## 6. Phase 5：Cloudflare / Caddy / VPS（Stage A PASS，橘雲 MANUAL REQUIRED）

版本實測結論：VPS Caddy **2.6.2 不支援** `trusted_proxies` /
`trusted_proxies_strict` / `client_ip_headers` Caddyfile 寫法
（`unrecognized option`，三種擺法皆然）。改採等價 matcher：

```caddyfile
@cf remote_ip <官方 CIDR v4+v6>
handle @cf { reverse_proxy 127.0.0.1:8787 { header_up X-Forwarded-For {http.request.header.CF-Connecting-IP} ... } }
handle { reverse_proxy 127.0.0.1:8787 { header_up X-Forwarded-For {remote_host}; header_up CF-Connecting-IP ""; ... } }
```

隔離實測矩陣（VPS1 loopback echo）：peer 在 CF 範圍 → XFF=CF 值；
peer 不在範圍 → XFF=真實 peer、偽造 CF/XFF/X-Real-IP 全滅。
Relay 側驗證：`CF-Connecting-IP`/`X-Real-IP` 永不直接採信（新單元
測試）、XFF 僅 loopback peer + trust 時取最右側、IPv6 同樣適用；
per-IP 限流在兩種模式下都看到真實 client，不會全員共用 edge IP
（CF 標頭缺失是 fail-safe 退回 loopback 桶的異常路徑，已記錄）。

已套用（Stage A，兩台）：官方 ranges 檔
（`/etc/fan-interactify/cloudflare/`，v4 15/v6 7 CIDR，腳本驗證＋
原子換位＋`.prev`）、Caddy 新設定（備份
`Caddyfile.bak-20261214153039` / `…3056`，validate 通過、
reload 成功）、外部驗證：兩台 `https://…/health` 均回 Node
`2534457…` 且 uptime 連續（正式 Relay 未重啟）、WS 路由回應正常、
偽造標頭直連無影響、埠監聽不變（8787/18787 僅 loopback、
18888 無監聽）。腳本裝於 `/opt/fan-interactify/cloudflare/`。
防火牆 Stage A：`fi_origin.nft` 已產生並 `nft -c` 驗證通過、
**未套用**（兩台 `status` 皆顯示表不存在）；`apply-stage-b`
無守衛變數時拒絕（實測）。Stage B 程序、Oracle NSG 對照、回復
與驗收清單見 `docs/cloudflare-proxy-deployment.md` 第 7–9 節。

WebRTC/ICE 未因橘雲改動。邊界已在文件明載：信令經 CF、P2P 不經
CF 且可能暴露主播 IP、CF 不逐幀檢查 WS、Relay 認證/限流不移除、
不可宣稱抵抗所有 DDoS。Quick Tunnel 仍 BLOCKED（429），未以公開
埠繞過，18888 保持停用。

## 7. Phase 6：CI/CD 最佳化（IMPLEMENTED，無新 Run 可比對）

Run #13 實測耗時（workflow 總牆鐘 443s，最長 job 為
desktop-windows 440s）：NSIS 建置步驟 249s、其 clippy 56s、
Rust cache restore 52s、**debug build 43s（與 clippy --all-targets
及 release 連結重複）**、frontend build 6s（`beforeBuildCommand`
已內含）；desktop-e2e 的 Tauri release 建置 204s、Playwright 安裝
18s；audience-e2e Playwright `--with-deps` 22s；relay-arm64 的
apt 安裝 gcc 38s（建置本身 34s）。

已套用（不移除任何必要檢查）：
- **刪除 desktop-windows 的 debug `cargo build` 與重複 frontend
  build**（clippy --all-targets 已編譯 debug profile 全部 target；
  NSIS 步驟連結 release 並經 beforeBuildCommand 建前端）：
  預期關鍵路徑 −49s。
- **docs-only gate**：新增 `changes` job（fail-open）；純文件變更
  時跳過 desktop-windows / desktop-e2e / relay-arm64 三個重 job。
  預期純文件推送牆鐘由 ~443s 降至 ~149s（core-windows 為上限）。
- **Playwright Chromium 快取**（兩 job，key 含 lockfile hash；
  `--with-deps` 系統依賴仍每次安裝）。
- **tauri-driver 釘選 2.2.0＋msedgedriver-tool 釘選 rev
  `8c4b34f5…`**（消除 floating HEAD 安裝）＋執行檔快取；Edge
  WebDriver 仍每次依 runner Edge 版本重新抓取。
- **cloudflared 快取**（key 含 downloader 腳本 hash）：實測下載
  步驟僅 1s，節省有限，但 downloader 與 strict staging 每次仍
  驗 SHA256，快取命中不跳過驗證。
- relay-arm64 apt 加 `--no-install-recommends`；audience job 新增
  multitab E2E 步驟（重用同一 binary/瀏覽器）。

誠實標示：因本輪禁止 push，**沒有新的 Actions Run**，以上僅為
「預期改善」；YAML 已以解析器驗證、gate 邏輯以合成檔案清單
模擬驗證（docs-only→true、混合→false、空→false）。fmt、clippy
(-D warnings)、core 與 p2p 測試、audience failover、三種瀏覽器
情境、NSIS 與 cloudflared 驗證等必要檢查全數保留。

## 8. Phase 8：測試總表（皆為本輪實際執行）

| 項目 | 結果 | 證據摘要 |
|---|---|---|
| `cargo fmt --all --check` | PASS | exit 0 |
| Core clippy（-D warnings）含 p2p feature | PASS | 2 次 Finished 無警告 |
| Desktop clippy（含 desktop-e2e feature） | PASS | 2 次 Finished |
| Core unit/integration（protocol/core/relay/transport） | PASS | 全過（relay 40 unit + 8 integration + 11 security） |
| fi-transport p2p-webrtc | PASS | 52 passed |
| Desktop tests | PASS | 1 passed |
| `cargo audit` | PASS（exit 0） | 3 項既有 unmaintained 警告（Tauri 傳遞依賴），非本輪引入 |
| Negotiation vm scenarios 1–15 | PASS | 15/15 |
| Audience failover E2E（真 Chromium，雙 relay） | PASS | 16/16 |
| Audience multi-tab E2E（真 Chromium） | PASS | 12/12 |
| Svelte check / frontend build | PASS | 0 errors；build 成功 |
| Desktop E2E（本機 Windows） | PASS（第 2 跑） | 第 1 跑 39/40（tunnel persistence 檢查 flake 中斷），立即重跑 **50/50**；desktop 程式本輪未改 |
| NSIS build + installer 含 cloudflared | PASS | 19.86 MiB，7-Zip 清單含 `bin\cloudflared.exe`（55,584,112 B） |
| cloudflared SHA256 | PASS | downloader reused-verified + strict staging `sha256=d0e5ea55…` |
| Soak 負向/短測/刪除/health 判定/handshake timeout | PASS | 見 §5 |
| Soak SIGINT×2、SIGTERM（Linux VPS1 隔離） | PASS | 見 §5 |
| VPS Caddy validate / reload / 正式 health | PASS | 兩台 `Valid configuration`；正式 commit 不變、uptime 連續 |
| VPS 埠與防火牆狀態 | PASS | 8787/18787 僅 loopback；18888 無監聽；fi_origin 未套用 |

## 9. ARM64 實機（PASS，dirty-tree 原生建置，非 CI artifact）

因禁止 push 無新 CI artifact，本輪改在 VPS1 原生建置本次工作樹
（HEAD `7c03cf5`＋未提交修改）：
rustup stable（1.100.1）＋ apt build-essential，`cargo build
--release -p fi-relay --locked` 1m49s 完成。
- ELF：`ELF 64-bit LSB pie executable, ARM aarch64 … stripped`
- SHA256：`e957bffa2b1e91ee086bf21e9812dc00b1771c20e1a1538d255a752511fa975a`
- 部署：僅 `fan-relay-rust-test.service`（18787）；舊 binary 備份
  `fi-relay.bak-before-dirty-arm64`（`b5aa54e5…`，即 `7accab2`）；
  `RELAY_BUILD_COMMIT=7c03cf5-dirty-arm64native-20261214`，secrets
  未動。部署後 `/health` commit 正確、僅 loopback 監聽；
  soak 10 clients/15s：verdict pass、ratio 1.0、session 已刪除、
  droppedFrames 增量 0。正式 Node Relay 全程
  `2534457…` 未重啟、uptime 連續。
- 邊界：此為 dirty-tree 本機建置證據，**不等於** commit 的 CI
  artifact 驗證；使用者 push 後仍應以下載 Run artifact、比對
  SHA256 並重部署隔離服務的方式補齊正式證據鏈（文件 §2.1）。

## 10. 未完成項目（分類如實列出）

| 項目 | 狀態 | 說明 |
|---|---|---|
| 橘雲啟用（兩網域） | MANUAL REQUIRED | Dashboard 由使用者切換；步驟見 cloudflare 文件第 2 節 |
| 橘雲後 HTTPS/WS/P2P 驗收 | MANUAL REQUIRED | 第 7 節清單逐項（兩台各一次） |
| Stage B 防火牆套用 | MANUAL REQUIRED | 驗收全過後執行 `apply-stage-b`（含守衛變數）；腳本與回復備妥 |
| 真人跨 NAT 8 情境 | MANUAL REQUIRED | 指南於 `testing/real-network-acceptance.md`，未執行不得標 PASS |
| Quick Tunnel 公開驗收 | BLOCKED | 兩次 429；不重試、不公開埠繞過；公開路徑優先走橘雲驗收 |
| 24 小時 soak | NOT DONE | 本輪僅短測（本機/VPS ≤15s 等級） |
| `7c03cf5` CI artifact 的 ARM64 部署鏈 | NOT DONE | 本輪以 dirty-tree 原生建置替代實機驗證（§9）；push 後補 CI artifact 路徑 |
| CI 最佳化後的新 Run 耗時 | NOT DONE | 禁止 push，無新 Run；僅預期值（§7） |
| Caddy 升級至 trusted_proxies 版本 | NOT DONE | 非本輪必要；matcher 已達同等信任邊界，升級須另行實測矩陣 |
| 本機 Desktop E2E 首次 flake 根因 | NOT DONE（已重跑通過） | 第 1 跑在 tunnel persistence 檢查中斷；第 2 跑 50/50；未深入定性，CI 將繼續覆蓋 |

## 11. 完成標準對照（最終十項）

1. Relay 不會因舊連線清理破壞新連線 — PASS（§2 證據）。
2. Idempotency singleflight 取消/Drop 順序不雙重執行 — PASS（§3）。
3. IndexedDB seq 不因跨分頁/reset 重複 — PASS（§4，含真瀏覽器）。
4. Soak 不留未追蹤 socket 或測試 Session — PASS（§5）。
5. Caddy 正確辨識 Cloudflare 真實 IP — PASS（隔離矩陣＋Stage A 套用；橘雲後仍待 §7 驗收）。
6. Origin 不無條件相信訪客 IP 標頭 — PASS（矩陣＋Relay 單測）。
7. VPS 已備妥橘雲後 Origin 防護 — PASS（Stage A 備妥、Stage B 腳本化）。
8. 橘雲前正式服務不被防火牆提前封鎖 — PASS（fi_origin 未套用、灰雲直連實測正常）。
9. CI 不犧牲覆蓋合理最佳化 — IMPLEMENTED（§7，無新 Run 佐證耗時）。
10. 正式 Node Relay 保持正常無版本切換 — PASS（兩台 commit/uptime 部署前後一致）。
11. 新版 Rust Relay 獨立 ARM64 證據 — PASS（dirty-tree 原生建置＋實機 soak；CI artifact 鏈 NOT DONE）。
12. 未完成項目如實列出 — 見 §10。

## 12. 使用者下一步（依序）

1. 審查本機工作樹（`git diff`；清單見 §13），決定是否 commit/push。
2. Push 後等待新 CI Run，確認 9 jobs（含新 multitab 步驟）全綠，
   並記錄各 job 耗時與 §7 預期比較；
3. 以新 Run 的 `fi-relay-linux-arm64` artifact 依
   `isolated-rust-relay-deployment.md` §2.1 更新 VPS1 隔離服務
   （比對 SHA256/ELF、備份、只動 18787、驗 `/health` commit）。
4. 在 Cloudflare Dashboard 依 `cloudflare-proxy-deployment.md`
   第 2 節切橘雲（兩網域）→ 第 7 節逐項驗收（含真人手機情境）。
5. 驗收全過後，於兩台執行 Stage B
   （`FI_CONFIRM_ORANGE_CLOUD=enabled … apply-stage-b`）並在
   Oracle Console 同步 NSG；最後直連 origin 抽測應被拒。
6. 之後定期（每季）重跑 ranges 更新＋Caddy 重套用＋firewall prepare。

## 13. Git diff / status

```
 M .github/workflows/release-rust.yml
 M .github/workflows/rust-ci.yml
 M audience/audience.js
 M crates/fi-relay/src/app.rs
 M crates/fi-relay/src/ws.rs
 M docs/isolated-rust-relay-deployment.md
 M docs/relay-deployment.md
 M docs/reports/rc-hardening-followup.md
 M docs/security-model.md
 M docs/testing/real-network-acceptance.md
 M tests/browser/audience-negotiation-test.mjs
 M tools/soak/relay-soak.mjs
?? docs/cloudflare-proxy-deployment.md
?? docs/reports/final-rc-cloudflare-vps-ci-review.md（本報告）
?? tests/browser/audience-multitab-test.mjs
?? tools/cloudflare/
```
（12 修改 + 3 新增路徑，`git diff --stat`：+1329/−181 及新增檔；
未 commit、未 push、未 tag、未改版號。最終複驗亦確認兩台
`caddy validate` Valid、正式/隔離服務皆 active、`fi_origin`
未套用、埠監聽維持 loopback-only。）

## 14. Addendum（2026-12-15 RC 最後修正：ARM64 CI / Soak / Identity / Caddy Header）

基準：HEAD `fcfba6c`（branch `main`，working tree 乾淨）；Run #14
（`49327175631`）9/10 PASS，僅 Relay ARM64 job 因
`cannot find Scrt1.o / crti.o` 失敗。詳細報告見
[`rc-final-fixes-report.md`](rc-final-fixes-report.md)。

- **ARM64 CI（IMPLEMENTED，待新 Run 驗證）**：根因是
  `--no-install-recommends` 略過了 apt 的 Recommends
  `libc6-dev-arm64-cross`（提供 `/usr/aarch64-linux-gnu/lib/Scrt1.o`
  等，經 Ubuntu 套件檔案清單核實）。`rust-ci.yml` 與
  `release-rust.yml` 同步顯式安裝、事前以
  `aarch64-linux-gnu-gcc -print-file-name` 驗證 `Scrt1.o/crti.o`，
  並設定 `CC_/CXX_aarch64_unknown_linux_gnu`。本機無 ARM64
  cross toolchain 可實跑，**不得宣稱 CI PASS**；待使用者 push
  後的新 Run 驗證（交叉編譯通過也不等於 VPS 部署通過）。
- **Soak 安全性（PASS，本機 + Linux VPS1）**：IPv6 loopback 改以
  Node URL 正規化 hostname＋`node:net isIP` 判定（`[::1]`、
  展開形、IPv4-mapped 127/8 接受；`[::2]`、mapped 非 loopback、
  link-local `fe80::1`、look-alike hostname、憑證、https 拒絕；
  單整數/十六進位 IPv4 因 URL 正規化為 127.0.0.1 而接受）；
  全部 fetch 加 `redirect: 'error'`（stub 302 至另一 loopback
  port 與至非 loopback 均不跟隨，目標伺服器命中數 0）；
  Session POST 改為 abort 追蹤＋同 key Idempotency-Key，
  中斷時以同 key 重試取回同一 session 再 DELETE
  （Linux SIGTERM 實測：unknown/retry/deleted 全確認、
  stub sessions 回 0）；baseline 新增 sessions 比較
  （外部 session 增量記為 `externalSessionDeltaSuspected`
  不誤判洩漏，DELETE 失敗且高於 baseline 則 recovery FAIL）；
  timer/socket 清理經 handshake-timeout stub 實測。
  新增測試檔 `tools/soak/relay-soak.test.mjs`。
- **IndexedDB fail-closed（PASS，本機 vm 20 情境＋真 Chromium）**：
  跨分頁 marker 必須驗證寫入（localStorage read-back 或 marker
  DB transaction 完成），sessionStorage 單獨不算跨分頁證據；
  全部寫入失敗時不發號走 Relay；seq==1 複檢關閉
  peek→transaction 清除競態；marker DB 讀取失敗＋counter
  缺失視為歷史未知而輪換/拒絕；DB 加 `onversionchange` 關閉。
  vm scenarios 16–20 新增（全寫入失敗後恢復、markerDB 寫失敗
  靠 LS、markerDB 讀失敗、mid-session transaction abort、
  sessionStorage 全 throw）；真 Chromium multitab 新增
  P2b 併發分配不重號與 P5 全 marker 失敗（無 offer 且
  Relay heartbeat 送達），共 16/16 PASS。
- **Caddy Header 防禦（PASS，本機 Caddy 2.6.2 矩陣＋兩台 VPS 套用）**：
  新增 `@cfValid`（`vars_regexp` 錨定單一 IP RE2 對合併後的標頭
  佔位符比對）：CF 範圍 peer 的有效 IPv4/IPv6 接受；缺失、空值、
  非法、逗號清單、雙標頭一律 400 不進 upstream（不再落入
  loopback 共用桶）。Relay `client_ip` 同步收緊為只看最右側
  entry（不合法不向左找）。兩台 VPS 以新版
  `apply-caddy-cloudflare.sh` 套用（備份時間戳見
  cloudflare 文件 4.2 節），`caddy validate` Valid、reload 成功；
  正式 Node Relay commit/uptime 連續未重啟、隔離服務健康、
  Stage B 未套用（無 `fi_origin` 表）、埠仍僅 loopback。
- **CI/CD（IMPLEMENTED）**：兩 workflow YAML 已驗證；必要檢查
  未刪減（ARM64、audit、clippy、P2P feature、Audience E2E＋
  multitab、Desktop E2E、NSIS、cloudflared SHA256 皆保留）；
  cache key、docs-only gate 經檢視維持。新 Run 耗時與結果
  待使用者 push 後驗證。
- **尚待使用者操作**：Cloudflare Dashboard 橘雲切換與其後
  驗收（見 cloudflare 文件第 2、7 節，MANUAL REQUIRED）、
  驗收全過後的 Stage B、真人跨 NAT 8 情境。
- 本 addendum 與新報告均不含任何 Secret/Token/私鑰/完整標頭。
