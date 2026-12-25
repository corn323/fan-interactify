# 架構

Fan-Interactify 由 Tauri 2 桌面程式（Rust + Svelte 5）、Rust Relay 與瀏覽器頁面組成。埠號（3001/3002/8787）、路由與 JSON 訊息形狀保持穩定；新增欄位一律 optional/additive，觀眾頁面會忽略未知欄位。

## Workspace

```text
Cargo.toml                 # workspace：crates/* + desktop/src-tauri
crates/
  fi-protocol/             # v1 訊息型別（權威形狀定義）、驗證、常數上限
  fi-core/                 # LiveState、Token、Settings/SQLite、圖片、QR、ShortUrl、TunnelManager、LocalHost(Axum 3001/3002)、interaction/（直播互動 Manager）
  fi-relay/                # VPS Relay Worker（Axum），含 Control/Data Plane 模組與節點間同步
  fi-transport/            # Host 端 VPS Transport + P2P 策略/信令狀態機（與 Relay 解耦）
desktop/
  src/                     # Svelte 5 + Vite 前端（含「直播互動」分頁）
  src-tauri/               # Tauri 2 殼：window/tray/IPC/sidecar 啟動，邏輯呼叫 fi-core/fi-transport
audience/                  # 原靜態頁（由 fi-core / fi-relay 提供）— 僅最小改動加故障轉移
interactionPage/           # 原 OBS 頁唯一來源；liveStickInteractionPage/ 為建置生成副本（不入庫）
interactive/               # 直播互動觀眾頁（第一階段，獨立於 audience/）
interactivePage/           # OBS 直播互動圖層（第一階段，獨立於 interactionPage/）
```

Rust 執行緒模型：Tokio 多執行緒；每連線有界 `mpsc`（預設 256，慢速消費者先丟 motion、控制訊息保留）；無無上限佇列（見各模組 cap）。Tauri commands 只做轉呼叫與序列化，不在 UI 執行緒跑網路迴圈。

## Local Host（fi-core）

- Public（127.0.0.1:3001）：觀眾 HTTP/WS `/ws?t=`，token 恆定時間驗證、Origin 允許清單、訊息限流、welcome/display/assets；另有直播互動 `/interactive[/?t=]`、`/interaction/ws?t=`（`InteractionManager` 獨立狀態與限流，見 [`interaction-architecture.md`](interaction-architecture.md)）。
- Local（127.0.0.1:3002）：`/live` 快照廣播（LiveState 50ms 節流）、`/interaction/live`（互動 snapshot 唯讀推送）、`/qr.svg`、`/api/state`、`/api/dev/session`、`/simulator`（dev 工具，`tools/simulator/`）；loopback + Origin 雙驗證、拒絕 forwarded header。
- LiveState 演算法逐字移植：死區 12°、`intensity=min(1,|gamma|/45°)`、TTL 15s、max 1000、插入序快照。
- TunnelManager：spawn 隨安裝包附帶的 cloudflared，解析 `trycloudflare.com` URL，去重啟動，異常退避重連，停止時 kill 子程序樹（Windows `taskkill /T /F`），Windows 下並以 `CREATE_NO_WINDOW` 避免主控台視窗跳出（stdout/stderr 仍為管道，供 URL 解析與診斷）；建置期以 `desktop/scripts/download-cloudflared.mjs` 釘選版本並驗證 SHA256。

## Relay：Control Plane / Data Plane（fi-relay，同一 binary 雙角色）

```text
                 ┌────────────────── VPS-1 (relay.corn323.com) ──────────────────┐
Host ──signal──▶ │ Worker: Data Plane（觀眾 WS、驗證、限流、本機聚合、背壓）       │
Host ──signal──▶ │         Control：Session 記錄（epoch/lease）、分片表、健康/容量 │
                 └───────────────▲──────────────────────┬───────────────────────┘
                    internal sync（HMAC 簽章，僅節點間） │（display/epoch/asset-hash）
                 ┌───────────────│──────────────────────▼───────────────────────┐
Audience ──────▶ │ Worker VPS-2 (relay2.corn323.com)：相同程式、相同 Session 分片 │
                 └──────────────────────────────────────────────────────────────┘
```

