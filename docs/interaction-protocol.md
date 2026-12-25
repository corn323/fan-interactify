# 直播互動協定（v1，additive）

權威形狀定義於 `crates/fi-protocol/src/lib.rs`；桌面前端型別在 `desktop/src/lib/types.ts`。本協定與螢光棒 v1 事件平行、共用 WebSocket 連線但**使用獨立封裝與限流**，不嵌套於 `AudienceEvent`、`DisplayPayload` 或 `LiveState`。`PROTOCOL_VERSION = 1` 不變；互動版本另有 `INTERACTION_PROTOCOL_VERSION = 1`。

## 封裝

| 路徑 | 方向 | 外層 envelope | 內層 |
|---|---|---|---|
| Quick `/interaction/ws?t=` | Client→Host | 裸 `InteractionClientMessage` | — |
| Quick `/interaction/ws?t=` | Host→Client | `{"type":"interaction","message":...}` | `InteractionHostMessage` |
| VPS `/signal` | Client→Relay | `{"type":"interaction","message":...}`（`ClientToServerMessage::Interaction`） | `InteractionClientMessage` |
| VPS `/signal` | Relay→Host | `{"type":"interaction","clientId":"...","message":...}`（`ServerToHostMessage::Interaction`） | `InteractionClientMessage` |
| VPS `/signal` | Host→Relay | `{"type":"interaction","clientId":"...","message":...}`（`HostToServerMessage::Interaction`） | `InteractionHostMessage` |
| VPS `/signal` | Relay→Client | `{"type":"interaction","message":...}`（`ServerToClientMessage::Interaction`） | `InteractionHostMessage` |
| VPS `/signal` | Host→Relay（廣播） | `{"type":"interaction-broadcast","snapshot":{...}}` | `InteractionSnapshot` |

`welcome` 為連線建立時第一幀（VPS client 的 `ServerToClientMessage::Welcome` 與 `InteractionHostMessage::Welcome` 分開送出）；`interaction-broadcast` 是 Host 對所有 shard 推送 snapshot 的唯一遠端_write，Relay 只接受 `snapshot.revision > cached.revision`。

## Client 訊息（`InteractionClientMessage`，`type` 小寫）

| `type` | 欄位 | 語意 |
|---|---|---|
| `join` | `nickname?`（≤24 字） | 取得 `participantId` 與目前 snapshot；未 join 前送 action 會回 `not_joined` |
| `action` | `activityId`（≤64 字）、`requestId`（≤64 字）、`action` | 去重鍵 `(participantId, requestId)`；所有 action 皆需有效 activityId，無主要活動時頁面傳 `"global"` |

`InteractionAction`（`kind` 為 snake_case）：

| `kind` | 欄位 | 目前狀態 |
|---|---|---|
| `test` | `note?`（≤120 字，選填） | 唯一可計入主要活動 `testCount` 的 action；`note` 驗證但不持久化／不廣播 |
| `reaction` | `reaction`: `heart\|clap\|fire\|laugh` | 常駐，增加對應計數 |
| `goal` | `amount`: 1..=5 | 常駐，`current = min(target, current + amount)`；target 預設 100 |
| `choice` | `optionId` | 本階段回 `unsupported_action` |
| `text` | `text` | 本階段回 `unsupported_action` |
| `raffle_enter` | — | 本階段回 `unsupported_action` |

## Host 訊息（`InteractionHostMessage`，`type` 小寫）

| `type` | 欄位 | 語意 |
|---|---|---|
| `welcome` | `participantId`、`protocolVersion`、`snapshot` | 指派參與者 ID 並回傳目前 snapshot（VPS client 重連時含 Relay 快取 snapshot） |
| `snapshot` | `snapshot` | 狀態更新（Quick：每次成功動作／活動操作；VPS：Host broadcast） |
| `rejected` | `requestId`、`activityId?`、`code`、`message` | 拒絕回應；活動操作/IPC 錯誤以 `requestId=""` 表示 |

`InteractionErrorCode`（snake_case）：`invalid_message`、`invalid_input`、`not_joined`、`no_active_activity`、`activity_not_found`、`activity_closed`、`activity_exists`、`already_submitted`、`wrong_action`、`option_not_found`、`unsupported_action`、`rate_limited`、`host_offline`、`too_many_participants`、`internal`。

