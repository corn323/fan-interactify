# 直播互動架構（第一階段）

本文件描述與原「螢光棒」平行的**直播互動**基礎架構（2.1.0 第一階段）。目前工作區版本仍為 `2.0.0`，本階段只建立獨立狀態、協定、Quick／VPS 連線與可運作的連線測試資料流；**不代表七個互動模組或 2.1.0 已完成**。

## 設計邊界

- 與螢光棒完全隔離：不使用 `AudienceEvent`、不塞入 `LiveState`、不改 `audience/` 與原 `interactionPage/`（螢光棒 OBS 頁）的行為。
- 不新增付費／外部服務（無外部 AI、第三方資料庫、Redis、TURN）；沿用既有 Quick Tunnel 與 VPS Relay（單／雙節點）。
- 新增資料一律 additive；`PROTOCOL_VERSION = 1` 不變，互動另有 `INTERACTION_PROTOCOL_VERSION = 1`。

## 元件

| 位置 | 職責 |
|---|---|
| `crates/fi-protocol/src/lib.rs` | 互動 wire 型別、錯誤碼、上限常數（唯一權威形狀） |
| `crates/fi-core/src/interaction/manager.rs` | `InteractionManager`：活動狀態、參與者、去重、反應、共同目標、排行榜、snapshot 廣播 |
| `crates/fi-core/src/servers.rs` | `/interaction/ws`、`/interactive*`、`/interactivePage*`、本機 `/interaction/live`、`SECURITY_CSP` |
| `crates/fi-core/src/app_service.rs` | `AppRuntimeState.interaction_join_url`、Tauri IPC 背後的活動操作、transport pump、session reset |
| `crates/fi-transport/src/lib.rs` | `HostEvent::Interaction`、snapshot 快取與廣播、目標訊息、VPS 互動加入 URL |
| `crates/fi-relay/src/{ws,store,app,config,internal}.rs` | `/interactive` 靜態頁、互動訊息轉送、每節點 revision 快取、獨立限流、host offline 回應 |
| `desktop/src-tauri/src/lib.rs` | `build_paths` 新目錄、interaction commands、`event:interaction` pump |
| `desktop/src/lib/{types,bridge,store.svelte}.ts` | 前端互動型別、IPC、state/actions |
| `desktop/src/pages/Interaction.svelte` | 第四個分頁「直播互動」：加入連結、活動生命週期、反應、目標、排行榜 |
| `interactive/` | 觀眾互動頁（`index.html`、`interactive.css`、`interactive.js`） |
| `interactivePage/` | OBS 互動透明圖層（`index.html`、`obs.css`、`obs.js`） |

`interactionPage/`（原螢光棒 OBS）、`interactive/`（觀眾互動頁）、`interactivePage/`（OBS 互動圖層）是三個不同目錄，打包時各自對應 `desktop/resources/interactionPage`、`interactive`、`interactivePage`。

## 靜態頁與連線入口

| 項目 | Quick Tunnel | VPS Relay / P2P |
|---|---|---|
| 觀眾互動頁 | `{public_url}/interactive/?t={join_token}` | `{relay_origin}/interactive/?s={session_id}&t={join_token}` |
| 觀眾 WS | `/interaction/ws?t={join_token}`（本機 3001 對外） | `POST /v1/sessions/{id}/connect?t=&cid=` 取 `clientId`/`credential`/`shardUrl`/`failoverUrls`，再連 `/signal?session=&role=client&v=1&cid=&credential=` |
| OBS 互動圖層 | `http://localhost:3001/interactivePage/`，WS `ws://127.0.0.1:3002/interaction/live`（loopback only，免 token） | 同左（本機 OBS 直接收本機 snapshot） |
| 原螢光棒 OBS（不變） | `http://localhost:3001/interactionPage/?layer=sticks` 或 `?layer=qr` | — |

`interactive/index.html` 與 `interactivePage/index.html` 皆無 inline script（CSP `script-src 'self'`）。VPS 頁面把 `sessionId`/`joinToken` 存入 sessionStorage 並移除網址上的 query，避免分享時外洩 token；Quick 頁面只保留 `?t=`。

## 資料流

### Quick Tunnel

```text
觀眾 interactive/ ──WS /interaction/ws?t=──▶ fi-core 3001
                                             ├─ 直接交給 InteractionManager
                                             └─ broadcast snapshot 給所有連線
主播桌面 Interaction.svelte ──Tauri IPC──▶ fi-core（建立/開始/編輯/結束活動）
OBS interactivePage/ ──WS 127.0.0.1:3002/interaction/live──▶ snapshot
```

### VPS Relay／P2P

```text
主播 fi-core/fi-transport ──Host signal WS──▶ Relay 節點（各 shard）
                          ├─ interaction-broadcast{snapshot}（revision 單調）
                          └─ interaction{clientId,message}（目標回應）
觀眾 interactive/ ──Client signal WS──▶ 所屬 shard ──ServerToHost interaction──▶ Host
                                  ◀── interaction snapshot / welcome / rejected
OBS interactivePage/ ──本機 3002 /interaction/live──▶ fi-core snapshot
```

Relay 在每個節點本機快取最近一次 `snapshot`，只接受 `revision > cached` 的 broadcast；重連的 client 會收到包含快取 snapshot 的 `welcome`。`interaction` 與螢光棒 `relay`/`signal` 使用**獨立**的 5 秒 12 則限流視窗，互不耗盡。

## 狀態模型

- `InteractionSnapshot`：`protocolVersion`、`revision`、`updatedAt`、`primaryActivity`、`reactions`（heart/clap/fire/laugh）、`goal{current,target}`、`leaderboard`（score>0 前 10）、`participantCount`。
- 主要活動生命週期：`Draft → Open → Ended`。有 `Open` 活動時不可新建（`ActivityExists`）；新建可取代 `Draft`/`Ended`。
- 本階段唯一可建立／操作的活動是 `Test`（不接受 options／correctOptionId）；`Reaction` 與 `Goal`（每次 1–5、clamp 至 target、預設 100）為常駐、不依賴主要活動。
- 去重：`(participant_id, request_id)`；重複請求不重複計數、不廣播。Leaderboard 需 `score > 0`，目前 Test 行動不計分，故排行榜在第一階段為空。
- 每次 `start_service` 會 `reset_session()`（revision 回 0、清空狀態）。

## 誠實限制與後續

- 七個最終模組（問答／猜歌、投票、預測、即時反應、文字雲／Q&A、抽獎、共同目標的完整玩法）尚未開放；`Choice`/`Text`/`RaffleEnter` 與非 Test 活動Kind 回 `UnsupportedAction`。
- `Test` 行動的 `note` 會驗證長度（≤120 字）但目前不持久化、不顯示於snapshot、不送至 OBS；文字類 UGC 的審核／隱藏／檢舉／封鎖與 Microsoft Store 合規待完整模組處理。
- 兩節點 Relay 的互動 snapshot 為各節點本機快取（不跨節點同步互動狀態）；host 對所有 shard 廣播，若某 shard Temporary 離線，該節點重連後由下一次 broadcast 補齊（詳見 `docs/interaction-security.md`）。

延伸文件：[互動協定](interaction-protocol.md)、[互動資安模型](interaction-security.md)。