- **Session 唯一識別**：`session_id`（96-bit hex 同原 `clientId()`）+ `epoch: u64`（fencing）+ `display.version`。
- **建立**：Host 向任一健康節點 `POST /v1/sessions`（沿用冪等鍵），primary 將完整記錄（token hashes、display、expiry、epoch=1、shard 權重）以 HMAC 簽章 `POST /internal/v1/sessions/sync` 複寫至 peer；peer 回 `stored` 或 `degraded`。複寫失敗不阻斷建立，但 session 標記 `single_node=true` 並寫 health 警告（誠實降級，不假裝 HA）。
- **分片分配**：`connect` 時以 `hash(client_id) mod total_weight` 決定 shard 節點，回傳 `shard_url`；容量以每節點 `max_clients` 與即時連線數加權，滿載節點分片權重暫降為 0（新連線導流，舊連線不遷移）。觀眾 WS 直接連所屬節點 `/signal?role=client`；心跳/motion 在該節點本機處理。
- **聚合**：每 worker 只保留每 client 最新 motion（seq 單調驗證、重複丟棄），每 50ms 以 `relay-batch`（新，optional）批次送 Host；Host 的 `fi-transport` 展開後寫入 LiveState。Heartbeat/Bye 不合併：立即送達且保證順序（同 client seq 序）。Display 為 versioned 權威狀態：僅 primary 接受寫入並複寫，peer 依 `(epoch, version)` 套用，過期版本丟棄。
- **Host 連線**：Host 對每個 shard 各開一條 signal WS（role=host），epoch fencing：worker 只接受 `epoch >= stored_epoch`；新 epoch 註冊時舊連線以 4000 關閉（同原 host generation 行為推廣至跨節點）。
- **節點間通訊**：僅低頻控制面（session sync、display、asset-hash、epoch、健康心跳每 5s）；motion 絕不跨節點轉送。通道以既有 Caddy TLS 終止 + shared secret HMAC（`RELAY_INTERNAL_SECRET`，env 注入）驗證；internal 路由不經公網 audience 入口慣例 — 若部署在同一 VPC/loopback 轉發，文件須註明需以 firewall 限制來源（免費方案限制見下）。
- **觀眾故障轉移**：client WS 斷線指數退避重連；連線層先試 `shard_url`，失敗輪試 session 的 `failover_urls`（welcome 與 `/j` 頁面注入）。credential 以共用 secret 簽發故 peer 可驗證（需部署設 `RELAY_CREDENTIAL_SECRET` 兩節點一致，文件標注為 HA 必填、缺省警告）。瀏覽器跨節點 WS 的 Origin 檢查允許 `RELAY_PEERS` 來源自動放行（2026-12-14 瀏覽器 E2E 發現並修正僅允許同源造成的 403；見 `tests/browser/audience-failover-e2e.mjs` 與整合測試 `ws_upgrade_allows_peer_origin_rejects_unknown_origin`）。
- **容量預設**：node 5000 連線、IP 1500、host/IP 40、每 session relay 1000（P2P 500 為 Relay 端未來配額設定，未開放、未實作直連）、buffered 512KB、asset 3MB；雙節點分片時每 session 總額仍受 Host 端 `fi-core` LiveState 1000 與模式上限約束，不得宣稱單 VPS 容量自動翻倍。

## 兩節點 HA 的誠實邊界（無付費服務）

- **無多數決**：2 節點無法可靠區分「對方故障」與「網路分割」，因此不宣稱 quorum consensus（與 Raft/etcd 的 3 節點前提不同）。
- **Lease 權威**：session 記錄本身（epoch + expiry）即權威；primary 寫入後複寫，epoch 單調遞增作為 fencing token。Host 每次重新註冊取得 `epoch+1`（由所在節點本地遞增並同步，衝突時取 max）。
- **Split-Brain 防護**：display/asset 寫入採 primary-only（primary 不可達則拒絕並請 Host 重試，motion 不受影響）；觀眾 motion 採 shard-local 寫入（分片不交叉，無雙主寫同一 client 的問題，因 clientId 雜湊分片唯一）。網路分割時允許「雙節點各自接受觀眾 motion」但 Host 只認已註冊 epoch 最高者的批次，另一側資料標記 stale 丟棄 — 保證 LiveState 不出現雙主覆寫，代價是分割期部分觀眾畫面延遲（文件明示）。
- **必須暫停而非冒險**：epoch 同步失敗且 display 版本衝突、credential secret 不一致導致驗證不一致、節點時鐘偏差 > 60s 時，worker 拒絕新連線回 503 並建議 Host 重建 session（不自動雙主）。
- **免費替代評估**：Cloudflare KV/Durable Objects 需帳號與流量設計、Oracle 自架 3 節點 etcd 需第三台主機 — 皆列為「未來可選、非本次必要依賴」，本次僅以 epoch fencing + primary-only 寫入達到安全降級。

## P2P Transport（fi-transport，與 Relay 解耦）

