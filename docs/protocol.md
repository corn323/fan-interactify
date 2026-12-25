# Protocol（v1 相容）

權威形狀定義於 `crates/fi-protocol`；桌面端 TypeScript 型別（`desktop/src/lib/types.ts`）與觀眾頁面 JS 皆以此為準。

## Audience 事件（client -> relay/local）

| type | 欄位 | 語意 |
|---|---|---|
| `motion` | `gamma (-180..180)`, `seq`, `ts` | 可合併狀態：每 client 只保留最新、seq 去重、50ms 批次 |
| `heartbeat` | `seq`, `ts` | 重要控制：不合併、立即送達 |
| `bye` | `seq`, `ts` | 重要控制：立即送達、冪等 |

封裝：`{type:"relay", event:{...}}`（VPS）或裸事件（Quick 本機 `/ws`）。
上限：event 2048 bytes、signal 16384 bytes；每 client 60 訊息/5s（relay 逾 4× 關閉、local 逾限關閉 1008）。

## Relay 信令（`/signal?v=1&role=host|client&session=&token=/cid=&credential=&epoch=`）

- Server->Client：`welcome{clientId,protocolVersion,mode,display,heartbeatMs,hostOnline}`（新增 optional `failoverUrls[]`, `sessionEpoch`）、`signal{data}`、`display`、`relay{display}`、`host-status{online}`、`error{code,message}`。
- Server->Host：`welcome{sessionId,protocolVersion,mode,display,clientCount}`（新增 optional `sessionEpoch`）、`client-joined/left{clientId}`、`signal{clientId,data}`、`relay{clientId,event}`、`display`、`error`，以及 `relay-batch{events:[{clientId,event,p2p?}]}`（worker 本機聚合後批次送出，Host 端展開）。
- Host->Server：`signal{clientId,data}`、`relay{clientId,event(display)}`、`relay-broadcast{event(display)}`，另容忍 `{type:"display",display}` 直接形式。

`SignalData`：`offer|answer{sdp}`、`ice{candidate{candidate,sdpMid,sdpMLineIndex}}`、`fallback{reason}`，各變體可帶選填 `negotiationId`（見下）。

### negotiationId（協商識別，新版 additive）

- **誰建立**：Audience 是協商發起端。每次嘗試（首次 + 每次重試）mint 一個新 id，放在該次 `offer` 與其 `ice`、`fallback`（放棄本次協商時）上。
- **v2 格式與序號分配（不依賴 wall clock）**：新版 id 為 `n2-<seq>-<random>`（`fi_protocol::parse_negotiation_order_key` 回 `NegotiationOrderKey::Sequence(seq)`）。`seq` 是 **per-client-identity、持久化、跨分頁原子分配**的嚴格遞增整數，與 `Date.now()` 完全無關：同毫秒、多分頁同時嘗試、頁面 reload、系統時鐘前後調整都無法讓新嘗試的 seq 小於舊嘗試。分配層級（`audience/audience.js`）：
  1. **IndexedDB readwrite transaction**（首選）：以 `<sessionId>:<clientId>` 為 key 做 get → +1 → put，交易完成（durable）後才回傳 seq；同 origin/profile 的分頁交易在同 store 上序列化，不會重複發號。
  2. **Web Locks API + localStorage**（備援）：lock 臨界區內同步 read-modify-write，同分頁/跨分頁都不會併發發號。
  3. **皆不可用**：無法保證跨分頁/跨 reload 單調，因此本頁面載入改取**新的 client identity**（`connect` 時略過已持久化 cid/credential，向 relay 請求新身份），以頁面內單調計數發號；Host 對新 identity 的 seen 記錄為空，不會誤判過期。舊 identity 的 socket 已隨上次載入關閉，不產生 ghost。
  中途分配失敗（儲存損毀/配額等）**不 mint 較小的 seq**：該次 P2P 直接改走 Relay（`negotiation_seq_unavailable`），不以 clock 種子 id 在舊 identity 上嘗試。`random` 後綴僅保證字串唯一，不參與排序。`PROTOCOL_VERSION` 維持 1，欄位仍是同一個 additive `negotiationId`。
