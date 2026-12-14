# Fan-Interactify RC 最後修正報告（2026-12-15）

狀態詞彙：`PASS`（實際執行成功）｜`IMPLEMENTED`（已實作，未完成外部驗證）｜
`NOT DONE`（未執行）｜`MANUAL REQUIRED`（需使用者操作）｜`BLOCKED`（受外部因素阻礙）。

基準：HEAD `fcfba6cbbb235430ffbe0e2fc540d11102bc87f7`（`main`，開始時
working tree 乾淨）；Run #14（`49327175631`）9/10 jobs PASS，
僅 Relay ARM64 build FAIL。本輪未 commit、未 push、未 tag、未改版號；
未修改 Cloudflare Dashboard；未切橘雲；未執行 Stage B；
未重啟或變更正式 Node Relay；未公開 8787/18787/18888；
未執行公網壓力測試或 24 小時 soak。本報告不含任何
Secret、Token、私鑰或完整敏感 Header。

## 1. 本輪修改摘要

| 檔案 | 修改 | 狀態 |
|---|---|---|
| `.github/workflows/rust-ci.yml` | ARM64 裝 `libc6-dev-arm64-cross`、`Scrt1.o/crti.o` 事前驗證、`CC_/CXX_aarch64…` | IMPLEMENTED（待新 Run） |
| `.github/workflows/release-rust.yml` | 與上同步一致的 ARM64 環境 | IMPLEMENTED（待 Release 實跑） |
| `tools/soak/relay-soak.mjs` | IPv6 loopback 正規化判定、全部 fetch `redirect:'error'`、Session POST abort 追蹤＋同 key idempotency 恢復、sessions baseline | PASS（本機＋Linux VPS1） |
| `tools/soak/relay-soak.test.mjs`（新增） | 上述邊界的 stub 回歸測試（validation/redirect/post-abort/ws/timeout 分組） | PASS |
| `audience/audience.js` | Marker 跨分頁副本驗證寫入、seq==1 複檢、marker DB 讀失敗 fail-closed、`onversionchange` 關閉連線 | PASS（vm 20＋Chromium 16） |
| `tests/browser/audience-negotiation-test.mjs` | scenarios 16–20 新增；fake IDB/LS/sessionStorage 故障旗標 | PASS 20/20 |
| `tests/browser/audience-multitab-test.mjs` | P2b 併發分配、P5 全 marker 失敗 fail-closed＋Relay heartbeat；deleteDatabase 單 request 等待、關閉分頁確定性等待 | PASS 16/16 |
| `tools/cloudflare/apply-caddy-cloudflare.sh` | `@cfValid`（`vars_regexp` 錨定單一 IP RE2）：CF peer 無單一合法 `CF-Connecting-IP` 時 400；形狀守衛允許本腳本生成的舊/新形狀重跑 | PASS（2.6.2 矩陣＋兩台 VPS） |
| `crates/fi-relay/src/app.rs` | `client_ip` 收緊：只看最右側 XFF entry，不合法不向左找可解析值＋新斷言 | PASS |
| 文件 5 份 | cloudflare-proxy-deployment、security-model、relay-deployment、real-network-acceptance、final-rc 報告 addendum §14、本報告 | 本文件 |

未動 Protocol Version、未新增依賴、未做架構重構、未改無關 UI。

## 2. ARM64 CI 修正前後（IMPLEMENTED）

修正前（Run #14 實際日誌）：

```text
linking with `aarch64-linux-gnu-gcc` failed
/usr/bin/aarch64-linux-gnu-ld.bfd: cannot find Scrt1.o: No such file or directory
/usr/bin/aarch64-linux-gnu-ld.bfd: cannot find crti.o: No such file or directory
```

