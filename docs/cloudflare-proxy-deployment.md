# Cloudflare 橘雲（Orange Cloud）部署與 Origin 防護

狀態（2026-12-14）：**Stage A 已完成並套用於兩台 VPS；橘雲尚未啟用。**
Cloudflare Dashboard 的操作全部由使用者親自完成（見第 2 節清單）；
Agent 只負責程式碼、VPS 端 Caddy 與防火牆準備（Stage A），以及
Stage B 的腳本與驗收程序（尚未執行）。

本輪更新（2026-12-15，Caddy Header 防禦補強）：兩台 VPS 的 Caddy
已再套用一版 Stage A——Cloudflare 範圍內的 peer 若沒有**單一且
語法合法**的 `CF-Connecting-IP`，Caddy 直接回 400（見 4.1 矩陣），
不再讓該請求以 loopback 位址進入 Relay 的共用限流桶。腳本
`apply-caddy-cloudflare.sh` 已同步更新並安裝至兩台
（Caddyfile 備份 `Caddyfile.bak-20261214162215`／`…2230`；
正式 Node Relay 未重啟、commit 與 uptime 連續；Stage B 仍未套用）。

目前事實基準：

| 項目 | 值 |
|---|---|
| GitHub `main` | `7c03cf5a6031aefb04b918d1b90f6821f5e4f20c` |
| GitHub Actions | Run #13（`49311220533`）9/9 success |
| 正式 Node Relay（兩台，`127.0.0.1:8787`） | `253445786c5039bc8d4bec85cdc0f10fbeb7a975`（未更動、未重啟） |
| VPS1 隔離 Rust Relay（`127.0.0.1:18787`） | `7accab2`（SHA256 `b5aa54e5…`；新程式碼尚未部署，見最終報告） |
| 第二隔離 instance（`18888`） | 停用、無監聽 |
| Caddy 兩台 | 2.6.2，已套用下方 @cf matcher 設定（Stage A） |
| 橘雲 | **未啟用**（DNS 仍為灰雲直連） |

架構（啟用後）：

```text
觀眾 / 主播 ──HTTPS/WSS──▶ Cloudflare（橘雲）──HTTPS/WSS──▶ Caddy (443) ──loopback──▶ Relay (127.0.0.1:8787)
P2P DataChannel 建立後：瀏覽器 ↔ 主播直連，不經 Cloudflare（見第 5 節邊界）
```

官方參考：<https://developers.cloudflare.com/fundamentals/concepts/cloudflare-ip-addresses/>、
<https://www.cloudflare.com/ips-v4>、<https://www.cloudflare.com/ips-v6>、
<https://developers.cloudflare.com/network/websockets/>、
<https://caddyserver.com/docs/caddyfile/directives/reverse_proxy>、
<https://caddyserver.com/docs/caddyfile/matchers>

---

## 1. 為什麼不要用文件常見的 `trusted_proxies` 寫法（版本實測）

Caddy 新版文件常見的全球選項 `trusted_proxies` / `trusted_proxies_strict`
/ `client_ip_headers` 在本專案 VPS 的 **Caddy 2.6.2 Caddyfile 轉接器不存在**
（2026-12-14 在 VPS1 實測：三種擺法皆 `unrecognized … option`）。
因此正式環境採用經隔離實測的等價 matcher 寫法（第 4 節），達到相同
信任邊界：只有 TCP peer 落在 Cloudflare 官方 CIDR 內時，才採信由
Cloudflare 設定的 `CF-Connecting-IP`；其餘來源一律以 TCP peer 本身為
真實來源，訪客自帶的任何 IP 標頭都會被覆寫或刪除。未來若升級 Caddy
到支援 `trusted_proxies` 的版本，須先以 `caddy validate` 與下方矩陣
重新實測，不可直接照抄文件範例。

## 2. 使用者操作清單（Cloudflare Dashboard，由您親自執行）

對 `relay.corn323.com` 與 `relay2.corn323.com` 各做一次：

1. **DNS**：該子網域的 A / AAAA 記錄代理狀態由灰雲（僅 DNS）切為
   **橘雲（Proxied）**。切換前先閱讀第 8 節 Stage B 前置確認。
2. **SSL/TLS → 概覽**：加密模式設為 **Full (strict)**。Origin 由 Caddy
   以公開憑證（Let's Encrypt）提供 HTTPS，Full (strict) 可驗證憑證
   主機名與鏈；切換後用第 7 節驗收確認無 525/526 錯誤。
