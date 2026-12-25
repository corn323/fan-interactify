# Relay 部署指南（Rust `fi-relay`，Oracle A1 ARM64）

本文件是 Rust Relay（`crates/fi-relay`）在 VPS 上的正式部署手冊。伺服器只執行單一
ARM64 binary，不需要 Node.js 或 npm。

> 範圍聲明：本文件描述部署程序。把新版 Relay 套用到正式 VPS、切換正式流量屬
> 每次執行的獨立決策，須另行核准；程式碼整理本身不會更動任何正式環境。
>
> **目前狀態（2026-12-14）**：正式流量仍為 Node Relay（兩台 VPS 的
> `fan-relay.service`，commit `2534457…`，未更動、未重啟）。
> GitHub `main` 為 `7c03cf5…`（Actions Run #13 9/9 success），但
> `7c03cf5` 尚未證明已部署到任何 VPS：VPS1 **隔離** Rust 測試服務
> `fan-relay-rust-test.service`（127.0.0.1:18787、獨立使用者/目錄/env）
> 目前運行 CI Run #12 artifact（commit `7accab2…`，SHA256 `b5aa54e5…`；
> 更早的 `b6f182e`/`064bb6e` binary 備份於同目錄），已完成 ARM64 實機
> 37 項檢查與 200 人 5 分鐘 smoke（證據見
> `docs/reports/rc-hardening-followup.md`）。該隔離服務不接公網流量、
> 不得視為正式服務。無論隔離或正式環境，換 binary 時必須同步更新
> env 的 `RELAY_BUILD_COMMIT`，否則 `/health` 會回報舊標記（binary
> 本身不內嵌 commit 字串）。
>
> Cloudflare 橘雲：Stage A（Caddy @cf 真實 IP + ranges + 防火牆規則檔）
> 已於 2026-12-14 套用兩台，橘雲本身尚未啟用、Stage B 未執行；
> 完整程序見 [`cloudflare-proxy-deployment.md`](cloudflare-proxy-deployment.md)。
>
> 本輪更新（2026-12-15）：CI Run #14 的 ARM64 job 因缺少
> `libc6-dev-arm64-cross` 而在連結時找不到 `Scrt1.o/crti.o`；
> `rust-ci.yml` 與 `release-rust.yml` 已同步修正（見第 3 節），
> 待使用者 push 後由新的 GitHub Actions Run 驗證——在那之前
> 不宣稱 ARM64 CI PASS（交叉編譯證據不等於 VPS 部署證據）。
> Caddy 已補 @cfValid 標頭驗證並套用兩台（見第 6 節），
> Stage B 仍未執行、正式 Node Relay 未受影響。

---

## 1. 架構

```text
觀眾手機 / 直播主桌面程式 ──HTTPS/WSS──▶ Caddy (443, 公開) ──HTTP/WS──▶ fi-relay (127.0.0.1:8787)
節點 1 / 節點 2 之間：HMAC 簽章的 internal 同步（session/display/epoch/asset-health）
```

- Relay 只綁定 `127.0.0.1`，不對外直接暴露 8787。
- Caddy 負責 TLS 憑證自動申請與續期、HTTP → HTTPS 轉址與 WebSocket Upgrade。
- 雙節點時，同一場 Session 的觀眾依分片分散到兩節點，motion 在所屬節點本機
  處理（不跨節點轉送）；控制面（session 記錄、display、epoch）以 HMAC 同步。
  架構細節見 [`architecture.md`](architecture.md)，協定形狀見 [`protocol.md`](protocol.md)。

## 2. 目標環境

| 項目 | 值 |
|---|---|
| 機器 | Oracle Cloud A1（ARM64 / aarch64） |
| OS | Ubuntu（ARM64） |
| Relay 網域 | `relay.corn323.com`（第二節點 `relay2.corn323.com`） |
| Relay 監聽 | `127.0.0.1:8787` |
| Reverse Proxy | Caddy |

VPS 上不需要安裝 Node.js、npm 或 Rust 工具鏈（除非選擇在機上建置）。

## 3. 建置產物

在開發機（或 CI）交叉編譯：

```bash
cargo build --release -p fi-relay --target aarch64-unknown-linux-gnu --locked
file target/aarch64-unknown-linux-gnu/release/fi-relay   # 應顯示 ARM aarch64
sha256sum target/aarch64-unknown-linux-gnu/release/fi-relay
```