根因：`gcc-aarch64-linux-gnu` 在 apt 上僅 Recommends
`libc6-dev-arm64-cross`，而 workflow 使用 `--no-install-recommends`，
該套件被略過，只剩 x86_64 host libc，ARM64 sysroot 沒有
`Scrt1.o`／`crti.o`。經 Ubuntu 套件檔案清單核實，
`libc6-dev-arm64-cross`（noble/amd64）確實提供
`/usr/aarch64-linux-gnu/lib/Scrt1.o`、`/usr/aarch64-linux-gnu/lib/crti.o`
及 libc 開發檔，linker sysroot 為 aarch64，不會誤用 host libc。

修正後（兩 workflow 一致）：

```bash
sudo apt-get install -y --no-install-recommends \
  gcc-aarch64-linux-gnu libc6-dev-arm64-cross
aarch64-linux-gnu-gcc --print-sysroot
for f in Scrt1.o crti.o; do
  p="$(aarch64-linux-gnu-gcc -print-file-name="$f")"; test -f "$p"
done
# 建置 env 另加：
CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc
CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++
cargo build --release -p fi-relay --target aarch64-unknown-linux-gnu --locked
file target/aarch64-unknown-linux-gnu/release/fi-relay | grep -q "ARM aarch64"
```

Target 仍為 `aarch64-unknown-linux-gnu`，ELF 架構驗證步驟保留。
本機（Windows）無 ARM64 cross toolchain，未實跑 cross-compile，
故狀態為 IMPLEMENTED 而非 PASS；待使用者 push 後的新
GitHub Actions Run 驗證。交叉編譯 PASS 不等於 VPS 部署 PASS。

## 3. Soak 安全性修正（PASS）

- **IPv6/loopback**：舊碼以 `u.hostname === '::1'` 判定，但 Node
  URL 回報的是帶括號的 `"[::1]"`，等於永遠拒絕合法 IPv6
  loopback（同時是潛在誤判面）。新碼先由 URL parser 正規化
  （`[0:0:…:1]`→`[::1]`，`[::ffff:127.0.0.1]`→`[::ffff:7f00:1]`，
  單整數/十六進位/八進位 IPv4→dotted decimal），去括號後以
  `node:net isIP` 為語法 oracle，再以 8 群組展開判定
  `::1` 或 IPv4-mapped 且嵌入 IPv4 ∈ 127/8。測試（stub，全部
  loopback，未請求公網）：接受 `[::1]`、展開 `::1`、mapped
  loopback、localhost、三種數字 IPv4 正規化形；拒絕 `[::2]`、
  `fe80::1`、mapped 8.8.8.8、public IPv4、`localhost.evil.com`、
  `127.0.0.1.evil.com`、https、內嵌憑證（exit 2）。
- **Redirect**：health／create／retry-create／connect／DELETE
  共 4 個 fetch 呼叫點全加 `redirect:'error'`（來源掃描測試
  斷言 fetch 數＝redirect 數）。stub 回 302 至另一 loopback
  port：`targetHits=0` 未跟隨；302 至非 loopback URL 同樣
  以 error 拒絕（undici 在跟隨前拋錯，未發出任何外部請求）。
- **Session POST 中斷**：create 改為 AbortController 追蹤
  （10 秒 bound、teardown 可 abort、timer 必清除）並帶per-run
  `Idempotency-Key`。若 abort 發生在 response body 解析前，
  state 記為 unknown，teardown 以同 key 重試一次：relay 端
  singleflight 回放同一 session＋tokens（或原請求未落地時
  新建一個並由同次 cleanup DELETE），絕不觸碰其他 session。
  若該 bounded retry 也失敗，summary 記
  `sessionCreateUnknown=true` 且 verdict FAIL，工具頭與文件
  明載殘留風險：可能留下 orphan 直到 Relay 的
  unclaimed-session TTL（預設 5 分鐘）回收（IMPLEMENTED 的
  殘留路徑，本輪實測路徑為成功清理，非此殘留情境）。