- **舊格式（向下相容）**：上一版 `<epochMs>-<counter>-<random>` 由 `parse_negotiation_order_key` 解析為 `Legacy((epochMs, counter))`，與 v2 `Sequence` 是**兩個獨立鍵空間**，Host 只在同空間內比較（Audience 升級中途混用新舊分頁時，不會拿 clock 時間戳與 v2 seq 互比而誤判）。更舊的隨機 UUID id 無排序資訊（`None`），只能靠完全相同 id 的重複抑制，不能宣稱先後。數值溢位（seq/timestamp 超過 u64）、空 seq、非數字段落一律解析為 `None`（unordered），絕不 wrap 成小值參與比較。
- **誰回顯**：Host 收到 offer 後，在本機 generation 上同時綁定該 wire id，對該 client 的 `answer`、其 `ice` candidates、以及本次協商引發的 `fallback`（含 peer-cap 在 generation 建立前就拒絕的情境）都回顯同一個 id。
- **過期丟棄**：任一端收到 id 與「目前進行中協商」id 不一致的 Answer/ICE/Fallback，直接丟棄，不觸碰目前的 PeerConnection、狀態集合或 fallback 計數。Host 端在 signal 分發最前面統一檢查（Offer 除外——新 Offer 定義下一次協商，另有下方專屬閘門）；Audience 端在 `handleSignal` 最前面檢查。Host 端在目前 generation 無 live id（已終止、或 live generation 為 legacy 無 id）時，訊號若可證明「不比已接受的最新協商新」——以各鍵空間記錄的**最大 seq/key** 與最近已接受 id 的有界集合（16 個）判定——同樣視為過期：N1、N2 都被接受且 N2 已結束後，延遲抵達的 N1（以及 N2 本身）的 ICE/Fallback 都不會套用到之後的 generation（包含 legacy 的 N3）。ClientLeft 後的延遲 Fallback 另由 membership epoch 閘門直接丟棄，絕不復活 ghost relay client。
- **Offer 專屬閘門（Host）**：Offer 不走上面的不一致丟棄（新 Offer 定義下一代協商），但 Host 以 per-client 記錄（最近已接受 ids 有界集合 + 各鍵空間的最大值，活到 membership epoch 結束）丟棄：(a) 與 live 或任一最近已接受 id **完全相同**的 Offer（雙 Relay 節點重複投遞、或協商已結束後延遲抵達的副本——重複建 peer 會關掉現行連線並重送 Answer）；(b) 排序鍵不新於同鍵空間已接受最大的 Offer（舊嘗試的 Offer 經 relay failover/重連後晚於新 Offer 抵達）。同鍵不同 random 後綴亦丟棄（誠實發號器不可能在同一 identity 下重複分配同一個 v2 seq；legacy 同毫秒鍵碰撞亦由 incumbent 勝出、清白重試 mint 新鍵）。無 id 的 legacy Offer 不受此閘門限制，行為與舊版相同——**這是誠實邊界**：legacy 訊號缺乏順序資訊，無法證明新舊，Host 只能用 membership/generation 機制限制其影響範圍。
- **長度與正規化**：id trim 後為空或超過 64 字元為「malformed」：`SignalData::negotiation_id()` 回 `None`，且 `has_invalid_negotiation_id()` 為真；Host 與 Audience 收到 malformed-id 訊號**直接丟棄**，不退回 legacy「套到目前協商」行為。只有欄位真正缺席（舊版對端）才走 legacy 路徑。
- **相容性矩陣**：

| Host | Audience | 行為 |
|---|---|---|
| 新 | 新（v2） | 完整使用：持久化單調 seq 判定新舊，過期訊號（舊 Answer/ICE/Fallback/Offer）被丟棄，新協商不受污染 |
| 新 | 中（legacy `<epochMs>-<counter>-<random>`） | Host 在 legacy 鍵空間以 `(epochMs, counter)` 判定（舊行為）；與 v2 訊號混用時不跨空間互比 |
| 新 | 舊（UUID / 無 id） | 無 id：Host 以 legacy 路徑綁定「目前 generation」處理 ICE/Fallback；UUID：僅完全相同 id 的重複抑制（+ 有界最近集合）。Host 的回應在 offer 無 id 時不回顯 |
| 舊 | 新（v2） | 舊 Host 解析 `n2-...` 為 unordered（首段非數字），只做完全相同 id 抑制，依舊協商；其 Answer/ICE/Fallback 不帶 id，新 Audience 接受（無法證明過期，退回 token 守衛） |
| 舊 | 舊 | 原行為不變 |

