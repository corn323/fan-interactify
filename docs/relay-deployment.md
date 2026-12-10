# Relay 部署指南（Oracle A1 VPS）

本文件說明 `server/relay/` 在正式 VPS 上的實際部署方式，並以 Caddy 提供 HTTPS/WSS。
文件中不包含任何實際 IP、SSH 金鑰、密碼、Host Key 或 Token；這些只放在部署環境本身。

---

## 1. 架構

```text
觀眾手機 ──HTTPS/WSS──▶ Caddy (443, 公開) ──HTTP/WS──▶ Relay (127.0.0.1:8787)
直播主 Electron ──HTTPS/WSS──┘
```

- Relay 只綁定 `127.0.0.1`，不對外直接暴露 8787。
- Caddy 負責 TLS 憑證自動申請與續期、HTTP → HTTPS 轉址。
- 不需要付費 Load Balancer、Cloudflare Worker、Named Tunnel 或 Turnstile。
- P2P 模式下 Relay 仍負責 Signaling、Session、Heartbeat 與 fallback 流量；它不是「完全沒有負載」。

## 2. 正式 VPS 環境

| 項目 | 實際值 |
|---|---|
| 機器 | Oracle Cloud A1（a1-osaka） |
| OS | Ubuntu 26.04.1 LTS |
| 架構 | ARM64 / aarch64 |
| CPU / RAM | 2 核 Neoverse-N1 / 11 GiB |
| Node.js | v22.22.1（`/usr/bin/node`） |
| Relay 網域 | `relay.corn323.com` |
| Relay 監聽 | `127.0.0.1:8787` |
| Reverse Proxy | Caddy 2.6.2 |

Relay 以 Node.js 22 執行；`npm run build:relay` 的 esbuild 目標也是 `node22`，
因此不需要在 VPS 上升級 Node.js。VPS 上不需要安裝 npm 或專案依賴。

## 3. VPS 目錄與 Service

```text
/opt/fan-interactify/
  server.cjs        # Relay 執行檔（包含 Build ID）
  audience/         # 目前觀眾頁面（index.html、audience.js、audience.css、lightStick.png …）
  audience.prev/    # 上一次部署的觀眾頁面（rollback 用，版本需自行確認）
/etc/fan-interactify/relay.env
/etc/systemd/system/fan-relay.service
```

`fan-relay.service`：

```ini
[Unit]
Description=Fan-Interactify Relay Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=fanrelay
Group=fanrelay
WorkingDirectory=/opt/fan-interactify
EnvironmentFile=/etc/fan-interactify/relay.env
ExecStart=/usr/bin/node /opt/fan-interactify/server.cjs
Restart=on-failure
RestartSec=2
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

`server.cjs` 與 `audience/` 由 `fanrelay:fanrelay` 執行；`relay.env` 由 root 管理。

## 4. 建置

在開發機的專案目錄：

```bash
npm ci
npm run build:relay
```

輸出在 `dist-relay/`：

```text
dist-relay/server.cjs     # 打包後的 Relay 伺服器（含 Build ID）
dist-relay/build.json     # 本次建置的版本、Commit、建置時間、dirty 狀態
dist-relay/audience/      # 觀眾頁面
```

Build ID 取自建置當下的 Git 狀態：`commit` 是 `git rev-parse HEAD`，
工作目錄有未提交變更時 `dirty` 為 `true`，不可把 dirty 的建置當成正式版本。
正式部署前請先完成 Commit，再重新建置，確認 `build.json` 的 `commit` 與 `dirty: false`。

## 5. 環境變數

`/etc/fan-interactify/relay.env`（`root:root`、`600`，由 systemd 讀取）：

```bash
RELAY_HOST=127.0.0.1
RELAY_PORT=8787
RELAY_AUDIENCE_DIR=/opt/fan-interactify/audience
RELAY_PUBLIC_URL=https://relay.corn323.com
RELAY_TRUST_PROXY=true
RELAY_ASSET_VERSION=2

