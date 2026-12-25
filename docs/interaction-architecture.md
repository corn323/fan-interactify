# 直播互動架構（第一、二、三階段）

本文件描述與原「螢光棒」平行的**直播互動**架構。第一階段（2.1.0 基礎版本 `52e8251`）已完成獨立狀態、協定、Quick／VPS 連線與連線測試資料流；第二階段新增正式模組：**問答／猜歌、即時投票、預測**；第三階段（本輪）在同一狀態機與傳輸上新增 **文字雲、Q&A（觀眾提問＋檢舉）、抽獎**。即時反應、共同目標、排行榜、觀眾連線與 OBS Snapshot 行為保持相容。工作區版本仍為 `2.0.0`。

## 設計邊界

- 與螢光棒完全隔離：不使用 `AudienceEvent`、不塞入 `LiveState`、不改 `audience/` 與原 `interactionPage/`（螢光棒 OBS 頁）的行為。
- 不新增付費／外部服務（無外部 AI、第三方資料庫、Redis、TURN、音樂串流或音樂 API）；沿用既有 Quick Tunnel 與 VPS Relay（單／雙節點）。觀眾答案不寫入 SQLite（本輪亦不新增任何持久化）。
- 新增資料一律 additive；`PROTOCOL_VERSION = 1` 不變，互動另有 `INTERACTION_PROTOCOL_VERSION = 1`。協定唯一權威為 `crates/fi-protocol/src/lib.rs`，不得使用只有本地端理解的臨時 JSON 欄位。
- `crates/fi-relay/` 已由 VPS Agent 依 `interaction-protocol.md` 同步第二階段協定並補齊雙節點 snapshot 同步、跨節點轉送與 epoch fencing（尤其新 status 值在舊 Relay 上會使快照解析失敗，部署時必須先更新 Relay）。

## 元件

| 位置 | 職責 |
|---|---|
| `crates/fi-protocol/src/lib.rs` | 互動 wire 型別、錯誤碼、上限常數、計分常數、`normalize_interaction_answer`（唯一權威形狀） |
| `crates/fi-core/src/interaction/manager.rs` | `InteractionManager`：活動狀態機、參與者、去重、反應、共同目標、三種 snapshot 檢視（完整／觀眾／個人）、伺服器期限、計分與排行榜 |
| `crates/fi-core/src/servers.rs` | `/interaction/ws`（Quick，身分續連 `pid`、個人版幀、重複請求定向重送）、`/interactive*`、`/interactivePage*`、本機 `/interaction/live`（觀眾版）、`SECURITY_CSP` |
| `crates/fi-core/src/app_service.rs` | `AppRuntimeState.interaction_join_url`、Tauri IPC 背後的活動操作（含 lock／reveal／next／correct 與 targeted 個人快照推送）、transport pump（只廣播觀眾版）、session reset、互動期限 tick 任務 |
| `crates/fi-transport/src/lib.rs` | `HostEvent::Interaction`、觀眾版 snapshot 快取與廣播、targeted 訊息、VPS 互動加入 URL |
| `crates/fi-relay/src/{ws,store,app,config,internal,interaction}.rs` | `/interactive` 靜態頁（CSP）、互動訊息驗證與觀眾版過濾、revision 快取、internal 雙節點 snapshot 同步與跨節點轉送、epoch/generation fencing、獨立限流、host offline 回應 |
| `desktop/src-tauri/src/lib.rs` | `build_paths` 目錄、interaction commands（含 reveal／lock／next／correct）、`event:interaction` pump |
| `desktop/src/lib/{types,bridge,store.svelte}.ts` | 前端互動型別、IPC、state/actions、snapshot revision 單調守衛 |
| `desktop/src/pages/Interaction.svelte` | 「直播互動」分頁：加入連結、模組入口與建立精靈（問答題型編輯器／投票／預測／文字雲／Q&A／抽獎）、活動狀態機操作（開始／鎖定／揭曉／下一題／修正預測／結束／審核／置頂／已回答／封鎖／排除／抽獎）、即時反應、共同目標、排行榜、OBS 圖層連結 |
| `interactive/` | 觀眾互動頁：只顯示目前真正開放的操作（選項／文字作答、文字雲提交與公開詞雲、Q&A 提問／按讚／檢舉、抽獎參加與結果、揭曉結果、已提交狀態與本地倒數顯示） |
| `interactivePage/` | OBS 互動透明圖層：活動、伺服器已公布的結果列、文字雲、已公開 Q&A（置頂／已回答）、抽獎得獎者、排行榜前五名（被動渲染） |

