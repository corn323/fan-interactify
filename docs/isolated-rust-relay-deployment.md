# 隔離 Rust Relay 測試部署（VPS）

狀態（2026-12-14 更新）：**VPS1 隔離環境已建立並運行中**（`fan-relay-rust-test.service`，127.0.0.1:18787 獨立使用者 `fanrelaytest`、獨立 env 0600），目前部署 binary 為 GitHub Actions Run #12 的 `fi-relay-linux-arm64` artifact（commit `7accab2fdd1b7a524ec6b90239f82aecef3860cd`，SHA256 `b5aa54e5764bfe463bd78323fed044eba3f0ed6882590a8dc443cb7159fae440`，ELF ARM aarch64 已於開發機與 VPS 以 SHA256/`file` 複驗一致；`b6f182e` binary 備份於 `bin/fi-relay.bak-before-7accab2`，Run #10 的 `064bb6e` binary 備份於 `bin/fi-relay.bak-064bb6e`）。`7accab2` 已完成 ARM64 實機 37 項功能/安全檢查與 200 clients 5 分鐘 smoke soak（見 [`docs/reports/rc-hardening-followup.md`](reports/rc-hardening-followup.md)）；本行以下的舊驗證文字為 `b6f182e` 時期紀錄，不代表本輪之後的本機修改。已在 ARM64 實機驗證：health、完整 session/credential/WS 訊息流、auth-reject 會計、malformed frame、session delete cleanup、SIGTERM graceful shutdown、SIGKILL 後 Restart=on-failure、systemd sandbox 屬性，並以 VPS 本機 loopback 負載完成 50/100/200 clients（200 於 Run #11 binary 為 200/200、零 dropped、結束後 connections/clients 回 0；經 SSH tunnel 的 200 人測試為 181–182/200（tunnel 連線風暴拒絕，非 relay 錯誤））。正式 Node Relay（8787，`2534457…`）全程未受影響。VPS2 未建立隔離環境（僅唯讀確認）。證據與數字見 [`docs/reports/field-validation-hardening.md`](reports/field-validation-hardening.md) §D（前一版見 `next-stage-hardening.md` §E）。此隔離服務**不接公網流量**，保留供後續測試；移除方式見第 5 節。更新既有隔離 binary 的程序見第 2.1 節（注意必須同步 `RELAY_BUILD_COMMIT`）。

## 1. 隔離邊界（不可逾越）

| 項目 | 正式 Node Relay（勿動） | 隔離 Rust 測試（本文件） |
|---|---|---|
| 路徑 | `/opt/fan-interactify` | `/opt/fan-interactify-rust-test` |
| Service | `fan-relay.service` | `fan-relay-rust-test.service` |
| Port | `127.0.0.1:8787`（經 Caddy） | `127.0.0.1:18787`（僅 loopback，SSH tunnel 測試，不接公網流量） |
| Env | `/etc/fan-interactify/relay.env`（600） | `/etc/fan-interactify-rust-test.env`（600，獨立隨機 secrets，嚴禁共用正式值） |
| 使用者 | `fanrelay` | `fanrelaytest`（獨立系統使用者） |
| Caddy / DNS / 防火牆 | 不動 | 不動、不新增對外 port |

## 2. 前置（開發機）

```bash
# 交叉編譯 ARM64（CI 的 relay-arm64 job 亦產出同一 artifact）
cargo build --release -p fi-relay --target aarch64-unknown-linux-gnu --locked
file target/aarch64-unknown-linux-gnu/release/fi-relay   # ELF ARM aarch64
sha256sum target/aarch64-unknown-linux-gnu/release/fi-relay

# 上傳到目標 VPS 暫存（不覆蓋任何既有檔案）
scp target/aarch64-unknown-linux-gnu/release/fi-relay ubuntu@<VPS>:/tmp/fi-relay-arm64
scp docs/isolated-rust-relay-deployment.md ubuntu@<VPS>:/tmp/
```

先在本機單元/整合測試 `cargo test -p fi-relay` 全過，再上傳。

## 2.1 更新既有隔離 binary（不重建環境）

已部署過隔離環境時，**不要**重跑第 3 節腳本（它在目標已存在時中止）。只換 binary
與 build 標記，env 其餘 secrets、systemd unit、`fanrelaytest` 使用者全部保留：