- **Baseline sessions**：recovery 新增 sessions 維度
  （`recovery.target/final/sessionBaselineDelta/
  externalSessionDeltaSuspected`）。自己的 session 經 DELETE
  證實刪除後仍有的正 delta 記為外部干擾、不誤判泄漏；
  未確認刪除且 sessions 高於 baseline 則 recovery FAIL。
  soak 僅支援隔離 instance，本設計在文件明載。
- **Timer/socket**：health/connect/create/delete/retry 的
  timeout 皆清除；handshake timeout 關閉 socket（stub 實測
  upgrade socket 收到 close）；teardown 只執行一次、
  summary 只輸出一次（既有機制保留，新增 create abort 路徑
  經 signal 測試驗證）。

證據：本機 `node tools/soak/relay-soak.test.mjs` =
22 PASS＋2 SKIP（win32 signal，見第 7 節）；Linux VPS1
`post-abort`＋`ws` 分組全 PASS（SIGTERM 中斷 create 經
idempotency retry 清理；SIGINT 穩態清理）；VPS1 隔離
Rust Relay（127.0.0.1:18787）3 clients/3s 實跑
`soak_exit=0`（connected=3、sessionDeleted=true、
sessionBaselineDelta=0），跑後該服務 health
sessions/clients/connections 均為 0。

## 4. IndexedDB fail-closed 行為（PASS）

既有三層 marker（sessionStorage／localStorage／marker DB）與
scenarios 1–15、multitab P1–P4 保留。本輪補強：

1. **驗證寫入**：`negotiationHistoryWrite` 回傳跨分頁確認
   （localStorage read-back 值相等，或 marker DB transaction
   `oncomplete`）。sessionStorage 副本仍寫（同分頁 reload
   證據）但不計入跨分頁確認。idb/locks 兩模式下 allocation
   若無任一跨分頁確認 → 回 null → Relay（不阻死主流程）。
   覆蓋：sessionStorage 可寫但其餘不可寫（僅同分頁證據時
   跨分頁確認失敗→Relay）、LS 可寫但 marker DB 不可用
   （LS 確認）、marker DB 可寫但 LS 不可用（DB 確認）、
   三者全不可寫（fail closed，scenario 16）。
2. **seq==1 複檢**：transaction 建立新 counter row（seq==1）
   後、寫入自己的 marker 前，再檢視先前歷史（sync markers／
   marker DB），關閉 peek→transaction 間 counter 被清除的
   競態窗；marker DB 讀失敗亦視為未知歷史而回 null。
3. **讀取失敗方向**：counter 缺失／不可讀時，marker DB 讀
   錯誤由舊的「當作無 marker」改為上拋，由 load 時
   partial-reset 偵測（輪換 identity）與 allocation 守衛
   （拒絕發號）fail-closed 處理。
4. **`onversionchange`**：兩 DB 連線在外部刪除/升級時關閉
   並清除 cached promise，避免閒置連線讓其他分頁的刪除
   永久 blocked（multitab 測試的實測阻塞點）。
5. 既有情境不回歸：counter 清除＋任一 marker 存在 → 輪換
   （scenarios 9/12/13/14/15、multitab P3/P4）；僅
   sessionStorage marker（scenario 9 的新 IDB 路徑）；
   opener 複製 snapshot（P2）、雙分頁同時初始化（P2）、
   同時產生 Offer（P2b 新測：fresh seqs 3,4 不重號）；
   輪換期間另一分頁的操作由 scenario 10 覆蓋（兩分頁各自
   輪換為不同新 identity）；Web Locks 不可用 → `none`
   模式輪換（scenario 8）；IDB transaction abort → 不發號
   （scenario 19 mid-session abort 新測）。
6. **真 Chromium P5**：init script 令 session/local 的
   history key 寫入 throw 且 marker DB open 回 error，
   該分頁無 offer、Relay heartbeat 送達 host（fail closed
   且 Relay 可用，無無限重試/死鎖）。

殘餘（誠實）：counter 與**全部** marker 副本同時被選擇性
刪除、且 marker 讀取仍成功時，與全新 identity 不可區分；
此時 host 端 stale-order 閘門會丟棄 offer（降級安全），
不會污染 live negotiation。此為本機-only 設計的固有界限。