# 選用：只有在私有／自架 Relay 需要限制主持人才能建立 Session 時才設定。
# 公開服務請保持未設定；絕不可把此值打包進公開發行的 App。
# RELAY_HOST_KEY=
```

說明：

| 變數 | 用途 |
|---|---|
| `RELAY_PUBLIC_URL` | 產生分享網址的公開來源，必須是對外 HTTPS 網址 |
| `RELAY_TRUST_PROXY` | 正式環境經 Caddy 反向代理，必須為 `true`；直接連線時不可開啟 |
| `RELAY_HOST_KEY` | 選用。設定後，建立 Session 必須帶 `x-relay-host-key`；公開服務請勿設定 |
| `RELAY_ASSET_VERSION` | 選用。會與 Build Commit 組合成 `?v=`，確保換版後瀏覽器取得新的 JS/CSS |
| `RELAY_MAX_CONNECTIONS_PER_IP` | 單一來源 IP 的 WebSocket 上限（預設 1500）；同一個 NAT 可能有上千位觀眾 |
| `RELAY_MAX_CONNECTIONS` | 整個 Relay 程序的 WebSocket 總數上限（預設 5000），與單 IP 公平性分開管理 |
| `RELAY_MAX_CLIENTS_PER_SESSION` | 中繼模式單場 Session 觀眾上限（預設 1000） |
| `RELAY_MAX_P2P_CLIENTS_PER_SESSION` | P2P 模式單場 Session 觀眾上限（預設 500）；P2P 的 fallback 觀眾也佔用此名額 |
| `RELAY_MAX_ACTIVE_SESSIONS_PER_IP` | 同一 IP 同時存在的 Session 上限，避免單一來源占滿容量 |
| `RELAY_CONNECT_LIMIT` | 每個來源 IP 在窗口內可申請的觀眾 Credential 上限（預設每分鐘 1500 次，足以讓同一 NAT 的 1000 位觀眾加入；窗口可用 `RELAY_CONNECT_WINDOW_MS` 調整） |
| `RELAY_MAX_BUFFERED_BYTES` | 單一連線送不出去的資料上限，超過即終止慢速客戶端 |

Proxy IP 判定：`RELAY_TRUST_PROXY=true` 時，只信任來自 loopback 反向代理的
`X-Forwarded-For`，並取最右側（由代理附加）的位址；左側可由客戶端偽造的值一律忽略。
Caddy 直接連到 `127.0.0.1:8787`，因此這個前提成立。若未開啟，所有觀眾會被視為同一個
`127.0.0.1`，IP 限流與 Session 上限會變成全站共用。

## 6. Caddy 反向代理與 TLS

`/etc/caddy/Caddyfile`：

```caddyfile
{
	email contact@corn323.com
}

relay.corn323.com {
	encode gzip
	reverse_proxy 127.0.0.1:8787
}
```

第二台使用自己的網域（例如 `relay2.corn323.com`）與 A Record，但 Caddyfile 內容相同，`RELAY_PUBLIC_URL` 必須各自設定為自己的 HTTPS 網址。

```bash
sudo systemctl reload caddy
```

WebSocket Upgrade 由 Caddy 自動代理，不需額外設定。

## 7. Health Check 與 Build ID

```bash
# VPS 本機
curl -s http://127.0.0.1:8787/health