```bash
# 開發機：下載 CI artifact 並驗證（以最新成功 Run 為例；先以 gh run view 確認 headSha）
gh run download <RUN_ID> -n fi-relay-linux-arm64 -D /tmp/fi-arm64
sha256sum /tmp/fi-arm64/fi-relay          # 記錄並與 VPS 比對
file /tmp/fi-arm64/fi-relay               # ELF ARM aarch64
scp /tmp/fi-arm64/fi-relay ubuntu@<VPS>:/tmp/fi-relay-arm64-new

# VPS（root；只動隔離服務）：
systemctl is-active fan-relay             # 正式服務必須 active
curl -fsS http://127.0.0.1:8787/health    # 記錄正式 commit（應為 2534457…）
sha256sum /tmp/fi-relay-arm64-new         # 必須與開發機 SHA256 完全相同
cp -p /opt/fan-interactify-rust-test/bin/fi-relay \
      /opt/fan-interactify-rust-test/bin/fi-relay.bak-<shortsha>
systemctl stop fan-relay-rust-test.service
install -o fanrelaytest -g fanrelaytest -m 0755 /tmp/fi-relay-arm64-new \
        /opt/fan-interactify-rust-test/bin/fi-relay.new
mv /opt/fan-interactify-rust-test/bin/fi-relay.new \
   /opt/fan-interactify-rust-test/bin/fi-relay
# 同步 build 標記（binary 不內嵌 commit；只改這一列，不印出其他 secrets）：
sed -i 's/^RELAY_BUILD_COMMIT=.*/RELAY_BUILD_COMMIT=<full-commit-sha>/' \
  /etc/fan-interactify-rust-test.env
systemctl start fan-relay-rust-test.service
curl -fsS http://127.0.0.1:18787/health   # build.commit 必須為新 commit
curl -fsS http://127.0.0.1:8787/health    # 再次確認正式服務未變
```

失敗時只回復備份 binary（與原 `RELAY_BUILD_COMMIT`）、重啟隔離服務並記錄錯誤；
正式 Node Relay 在任何情況下都不停、不改。

## 3. VPS 部署腳本（在 VPS 以 root 執行）

```bash
#!/usr/bin/env bash
set -euo pipefail

SRC_BIN=/tmp/fi-relay-arm64
DST_DIR=/opt/fan-interactify-rust-test
ENV_FILE=/etc/fan-interactify-rust-test.env
UNIT=/etc/systemd/system/fan-relay-rust-test.service
BUILD_COMMIT="${1:-unknown}"

# --- 事前確認：正式服務完好、18787 空閒、目標不存在 ---
systemctl is-active fan-relay >/dev/null
curl -fsS http://127.0.0.1:8787/health >/dev/null
if ss -tln | grep -q ':18787 '; then echo "18787 already in use - abort" >&2; exit 1; fi
if [ -e "$DST_DIR" ] || [ -e "$ENV_FILE" ]; then echo "isolated env already exists - abort (手動確認)" >&2; exit 1; fi
[ -x "$SRC_BIN" ]

# --- 使用者與目錄 ---
id fanrelaytest >/dev/null 2>&1 || useradd --system --home "$DST_DIR" --shell /usr/sbin/nologin fanrelaytest
mkdir -p "$DST_DIR/bin" "$DST_DIR/audience"
install -m 0755 "$SRC_BIN" "$DST_DIR/bin/fi-relay"

# --- audience 靜態頁（從正式目錄複製，唯讀，不修改正式目錄） ---
cp -r /opt/fan-interactify/audience/. "$DST_DIR/audience/"
chown -R fanrelaytest:fanrelaytest "$DST_DIR"

# --- env（獨立 secrets，0600，絕不印出內容） ---
umask 077
{
  echo "RELAY_HOST=127.0.0.1"
  echo "RELAY_PORT=18787"
  echo "RELAY_NODE_ID=rust-test-1"
  echo "RELAY_PUBLIC_URL=http://127.0.0.1:18787"
  echo "RELAY_AUDIENCE_DIR=$DST_DIR/audience"
  echo "RELAY_TRUST_PROXY=false"
  echo "RELAY_BUILD_COMMIT=$BUILD_COMMIT"
  echo "RELAY_INTERNAL_SECRET=$(openssl rand -hex 32)"
  echo "RELAY_CREDENTIAL_SECRET=$(openssl rand -hex 32)"
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"

# --- systemd unit ---
cat > "$UNIT" <<'EOF'
[Unit]
Description=Fan-Interactify Relay (Rust, isolated test)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=fanrelaytest
Group=fanrelaytest
WorkingDirectory=/opt/fan-interactify-rust-test
EnvironmentFile=/etc/fan-interactify-rust-test.env
ExecStart=/opt/fan-interactify-rust-test/bin/fi-relay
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
EOF

systemctl daemon-reload
systemctl enable --now fan-relay-rust-test.service

# --- 驗證（只查本機，不影響正式） ---
sleep 1
curl -fsS http://127.0.0.1:18787/health
ss -tlnp | grep 18787        # 必須顯示 127.0.0.1:18787
systemctl is-active fan-relay   # 正式仍 active
echo "OK: isolated rust relay up on 127.0.0.1:18787"
```

