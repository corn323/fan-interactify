# Fan-Interactify Tunnel Worker

管理 Cloudflare Named Tunnel 生命週期的 Worker。它只負責建立與刪除 Tunnel、DNS 與 Session，**不代理觀眾的 WebSocket 或任何即時流量**；觀眾流量直接經由 Named Tunnel 連到直播主電腦上的 `127.0.0.1:3001`。

## 免費方案邊界

- Workers Free：每日 100,000 requests（帳號共用）。
- Cloudflare Tunnel：每個帳號內含 1,000 條，閒置 Tunnel 也佔用額度；額外容量需付費購買，本專案**不提供任何購買或升級流程**。
- D1 Free：每日 500 萬 rows read、10 萬 rows written、5 GB 儲存。
- Turnstile：免費方案可用；本專案的 Session 建立**必須**通過 Turnstile。

本專案另外限制：同時 100 條 Tunnel、每日建立 200 次、管理 Worker 每日 1,000 次請求、帳號 Tunnel 安全門檻 900 條。這些是 Fan-Interactify 自己的保護值，不是 Cloudflare 官方規格。

## API

| Method | Path | 說明 |
| --- | --- | --- |
| `GET` | `/v1/health` | 狀態與目前 Session 數量，不含任何密鑰 |
| `POST` | `/v1/sessions` | 需帶 Turnstile Token；建立專屬 Named Tunnel、ingress、DNS，回傳一次性 Tunnel Token 與 Session Secret |
| `DELETE` | `/v1/sessions/:id` | 以建立時取得的 Session Secret 刪除 Tunnel 與 DNS |

`POST /v1/sessions` 只接受 `turnstileToken`；任何 hostname、Zone ID、轉送目的地或 Tunnel 名稱都由 Worker 決定。回應中的 `token` 與 `secret` 只回傳一次，Worker 不保存明文，只保存 Session Secret 的 SHA-256。

## 需要的 Cloudflare 資源與設定

以下步驟需由帳號擁有者執行；程式碼本身不會部署或建立資源。

1. **D1**：`wrangler.jsonc` 已包含 `fan-interactify-tunnel` 的 D1 binding 與 `database_id`。請確認該 ID 對應你自己的 D1；若重建資料庫，才需要更新 `database_id`。不需要再建立第二個資料庫。
2. **Migration**：在 `worker/` 執行
   `npx wrangler d1 migrations apply fan-interactify-tunnel --remote`
   會依序套用 `0001_init.sql` 與 `0002_tunnel_provisioning.sql`。
3. **Worker Secrets**（不可提交到 Git）：
   - `CF_API_TOKEN`
   - `CF_ACCOUNT_ID`
   - `CF_ZONE_ID`
   - `IP_HASH_SALT`：至少 32 字元、至少 8 種不同字元的高隨機值（例如 `openssl rand -base64 32`），不可使用空字串或固定預設。
   - `TURNSTILE_SECRET`
4. **Vars**（`wrangler.jsonc`）：
   - `TUNNEL_BASE_DOMAIN`：必填，填入實際 Zone 內的子網域，例如 `tunnel.corn323.com`（請先確認該 Zone 與子網域實際存在，不要直接假設範例可用）。保留空字串時 Worker 會拒絕建立 Session，不會誤用範例網域。
   - `TURNSTILE_EXPECTED_HOSTNAME`：預設 `127.0.0.1`，必須與 Turnstile Widget 實際執行頁面的 hostname 一致。
   - `ORIGIN_SERVICE`：預設 `http://127.0.0.1:3001`，只允許 loopback。
5. **Turnstile Widget**：
   - 在 Cloudflare Dashboard 建立 Widget，hostname 加入 `127.0.0.1`（免費方案每個 Widget 最多 10 個 hostname）。
   - Site Key 是公開資料，可放在 Electron 的 `TURNSTILE_DEFAULT_SITE_KEY` 或 `FAN_INTERACTIFY_TURNSTILE_SITE_KEY`。
   - Secret Key 只放 Worker 的 `TURNSTILE_SECRET`。
   - 正式環境不允許使用官方測試金鑰；開發與測試環境才允許。測試 Site Key 為 `1x00000000000000000000AA`，測試 Secret 為 `1x0000000000000000000000000000000AA`。