3. **網路（Network）→ WebSockets**：開啟（預設通常已開啟；若關閉，
   `/signal` 升級會失敗）。
4. **快取規則（建議）**：`/health`、`/signal`、`/v1/*`、`/j/*` 設為
   繞過快取（Bypass cache）。目前程式靠路徑設計（動態 JSON/WS）通常
   不會被快取，但明確規則可避免日後被邊界快取誤存。
5. **不要**開啟會改寫 WebSocket 內容的選項；Cloudflare 只代理
   Upgrade 與轉送位元組流，不逐幀檢查已建立連線內的訊息——Relay
   既有的認證、限流與訊息上限仍是主要防線（第 6 節）。
6. （選用，見第 6 節）WAF / Rate limiting 規則（Dashboard 層）：對
   `/v1/sessions` POST 與 `/signal` 握手加請求速率限制與挑戰，提高
   濫用成本；數值建議見第 6 節，且必須容納單一 NAT 後約 200 人加入。

## 3. 切換順序總覽

```text
現在： Stage A 已就緒（Caddy @cf + ranges 檔 + nft 規則檔已備好並 dry-validate）
  ↓    您在 Dashboard 切橘雲（第 2 節）+ 第 7 節驗收全部通過
Stage B：執行 origin-firewall.sh apply-stage-b（第 8 節），80/443 只留 Cloudflare
  ↓
常態：定期重跑 ranges 更新（第 4.3 節），監看 /health 與 dropped 計數
```

**橘雲未啟用前絕對不要執行 Stage B**：灰雲直連的觀眾會被防火牆擋下。
腳本有守衛（需 `FI_CONFIRM_ORANGE_CLOUD=enabled`），但守衛不能代替
第 7 節驗收。

## 4. Caddy 與真實 IP（Stage A，已套用）

### 4.1 正式 Caddyfile 形狀（兩台各以自家網域套用）

