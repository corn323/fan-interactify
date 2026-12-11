# Fan-Interactify Tunnel Worker

管理 Cloudflare Named Tunnel 生命週期的 Worker。它只負責建立與刪除 Tunnel、DNS 與 Session，**不代理觀眾的 WebSocket 或任何即時流量**；觀眾流量直接經由 Named Tunnel 連到直播主電腦上的 `127.0.0.1:3001`。

## 免費方案邊界

- Workers Free：每日 100,000 requests（帳號共用）。
- Cloudflare Tunnel：每個帳號內含 1,000 條，閒置 Tunnel 也佔用額度；額外容量需付費購買，本專案**不提供任何購買或升級流程**。
- D1 Free：每日 500 萬 rows read、10 萬 rows written、5 GB 儲存。
- Turnstile：免費方案可用（選用）。

本專案另外限制：同時 100 條 Tunnel、每日建立 200 次、管理 Worker 每日 1,000 次請求、帳號 Tunnel 安全門檻 900 條。這些是 Fan-Interactify 自己的保護值，不是 Cloudflare 官方規格。

## API

| Method | Path | 說明 |
| --- | --- | --- |
| `GET` | `/v1/health` | 狀態與目前 Session 數量，不含任何密鑰 |
| `POST` | `/v1/sessions` | 建立專屬 Named Tunnel、ingress、DNS，回傳一次性 Tunnel Token |
| `DELETE` | `/v1/sessions/:id` | 以建立時取得的 Session Secret 刪除 Tunnel 與 DNS |

`POST /v1/sessions` 不接受任何 hostname、轉送目的地或 Tunnel 名稱；這些全部由 Worker 決定。回應中的 `token` 只回傳一次，Worker 不保存明文 Token，只保存 Session Secret 的 SHA-256。

## 需要的 Cloudflare 資源（尚未建立）

以下步驟需要帳號擁有者手動執行，程式碼本身不會部署或建立資源：

1. 在 `worker/` 執行 `npm install`。
2. 建立 D1 資料庫：`npx wrangler d1 create fan-interactify-tunnel`，把回傳的 `database_id` 填入 `wrangler.jsonc`。
3. 套用 Migration：`npx wrangler d1 migrations apply fan-interactify-tunnel --remote`。
4. 設定 Secret（不可提交到 Git）：
   - `CF_API_TOKEN`：具備 Cloudflare Tunnel Write、DNS Write，必要時 Zone Read。
   - `CF_ACCOUNT_ID`
   - `CF_ZONE_ID`（建議；否則 Worker 需要 Zone Read 權限查詢 Zone）
   - `IP_HASH_SALT`（隨機字串，用於雜湊來源 IP）
   - `TURNSTILE_SECRET`（選用；設定後客戶端必須帶 Turnstile Token）
5. 在 `wrangler.jsonc` 設定 `TUNNEL_BASE_DOMAIN`（例如 `tunnel.example.com`）。此網域必須在同一個 Cloudflare 帳號的 Zone 內。
6. `npx wrangler deploy`。
7. 把 Worker 的 `workers.dev` 網址填入 Electron 的 `MANAGED_TUNNEL_DEFAULT_WORKER_URL`，或開發時設定 `FAN_INTERACTIFY_MANAGED_TUNNEL_URL`。

> 依照本次任務要求，以上遠端資源與部署都必須先取得帳號擁有者同意。

## 安全與殘餘風險

- Cloudflare API Token 只存在 Worker Secret，不會回傳給客戶端。
- Tunnel Token 只回傳給建立它的 Electron 實例，不寫入資料庫或日誌。
- Electron 以 `TUNNEL_TOKEN` 環境變數啟動 `cloudflared`，避免出現在命令列；但同使用者權限的惡意程式仍可能讀取程序環境或記憶體，無法宣稱零風險。
- 公開建立 API 以來源 IP 雜湊、速率限制、每日配額與可選 Turnstile 防濫用；這些機制不能完全阻止有心人士。
- 帳號 Tunnel 總數經 Cloudflare API 查詢；若查詢失敗，Worker 會保守拒絕建立，不會假裝容量充足。
- 免費額度是全帳號共用，其他 Worker 或網站的用量仍可能耗盡額度。
