# 直播互動資安模型與殘餘風險（第一至三階段）

本文件補充 [`security-model.md`](security-model.md)，涵蓋 2.1.0 直播互動子系統（含第三階段文字雲／Q&A／抽獎的審核與封鎖）。核心原則：與螢光棒隔離、最少資料、不新增外部／付費服務；UGC 一律經主持人審核後才公開。
# 直播互動資安模型與殘餘風險（第一、二階段）

本文件補充 [`security-model.md`](security-model.md)，涵蓋 2.1.0 直播互動子系統（含第二階段問答／投票／預測）。核心原則：與螢光棒隔離、最少資料、不新增外部／付費服務、不對尚未實作的 UGC 審核作承諾。

## 已實作控制

- **子系統隔離**：互動使用獨立 `InteractionClientMessage`／`InteractionHostMessage`／`InteractionSnapshot` 與 `interaction-broadcast`，不進入 `AudienceEvent`、`LiveState` 或 display 版本；internal 同步僅限簽章保護的互動 snapshot／轉送（見下）；更改互動狀態不影響螢光棒或 P2P 信令。
- **連線授權**：
  - Quick：`/interaction/ws?t=` 沿用既有 join token 恆定時間驗證與 Origin／loopback 規則；`participantId` 由 server mint（`mint_participant_id()`），客戶端不可指定。
  - VPS：`POST /v1/sessions/{id}/connect?t=&cid=` 核發 HMAC credential（綁 session + clientId + expiry），`/signal?role=client` 驗證 cid/credential；relay 以 credential 綁定的 `clientId` 標記轉送（觀眾訊息內沒有可偽造的 participant 欄位）；host→client targeted 訊息只送往該 `clientId` 的連線，`welcome` 必須指名同一 participant。Host／client socket 皆有 generation fencing，session epoch 前進時清除互動快取，舊 socket 與舊 epoch 訊息不可寫入新狀態。
  - OBS 本機：`127.0.0.1:3002/interaction/live` 為 loopback-only 唯讀 snapshot 推送，不接受任何寫入訊息、免 token。