```caddyfile
{
	email contact@corn323.com
}

relay.corn323.com {
	encode gzip

	@cf remote_ip <Cloudflare 官方 IPv4+IPv6 CIDR 清單>

	@cfValid {
		remote_ip <Cloudflare 官方 IPv4+IPv6 CIDR 清單>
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

語意（2026-12-14 在 VPS1 隔離埠以 echo 後端實測；2026-12-15 以
Caddy **2.6.2** 本尊在 loopback 以模擬 CF 範圍 `127.0.0.0/8` 完整
重測下表全部情境）：

| Peer | CF-Connecting-IP | 結果（後端收到的 XFF） |
|---|---|---|
| Cloudflare IP | 有效 IPv4（例 `203.0.113.9`） | 接受； XFF = 該值（訪客自帶 XFF 被覆寫） |
| Cloudflare IP | 有效 IPv6（例 `2606:4700:4700::1111`、`::ffff:203.0.113.9`） | 接受； XFF = 該值 |
| Cloudflare IP | 缺少 | **400 拒絕，不進 upstream** |
| Cloudflare IP | 空值 | **400 拒絕** |
| Cloudflare IP | 非法 IP（`not-an-ip`、`:::`、`gggg::1`、前導零 IPv4 `01.2.3.4`） | **400 拒絕** |
| Cloudflare IP | 多個模糊值（逗號清單、或兩個同名標頭） | **400 拒絕** |
| 非 Cloudflare IP | 偽造任何 IP 標頭 | 依直連政策：XFF = `{remote_host}`，CF/X-Real-IP 被刪除（與橘雲前相同） |

驗證手法（2.6.2 相容）：`vars_regexp` 對
`{http.request.header.CF-Connecting-IP}` 佔位符做錨定單一 IP 的
RE2 比對。佔位符會把重複標頭以逗號合併，故逗號清單與雙標頭都
無法通過錨定比對——這也正是不能改用逐值比對的 `header_regexp`
來宣稱多值情境安全的原因（實測 `header_regexp` 對雙標頭是
「任一值命中即放行」並把逗號合併值送進 XFF）。RE2 嚴格接受：
無前導零的合法 IPv4、完整/壓縮 IPv6、含 IPv4 tail 的形式；
拒絕括號、zone id、超出範圍的群組。完整 pattern 原文在
`tools/cloudflare/apply-caddy-cloudflare.sh` 的 `CF_IP_RE`，
與驗證時使用的 pattern 逐字一致（文件中以佔位符表示，避免
貼上 1600 字元的 regex）。

Relay 端（`crates/fi-relay`）只在「TCP peer 為 loopback 且
`RELAY_TRUST_PROXY=true`」時採信 XFF，且**只看最右側 entry**
（最右側不合法時退回 peer 本身，不再向左找可解析值——左側
entries 可能由訪客偽造；單元測試覆蓋）。正式環境經同機 Caddy，
peer 恆為 loopback，且 Caddy 只會送出已驗證的單一 IP 作 XFF。
`CF-Connecting-IP` 與 `X-Real-IP` 永不由 Relay 直接採信（有單元
測試覆蓋）。兩台正式 Node Relay 的 `client_ip` 邏輯與 Rust 版
同形（只信任 loopback proxy 附加的 XFF），故此 Caddy 設定對
正式 Node Relay 同樣正確；Rust 版額外收緊的「最右側不合法不
向左找」與正式部署形狀（XFF 恆為單一已驗證 IP）相容。

IPv6：VPS 兩台都有全域 IPv6，matcher 同時列 IPv4 與 IPv6 CIDR，
`{remote_host}` 對 IPv6 peer 回不帶括號的位址，Relay 可正確解析。

### 4.2 套用方式（可重複執行，有備份與自動 rollback）

腳本在 repo `tools/cloudflare/`，VPS 上安裝於
`/opt/fan-interactify/cloudflare/`：

```bash
# 於 VPS（root）：domain 為該台的正式網域
sudo bash /opt/fan-interactify/cloudflare/apply-caddy-cloudflare.sh relay.corn323.com
# VPS2: relay2.corn323.com（upstream 預設 127.0.0.1:8787）
```

腳本會：重新整理官方 ranges → 檢查現有 Caddyfile 是否為可預期形狀
（含未知 directive 時拒絕並提示手動合併）→ 備份
（`Caddyfile.bak-<timestamp>`）→ 產生新檔 → `caddy validate`（安裝前
與安裝後各一次）→ `systemctl reload caddy` → 直連與經 SNI 的
`/health` 驗證；任一步失敗自動還原備份並 reload。
2026-12-14 已分別於兩台實際套用成功（備份：
VPS1 `Caddyfile.bak-20261214153039`、VPS2 `Caddyfile.bak-20261214153056`；
正式 Node Relay uptime 連續、未重啟）。
2026-12-15 再套用 @cfValid 版（腳本先備份舊腳本為
`apply-caddy-cloudflare.sh.bak-before-cfvalid`；Caddyfile 備份
VPS1 `Caddyfile.bak-20261214162215`、VPS2 `…2230`；兩台
`caddy validate` Valid、reload 成功、正式 Node Relay commit
`2534457…` 與 uptime 連續、隔離 Rust Relay（VPS1）健康、
8787/18787 仍僅 loopback、無 `fi_origin` 表）。
腳本的形狀守衛已更新：本腳本生成的舊/新形狀（含 `@cf` 標記）
可直接重跑再生效；含 route/file_server/tls/log 等其他指令的
Caddyfile 仍拒絕並提示人工合併。

### 4.3 Cloudflare IP ranges 更新

```bash
sudo bash /opt/fan-interactify/cloudflare/update-cloudflare-ranges.sh
# 可選參數：目標目錄（預設 /etc/fan-interactify/cloudflare）
```

- 每次從官方 `ips-v4` / `ips-v6` 即時下載，逐行以 CIDR 解析驗證
  （含地址族與最低數量檢查：v4 ≥ 5、v6 ≥ 3）後才原子換位；
- 失敗時現有有效檔案原封不動（exit 非 0）；
- 換位前保留 `<name>.prev` 供手動回復；
- 更新 ranges 後必須重跑第 4.2 節腳本（ranges 內嵌於 Caddyfile 的
  matcher）並重跑 `origin-firewall.sh prepare`（ranges 內嵌於 nft
  規則檔）。Cloudflare 官方 ranges 變動頻率低，建議每季檢查一次。

## 5. P2P / Relay 與橘雲邊界（文件不誇大）

- WebSocket 信令（`/signal`）會經 Cloudflare 轉送；Upgrade 正常、
  Ping/Pong（30 秒 ping、90 秒無入站逾時）由 Relay 與客戶端維持。
- **P2P DataChannel 建立後不經 Cloudflare**（瀏覽器與主播直連）。
  Cloudflare 不因此遮蔽主播的公網 IP：ICE 仍可能暴露主播 IP；
  敏感場景請用 Relay 模式。不要為了橘雲改動 ICE 設定（本專案未改）。
- Cloudflare 不檢查已建立 WebSocket 內的每一幀內容；Relay 的
  credential 認證、epoch fencing、per-IP 限流與訊息上限不可移除。
- P2P 失敗時仍逐人 fallback 到 VPS Relay（經橘雲的 `/signal`），
  行為與灰雲相同。

## 6. 限流與 DDoS 防護分工（誠實邊界）

Relay 既有限制（兩台正式與 Rust 版相同形狀）：建立 Session
120/IP/小時；connect 1500/IP/分鐘；`/signal` 握手 3000/IP/分鐘。
正確真實 IP 是前提：灰雲時 Caddy 以 `{remote_host}` 填 XFF，橘雲後
以已驗證的 `CF-Connecting-IP` 填——**不會**出現「所有人共用
Cloudflare edge IP 一個限流桶」的退化；CF 範圍內卻缺失/不合法的
標頭在 Caddy 層直接 400（見 4.1），也不會落入 loopback 共用桶。
同一 Wi-Fi 後 200 位觀眾共用一個出口 IP 時，公平性仍受既有上限
約束（握手上限已按此設計為 3000/分）。

| 攻擊型態 | 主要防線 | 說明 |
|---|---|---|
| API 濫用（假建立 Session） | Relay per-IP 限流 +（可選）Dashboard WAF 速率規則 | WAF 規則只限流不授權；主機 key 模式維持由桌面程式管理 |
| WebSocket 握手洪水 | Relay 握手限流（未授權即 429、不佔連線額度）+ Dashboard 限流 | 握手在認證前被拒，不洩漏連線預算 |
| 連線數耗盡 | Relay 全域/per-IP/host-IP 連線租賃上限 + RAII 回收 | 含異常斷線、panic/abort 路徑 |
| Origin 頻寬型 DDoS | Cloudflare 網路層（橘雲後）+ Stage B 防火牆 | 只允許 CF CIDR 連入 80/443；**不能宣稱可抵抗所有 DDoS**，尤其應用層慢速耗盡仍需 Relay 會計與上游配合 |

Dashboard WAF 建議（您自行設定）：對 `POST /v1/sessions` 設較嚴的
請求速率上限、對 `/signal` 握手設中度上限，皆以「每來源 IP」計；
避免直接挑戰挑戰頁面擋下正常觀眾的 WebSocket。

## 7. 橘雲驗收清單（Stage B 之前逐項打勾）

1. DNS：`dig +short relay.corn323.com` 回 Cloudflare 任播位址（非 origin IP），
   AAAA 同理。
2. HTTPS：`curl -fsS https://relay.corn323.com/health` 回 `ok=true`、
   Node commit 仍為 `2534457…`，無 525/526。
