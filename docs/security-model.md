# 資安模型與殘餘風險

## 已實作控制

- Session/Token：32-byte 高熵隨機（base64url）；Relay 端只存 SHA256 hash，恆定時間比對；connect credential 為 HMAC-SHA256（2h、綁 session+clientId+expiry）；epoch fencing 拒絕舊 host。
- Origin：relay 允許清單或同 Host（跨節點時 `RELAY_PEERS` 來源自動放行）；local `/live` 僅 loopback Origin 且拒絕 forwarded 標頭（dev session 同）；public `/ws` 規則（https 或 loopback http、無 Origin 放行）。
- 資源界：訊息上限（event 2048 / signal 16384 / local ws 1024）、每 client 60/5s、每 IP 連線 1500、節點連線 5000、host/IP 40、每 session 1000/500、asset 3MB、圖片驗證（副檔名白名單 + 檔頭尺寸 16–4096 + 路徑巡查）、每連線有界通道（client 256 / host 1024；滿載先丟 motion，控制訊息不無限堆積；丟棄計數 `droppedFrames` 供觀測）。
- 握手洪水：`/signal` 握手有 per-IP 限流（`RELAY_HANDSHAKE_LIMIT`，預設 3000/60s——須容納單一 NAT 後 200 人加入風暴）；被拒絕的握手在認證前即回 429，不佔用連線額度，認證/容量拒絕一律歸還已取用的全域與 per-IP 額度（防未授權洪水永久洩漏預算）。IP/host 連線計數表在歸零時刪除條目，不隨歷史地址無限增長。
- 連線會計（RAII lease）：`/signal` 的全域/per-IP/host-IP 計數由 `ConnectionLease` 持有，同步 `Drop` 釋放（冪等、防 underflow、歸零刪條目），涵蓋正常關閉、TCP reset、異常 WS close、task abort 與 panic/unwind、session 刪除/過期、host/client 被替換、upgrade 途中失敗與 Runtime shutdown；socket task 的 session 會員註冊另有 Drop guard 在異常退出時靜默註銷（host 以 generation、client 以 channel 身份核對，絕不誤刪新連線）。計數表採 `std` mutex + poison-tolerant 鎖，Drop 路徑不 await。
- 建立 Session 冪等（singleflight）：同一 IP + `Idempotency-Key` 的併發建立以 per-key flight lock 序列化（registry 以 refcount 回收、不跨 await 持全域鎖、peer 同步慢速不阻塞其他 key）：恰建一個 session、所有成功回應同 session id/hostToken/joinUrl；失敗的建立不寫 idem 記錄，等待者自行重試。不影響不同 key 的併發建立。
- 協商序號儲存：Audience 的 per-client negotiation seq 只存在本機瀏覽器儲存（IndexedDB，備援 localStorage），數值本身不是密鑰、不外傳（僅編入 negotiationId 的 seq 標籤）；儲存不可用時輪換 client identity 或改走 Relay，絕不以 clock 種子在舊 identity 上發號（見 protocol.md）。Fail-closed 細節（2026-12-15）：歷史 marker（三層：sessionStorage／localStorage／獨立 marker DB）的跨分頁副本必須**驗證寫入成功**（localStorage read-back 或 marker DB transaction 完成）才可發號——sessionStorage 是單分頁快照，永不作為唯一跨分頁證據；全部跨分頁 marker 寫入失敗時 allocation 回 null 並走 Relay。seq==1 的發號會再對寫入自身 marker 之前的歷史做一次複檢（關閉 peek→transaction 間被清除的競態窗）；counter 缺失時 marker DB 讀取失敗視為「歷史未知」而非「無歷史」，傾向輪換/拒絕發號。DB 連線設 `onversionchange` 關閉，避免閒置連線讓其他分頁的選擇性刪除永久 blocked。
- 半開連線：WS 每 30s ping（`RELAY_SIGNAL_PING_MS`），90s 無任何 inbound 幀（`RELAY_SIGNAL_PONG_TIMEOUT_MS`）即關閉，回收連線額度與 session 條目。
- 真實 IP：`X-Forwarded-For` 只有在直連 peer 是 loopback（同機 Caddy）且 `RELAY_TRUST_PROXY=true` 時才採信，且只看最右側（proxy 附加的真實 client）entry 並驗證為合法 IP——最右側不合法時退回 peer 本身，不向左找可解析值（左側 entries 可能由訪客偽造，單元測試覆蓋）；直連部署必須關閉 trust，否則標頭被忽略，無法規避 per-IP 限流或嫁禍他人位址。共用 NAT 後所有人同 IP 的公平性問題仍在（見下）。`CF-Connecting-IP` 與 `X-Real-IP` 永不由 Relay 直接採信（單元測試覆蓋）——它們只能經 Caddy 解析後以 XFF 形式進入信任邊界。
- Cloudflare 橘雲（Stage A 已套用、橘雲本身由使用者啟用中）：Caddy 2.6.2 無 `trusted_proxies` Caddyfile 支援（實測），改以 `remote_ip` matcher：TCP peer 在官方 CIDR 內、且 `CF-Connecting-IP` 為單一合法 IP（`vars_regexp` 錨定 RE2，2026-12-15 實測矩陣：缺失/空/非法/逗號清單/雙標頭一律在 Caddy 層回 400，不進 upstream、不落 loopback 共用桶）才以該值填 XFF，否則以 peer 本身填 XFF 並刪除訪客自帶標頭。Stage B（未執行）將以自有 nft table 把 80/443 限縮至 CF CIDR 並保留 SSH；未啟用橘雲前不得套用。Cloudflare 只代理 `/signal`，不逐幀檢查 WS 內容、P2P DataChannel 不經 Cloudflare 亦不遮蔽主播 IP。完整程序與邊界見 [`cloudflare-proxy-deployment.md`](cloudflare-proxy-deployment.md)。
- Proxy 標頭一致性：`X-Forwarded-Proto` 與 XFF 同一信任規則（trust + loopback peer 才採信），且只接受 `http`/`https` 白名單（其餘退回 http），不再把任意 scheme 字串寫入產生的 join URL；Host 標頭用於拼 URL 時會被截為裸 authority（路徑/userinfo/空白切除，不可用時退回 loopback）。
- 限流器本身：固定視窗 bucket 表上限 50,000 keys；滿載時新 key 直接拒絕（既有 key 不受影響），過期條目的全表 sweep 節流為最多 1 次/秒，避免 IP churn 洪水把 O(n) retain 變成持鎖 CPU 放大；記憶體由 key 上限有界。
- Session 容量與生命週期：client 插入時在同一寫鎖臨界區複檢 session 上限（upgrade 階段檢查存在併發競態，兩條連線可同時看到 limit-1）；session 被刪除/過期後，仍活著的 host/client socket 在下一個入站幀即關閉，不留 ghost task 與連線額度（其餘由 pong deadline 兜底）；廣播（display/host-status/client-joined/left）佇列滿載的丟棄一律計入 `droppedFrames`。
- 節點間同步上限：internal session sync 受本節點 `max_sessions` 約束（滿載回 429，primary 據此誠實降級 single-node 而非假設已複製）；asset sync 與 peer fetch 受 `max_asset_bytes` 約束（413 / 不採用超限回應）。
- 啟動警告：`RELAY_HOST_KEY` 未設定時啟動日誌明確警告 session 建立未經認證（僅受 per-IP 建立限流約束）；正式環境應設定 host key。
- Replay：seq 單調去重；credential 過期；idempotency key 限同 IP 回放。
- Tauri：capability allowlist（window 最小集 + opener 僅 https）、CSP `default-src 'self'`（見 tauri.conf.json）、自訂 commands 僅 IPC 邊界驗證（settings strict keys、ranges、confirm 旗標）。
- 日誌：relay 只記錄 sessionId/nodeId/錯誤類型/計數，不記錄 token、credential、SDP 或 ICE candidate 內容；OBS `/live` 訂閱與公開 URL 通知在接收端斷開時即修剪，訂閱註冊表不隨重連無限增長。
- 附帶執行檔：cloudflared 版本釘選 2026.12.0（`desktop/scripts/download-cloudflared.mjs`），`desktop/scripts/prepare-resources.mjs` 建置期再次驗證 SHA256，不符即中止建置。
- Secrets：internal/credential secret 僅由 env 注入，不入 repo、不寫日誌；錯誤訊息不回顯 token。
- 依賴：`cargo audit` 已納入 CI（advisory DB）；Lockfile 隨 repo 提交（Cargo.lock）。
- 直播互動（2.1.0 第一階段）：`InteractionManager`／`interaction-broadcast` 與螢光棒 `AudienceEvent`／`LiveState` 完全隔離；4096 bytes/幀、5s 12 則 soft 限流（>4× 關線）、5000 參與者、4096 去重上限、CSP `script-src 'self'`、OBS `/interaction/live` 僅 loopback 唯讀；`test.note` 不持久化／不廣播，文字 UGC 與 Store 11.12 合規待完整模組（見 [`interaction-security.md`](interaction-security.md)）。