- 策略層：`max_peers`（預設 500，與原 `P2P_VIEWER_LIMIT` 對齊，可由設定調整但 UI 不新增控件以維持原操作方式）、協商中/已連線/失敗計數、逾時（原 Peer 失敗排程語意）、fallback 計數、異常 peer 隔離（連續失敗降權至 relay）。
- 信令沿用 v1 `signal`（offer/answer/ice/fallback）經 Relay 轉送；**資料面已實作（桌面版）**：`fi-transport` 在 `p2p-webrtc` feature（桌面 crate 預設啟用）下以 webrtc-rs 0.21 建立主播端 PeerConnection 應答器，觀眾 DataChannel 訊息經同一 seq 去重進入 `HostEvent::Audience`（`via_p2p=true`）；協商失敗／上限／觀眾 fallback 時逐人關閉 peer 並改走 Relay。未啟用 feature 的建置維持舊行為：建立 Relay session 並送 fallback。評估與驗證狀態見 [`p2p-plan.md`](p2p-plan.md)。
- 風險：直連暴露主播 IP/ICE、需 Host 公網可達性；以 peer 上限、credential 認證信令、訊息大小上限、隨時停用緩解，**不宣稱無 DDoS 風險、不以 P2P 為唯一傳輸**。

## 事件模型（Hybrid）

| 事件 | 類別 | 處理 |
|---|---|---|
| `motion` (gamma,seq,ts) | 可合併狀態 | 每 client 只留最新、seq 去重、限流、worker 本機聚合 50ms 批次、Host 50ms 節流 LiveState |
| `heartbeat` | 重要控制 | 不合併；seq 序內送達；逾 TTL（15s Local / session idle）清理 |
| `bye` | 重要控制 | 立即送達、冪等（重複 bye 無副作用） |
| `display` | 版本化狀態 | `(epoch,version)` 決策、ACK（PUT 回版本）、重連後 welcome 補發最新版 |
| `signal` | 協商 | 單 peer 序內、大小上限、逾時 fallback |
| `host-status` / `client-joined/left` | 狀態通知 | 不合併、Host 重連後以 welcome clientCount 校正 |
| `interaction` / `interaction-broadcast` | 直播互動（獨立） | `InteractionSnapshot` revision 單調去重、5s 12 則 soft 限流；不進 `AudienceEvent`/`LiveState`（見 [`interaction-protocol.md`](interaction-protocol.md)） |

全域：`protocolVersion=1` 不變；新欄位 optional；觀眾頁面忽略未知欄位。

## IPC（Tauri）

commands（見 `desktop/src-tauri/src/lib.rs` 的 `generate_handler!`）：`get_state/get_settings/save_settings/get_version/get_qr_code/get_join_url/get_short_url/generate_short_url/service_start/service_stop/tunnel_start/tunnel_restart/tunnel_set_mode/devices_clear/waving_item_get_asset/waving_item_import_image/data_reset_settings/data_clear_legacy` 及直播互動 commands（見 `desktop/src/lib/bridge.ts`）；events：`event:state`、`event:live`、`event:interaction`（另有主題/最大化等視窗事件由前端處理）。Capability allowlist 僅開放必要 commands + opener；CSP `default-src 'self'`（見 `tauri.conf.json`）。

## 資料遷移

- 同一 DB 檔案路徑與 `settings` 表、`app.settings` JSON 形狀；rusqlite 開啟後 schema v2 相容讀取，v3 僅新增 `migration` 記錄表（加法）。
- 既有使用者資料目錄中的舊 `userData.db` 裝置紀錄會在啟動時匯入（`legacy_*` 表保存匯入結果與備份），匯入失敗不阻斷啟動；可用「清除舊資料」刪除匯入紀錄。
- 圖片：同目錄同命名，不重新上傳；VPS asset 同步沿用「host 上傳、session 期間 relay 提供」行為，asset 雜湊一致才跳過（避免重複大傳輸）。

## 直播互動（2.1.0 第一階段）

與螢光棒平行、完全隔離的新子系統：`crates/fi-core/src/interaction/manager.rs` 維護 `InteractionSnapshot`（Test 主要活動、常駐 reaction/goal、去重與排行榜），Quick 走 `/interaction/ws?t=`、VPS 走 `/signal` 的 `interaction`／`interaction-broadcast`、OBS 走本機 `/interaction/live`；桌面新增「直播互動」分頁、觀眾頁 `interactive/` 與 OBS 圖層 `interactivePage/`。第一階段只開放 Test／reaction／goal 資料流，七個最終模組、文字 UGC 與 Store 合規尚未完成，版本號仍為 2.0.0。詳見 [`interaction-architecture.md`](interaction-architecture.md)、[`interaction-protocol.md`](interaction-protocol.md)、[`interaction-security.md`](interaction-security.md)。