## 5. Caddy Header 防禦（PASS）

方法（Caddy 2.6.2 相容，已實測）：不用新版 `trusted_proxies`
語法。`@cfValid` matcher set = `remote_ip <CF CIDR> ∧
vars_regexp {http.request.header.CF-Connecting-IP} <錨定單一IP RE2>`。
`vars_regexp` 對佔位符合併後的字串比對是刻意的：重複同名標頭
被 Caddy 以逗號合併後必然不通過錨定比對（實測逐值比對的
`header_regexp` 是「任一命中放行」並會把逗號合併值送 upstream，
故不採用其宣稱多值安全）。RE2 嚴格度經 Python `ipaddress`
oracle＋3000 筆隨機變異比對（zone id 例外拒絕，CF 從不送
zone id）：合法 IPv4（無前導零）、完整/壓縮 IPv6、IPv4 tail
形式接受；其餘拒絕。

Caddy 2.6.2 本尊矩陣（loopback 模擬 CF peer、`[.]` 點寫法
quoted token，validate 與 run 均通過）：

| Peer | CF-Connecting-IP | 結果 |
|---|---|---|
| CF 範圍 | 有效 IPv4／IPv6／`::ffff:v4`／完整 IPv6 | 200，XFF=該值，CF/X-Real-IP 已清除 |
| CF 範圍 | 缺少／空值 | 400，不進 upstream |
| CF 範圍 | `not-an-ip`、`:::`、`gggg::1`、`01.2.3.4` | 400 |
| CF 範圍 | `1.2.3.4, 5.6.7.8` 單標頭逗號清單 | 400 |
| CF 範圍 | 兩個同名標頭（valid+valid、garbage+valid） | 400 |
| 非 CF 範圍 | 偽造標頭 | 直連分支（既有矩陣）：XFF=peer，偽造標頭刪除 |

Relay 端對應收緊：`client_ip` 只看 XFF 最右側 entry，
不合法退回 peer（不再向左找），新單元斷言覆蓋
「valid, garbage → peer」「garbage, valid → valid」「空 XFF」。
`CF-Connecting-IP`／`X-Real-IP` 仍永不直接採信。

## 6. VPS 修改紀錄（PASS，Stage A 補強；Stage B 未執行）

修改前實測（唯讀）：兩台 Caddy 2.6.2、舊 Stage A 形狀
（`handle @cf` 直接以 CF 標頭填 XFF，無驗證）、正式 Node
Relay（8787，`2534457…`）active 且 uptime ~121–123k 秒、
VPS1 隔離 Rust Relay（18787）active、VPS2 無 18787/18888
監聽、nft 僅 `ip`／`ip6 filter` 表（無 `fi_origin`）。

套用（兩台各一次，低風險路徑）：備份舊腳本 →
安裝新版 `apply-caddy-cloudflare.sh`（root:0755）→ 腳本本身
備份 Caddyfile →刷新官方 ranges（15 v4／7 v6 CIDR 驗證通過）
→ `caddy validate`（候選檔＋正式檔）→ `systemctl reload caddy`
→ upstream 與經 SNI 的 `/health` 驗證；失敗將自動 rollback
（本次兩台皆一次成功，未觸發 rollback）。
備份：VPS1 `Caddyfile.bak-20261214162215`、VPS2 `…2230`，
舊腳本 `apply-caddy-cloudflare.sh.bak-before-cfvalid`。

套用後實測：兩台 `Valid configuration`；caddy／fan-relay
active、VPS1 fan-relay-rust-test active；正式 Node Relay
commit 仍 `253445786c5039bc8d4bec85cdc0f10fbeb7a975` 且
uptime 連續增長（未重啟）；隔離 Rust Relay health 正常
（sessions/clients/connections=0）；偽造標頭直連（灰雲）
health 正常；`ss` 確認 8787／18787 僅 loopback、18888 無
監聽；`nft list tables` 僅 filter 表，Stage B 未套用。