## P2P 風險（不得宣稱無風險）

直接 P2P 會暴露主播 IP 與 ICE candidate，且 Host 網路服務成為可達目標。
緩解：peer 上限（設定 500）、信令只經 Relay 以 credential 認證的連線轉送（未持有 credential 者無法向 Host 發起協商）、訊息大小上限（DataChannel 訊息 16KB）、seq 去重、隨時停用改 Relay、協商失敗逐人 fallback 至 Relay。
殘餘：無法在應用層消除 IP 暴露與連線耗盡攻擊；敏感場景請用 Relay 模式。
目前狀態：桌面版已啟用 `p2p-webrtc`（webrtc-rs 主播端應答器），本機瀏覽器互通已驗證（Chromium 觀眾頁 ↔ 桌面 Host 的 DataChannel motion 同步）；未啟用該 feature 的建置一律建立 Relay session 並 fallback，不建立直連。跨 NAT 成功率與大規模資源量測仍待實機驗證（見 p2p-plan.md）。

## 跨節點信任

節點間以 TLS（Caddy 終止）+ HMAC 簽章保護低頻控制面；`RELAY_INTERNAL_SECRET` 與 `RELAY_CREDENTIAL_SECRET` 必須兩節點一致，否則 failover 憑證互不承認（健康檢查會顯示 single-node）。
Internal 路由本身不依賴公網 WAF：部署時應以防火牆限制來源（免費方案的現實限制），不得假設 Cloudflare 會檢查已建立 WebSocket 的每一幀。

## 無法由兩台免費 VPS 完全解決的項目

- 兩節點無法可靠區分對方故障 vs 網路分割（無多數決）；display 採 primary-only、motion shard-local、epoch fencing，分割期可能延遲而非雙主寫入（見 architecture.md）。
- 體積型 DDoS、慢速連線耗盡、NAT 後大量同 IP 的公平性，需機房/上游層防護；本機僅能限流與隔離。
- 免費 TURN/中繼與第三方一致性服務（etcd 3 節點、Cloudflare Durable Objects）需額外主機或帳號流量，本次未列為必要依賴。

## 直播互動（2.1.0 第一階段）

控制項、UGC 誠實邊界與殘餘風險（兩節點互動 snapshot 不跨節點同步、Relay `/interactive*` 尚未補 CSP header、Store 11.12 待辦）見 [`interaction-security.md`](interaction-security.md)。