`interactionPage/`（原螢光棒 OBS）、`interactive/`（觀眾互動頁）、`interactivePage/`（OBS 互動圖層）是三個不同目錄，打包時各自對應 `desktop/resources/interactionPage`、`interactive`、`interactivePage`。

## 靜態頁與連線入口

| 項目 | Quick Tunnel | VPS Relay / P2P |
|---|---|---|
| 觀眾互動頁 | `{public_url}/interactive/?t={join_token}` | `{relay_origin}/interactive/?s={session_id}&t={join_token}` |
| 觀眾 WS | `/interaction/ws?t={join_token}&pid={選填的身分續連}`（本機 3001 對外） | `POST /v1/sessions/{id}/connect?t=&cid=` 取 `clientId`/`credential`/`shardUrl`/`failoverUrls`，再連 `/signal?session=&role=client&v=1&cid=&credential=` |
| OBS 互動圖層 | `http://localhost:3001/interactivePage/`，WS `ws://127.0.0.1:3002/interaction/live`（loopback only，免 token，觀眾版） | 同左（本機 OBS 直接收本機觀眾版 snapshot） |
| 原螢光棒 OBS（不變） | `http://localhost:3001/interactionPage/?layer=sticks` 或 `?layer=qr` | — |

`interactive/index.html` 與 `interactivePage/index.html` 皆無 inline script（CSP `script-src 'self'`）。VPS 頁面把 `sessionId`/`joinToken` 存入 sessionStorage 並移除網址上的 query，避免分享時外洩 token；Quick 頁面只保留 `?t=`。

## 資料流

### Quick Tunnel

```text
觀眾 interactive/ ──WS /interaction/ws?t=&pid=──▶ fi-core 3001
                                              ├─ 直接交給 InteractionManager（participantId 為續連或新發行）
                                              └─ 每 socket 定向送出個人版 snapshot（不轉送完整版 payload）
主播桌面 Interaction.svelte ──Tauri IPC──▶ fi-core（建立/草稿修改/開始/鎖定/揭曉/下一題/修正/結束）
OBS interactivePage/ ──WS 127.0.0.1:3002/interaction/live──▶ 觀眾版 snapshot
```

### VPS Relay／P2P

```text
主播 fi-core/fi-transport ──Host signal WS──▶ Relay 節點（各 shard）
                          ├─ interaction-broadcast{觀眾版 snapshot}（revision 單調，Relay 快取）
                          └─ interaction{clientId, 個人版 Snapshot/Rejected}（targeted）
觀眾 interactive/ ──Client signal WS──▶ 所屬 shard ──ServerToHost interaction──▶ Host
                                  ◀── welcome（Relay 快取觀眾版）→ join 後 targeted 個人版補上
OBS interactivePage/ ──本機 3002 /interaction/live──▶ fi-core 觀眾版 snapshot
```

Relay 在每個節點本機快取最近一次觀眾版 `snapshot`，只接受 `revision > cached` 的 broadcast；重連的 client 會收到包含快取 snapshot 的 `welcome`，再由主持人以 targeted 個人版補齊自己的提交狀態。`interaction` 與螢光棒 `relay`/`signal` 使用**獨立**的 5 秒 12 則限流視窗，互不耗盡。主持人操作（lock／reveal／correct／end）後，主持端會對已提交參與者逐一以 targeted 通道推送個人版，使揭曉後的 `correct`／`pointsEarned` 在 VPS 模式即時送達（廣播本身不攜帶個人資料）。

## 狀態模型（第二、三階段）