CI（`.github/workflows/rust-ci.yml` 的 `relay-arm64` job、`.github/workflows/release-rust.yml`）
以 `gcc-aarch64-linux-gnu` **加上 `libc6-dev-arm64-cross`** 交叉編譯並以 `file` 驗證架構。
`libc6-dev-arm64-cross` 提供 ARM64 sysroot 的 `Scrt1.o`／`crti.o` 與
libc 開發檔；它在 apt 上只是 `gcc-aarch64-linux-gnu` 的 Recommends，
加了 `--no-install-recommends` 後會被略過，正是 Run #14
「cannot find Scrt1.o / crti.o」的根因（host 的 x86_64 libc 不能替代）。
兩個 workflow 現在都顯式安裝該套件，且在建置前以
`aarch64-linux-gnu-gcc -print-file-name=Scrt1.o/crti.o` 驗證檔案存在，
建置時設定 `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER` 與
`CC_/CXX_aarch64_unknown_linux_gnu` 為 cross gcc/g++。注意：交叉編譯與 ELF
檢查只證明 binary 架構正確，不等於已在 Oracle A1 實機驗證；首次部署到某台主機
前應先做隔離冒煙（啟動 + `/health` + 一場測試 Session）。

在 ARM64 主機上也可原生建置：`cargo build --release -p fi-relay --locked`，
產物為 `target/release/fi-relay`。

## 4. VPS 目錄與 systemd

```text
/opt/fan-interactify/
  fi-relay            # Relay 執行檔
  audience/           # 觀眾頁面（index.html、audience.js、audience.css、lightStick.png、bootstrap.*、favicon.ico）
/etc/fan-interactify/relay.env
/etc/systemd/system/fan-relay.service
```

`fan-relay.service` 範例：

```ini
[Unit]
Description=Fan-Interactify Relay (Rust)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=fanrelay
Group=fanrelay
WorkingDirectory=/opt/fan-interactify
EnvironmentFile=/etc/fan-interactify/relay.env
ExecStart=/opt/fan-interactify/fi-relay
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
UMask=0077

[Install]
WantedBy=multi-user.target
```

`fi-relay` 與 `audience/` 由 `fanrelay:fanrelay` 持有；`relay.env` 由 root 管理
（`chmod 600`）。Relay 為記憶體內 Session 儲存，程序本身不寫入檔案。

## 5. 環境變數

`/etc/fan-interactify/relay.env`（`root:root`、`600`，由 systemd 讀取）：

```bash
RELAY_HOST=127.0.0.1
RELAY_PORT=8787
RELAY_NODE_ID=node-1                 # 第二節點改 node-2
RELAY_PUBLIC_URL=https://relay.corn323.com
# 第二節點：RELAY_PUBLIC_URL=https://relay2.corn323.com
RELAY_PEERS=https://relay2.corn323.com
RELAY_AUDIENCE_DIR=/opt/fan-interactify/audience
RELAY_INTERACTIVE_DIR=/opt/fan-interactify/interactive
RELAY_TRUST_PROXY=true
RELAY_BUILD_COMMIT=<部署的 Git commit SHA>
# 雙節點必填以下兩項，兩節點必須完全一致（高熵隨機字串，只存於此檔）：
RELAY_INTERNAL_SECRET=
RELAY_CREDENTIAL_SECRET=
# 選用：私有/自架 Relay 限制主持人建立 Session 時才設定，
# 公開服務保持未設定；絕不可把此值打包進公開發行的 App。
# RELAY_HOST_KEY=
```

| 變數 | 預設 | 用途 |
|---|---|---|
| `RELAY_HOST` | `127.0.0.1` | 監聽位址（正式環境經 Caddy，僅綁 loopback） |
| `RELAY_PORT` | `8787` | 監聽埠 |
| `RELAY_NODE_ID` | `node-1` | 節點識別（雙節點須互不相同） |
| `RELAY_PUBLIC_URL` | （未設定） | 產生分享網址的公開來源，必須是對外 HTTPS 網址 |
| `RELAY_PEERS` | （空） | 對端節點 URL（逗號分隔）。其來源會自動加入 WebSocket Origin 允許清單，使觀眾頁面跨節點故障轉移能連回本節點 |
| `RELAY_AUDIENCE_DIR` | `audience` | 螢光棒觀眾頁面靜態目錄 |
| `RELAY_INTERACTIVE_DIR` | `interactive` | 直播互動觀眾頁（`/interactive/`）靜態目錄；部署時須與 binary 同步更新，否則新版頁面功能缺失 |
| `RELAY_TRUST_PROXY` | `false` | 經 Caddy 反向代理時必須為 `true`（只信任 loopback 代理附加的 `X-Forwarded-For` 最右側位址；最右側不合法時退回 peer 本身，不向左找可解析值）；直接連線時不可開啟 |
| `RELAY_ALLOWED_ORIGINS` | （空） | 額外允許之 Origin（逗號分隔），追加於公開 URL 與 peer 來源之外 |
| `RELAY_HOST_KEY` | （空） | 選用。設定後建立 Session 必須帶 `x-relay-host-key`；公開服務勿設定 |
| `RELAY_INTERNAL_SECRET` | （空） | 節點間 internal 同步的 HMAC 密鑰；未設定時 internal 路由一律拒絕、健康標記單節點降級 |
| `RELAY_CREDENTIAL_SECRET` | （空） | 觀眾 connect credential 的 HMAC 密鑰；雙節點必須一致，否則跨節點憑證無法驗證、故障轉移失效 |
| `RELAY_BUILD_COMMIT` | `dev` | 部署版本標記，回報於 `/health` 的 `build.commit` |