# 對外（含 TLS）
curl -s https://relay.corn323.com/health
```

回應範例：

```json
{
  "ok": true,
  "service": "fan-interactify-relay",
  "protocolVersion": 1,
  "build": {
    "version": "2.0.0",
    "commit": "<40 字元 Git Commit>",
    "builtAt": "2026-12-13T00:00:00.000Z",
    "dirty": false
  },
  "sessions": 0,
  "clients": 0,
  "connections": 0,
  "uptime": 42,
  "capacity": {
    "sessions": 30,
    "clientsPerSession": 1000,
    "p2pClientsPerSession": 500,
    "connections": 5000,
    "connectionsPerIp": 1500
  },
  "resources": {
    "rssBytes": 73400320,
    "heapUsedBytes": 20971520,
    "loadAverage": [0.12, 0.08, 0.05],
    "cpuCount": 2
  }
}
```

部署後必須確認 `build.commit` 等於本次部署的 Commit，且 `dirty` 為 `false`。
`/health` 不會回傳任何 Token、Host Key 或環境變數。

## 8. 部署與備份

1. 在本機完成 Commit 與 `npm run build:relay`。
2. 上傳到 VPS 的暫存目錄（例如 `/tmp/fan-interactify-deploy-<commit>/`）。
3. 在本機與 VPS 比對 SHA-256：

   ```powershell
   Get-FileHash dist-relay/server.cjs -Algorithm SHA256
   ```

   ```bash
   sha256sum /tmp/fan-interactify-deploy-<commit>/server.cjs
   ```

4. 備份現有版本（保留權限與擁有者）：

   ```bash
   stamp=$(date +%Y%m%d-%H%M%S)
   sudo cp -a /opt/fan-interactify /opt/fan-interactify.backup-$stamp
   sudo cp -a /etc/fan-interactify/relay.env /root/relay.env.backup-$stamp
   sudo chmod 600 /root/relay.env.backup-$stamp
   ```

   備份目錄名稱包含時間；`audience.prev/` 不能視為完整備份，因為它只保留觀眾頁面，
   且不一定是最後一版。

5. 先放到 staging，確認完整後再切換，避免新舊 JS/CSS 混用：

   ```bash
   sudo mkdir -p /opt/fan-interactify-staging
   sudo cp /tmp/fan-interactify-deploy-<commit>/server.cjs /opt/fan-interactify-staging/
   sudo cp -a /tmp/fan-interactify-deploy-<commit>/audience /opt/fan-interactify-staging/
   sudo chown -R fanrelay:fanrelay /opt/fan-interactify-staging
   sudo cp -a /opt/fan-interactify/audience /opt/fan-interactify/audience.prev
   sudo mkdir -p /opt/fan-interactify/audience.new
   sudo cp -a /opt/fan-interactify-staging/audience/. /opt/fan-interactify/audience.new/
   sudo mv /opt/fan-interactify/audience /opt/fan-interactify/audience.old
   sudo mv /opt/fan-interactify/audience.new /opt/fan-interactify/audience
   sudo rm -rf /opt/fan-interactify/audience.old
   sudo install -o fanrelay -g fanrelay -m 755 /opt/fan-interactify-staging/server.cjs /opt/fan-interactify/server.cjs
   ```

6. 重啟並檢查：

   ```bash
   sudo systemctl restart fan-relay.service
   sudo systemctl status fan-relay.service
   curl -s https://relay.corn323.com/health
   ```

## 9. 回復（Rollback）

若 Health Check 失敗或服務無法啟動：

```bash
sudo cp -a /opt/fan-interactify.backup-<stamp>/server.cjs /opt/fan-interactify/server.cjs
sudo rm -rf /opt/fan-interactify/audience
sudo cp -a /opt/fan-interactify.backup-<stamp>/audience /opt/fan-interactify/audience
sudo cp -a /root/relay.env.backup-<stamp> /etc/fan-interactify/relay.env
sudo chown root:root /etc/fan-interactify/relay.env
sudo chmod 600 /etc/fan-interactify/relay.env
sudo systemctl restart fan-relay.service
curl -s https://relay.corn323.com/health
```

回復後確認舊版 `/health` 正常（舊版沒有 `build` 欄位時只能確認 `ok: true` 與服務狀態）。
確認新版本穩定後，刪除含舊 Host Key 的暫存備份，不要長期保留秘密副本。

## 10. Session 儲存與 VPS 重啟

Session 目前存在**記憶體**中：

- VPS 或 Relay 程序重啟後，所有舊 Session、Host Token、Join Token 都會失效。
- 直播主的 App 會偵測到 Session 已失效，自動建立新 Session，並更新公開網址與 QR Code。
- 已經加入的觀眾可能會看到「直播連線已更新」，需要重新掃描新的 QR Code。
- 已建立的 WebRTC DataChannel 不會因為 Signaling 中斷而被主動關閉，但 Session 重建後仍建議觀眾重新加入。

## 11. 安全性檢查清單

- Relay 只監聽 `127.0.0.1`，不可直接暴露 8787。
- `relay.env` 權限為 `600`，且不進版本控制。
- 公開 Relay 不設定 `RELAY_HOST_KEY`；App、EXE、Renderer、Preload、README 或 GitHub 都不得包含共用 Host Key。
- 反向代理的 Access Log 不記錄完整 Query String（`t=`、`token=`、`credential=`）。
  Caddy 預設不記錄 query string；若自行開啟 log，請確認格式不包含完整 URI。
- 觀眾連線使用一次性加入 Token 換取 Server 簽發的 Client ID 與短效 Reconnect Credential；
  單靠猜測 `cid` 無法取代或冒用其他觀眾。
- 定期檢查 `/health` 的 `build`、`sessions`、`clients` 與 VPS 記憶體用量。

## 12. 雙 Relay 節點（Relay Pool）

App 內建節點清單（開發時可用 `FAN_INTERACTIFY_RELAY_URLS` 覆寫，或
`FAN_INTERACTIFY_RELAY_URL` 指定單一節點）。Electron 在建立 Session 前會先探測
每個節點的 `/health`：

- 必須 `ok: true`、`protocolVersion` 與 App 相同。
- 以 `sessions / capacity.sessions` 與 `connections / capacity.connections`
  的最大值作為負載比例，優先選擇負載較低的節點。`connections` 是節點上實際存在的
  WebSocket 連線數（含 Host 與觀眾），不是各 Session 觀眾數的總和，因此多個 Session
  共用一台 VPS 時不會被誤判為單一 Session 已滿載。
- `clients` 仍會回報，但只供觀察；單一 Session 的觀眾上限由 Session admission
  機制獨立管理。
- Health 缺少 `connections` 或 `capacity.connections`、格式錯誤或節點不健康時，
  該節點不會被選為首選（未知負載不視為 0）；全部節點不可用時，仍會依序嘗試一次，
  避免健康檢查暫時失敗造成無法開台。

**同一場 Session 固定在同一台節點。** Session Store 是 in-memory，兩台 VPS 不共享
Session；Join URL、Host WebSocket、Signaling、P2P fallback 與顯示設定都會使用建立
Session 的那台節點。不同直播主的新 Session 才會分到不同節點。

建立 Session 的 POST 會帶 `Idempotency-Key`。若伺服器已建立成功但回應逾時，同一個
Key 的重試會取回同一個 Session（而非產生孤兒 Session）；Key 只在短時間內保留，且
綁定建立者 IP。Idempotency 紀錄只存在於收到請求的那台 VPS，兩台不共享。

因此若請求可能已送達原節點，但結果無法確認（逾時、連線中斷、5xx、回應格式錯誤），
App 不會切換到另一台建立第二個 Session，而是回報
`SessionCreationOutcomeUnknown`，並保留原節點與同一個 Key 繼續安全重試。只有在能確定
原節點沒有建立 Session 時（例如 4xx 明確拒絕，或連線尚未建立就失敗），才會 Failover。

節點故障處理原則：

- 短暫斷線先在同一個節點重連；已建立的 P2P DataChannel 不會因 Signaling 中斷而關閉。
- 原節點確認失效、且能確定沒有建立 Session 時，才會在另一台建立新 Session；
  新 Session 會有新的 Join URL 與 QR Code，觀眾可能需要重新掃描。
- 不會把既有 Session 無縫搬到另一台，也不會把同一場觀眾拆到兩台。

部署後請分別確認兩台：

```bash
curl -s https://relay.corn323.com/health
curl -s https://relay2.corn323.com/health
```

兩台的 `build.commit` 應一致且 `dirty` 為 `false`，並確認 `protocolVersion` 相同。

### 全新節點安裝

Ubuntu 26.04 的官方套件已提供與第一台相同版本的 Node.js 22 與 Caddy 2：

```bash
sudo apt-get update
sudo apt-get install -y nodejs caddy
node -v
caddy version
```

接著建立與第一台一致的使用者、目錄與 systemd Service：

```bash
sudo useradd --system --home /opt/fan-interactify --shell /usr/sbin/nologin fanrelay
sudo mkdir -p /opt/fan-interactify /etc/fan-interactify
sudo chown -R fanrelay:fanrelay /opt/fan-interactify
sudo install -m 600 -o root -g root /dev/null /etc/fan-interactify/relay.env
```

將 `relay.env` 寫入該節點自己的 `RELAY_PUBLIC_URL`（例如
`https://relay2.corn323.com`），再依第 3 節建立 `fan-relay.service`。
Caddy 的 A Record 必須先指向此節點，憑證才會成功簽發。