3. WebSocket：桌面程式開台成功、手機加入、`X-Forwarded` 鏈正常；
   特別確認 `/signal` 可升級（瀏覽器 console 無 426/101 錯誤）。
4. 真實 IP：以手機（行動網路）加入後，Relay 觀測到的來源不再是
   Cloudflare edge IP（以 /health 的連線計數與站方 log 交叉確認；
   relay 不記錄完整標頭，必要時以 Caddy 存取 log 的來源欄位比對）。
5. 偽造標頭：從非 CF 來源直連 origin（`curl --resolve` 到 origin IP）
   帶偽造 `CF-Connecting-IP`/`X-Forwarded-For`，確認服務行為與未帶
   標頭相同（不會獲得他人限流桶；以矩陣 4.1 的隔離實測為準）。
6. P2P 與 fallback：同 Wi-Fi 與跨網路各一（流程見
   [`testing/real-network-acceptance.md`](testing/real-network-acceptance.md)）；
   P2P 或 Relay 備援皆屬合格，卡死不 fallback 才算失敗。
7. 兩台節點都驗過（relay 與 relay2 各一次 `/health` + 一次加入）。

## 8. Origin Firewall：Stage A（已完成）與 Stage B（您的切換後程序）

主機網路現況（兩台相同）：無 ufw；Oracle 以 iptables-nft 管理 IPv4
table（INPUT 放行 22/80/443 後 reject，其餘 policy accept），IPv6
INPUT 為空表 policy accept（雲端 NSG/Security List 是否另有規則，
主機內看不到，Stage B 時請一併在 Oracle Console 確認）。