## 4. 整合測試（開發機，經 SSH tunnel，不暴露公網）

```bash
# 開發機開 tunnel 後，本機 18787 指向 VPS loopback
ssh -N -L 18787:127.0.0.1:18787 ubuntu@<VPS>

# 健康檢查與一場測試 session
curl -fsS http://127.0.0.1:18787/health

# 壓力冒煙（本機執行，relay 在 VPS）
cargo run --release --example bench -p fi-relay -- \
  --url http://127.0.0.1:18787 --clients 200 --duration-secs 60 --motion-per-sec 10

# 在 VPS 觀察資源（另一個 SSH session）
systemctl status fan-relay-rust-test
journalctl -u fan-relay-rust-test --since=-10min --no-pager | tail -50
curl -fsS http://127.0.0.1:18787/health   # RSS / connections / droppedFrames
```

長時間 soak：使用 VPS 本機 Node 壓測腳本（無依賴、global WebSocket），
它每 5 秒採樣 `/health`（connections/clients/dropped*/RSS），結束輸出單一 JSON：
`tools/soak/relay-soak.mjs`（程式強制 loopback-only 位址與
`FI_SOAK_EXPECTED_COMMIT` 相符驗證，含 RSS > 512 MiB 中止守衛、結束判定與
回收檢查；所有 socket 自建立即追蹤、handshake timeout 會關閉 socket、
任何 health 錯誤都會影響 verdict，且**測試結束會以
`DELETE /v1/sessions/{id}` 刪除測試 Session**（刪除失敗即 verdict 失敗），
不會留下測試 Session 等待 TTL；**不得對正式服務執行**）。
2026-12-14 在 VPS1 隔離 instance（`7accab2`）以新版工具實測：
短測與 15 秒測 PASS、SIGINT（加入期/早期）與 SIGTERM（穩態）皆正確中止、
單一 summary、session 已刪除、counters 回基準（證據見最終報告）。

```bash
# VPS 本機執行（隔離 instance 18787；先把腳本 scp 到 /tmp）：
scp tools/soak/relay-soak.mjs ubuntu@<VPS>:/tmp/relay-soak.mjs
ssh ubuntu@<VPS> 'nohup env FI_SOAK_EXPECTED_COMMIT=<full-commit-sha> \
  node /tmp/relay-soak.mjs 200 86400 10 soak24h \
  > /tmp/fi_soak24h.log 2>&1 & echo $!'
# 期間以另一個 SSH 會話定期查詢（有人值守，不得留下無人管理的背景測試）：
ssh ubuntu@<VPS> 'curl -fsS http://127.0.0.1:18787/health; \
  ps -o pid,rss,pcpu,etime -p $(pgrep -f fan-interactify-rust-test/bin/fi-relay | head -1); \
  free -m | head -2; uptime; \
  curl -fsS http://127.0.0.1:8787/health | head -c 120'
# 結束後查看 /tmp/fi_soak24h.log 的 JSON 總結：connected 數、motions
# sent/received、latency p50/p95/max、healthSamples（RSS 是否單調上升）、
# aborted 是否為 null、finalHealth.connections/clients 是否回 0。
# 中止條件：CPU 長時間 >70%、RSS >512 MiB、可用 RAM <2 GiB、load avg 持續 >4、
# 或正式 Node Relay 異常——立即停止並回報。
```

短時驗收（50/100/200 clients 各 30 秒）與 30 分鐘 bounded soak 的實測數字見
[`docs/reports/field-validation-hardening.md`](reports/field-validation-hardening.md) §D。

## 5. 回復（移除隔離環境）

```bash
systemctl disable --now fan-relay-rust-test.service
rm -f /etc/systemd/system/fan-relay-rust-test.service
rm -f /etc/fan-interactify-rust-test.env
rm -rf /opt/fan-interactify-rust-test
systemctl daemon-reload
systemctl is-active fan-relay   # 確認正式未受影響
```

## 6. 注意事項

- 腳本刻意在目標已存在時中止；重跑更新版本請先走第 5 節完整移除再重跑，避免舊 env/secrets 被誤用。
- `RELAY_TRUST_PROXY=false`：測試經 SSH tunnel 直連 loopback，不經 Caddy；日後若要經 Caddy 測試，須另立變更並正確設定，且不得假設 Cloudflare 有保護 WebSocket 每幀。
- 橘雲 Stage A（正式 Caddy @cf 真實 IP）不影響本隔離服務：18787/18888 維持 loopback-only、不經 Caddy、不公開（見 [`cloudflare-proxy-deployment.md`](cloudflare-proxy-deployment.md)）。
- 程式為記憶體內 session：重啟服務即清空全部 session，屬預期行為。