- `already_submitted` 由 `(participantId, requestId)` 去重觸發（幂等不重複廣播）。
- `wrong_action` 保留供 future 活動使用；本階段非 Test 的主要活動 Kind 或不支援的 action 先回 `unsupported_action`。
- `rate_limited`（soft）：5 秒 12 則；Quick／Relay 超過 48 則（4×）關線（1008）。
- `host_offline`（VPS）：Host signal 不在線時丟棄 client 的 interaction 訊息並回 rejected。

## Snapshot 形狀

`InteractionSnapshot`（`Default`/`empty()`：`revision=0`、`updatedAt=0`、`protocolVersion=1`、`primaryActivity=null`、`reactions` 全 0、`goal={current:0,target:100}`、`leaderboard=[]`、`participantCount=0`）：

```json
{
  "protocolVersion": 1,
  "revision": 3,
  "updatedAt": 1760000000000,
  "primaryActivity": {
    "id": "act-1",
    "kind": "test",
    "status": "open",
    "title": "暖場測試",
    "allowChange": false,
    "createdAt": 1760000000000,
    "updatedAt": 1760000000100,
    "testCount": 2,
    "tallies": []
  },
  "reactions": { "heart": 1, "clap": 0, "fire": 0, "laugh": 0 },
  "goal": { "current": 3, "target": 100 },
  "leaderboard": [],
  "participantCount": 1
}
```

`primaryActivity.prompt`、`endedAt` 為選填（None 不輸出）；`InteractionActivityView.tallies` 為 `InteractionTally[]`（`{optionId,count}`）；`leaderboard` 為 `InteractionLeaderboardEntry[]`（`{participantId,nickname?,score}`，只收 `score>0` 前 10，本階段為空）。`InteractionActivityKind` 為 kebab-case：`quiz`、`vote`、`prediction`、`word-cloud`、`qa`、`raffle`、`test`；`InteractionActivityStatus` 為小寫：`draft`、`open`、`ended`。

## 上限常數

| 常數 | 值 |
|---|---|
| `INTERACTION_PROTOCOL_VERSION` | 1 |
| `INTERACTION_MESSAGE_MAX_BYTES` | 4096 |
| `INTERACTION_MESSAGE_WINDOW_MS` / `INTERACTION_MESSAGE_LIMIT` | 5000ms / 12 則（soft；>4× 關線） |
| `INTERACTION_ACTIVITY_ID_MAX_CHARS` / `INTERACTION_REQUEST_ID_MAX_CHARS` | 64 / 64 |
| `INTERACTION_TITLE_MAX_CHARS` / `INTERACTION_PROMPT_MAX_CHARS` | 80 / 240 |
| `INTERACTION_OPTION_ID_MAX_CHARS` / `INTERACTION_OPTION_LABEL_MAX_CHARS` / `INTERACTION_OPTIONS_MAX` | 32 / 80 / 12 |
| `INTERACTION_NICKNAME_MAX_CHARS` / `INTERACTION_TEXT_MAX_CHARS` | 24 / 120 |
| `INTERACTION_GOAL_MAX_STEP` / `INTERACTION_GOAL_DEFAULT_TARGET` | 5 / 100 |
| `INTERACTION_PARTICIPANTS_MAX` / `INTERACTION_DEDUPE_CAP` | 5000 / 4096 |

## 本機 OBS 圖層（3002）

`ws://127.0.0.1:3002/interaction/live` 僅 loopback、免 token；連線即送目前 `InteractionSnapshot`（裸 snapshot JSON），Host 更新時推送新 snapshot。OBS 頁面 `interactivePage/obs.js` 只被動渲染，不發送任何寫入訊息。

## 桌面 IPC（Tauri）

見 `desktop/src-tauri/src/lib.rs` 的 `generate_handler!` 與 `desktop/src/lib/bridge.ts`。活動建立／開始／更新／結束、加入 URL 與 snapshot 均透過 Tauri commands／`event:interaction`；互動資料不共用原有 `event:live` 或 `event:state` 的欄位形狀。

延伸文件：[互動架構](interaction-architecture.md)、[互動資安模型](interaction-security.md)。