腳本：`/opt/fan-interactify/cloudflare/origin-firewall.sh`
（repo `tools/cloudflare/origin-firewall.sh`）。它管理自有
`table inet fi_origin`（input hook priority -100，早於 Oracle 的
filter chain），只處理 tcp 80/443，SSH/loopback/其他埠不動。

**Stage A（已執行完畢）**：`prepare` 已在兩台產生
`/etc/fan-interactify/cloudflare/fi_origin.nft` 並通過 `nft -c`
語法驗證，**未套用**（`status` 顯示表不存在）。此階段灰雲直連照常。

**Stage B（橘雲驗收全部通過後，才由您執行）**：

```bash
# 在每台 VPS 上（root）：
sudo /opt/fan-interactify/cloudflare/origin-firewall.sh prepare   # 先刷新 ranges 並重新產生規則檔
FI_CONFIRM_ORANGE_CLOUD=enabled sudo -E /opt/fan-interactify/cloudflare/origin-firewall.sh apply-stage-b
sudo /opt/fan-interactify/cloudflare/origin-firewall.sh status    # 確認 cf4/cf6 sets 與 drop 規則
# 驗收：curl https://relay.corn323.com/health（經 CF）仍 200；
#       ssh 仍可登入；直連 origin IP 的 curl（繞過 DNS）應逾時/被拒。
```

不帶守衛變數直接執行 `apply-stage-b` 會被拒絕（已實測守衛生效）。
Oracle NSG/Security List 的對應設定（Console 操作、由您執行）：
80/443 只允許來源為 Cloudflare 官方 v4/v6 CIDR（與本腳本同源清單），
22 維持您管理來源；主機 nft 是第二層，不取代 NSG。

**回復**：`sudo .../origin-firewall.sh rollback` 刪除 `fi_origin`
表即回到 Stage A。Caddy 設定回復：以 `Caddyfile.bak-<timestamp>`
還原並 `sudo systemctl reload caddy`，再驗 `/health`。

（ufw 替代寫法不建議在此映像使用：host 表格由 Oracle iptables-nft
託管，ufw 會寫入同一批表，衝突風險高於自有 nft table 加 NSG。）

## 9. 故障排查

| 症狀 | 先確認 |
|---|---|
| 橘雲後 525/526 | SSL/TLS 模式 Full (strict) 與 Caddy 憑證（`caddy validate`、DNS 是否仍指到此台） |
| `/signal` 無法升級、401/426 | Dashboard WebSockets 是否開啟；網址 `v=1` 與 token 是否正確（先看 /health） |
| 所有人共用一個限流桶 | Caddy 是否走到 @cfValid 分支且 CF 標頭為單一合法 IP（4.1 矩陣；缺失/不合法應回 400 而非進 upstream）；ranges 是否過期 |
| 經橘雲回 400 但直連正常 | 檢查該請求的 `CF-Connecting-IP` 是否為單一合法 IP（真 Cloudflare 恆填單一值）；查 Caddy 存取 log 的狀態碼分佈，並以 4.1 矩陣驗證正式設定 |
| 直連 origin 突然全斷 | 是否誤提早執行 Stage B，或 NSG 改錯；先 `rollback` 再逐項驗收 |
| IPv6 用戶連不上 | AAAA 是否代理、matcher 是否含 v6 CIDR、`ip6` 方向的 NSG 規則 |
| 變更後整體 502 | `journalctl -u caddy` 與 `/health` 直連 upstream 是否正常；必要時還原備份 Caddyfile |

## 10. Quick Tunnel 現況

Cloudflare Quick Tunnel（`*.trycloudflare.com`）兩次 provisioning
回 429，狀態仍 **BLOCKED**，與本節橘雲工作無關：不以公開 VPS 埠
繞過、第二隔離 instance（18888）保持停用。橘雲是另一條正式路徑
（自有網域經 Caddy），完成第 7 節驗收後，Rust Relay 的公開路徑場測
應優先走橘雲路徑而非 Quick Tunnel。