## 7. 測試命令與實際結果

### Rust（PASS）

```text
cargo fmt --all --check                                    PASS (exit 0)
cargo clippy -p fi-protocol -p fi-core -p fi-relay
  -p fi-transport --locked --all-targets -- -D warnings    PASS
cargo clippy -p fan-interactify-desktop --locked
  --all-targets -- -D warnings                             PASS
cargo test -p fi-protocol -p fi-core -p fi-relay
  -p fi-transport --locked                                 PASS（全套，含 client_ip 新斷言 3 項）
cargo test -p fi-transport --features p2p-webrtc --locked  PASS（52 passed）
cargo test -p fan-interactify-desktop --locked             PASS（1 passed）
cargo audit                                                PASS (exit 0；3 項既有 unmaintained 警告，非本輪引入)
cargo build --release -p fi-relay --locked                 PASS（本機 x86_64，供 E2E 用）
```

### Browser（PASS）

```text
node tests/browser/audience-negotiation-test.mjs           PASS 20/20（scenarios 1–20）
node tests/browser/audience-multitab-test.mjs              PASS 16/16（P1/P2/P2b/P3/P4/P5/cleanup）
FAN_E2E_RELAY_BIN=target/release/fi-relay.exe
  node tests/browser/audience-failover-e2e.mjs             PASS 16/16
```

過程紀錄：multitab 第一次執行在 P3 的 `deleteDatabase`
以 retry-loop 重發刪除時掛起（佇列於 pending delete 之後）；
改為單一 request 等待同一 request 完成（blocked 後由
audience 的 `onversionchange` 關閉連線而完成），並以
`ctx.pages()` 確認其他分頁真的關閉後，16/16 穩定通過。

### Soak（PASS 本機＋Linux；win32 signal 為 SKIP 非 PASS）

```text
node tools/soak/relay-soak.test.mjs（本機 Windows）
  22 PASS、2 SKIP（SIGTERM-during-POST、steady SIGINT：
  win32 process.kill 不觸發 handler）、0 FAIL
Linux VPS1（aarch64，node v22，臨時目錄，測後已移除）:
  relay-soak.test.mjs post-abort   PASS（SIGTERM mid-create，
                                     idempotency retry 清理）
  relay-soak.test.mjs ws           PASS 4/4（normal/baseline、
                                     external delta、delete-fail recovery、
                                     steady SIGINT）
VPS1 隔離 Rust Relay 實跑 soak 3 clients/3s   soak_exit=0（PASS）
node --check tools/soak/relay-soak.mjs        PASS
```

### Caddy（PASS）

```text
Caddy 2.6.2 validate（quoted/unquoted 兩變體）  PASS
Caddy 2.6.2 echo 矩陣（vars_regexp 版）          PASS 全情境（見 §5 表）
IP regex oracle 比對（ipaddress＋隨機變異）      PASS 0 mismatch
套用後腳本內 CF_IP_RE 提取再驗                   PASS（與受測 pattern 逐字一致）
兩台 VPS caddy validate / reload / health        PASS（見 §6）
```

### CI YAML（PASS 解析；執行結果待新 Run）

```text
python yaml.safe_load 兩 workflow                 PASS
```

## 8. Git diff / status（本報告寫入前的快照）

```text
$ git status --short
 M .github/workflows/release-rust.yml
 M .github/workflows/rust-ci.yml
 M audience/audience.js
 M crates/fi-relay/src/app.rs
 M docs/cloudflare-proxy-deployment.md
 M docs/relay-deployment.md
 M docs/reports/final-rc-cloudflare-vps-ci-review.md
 M docs/security-model.md
 M docs/testing/real-network-acceptance.md
 M tests/browser/audience-multitab-test.mjs
 M tests/browser/audience-negotiation-test.mjs
 M tools/cloudflare/apply-caddy-cloudflare.sh
 M tools/soak/relay-soak.mjs
?? tools/soak/relay-soak.test.mjs

$ git diff --stat（tracked）
 13 files changed, 955 insertions(+), 121 deletions(-)
（另有新增未追蹤檔 tools/soak/relay-soak.test.mjs 與本報告；
HEAD 仍為 fcfba6c、branch main，未 commit/push/tag/改版號）
```

