# 真實網路 / 手機驗收指南（真人操作）

狀態（2026-12-14 更新）：本機與 VPS loopback 的自動化驗證已完成（見
[`../reports/field-validation-hardening.md`](../reports/field-validation-hardening.md)
與後續的 [`../reports/rc-hardening-followup.md`](../reports/rc-hardening-followup.md)），
但**跨 NAT / 手機行動網路沒有真人實測紀錄**——本文件是給真人測試者的操作手冊，
完成回報後才能把對應情境標記為通過。自動化證據等級請勿與本文件混淆：

| 層級 | 已驗證內容 |
|---|---|
| 本機自動化 | Rust 單元/整合測試、桌面 E2E（含本機瀏覽器 ↔ 桌面 Host 的真實 P2P DataChannel）、Audience 瀏覽器 E2E（failover 16 項、negotiation vm 20 情境含 storage-failure fail-closed、真 Chromium multi-tab 16 項） |
| VPS1 ARM64 loopback | `7accab2` artifact（Run #12）實機 37 項功能/安全檢查全過、200 clients 5 分鐘 smoke soak（loopback，非跨 NAT；見 rc-hardening-followup 報告）。先前 `b6f182e` 的 50/100/200 與 30 分鐘紀錄屬舊 binary，不代表 `7accab2` 之外的程式碼 |
| Cloudflare Quick Tunnel | **BLOCKED**：2026-12-14 兩次 provisioning 皆回 429，公開 URL 的 HTTP/WS 未驗；不要連續重試，也不要改用公開 VPS port 繞過 |
| Cloudflare 橘雲 | **MANUAL REQUIRED（未啟用）**：VPS 端 Stage A 已就緒（Caddy 真實 IP + ranges + 防火牆規則檔）；由使用者在 Dashboard 切橘雲後依 [`../cloudflare-proxy-deployment.md`](../cloudflare-proxy-deployment.md) 第 7 節驗收，全部通過才可執行 Stage B |
| 真人手機 / 跨 NAT | **MANUAL REQUIRED（未驗）**，依本文件執行後回報 |

## 0. 前置