- `InteractionManager` 是唯一權威：活動狀態、伺服器期限、作答判定、去重、計分皆在此判定；桌面、觀眾頁與 OBS 只渲染 snapshot。
- 三種 snapshot 檢視（完整／觀眾／個人）定義與過濾規則見 `interaction-protocol.md`「Snapshot 形狀」。觀眾版是唯一能離開本機的形狀。
- 活動狀態機：`draft → open → locked → revealed`（問答：revealed 後以「下一題」回到 `open` 並換題）`→ ended`。投票為 `draft → open → ended`；逾時自動鎖定（問答／預測）或自動結束（投票）。每場同時只有一個主要活動；進行中（open/locked/revealed）時不可建立新活動，草稿可用完整設定替換（`replace_draft_activity`，保留 ID）。
- 問答：活動包含 1..=20 題，每題有自己的題型、選項／可接受答案、作答秒數與提交表；目前題目隨活動檢視輸出（`prompt` 為題目文字、`questionIndex`/`totalQuestions` 標示進度）。猜歌題的 `singer` 公開、`songTitle` 與可接受答案僅揭曉後公開。
- 投票：單選／多選、主持人自訂選項、投票秒數或手動結束、`showLiveResults` 控制即時可見性（原始資料層級過濾，非僅隱藏畫面）。投票不計分。
- 預測：單選、主持人手動（或逾時自動）鎖定、揭曉時由主持人指定正確選項並一次性計分（每答對 10 分）。不是賭博：無投注、虛擬貨幣或付費機制。揭曉後只能以明確的「修正預測」操作（沖回原分數並依新答案重新計分）更動結果。
- 文字雲（第三階段）：提交只在 `open` 接受，逐筆以 `pending` 入庫；聚合鍵 = 顯示形式（NFC／摺疊空白／保留大小寫）再經 `normalize_interaction_answer`（小寫），標點或措辭不同不合併。主持人逐筆通過／隱藏／移除（`remove` 為刪列，其餘兩態可互轉）；公開聚合只計 `approved`，依數量降冪排序、觀眾截斷 50。冷卻與上限皆由 Core 執行（每人 10 個、2 秒冷卻、總量 1000 筆）；觀眾頁、OBS 與桌面端一律純文字渲染。
- Q&A（第三階段）：提問待審核，通過後公開（置頂優先＋新到舊、觀眾截斷 20、OBS 渲染前 12），隱藏只影響公開檢視、移除刪列。按讚與檢舉以參與者集合去重（`already_submitted`），檢舉人與數量只存在於主持人檢視；公開列不含作者識別。封鎖是 Session 範圍的參與者集合：被封鎖者四種文字提交回 `participant_blocked`，其 `viewer.blocked` 與 `blockedParticipantIds`（僅主持人）即時同步，Session reset 清除，不建永久名單、不影響抽獎參加與問答作答。
- 抽獎（第三階段）：狀態機沿用 `draft → open → locked → revealed`，`open` 為參加開放、`locked` 為參加截止、`revealed` 為已抽出首批。`draw_raffle` 在單一 Mutex 臨界區內以 `rand::thread_rng`（OS 亂數種子注入）部分 Fisher–Yates 無放回抽選，候選 = 參加者 − 排除名單 − 已得獎者；重複抽選 append 且絕不重複得獎者，每場上限 100。參加、關閉與抽獎的競態由同一把鎖序列化；重送 `requestId` 冪等、不同 `requestId` 重複參加回 `already_submitted`，重連由個人檢視的 `raffleEntered`／`raffleWon` 恢復。
- 幀大小：觀眾版與個人版 snapshot 須低於 Relay Host 入站 16 KiB 上限，上述截斷上限即為此預算設計，Core 單測以最長 CJK 輸入逐一驗證序列化長度。
- 計分：排行榜只累積問答與預測分數（各 10 分／題），同場跨活動累積；反應、共同目標、投票、連線測試、文字雲、Q&A、抽獎不計分（沿用既有 participant score 累積與前 10 名截斷）。揭曉前不計分，故即時排行榜不會提前洩漏答案。
- 去重雙層：`(participantId, requestId)` 請求層冪等（重送只定向重送目前狀態）＋參與者提交層（`allowChange=false` 時 `already_submitted`；`true` 時覆寫）。斷線重連經身分續連恢復同一參與者身分。
- 期限：`endsAt` 由伺服器在開始／換題時以伺服器時間設定；提交時在套用前先做逾時轉換（拒絕遲到作答），`app_service` 的 500ms tick 任務負責讓躍遷在無流量時也能被發布（`InteractionManager::tick_expire`）。觀眾與桌面倒數僅為本地顯示。
- 每場 `start_service` 會 `reset_session()`（revision 回 0、清空狀態含分數與作答）；30 秒未送達的 socket、心跳與 TTL 行為沿用既有機制。排行榜不跨場持久化，觀眾答案不寫 SQLite。