容量與生命週期（皆有預設值，依 `crates/fi-relay/src/config.rs`）：

| 變數 | 預設 |
|---|---|
| `RELAY_MAX_SESSIONS` | 30 |
| `RELAY_MAX_CLIENTS_PER_SESSION` | 1000（0 = 無固定每場上限，改由總連線／per-IP 上限與下方資源 guard 把關） |
| `RELAY_MIN_AVAILABLE_MEMORY_MB` | 1024（新觀眾 credential 核發時主機 MemAvailable 低於此值即回 capacity 錯誤讓觀眾改連 peer；0 = 停用；不影響既有連線） |
| `RELAY_MAX_LOAD_PER_CORE_X100` | 400（1 分鐘 load average 超過 4.0×CPU 數時同上拒絕新 credential；0 = 停用） |
| `RELAY_MAX_P2P_CLIENTS_PER_SESSION` | 500 |
| `RELAY_MAX_CONNECTIONS` | 5000 |
| `RELAY_MAX_CONNECTIONS_PER_IP` | 1500 |
| `RELAY_MAX_HOST_CONNECTIONS_PER_IP` | 40 |
| `RELAY_MAX_BUFFERED_BYTES` | 524288（512 KiB） |
| `RELAY_MAX_ASSET_BYTES` | 3145728（3 MiB） |
| `RELAY_MAX_ACTIVE_SESSIONS_PER_IP` | 3 |
| `RELAY_SESSION_TTL_MS` | 43200000（12 小時） |
| `RELAY_SESSION_IDLE_MS` | 7200000（2 小時） |
| `RELAY_UNCLAIMED_SESSION_MS` | 300000（5 分鐘） |
| `RELAY_CREATE_WINDOW_MS` / `RELAY_CREATE_LIMIT` | 3600000 / 120 |
| `RELAY_CONNECT_WINDOW_MS` / `RELAY_CONNECT_LIMIT` | 60000 / 1500 |
| `RELAY_HANDSHAKE_WINDOW_MS` / `RELAY_HANDSHAKE_LIMIT` | 60000 / 3000（`/signal` 握手 per-IP；須容納單一 NAT 後約 200 人加入風暴含重試，多 IP 部署可調低） |
| `RELAY_SIGNAL_PING_MS` / `RELAY_SIGNAL_PONG_TIMEOUT_MS` | 30000 / 90000（WS ping 週期 / 無 inbound 逾時關閉） |

跨節點同步的網路前置：兩節點以彼此的公開 HTTPS URL（經 Caddy）互連時，HMAC
保護內容且傳輸經 TLS；若改走內網直連，須以防火牆限制來源只接受對端。internal
路由不應對任意來源開放。兩台主機的雲端安全清單（Security Group / Security List）
若需放行測試埠，屬正式網路設定變更，須另行核准。

## 6. Caddy

兩台 VPS 已套用 Cloudflare-aware 形狀（Stage A，2026-12-14；
2026-12-15 補 @cfValid 驗證）：以 `remote_ip` matcher 區分是否經
Cloudflare——peer 在 CF 範圍且 `CF-Connecting-IP` 為單一合法 IP
（`vars_regexp` 錨定 RE2）才以該值填 `X-Forwarded-For`；CF 範圍內
標頭缺失/不合法直接回 400；其餘來源以 TCP peer 本身
（`{remote_host}`）填入並刪除訪客自帶的 IP 標頭。CIDR 清單每次由
官方即時來源刷新（腳本見 `tools/cloudflare/`，VPS 安裝於
`/opt/fan-interactify/cloudflare/`）。注意：VPS 的 Caddy 2.6.2
不支援新版文件的 `trusted_proxies` Caddyfile 寫法（實測
`unrecognized option`），故採此等價寫法；理由、矩陣驗證與套用/
回復程序見 [`cloudflare-proxy-deployment.md`](cloudflare-proxy-deployment.md)。

```caddyfile
{
	email contact@corn323.com
}

relay.corn323.com {
	encode gzip

	@cf remote_ip <Cloudflare 官方 IPv4+IPv6 CIDR>

	@cfValid {
		remote_ip <Cloudflare 官方 IPv4+IPv6 CIDR>
		vars_regexp {http.request.header.CF-Connecting-IP} "<錨定單一IP的RE2，完整pattern見apply腳本CF_IP_RE>"
	}

	handle @cfValid {
		reverse_proxy 127.0.0.1:8787 {
			header_up X-Forwarded-For {http.request.header.CF-Connecting-IP}
			header_up CF-Connecting-IP ""
			header_up X-Real-IP ""
		}
	}

	handle @cf {
		respond "Bad Request" 400
	}

	handle {
		reverse_proxy 127.0.0.1:8787 {
			header_up X-Forwarded-For {remote_host}
			header_up CF-Connecting-IP ""
			header_up X-Real-IP ""
		}
	}
}
```