- 主播端：桌面 App（自建 release 或安裝檔）。建議從 PowerShell 終端啟動以保留
  stderr 輸出（訊號丟棄/fallback 的 debug 行）供存檔：
  `.\Fan-Interactify.exe`（在安裝目錄或 `target\release\`）。
- 手機：iOS Safari 或 Android Chrome，掃描 QR Code 加入；允許方向感測授權。
- Relay 選擇（擇一）：
  - **A. 正式中繼（今天即可測）**：桌面程式預設節點為正式 Node Relay
    （`relay.corn323.com` 等）。P2P 信令經 Relay 轉送；若該中繼未透傳
    `negotiationId`，Host 會退回 legacy 協商路徑（仍可協商，但 stale 判定能力
    較弱）。這條路徑測的是「Host/Audience 在既有 Node Relay 路徑上的真實跨網路
    行為（P2P 能否建立、失敗是否 fallback、手機相容性）」——**不能**把它當作新
    Rust Relay 的公開 HTTP/WS 驗證。測試時不需要、也不應為了驗收停止/重啟正式
    Node Relay 或調整正式設定。
  - **B. Rust Relay 專屬場測（待 Tunnel 恢復）**：見第 6 節重試步驟。
    VPS1 隔離測試 instance2（127.0.0.1:18888，檔案保留、服務目前停用）完成
    驗收後應依 [`../isolated-rust-relay-deployment.md`](../isolated-rust-relay-deployment.md)
    第 5 節方式移除。

## 1. 基本流程（所有情境共用）

1. 主播端啟動服務，模式選 **VPS P2P**，確認 QR Code 出現。
2. 手機掃描加入，允許方向感測；確認手機狀態文字：
   - `已連線`＝DataChannel 已建立（P2P）；
   - `已連線（Relay 備援）`＝P2P 未建立、走 Relay（**這是正常結果，不是失敗**：
     本專案沒有 TURN，對稱 NAT 等情境本來就無法直連）；
   - `正在建立 P2P 連線…` 超過約 12 秒未變＝異常（應已自動 fallback 或重試後 fallback）。
3. 左右傾斜手機，確認主播畫面螢光棒擺動、Host 顯示觀眾數 +1。
4. 主播端 Transport 計數：P2P 數應與手機顯示一致（顯示 `已連線` 時 P2P 計數 ≥1；
   顯示 Relay 備援時 relay/fallback 計數增加）。

## 2. 情境清單（依序執行並回報）

| # | 情境 | 做法 | 通過標準 | 未過時的判讀 |
|---|---|---|---|---|
| 1 | 同一 Wi-Fi | 主播電腦與手機同網段 | DataChannel 建立（手機顯示「已連線」、Host P2P 計數 1），傾斜有反應 | 若顯示 Relay 備援：記錄手機瀏覽器、路由器品牌，截圖狀態；本機已驗同機路徑，應可直連 |
| 2 | 不同家用網路 | 手機改到另一條寬頻 Wi-Fi（非主播所在網段） | P2P 建立 **或** 12 秒內自動切 Relay 且互動正常 | 卡在「正在建立 P2P 連線…」>30 秒＝失敗（回報時間與瀏覽器） |
| 3 | 手機 4G/5G | 關閉 Wi-Fi 用行動網路加入 | 同上：直連成功或合理期內（約 ≤25 秒，含重試）fallback，互動連續 | 永遠停在 Negotiating＝失敗 |
| 4 | 雙方行動網路 | 主播端改用手機熱點/行動網路 | 同上；此情境對稱 NAT 機率最高，fallback 屬預期成功路徑 | 無法 fallback、畫面無反應＝失敗 |
| 5 | 斷網恢復 | P2P 或 Relay 連線中，手機開飛航模式 10 秒再關閉 | 自動重連、無重複觀眾（Host 觀眾數不應跳增）、傾斜恢復反應 | 出現 ghost 觀眾或需重掃 QR＝失敗，回報 Host 計數變化 |
| 6 | P2P 失敗轉 Relay | 任一無法直連的情境（例如雙行動網路） | 自動切 Relay、seq 連續不丟heartbeat、Host 計數轉 relay/fallback | 訊息明顯斷續或 host 計數錯亂＝失敗 |
| 7 | Relay 節點失效 | （進階）桌面程式設定雙節點時，一個節點停機 | 手機 failover 到存活節點、clientId 不變、無 ghost | 需重掃 QR 才能恢復＝失敗 |
| 8 | 手機背景/鎖定/重開 | 測試中鎖屏 30 秒、切到其他 App、再回來；或關閉分頁重掃加入 | 解鎖/回前景後恢復互動；重開加入後 Host 只有一個該觀眾（舊的應離開） | 解鎖後無反應需重整、或出現兩個同名觀眾＝失敗 |

每個情境請回報：日期時間、主播網路類型、手機型號/瀏覽器、手機狀態文字、
Host 的 P2P/Relay 計數、是否自動 fallback、傾斜是否即時反應。

## 3. 如何蒐集診斷資訊（不含敏感內容）

- **主播端**：保存終端 stderr 輸出（帶 `[fan-interactify]` / p2p 字樣的行）；
  截圖 Host 的連線計數（P2P/Relay/fallback）。
- **Audience**：手機瀏覽器本身不便看主控台；可用桌機 Chrome 開同一加入網址
  （DevTools Console 會出現 `[fan-interactify] p2p negotiation attempt`／
  `stale signal dropped`／`p2p fallback to relay` 等行，僅含 seq 標籤與 reason，
  不含 token/SDP/ICE）。手機端可略。
- **絕對不要**回傳：join token、host token、credential、完整 SDP 或 ICE candidate、
  relay env 內容。截圖前請遮蔽網址列的 `?t=` 與 QR Code 本體（測試 session 雖短命，
  仍避免分享）。

## 4. 什麼叫做「P2P 驗收通過」

- 可直連的 NAT 情境建立 DataChannel（狀態 `已連線`、Host P2P 計數正確）；
- 不可直連的情境在重試後自動 fallback 到 Relay，互動不中斷、不卡死；
- 不會出現舊 Offer/ICE 污染新協商造成的「畫面有觀眾但沒反應」或計數錯亂；
- 手機重連後沒有 ghost 觀眾。

**不要求**全部情境 P2P 成功：沒有 TURN 時，部分 NAT 組合只能走 Relay，
那仍然是合格結果（產品定義：P2P 是機會型最佳化，Relay 是可靠路徑）。

## 5. 疑難速查

| 症狀 | 先確認 |
|---|---|
| 手機卡「等待直播主上線」 | Host 服務是否啟動、模式是否為 VPS P2P、Relay 是否可達 |
| 一直「連線中斷，正在重新連線…」 | 手機網路、Relay 健康（主播端連線狀態）、QR 是否過期重掃 |
| 連上但傾斜無反應 | 方向感測授權、Host 觀眾計數是否增加（沒增加＝訊號沒到） |
| 顯示 Relay 備援但 Host 顯示 P2P | 版本不一致或舊分頁殘留：兩端都重新整理/重掃後重測 |
| P2P 永遠走 Relay 備援（傾斜正常） | 先確認不是瀏覽器停用儲存/私密模式：storage 全部不可用時 Audience 會 fail-closed 拒絕在舊 identity 上發號而走 Relay（屬合格路徑，見第 4 節）；一般模式下仍應嘗試 P2P，否則回報瀏覽器與狀態文字 |

## 6. Rust Relay Tunnel 路徑重試（B 路徑）

**目前狀態：BLOCKED**（2026-12-14 兩次 provisioning 皆回 429）。
Quick Tunnel 的 429 是 Cloudflare 端 rate limit，數十分鐘至數小時後可能恢復
（2026-12-14 的兩次嘗試間隔約 90 秒，以低頻為原則，不要連續重試）。
在有明確理由之前維持此狀態：`fan-relay-rust-test2.service` 保持停用，
不得把測試服務公開綁定 VPS port，也不得調整防火牆/Caddy/DNS/VCN 繞過：

```powershell
# 1) VPS1 啟用測試 instance2（僅 loopback；PORT 18888）
ssh -i "ssh about\a1_ssh_key" ubuntu@129.225.217.66 "sudo systemctl enable --now fan-relay-rust-test2.service"
# 2) 本機 SSH 本地轉發（保持執行；另開一個終端）
ssh -i "ssh about\a1_ssh_key" -N -L 18888:127.0.0.1:18888 ubuntu@129.225.217.66
# 3) cloudflared 本機版（repo 內已含 pinned 版本）：
.\desktop\resources\bin\cloudflared.exe tunnel --no-autoupdate --url http://127.0.0.1:18888
# 4) 取得 https://<xxx>.trycloudflare.com 後，在 VPS 更新測試 instance2 的
#    RELAY_PUBLIC_URL 與 RELAY_ALLOWED_ORIGINS（僅此兩列）並 restart 該服務，
#    再以桌面程式的環境變數指向該 URL（FAN_INTERACTIFY_RELAY_URLS，
#    以及測試自備的 host key）開台，手機掃 QR 加入。
# 5) 驗收後依序停 cloudflared、SSH 轉發、停用 instance2，並確認正式服務未動。
```

Tunnel 恢復可達後，依 `../isolated-rust-relay-deployment.md` 的正式驗收清單
（公開 /health、觀眾首頁與 assets、Host/Audience WebSocket、Motion、結束後
connections 回 0）逐項回報；只拿到 URL 不算完成。