6. **部署**：`npx wrangler deploy`。
7. **Electron**：把 Worker 的 `workers.dev` 網址填入 `MANAGED_TUNNEL_DEFAULT_WORKER_URL`，或開發時設定 `FAN_INTERACTIFY_MANAGED_TUNNEL_URL`。

> 依照專案要求，遠端資源、Secrets 與部署都必須先取得帳號擁有者同意。

## API Token 最小權限

| 權限 | 用途 |
| --- | --- |
| Cloudflare Tunnel Write | 建立、查詢、設定與刪除 Tunnel |
| DNS Write（限定 `CF_ZONE_ID` 對應 Zone） | 建立與刪除 `fi-*.TUNNEL_BASE_DOMAIN` CNAME |
| Zone Read | Worker 會驗證 `TUNNEL_BASE_DOMAIN` 確實屬於 `CF_ZONE_ID` |

不需要 Billing、Workers 管理、Account 管理或其他無關權限。

## Turnstile 與 Electron

Turnstile 官方只支援 `http://` 與 `https://` 頁面。開發時 Nuxt Renderer 是 `http://127.0.0.1:3000`；正式打包則是 `app://fan-interactify`，無法直接嵌入 Turnstile，也不能使用 Enterprise 的 Any Hostname。

因此本專案使用免費方案可行的替代方式：

1. Electron 的本機控制服務（`http://127.0.0.1:3002`）提供最小驗證頁。
2. 需要時開啟一個小型 Electron 驗證視窗，載入該 HTTP 頁面。
3. Turnstile Widget 在此頁面執行，hostname 為 `127.0.0.1`。
4. 驗證完成後，由專用 preload 透過 IPC 把 Token 交給 main process。
5. Main process 透過既有 Worker API Client 把 Token 傳給 Worker。
6. Worker 呼叫 Siteverify，並驗證 `success`、`hostname` 與 `action=managed_tunnel`。

Token 不會經過 Nuxt Renderer、不會寫入磁碟或 Log，且只能使用一次。過期或重複使用時，Electron 會重新取得 Token 一次。

## 崩潰恢復與原子性

- 建立 Session 時，先寫入 D1 的 `provisioning` 紀錄（含確定性 Tunnel Name），成功後才呼叫 Cloudflare API。
- 取得 Tunnel ID 後立即寫回 D1，再設定 ingress、DNS，最後轉為 `active`。
- 若 Worker 在 Tunnel 建立後中斷，Cron 會以 `fan-interactify-<session id>` 名稱找回並清理。
- 只會刪除名稱完全符合 D1 紀錄且帶有專案前綴的 Tunnel；名稱不一致時會標記 `cleanup_failed`，不刪除。
- 清理失敗會保留狀態，最多重試 5 次；同時 Tunnel 配額會保留，避免超額。

## 安全與殘餘風險

- Cloudflare API Token 只存在 Worker Secret，不會回傳給客戶端。
- Tunnel Token 只回傳給建立它的 Electron 實例，不寫入資料庫或日誌。
- Electron 以 `TUNNEL_TOKEN` 環境變數啟動 `cloudflared`，避免出現在命令列；但同使用者權限的惡意程式仍可能讀取程序環境或記憶體，無法宣稱零風險。
- 公開建立 API 以 IP 雜湊、Turnstile、速率限制與每日配額防濫用；這些機制不能完全阻止有心人士。
- 帳號 Tunnel 總數經 Cloudflare API 查詢；若查詢失敗，Worker 會保守拒絕建立。
- 免費額度是全帳號共用，其他 Worker 或網站的用量仍可能耗盡額度。