第二節點使用自己的網域與 A Record，Caddyfile 相同（`relay2.corn323.com`），
`RELAY_PUBLIC_URL` 各自設定。`sudo systemctl reload caddy` 生效；
WebSocket Upgrade 由 Caddy 自動代理。重新套用一律走
`apply-caddy-cloudflare.sh`（備份 + validate + reload + health 驗證，
失敗自動 rollback），不要手改 CIDR。

## 7. Health Check

```bash
curl -fsS http://127.0.0.1:8787/health          # VPS 本機
curl -fsS https://relay.corn323.com/health     # 經 Caddy/TLS
```

回應形狀（欄位以 `crates/fi-relay/src/app.rs` 的 `health` 為準）：

```json
{
  "ok": true,
  "build": { "commit": "<RELAY_BUILD_COMMIT>", "dirty": false },
  "resources": { "rssBytes": 73400320 },
  "nodeId": "node-1",
  "sessions": 0,
  "clients": 0,
  "connections": 0,
  "droppedMotions": 0,
  "droppedFrames": 0,
  "maxBufferedBytes": 524288,
  "protocolVersion": 1
}
```

部署後確認：`ok=true`、`nodeId` 符合該節點、`build.commit` 等於本次部署的
commit、雙節點 `protocolVersion` 相同。`/health` 不回傳任何 Token 或密鑰值。

## 8. 部署步驟

1. 在開發機建置（見第 3 節），記錄 SHA256；先完成 Commit 再建置。
2. 上傳 binary 與 `audience/` 到 VPS 暫存目錄，在本機與 VPS 比對 SHA256。
3. 備份現況（binary、`audience/`、`relay.env`）到含時間戳的備份目錄。
4. 將新 `audience/` 先放到 staging 目錄確認完整，再與現行目錄原子換位，避免
   新舊 JS/CSS 混用；binary 以 `install` 換位並保留權限/擁有者。
5. 更新 `relay.env`（含 `RELAY_BUILD_COMMIT`），`chmod 600`。
6. 重啟並驗證：`systemctl restart fan-relay`、觀察 `journalctl -u fan-relay`、
   本機與對外 `/health`；雙節點再互查 peer 健康（internal 健康路由需 HMAC 簽章，
   由程式自動呼叫，不需手動）。
7. 冒煙測試：一場測試 Session（建立 → Host welcome → 觀眾加入送 motion →
   修改 display 並確認同步）。雙節點時再驗證：觀眾落到分片節點、殺掉分片節點
   後觀眾故障轉移到存活節點且 clientId 不變（可參考 `tests/browser/` 的本機雙節點
   E2E 情景，在測試時段執行）。
8. 穩定後刪除含舊密鑰的暫存備份，不長期保留秘密副本。

回復（Rollback）：將備份的 binary、`audience/` 與 `relay.env` 還原到
`/opt/fan-interactify/`，重啟服務，逐節點確認 `/health`。Session 為記憶體資料，
回復後以新 Session 重新開台（觀眾重新掃碼）。

## 9. Session 與重啟

Session 存在**記憶體**中：

- Relay 程序或 VPS 重啟後，舊 Session 與其 Token 全部失效；桌面程式偵測後會
  自動建立新 Session、更新 QR Code，觀眾需重新掃描加入。
- 部署/重啟請安排在非直播時段。

## 10. 安全檢查清單

- Relay 只綁定 `127.0.0.1`，不可直接暴露 8787。
- `relay.env` 權限 600、不進版本控制；`RELAY_INTERNAL_SECRET` 與
  `RELAY_CREDENTIAL_SECRET` 只存在於兩節點的 env 檔，絕不寫入日誌或用戶端程式。
- 公開 Relay 不設定 `RELAY_HOST_KEY`；用戶端不包含任何共用 Host Key。
- 反向代理存取日誌不得記錄完整 Query String（`t=`、`token=`、`credential=`）；
  Caddy 預設不記錄 query string，自行開啟 log 時請確認格式。
- 定期檢查 `/health` 的 `build`、`sessions`、`clients`、`droppedMotions` 與 RSS。
- 雙節點免於故障的誠實邊界見 [`architecture.md`](architecture.md)「兩節點 HA 的
  誠實邊界」與 [`security-model.md`](security-model.md)：無多數決共識，靠 epoch
  fencing 與 primary-only 寫入安全降級。