- **舊資料反序列化**：所有變體的 `negotiation_id` 皆 `#[serde(default, skip_serializing_if = "Option::is_none")]`，舊 JSON（無此欄位）解析為 `None`，新版序列化 `None` 時不輸出該欄位，線格與 v1 完全一致。舊 Host 的 serde 亦忽略新增的字串值本身（欄位未知即跳過），格式變更不影響解析。
- Host 內部 generation/epoch 機制不變；wire id 是 generation 在網路上的對應物，兩者同進同退（fallback/ClientLeft/終止/shutdown 時一併失效）。Host 的 seen 記錄（最大值/最近集合）只活到 membership epoch 結尾：ClientLeft 後同 identity 重新加入是新 epoch，舊 seq 不再構成阻擋（新 identity 生命週期）。
- **診斷**：Host 與 Audience 在丟棄 stale signal、fallback 切換與每次協商嘗試時輸出不含 SDP/ICE/token/credential 的 debug 日誌（僅 kind、是否有 id、seq 標籤、reason、attempt 次數），供真人驗收蒐集（見 `docs/testing/real-network-acceptance.md`）。

## HTTP API（Relay，埠 8787）

| 路由 | 說明 | 相容性 |
|---|---|---|
| `GET /health` | `{ok,build{commit,dirty},resources{rssBytes},nodeId,sessions,clients,connections,droppedMotions,droppedFrames,maxBufferedBytes,protocolVersion}` | 新增欄位 additive |
| `POST /v1/sessions` | 建 session（冪等鍵、host key 可選）；回 `{ok,session{id,mode,expiresAt},hostToken,joinUrl}` + 新增 `nodes[]`, `sessionEpoch`, `singleNode` | v1 欄位不變 |
| `POST /v1/sessions/:id/connect?t=` | 發 `{clientId,credential,expiresAt}` + 新增 `shardUrl`, `failoverUrls[]` | additive |
| `DELETE /v1/sessions/:id` | Bearer hostToken 刪除 | 不變 |
| `PUT /v1/sessions/:id/display` | Bearer；primary-only（跨節點時回 409 `not_primary`） | 不變 |
| `PUT/GET/DELETE /v1/sessions/:id/asset` | PNG/WebP ≤3MB；GET 需 join token | 不變 |
| `GET /j/:id?t=` | 觀眾加入頁（注入 `window.__FI_FAILOVER_URLS__`） | additive |

## 跨節點同步（新，HMAC 簽章）

Header：`x-fi-node-id`、`x-fi-signature = hex(HMAC-SHA256(RELAY_INTERNAL_SECRET, raw_body))`。

| 路由 | 用途 |
|---|---|
| `POST /internal/v1/sessions/sync` | 建立時複寫完整 session 記錄（含 token hashes，非明文） |
| `POST /internal/v1/sessions/:id/display` | display 版本同步（peer 依 version 套用） |
| `POST /internal/v1/sessions/:id/asset` | asset 位元組同步（PUT）；`GET` 同路徑供 peer 拉取 |
| `POST /internal/v1/sessions/:id/epoch` | fencing epoch 同步 |
| `GET /internal/v1/health` | peer 容量快取（clients 數） |

未設定 `RELAY_INTERNAL_SECRET` 時 internal 路由一律拒絕，session 標記 single-node（文件警告，不假裝 HA）。

## 本機（3001/3002）

public `/ws?t=` welcome `{type:welcome,id,heartbeatMs}` + display 幀；
local `/live` init `{type:init,url,snapshot,display,qrVersion}`、devices 幀、display 幀；
`/api/state`、`/api/dev/session`、`/api/display-settings`、`/assets/waving-item`、`/qr.svg`、`/interactionPage[/?layer=]`。
直播互動（獨立，additive）：public `/interaction/ws?t=` 與 `/interactive/`，local `/interaction/live` 與 `/interactivePage/`，VPS `/interactive/?s=&t=`；詳見 [`interaction-protocol.md`](interaction-protocol.md)。

## 直播互動（2.1.0 第一階段，獨立於 v1）

新增 `ClientToServerMessage::Interaction`、`ServerToClientMessage::Interaction`、`HostToServerMessage::{Interaction, InteractionBroadcast}`、`ServerToHostMessage::Interaction` 與獨立 `InteractionClientMessage`（`join`/`action`）、`InteractionHostMessage`（`welcome`/`snapshot`/`rejected`）、`InteractionSnapshot`（revision 單調）。不內容納 `AudienceEvent` 或 `DisplayPayload`，`PROTOCOL_VERSION = 1` 不變、互動 `INTERACTION_PROTOCOL_VERSION = 1`；單幀 4096 bytes、5 秒 12 則 soft 限流、獨立於螢光棒限流。第一階段僅 `test`/`reaction`/`goal` 可用，其餘 action 回 `unsupported_action`。完整 wire、錯誤碼與常數見 [`interaction-protocol.md`](interaction-protocol.md)。