- **內容安全與靜態頁**：
  - `fi-core` 對外回應套 `SECURITY_CSP`：`default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: http://127.0.0.1:3002 http://localhost:3002; connect-src 'self' wss: ws: http://127.0.0.1:3002 http://localhost:3002; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`，另有 `nosniff`、`referrer-policy: no-referrer`、`x-frame-options: DENY`。
  - `interactive/` 與 `interactivePage/` 所有 JS/CSS 均為外部 `'self'` 檔案，無 inline script、不用 innerHTML 插入互動文字。
  - Relay `/interactive*` 靜態路由設 `content-type`、`cache-control`（html `no-store`、asset `max-age=300`）、CSP（`script-src 'self'`，`connect-src` 僅本節點與設定之 peer 來源）、`nosniff`、`referrer-policy: no-referrer`、`x-frame-options: DENY`，並以 canonical path 限制在互動目錄內（阻擋 `..`／`\`／`%` 與 symlink 走訪）；VPS 頁面把 `sessionId`/`joinToken` 寫入 sessionStorage 後以 `replaceState` 移除網址 query，降低 token 外洩與 referrer 風險。
- **資源界**：
  - 單幀上限 `INTERACTION_MESSAGE_MAX_BYTES = 4096`（WS max_message_size 同步）；每 client 5 秒 12 則 soft `rate_limited`、>48 則（4×）關線（1008）。Quick 與 Relay 各自獨立於螢光棒 60/5s 限流。
  - 參與者上限 `INTERACTION_PARTICIPANTS_MAX = 5000`（`too_many_participants`），去重表上限 `INTERACTION_DEDUPE_CAP = 4096`，活動／請求 ID ≤64 字、暱稱 ≤24 字、note/text ≤120 字、標題 ≤80 字、prompt ≤240 字、選項 ≤12 個（ID ≤32、label ≤80）、每次目標 ≤5。
  - Relay Host 不在線時不排隊 client 互動寫入，直接回 `host_offline` 並計入 `dropped_frames`，避免無界佇列；snapshot revision 僅接受單調遞增，重放／舊廣播丟棄。
- **誠實的 UGC 狀態**：`test.note` 僅做長度驗證，**不持久化、不顯示、不廣播**。第三階段文字雲與 Q&A 均為待審核入庫（`pending`）→ 主持人通過才公開；隱藏不公開但保留紀錄，移除為刪列。公開 snapshot 經 `audience_filter` 在資料層剔除待審核內容、作者識別、檢舉資料與封鎖名單（非僅前端隱藏）。按讚／檢舉以參與者集合去重，主持人可本場次封鎖違規者（回 `participant_blocked`，Session reset 清除，不建永久名單）。文字一律以純文字渲染（`textContent`/Svelte 插值、`script-src 'self'`），HTML 或 Markdown 不執行。抽獎不使用客戶端亂數，由 Rust Core 以 OS 種子亂數源抽選且不重複得獎。
- **Relay 幀預算**：VPS Relay Host 入站硬上限為 16 KiB，觀眾版／個人版 snapshot 以條目截斷（詞雲 50、Q&A 20、得獎者總數 100）控制在預算內並有單元測試斷言；舊版 Relay 對新欄位忽略、對新 action 回 `invalid_message`、對 `participant_blocked` 定向幀丟棄（僅該幀），部署順序為先同步 `fi-protocol`。
  - Relay Host 不在線時不排隊 client 互動寫入：先嘗試經簽章 internal 通道轉送一次給持有主持人連線的 peer，仍不可達才回 `host_offline` 並計入 `dropped_frames`，避免無界佇列；snapshot revision 僅接受單調遞增，重放／舊廣播丟棄。
  - Relay 在快取／廣播／節點同步／targeted 交付前重套觀眾版過濾：`questions`、未揭曉答案（`correctOptionId`／`correctText`／`acceptedAnswers`／`songTitle`）、未揭曉 tallies、隱藏投票結果與廣播中的 `viewer` 一律剔除；結構超界（選項／tallies／leaderboard／文字長度、multi_choice 去重、duration 範圍）的 snapshot 與 action 直接拒絕，不覆蓋有效狀態、不轉送主持人。
  - 雙節點 internal 互動路由（snapshot 同步、觀眾訊息轉送、targeted 回覆轉送）皆驗證 HMAC 簽章、body 大小、epoch 與訊息結構，接收端不再轉送（無迴圈）；targeted 回覆以相同幀去重，避免主持人雙連時重複交付。
- **誠實的 UGC 狀態**：`test.note` 與問答文字作答僅做長度驗證與判定，Relay **不持久化、不顯示、不廣播**文字內容（個人版 snapshot 只回 `textSubmitted` 布林），目前沒有公開展示的使用者文字內容。文字雲／Q&A／聊天等公開 UGC 上線前必須補服務條款、內容審核、隱藏／檢舉／封鎖與 Microsoft Store 11.12 合規（見 `docs/msix-store.md`）。
- **日誌與秘密**：互動拒絕僅回錯誤碼與在地化訊息；relay 與 core 不記錄 token、credential、join URL 或互動文字；新增 Tauri commands 僅轉呼叫 fi-core，不在 UI 執行緒跑網路迴圈。

## 殘餘風險

- **兩節點互動狀態同步邊界**：snapshot 經主持人雙連廣播＋簽章 internal 同步在兩節點收斂，觀眾訊息與 targeted 回覆可跨節點轉送一次；但節點重啟仍遺失其 in-memory session（觀眾改連存活節點），且 internal 同步為 best-effort（peer 不可達時靠主持人重連後的 snapshot 重送補齊）。無外部一致性服務下的誠實邊界不變。
- **無帳號與端側儲存**：暱稱、`clientId`/`credential`、session 資訊存於瀏覽器 sessionStorage；清除瀏覽器資料或更換裝置即失去身份，但不涉及帳號或跨裝置同步。
- **UGC 與 Store 合規待辦**：第三階段已實作審核（待審核／通過／隱藏／移除）、檢舉去重與本場次封鎖，但 Microsoft Store 11.12 問卷、隱私政策與服務條款文案仍須在發行前更新（見 `docs/msix-store.md`）；在此之前不對外宣稱已完成上架合規。抽獎為免費參加、無對價（不涉及賭博投注），仍建議法務確認當地抽獎規範後再行宣傳。
- **一般網路風險**：體積型 DDoS、慢速連線耗盡、共用 NAT 公平性與兩節點分割判斷（無多數決）同上層模型的殘餘風險，見 [`security-model.md`](security-model.md#無法由兩台免費-vps-完全解決的項目)。

延伸文件：[互動架構](interaction-architecture.md)、[互動協定](interaction-protocol.md)。