## 9. GitHub CI 尚待驗證項目（NOT DONE）

1. 使用者 push 後的新 `rust-ci` Run：ARM64 cross-compile
   （`Scrt1.o/crti.o` 驗證步驟必過）、其餘 9 jobs 回歸
   （fmt、core clippy/test 雙 OS、P2P feature、frontend、
   audience failover＋multitab E2E、desktop NSIS＋
   cloudflared SHA256 驗證、desktop E2E、audit）。
2. `release-rust.yml` 僅在手動 workflow_dispatch 時執行；
   其 ARM64 步驟與 CI 同步修正，須在下次 Release dispatch
   時實證（目前未執行，不得宣稱 PASS）。
3. docs-only gate 的實際耗時效益（無新 Run 可量測）、
   Playwright/cache 命中行為維持既有 key 設計（已檢視：
   Swatinem key 與預設 toolchain/target/lock 組合、
   Playwright key 含 lockfile hash、cloudflared key 含
   downloader hash＋每次 SHA256 複驗、driver-tools 釘選常數）；
   本輪未刪減任何必要檢查。

## 10. Cloudflare Dashboard 尚待使用者操作項目（MANUAL REQUIRED）

依 `docs/cloudflare-proxy-deployment.md` 第 2、7 節（Agent 未登入、
未修改 Dashboard）：

1. 兩網域 DNS 切橘雲（Proxied）、SSL/TLS Full (strict)、
   WebSockets 開啟、`/health`·`/signal`·`/v1/*`·`/j/*` 繞過快取建議；
2. 橘雲後驗收：HTTPS 無 525/526、`dig` 回 CF 任播位址、
   WS 升級正常、真實 IP 觀測、偽造標頭直連無效（矩陣對照）、
   P2P 與 Relay fallback 各情境、兩台節點各驗一次；
   並確認帶單一合法 CF-Connecting-IP 的請求不再被 @cfValid 400
   （真 Cloudflare 恆填單一值，400 應只出現在偽造/異常路徑）；
3. 驗收全部通過後才執行 Stage B（`origin-firewall.sh apply-stage-b`
   含守衛變數＋Oracle NSG 對應），在此之前不封鎖非 CF 的 80/443；
4. 真人跨 NAT 8 情境（`docs/testing/real-network-acceptance.md`）
   未執行前不得標記 PASS，仍 MANUAL REQUIRED。
   Quick Tunnel 仍 BLOCKED（429），本輪未重試。

## 完成標準對照

- ARM64 CI 與 Release Workflow 依賴修正：IMPLEMENTED（§2、§9）。
- Soak 不跟隨 Redirect 離開 Loopback、IPv6 正確辨識：PASS（§3）。
- Soak 中斷不留下可避免的 Session/Socket：PASS（實測路徑；
  retry 亦失敗的殘留路徑已明載並回報 verdict FAIL）。
- IndexedDB 不可靠時不重用舊 Identity：PASS（§4）。
- Cloudflare 缺少/偽造真實 IP Header 不被錯誤信任：PASS
  （Caddy 400 矩陣＋Relay 最右側收緊，§5）；
  橘雲啟用後的真實流量驗收仍 MANUAL REQUIRED（§10）。
- Caddy Stage A 正常、Stage B 保持未執行：PASS（§6）。
- 正式 Node Relay 不受影響：PASS（commit/uptime 連續，§6）。
- 必要測試完整保留：PASS（§7、§9）。
- 所有未完成項目如實記錄：見 §9、§10。

完成後停止，等待使用者審查。