## 第一階段稽核與修正（本輪）

| 發現 | 證據（修前） | 修正 |
|---|---|---|
| Quick 重連的身分每次重鑄 | `servers.rs` 每條 socket `mint_participant_id()`；觀眾頁斷線即清除 `participantId`，與 VPS（`clientId` 穩定）不一致，分數／提交無法延續 | Quick 支援 `pid` 續連：觀眾頁以 sessionStorage 保存伺服器發行值並重連時提供，伺服器只接受 24 位小寫 hex（自己發行的格式） |
| 重複 `requestId` 無回覆 | Manager 命中去重直接 `Ok(snapshot())` 且不發布；傳輸層只對 broadcast 訂閱送幀，首回遺失後重送在 Quick 與 VPS 都收不到任何回應 | `handle_message_tracked` 回報 duplicate；Quick 直接回送個人快照、VPS 走 targeted 快照，操作結果一致 |
| 客戶端 revision 可倒退 | `interactive.js`/`obs.js` 無版本檢查直接渲染；桌面 store 的 `refreshInteraction` 可覆寫較新事件 | 三端皆採用「只接受 `revision >=` 已見值或 `0`（reset）」守衛（Relay 原已單調） |
| 同一份完整快照同時給主持人、觀眾與 OBS／Relay | broadcast payload 含全部行為（未來票數／答案將直接外洩） | 快照分完整／觀眾／個人三檢視；離開本機的幀一律觀眾版（＋必要時 targeted 個人版），完整版只留 Tauri IPC |
| `choice` 在 Test 活動回 `unsupported_action` | 協定已保留 `wrong_action` 卻描述為未來使用 | 改回語意正確的 `wrong_action`（整合測試一併更新） |

未臆測修改：去重佇列上限（4096）被淘汰後重放反應／目標可能重複計數為既有限制（FIFO 上限、文件已載明）；容量淘汰只移除離線且 0 分參與者，可能遺失其未計分的提交，屬 5000 人上限邊界的既有行為，本輪未改。已與提交紀錄本身（`already_submitted`）防護的作答不受去重淘汰影響。

## 驗證

- Rust：`fi-protocol` 與 `fi-core` 單元測試（問答判定與不外洩、投票隱藏／多選、預測揭曉與修正、伺服器期限、草稿修改、第一階段回歸，外加第三階段文字雲正規化合併與待審核不外洩、Q&A 審核／按讚檢舉去重／置頂已回答／封鎖、抽獎參加防重／排除／重抽不重複、觀眾幀大小預算）；`fi-core` 整合測試（本機伺服器與 WS 流程，含第三階段文字雲審核＋封鎖拒絕與抽獎得獎個人狀態的 Quick 端到端）。
- 格式／Clippy：`cargo fmt --check` 通過；Clippy 僅剩既有的 `large_enum_variant` 警告（需 Relay 同步才能 Box 化，見協定文件）。
- 前端：`desktop` 的 `npm run check` 與 `npm run build` 通過；`interactive/interactive.js`、`interactivePage/obs.js` 經 `node --check`，並以本機 Edge headless＋mock WS 實際渲染三種第三階段活動快照（詞雲計數、Q&A 徽章／按讚、抽獎得獎者）目視確認。
- CI/CD：依指示全面暫停：未修改 `.github/workflows/`、未 push、未觸發任何遠端流程；既有 CI 問題留待 2.1.0 功能完成後統一處理。

延伸文件：[互動協定](interaction-protocol.md)、[互動資安模型](interaction-security.md)。
