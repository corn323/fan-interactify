# 直播互動協定（v1 additive，第二階段：問答／投票／預測）

權威形狀定義於 `crates/fi-protocol/src/lib.rs`；桌面前端型別在 `desktop/src/lib/types.ts`。本協定與螢光棒 v1 事件平行、共用 WebSocket 連線但**使用獨立封裝與限流**，不嵌套於 `AudienceEvent`、`DisplayPayload` 或 `LiveState`。`PROTOCOL_VERSION = 1` 不變；互動版本另有 `INTERACTION_PROTOCOL_VERSION = 1`。第二階段全部為 additive 欄位／新 action kind／新 status 值；沒有新增錯誤碼。

## VPS Relay 同步（第二階段已完成）

Relay 已同步本階段 `fi-protocol`（含 `locked`/`revealed` status、
`multi_choice` action 與新 snapshot 欄位），並在既有封裝上補齊：

1. **部署順序不變**：舊版 Relay 遇到新 status（`locked`/`revealed`）
   時未知 enum 值會使整份 snapshot 解析失敗而被丟棄。因此必須先部署
   同步後的 Relay，主持端第二階段活動才能經 Relay 正常廣播；舊 Relay
   期間 `draft`/`open`/`ended` 活動不受影響。
2. **觀眾版防線（defense in depth）**：Relay 在快取、廣播、節點同步與
   targeted 交付前重套觀眾版過濾（`crates/fi-relay/src/interaction.rs`
   的 `sanitize_snapshot`）：`questions` 永遠清空、廣播永遠不帶
   `viewer`、未揭曉的問答／預測答案與 tallies、隱藏中的投票 tallies
   與 `submittedCount` 一律剔除。即使主持端誤送完整版，Relay 也不會
   把未公開資料送給觀眾或寫入快取。結構不合法的 snapshot（選項／
   tallies／leaderboard／文字長度超界、協定版本不符）直接丟棄，
   不覆蓋既有有效快取。
3. **雙節點同步（internal，HMAC 簽章）**：主持人只連上單一節點時，
   該節點接受的 broadcast 會以
   `POST /internal/v1/sessions/{id}/interaction-snapshot`（body
   `{epoch, snapshot}`）同步給 peer；peer 以相同 epoch／revision
   規則接受後廣播給本節點觀眾，不再轉同步（無迴圈）。觀眾所在節點
   無主持人連線（或其有界佇列已滿）時，互動訊息以
   `POST /internal/v1/sessions/{id}/interaction`（body
   `{epoch, clientId, message}`）轉送一次給持有主持人連線的 peer；
   主持人 targeted 回覆在本節點找不到該 client 時以
   `POST /internal/v1/sessions/{id}/interaction-client` 轉送一次，
   接收節點以 10 秒內相同幀去重，避免主持人雙連時重複交付。
   三條 internal 路由都驗證 HMAC、epoch 與訊息結構；舊 epoch 的
   snapshot／訊息一律拒絕。
4. **Epoch／generation fencing**：session epoch 前進時 Relay 清除
   互動快取（新主持場次 revision 從 0 重數不會被舊 revision 鎖死，
   新觀眾也不會拿到上一場狀態）；被取代的舊主持 socket 與舊觀眾
   socket 的寫入直接關閉，不覆蓋現任狀態。
5. **限流與大小**：觀眾互動幀 ≤4096 bytes、每 client 5 秒 12 則
   soft `rate_limited`（>48 則關線），與螢光棒預算獨立；結構不合法
   的 action 回 `invalid_input` 且不轉送主持人。主持人 broadcast／
   targeted 幀 ≤64 KiB（非互動主持幀維持 16 KiB），經結構驗證與
   觀眾版過濾後才以有界 channel 扇出。
6. `ServerToClientMessage::Interaction` 最大變體變大（clippy
   `large_enum_variant` 警告）。如需 Box 化必須 Relay 與主持端同步
   修改，本階段未做。

## 封裝

| 路徑 | 方向 | 外層 envelope | 內層 |
|---|---|---|---|
| Quick `/interaction/ws?t=&pid=` | Client→Host | 裸 `InteractionClientMessage`（`pid` 為選填的身分續連參數，見下） | — |
| Quick `/interaction/ws?t=&pid=` | Host→Client | `{"type":"interaction","message":...}` | `InteractionHostMessage` |
| VPS `/signal` | Client→Relay | `{"type":"interaction","message":...}`（`ClientToServerMessage::Interaction`） | `InteractionClientMessage` |
| VPS `/signal` | Relay→Host | `{"type":"interaction","clientId":"...","message":...}`（`ServerToHostMessage::Interaction`） | `InteractionClientMessage` |
| VPS `/signal` | Host→Relay | `{"type":"interaction","clientId":"...","message":...}`（`HostToServerMessage::Interaction`） | `InteractionHostMessage` |
| VPS `/signal` | Relay→Client | `{"type":"interaction","message":...}`（`ServerToClientMessage::Interaction`） | `InteractionHostMessage` |
| VPS `/signal` | Host→Relay（廣播） | `{"type":"interaction-broadcast","snapshot":{...}}` | 觀眾版 `InteractionSnapshot` |

`welcome` 為連線建立時第一幀（VPS client 的 `ServerToClientMessage::Welcome` 與 `InteractionHostMessage::Welcome` 分開送出）；`interaction-broadcast` 是 Host 對所有 shard 推送觀眾版 snapshot 的唯一遠端寫入，Relay 只接受 `snapshot.revision > cached.revision`。主持端桌面（Tauri IPC 與本機 OBS 以外的管理畫面）讀取的是本機完整版 snapshot，不經 Relay。

**身分續連（Quick）**：VPS 的 `participantId` 即 Relay `clientId`，重連不變。Quick 連線建立時由伺服器發行 24 位小寫 hex 的 `participantId`；觀眾頁存在 `sessionStorage` 並在重連時以 query `pid=` 提供，伺服器僅接受格式正確（24 位小寫 hex）的續連值，否則重新發行。關閉分頁後以新掃碼加入會取得新身分（無帳號系統，與 VPS 既有 sessionStorage 行為一致）。

## Client 訊息（`InteractionClientMessage`，`type` 小寫）

| `type` | 欄位 | 語意 |
|---|---|---|
| `join` | `nickname?`（≤24 字） | 取得 `participantId` 與目前 snapshot；未 join 前送 action 會回 `not_joined` |
| `action` | `activityId`（≤64 字）、`requestId`（≤64 字）、`action` | 去重鍵 `(participantId, requestId)`；所有 action 皆需有效 activityId，無主要活動時反應／目標頁面傳 `"global"` |

`InteractionAction`（`kind` 為 snake_case）：

| `kind` | 欄位 | 語意與驗證 |
|---|---|---|
| `test` | `note?`（≤120 字，選填） | 連線測試活動：計入 `testCount`；`note` 驗證但不持久化／不廣播 |
| `reaction` | `reaction`: `heart\|clap\|fire\|laugh` | 常駐，增加對應計數，不計分 |
| `goal` | `amount`: 1..=5 | 常駐，`current = min(target, current + amount)`；不計分 |
| `choice` | `optionId`（≤32 字） | 問答單選／是非、投票單選、預測的作答。選項不存在回 `option_not_found` |
| `multi_choice` | `optionIds`（1..=選項數、去重） | 投票多選的作答 |
| `text` | `text`（trim 後 1..=120 字） | 問答簡答／猜歌的作答；由 Rust Core 正規化後與可接受答案完全比對 |
| `raffle_enter` | — | 尚未開放，回 `unsupported_action` |

作答規則（Rust `InteractionManager` 為唯一權威）：

- 只能在活動 `open` 且未超過伺服器截止時間（`endsAt`）時作答；`locked`/`revealed`/`ended` 一律拒絕（`activity_closed`）。截止以伺服器時間判斷，不採信觀眾端本機時間。
- `allowChange=false` 時同一參與者第二次以新 `requestId` 提交回 `already_submitted`；`true` 時在開放期間可覆寫先前的作答（票數／統計即時以最新作答重算）。
- 重複 `requestId` 為冪等重送：不重複套用，伺服器以該參與者的個人 snapshot 定向重送目前狀態（Quick 直接回送該 socket，VPS 走 targeted `Snapshot`），第一次回應遺失時重送仍得到答覆。
- 文字答案判定：`normalize_interaction_answer`（Unicode NFC、正規化空白與大小寫、移除零寬字元），與主持人設定之可接受答案逐一完全相等才算正確；不使用模糊比對。
- 計分只在揭曉時發生：問答每題答對 `INTERACTION_QUIZ_POINTS = 10`，預測答對 `INTERACTION_PREDICTION_POINTS = 10`，同場跨活動累積＋排行榜。投票、反應、共同目標、連線測試不計分。

## 活動輸入（`InteractionActivityInput`，主持人建立／草稿修改）

既有欄位：`kind`、`title`、`prompt?`、`options`、`allowChange`、`correctOptionId?`。第二階段 additive 欄位：

| 欄位 | 型別 | 語意 |
|---|---|---|
| `questions` | `QuizQuestionInput[]` | 僅 `quiz`：1..=20 題 |
| `selectionMode` | `single\|multiple` | 僅 `vote`（預測固定單選） |
| `showLiveResults` | bool | 僅 `vote`：是否公開即時票數 |
| `durationSecs` | u64 | `vote`／`prediction` 的活動秒數；0 = 不自動結束／鎖定，非 0 時 5..=3600 |

`QuizQuestionInput`：`questionType`（`single`、`true-false`、`short-answer`、`song`）、`prompt`（題目，必填 ≤240 字）、`options`（單選：2..=12 項；是非自動正規化為 `true:是`、`false:否`；簡答／猜歌必須為空）、`correctOptionId`（單選／是非必填且須為選項之一；文字題必須缺席）、`acceptedAnswers`（簡答／猜歌必填 1..=20 個，單選／是非必須為空）、`durationSecs`（本題作答秒數，0 不限時）、`singer?`（猜歌歌手，公開給觀眾）、`songTitle?`（猜歌歌名，主持人專用，揭曉前絕不送給觀眾）。

猜歌不播放音樂、不串接第三方音樂 API；歌曲名稱與歌手皆由主持人自行填寫。

## Host 活動操作（Tauri IPC；wire 上無對應 client 訊息）

| 操作 | IPC command | 行為 |
|---|---|---|
| 建立 | `interaction_create_activity` | `draft`；進行中（`open`/`locked`/`revealed`）有活動時回 `activity_exists` |
| 修改草稿設定 | `interaction_replace_draft_activity` | 僅 `draft` 可整份替換設定（含題目清單），保留活動 ID |
| 修改標題／說明 | `interaction_update_activity` | `ended` 不可改；問答的說明欄改為目前題目文字 |
| 開始 | `interaction_start_activity` | `draft → open`，伺服器設定 `startedAt`／`endsAt` |
| 鎖定 | `interaction_lock_activity` | 問答／預測 `open → locked`（逾時自動鎖定者冪等成功） |
| 揭曉 | `interaction_reveal_activity(correctOptionId?)` | `locked → revealed` 並一次性計分；問答不需給答案，預測必須給正確選項；`revealed` 後重送冪等不重複計分 |
| 下一題 | `interaction_next_question` | 問答 `revealed` → 下一題 `open`；已是最後一題回 `invalid_input` |
| 修正預測 | `interaction_correct_prediction(correctOptionId)` | 預測 `revealed`（或揭曉後 `ended`）才可呼叫：沖回原先發放的分數並依新正確選項重新計分；與目前正確選項相同為 no-op |
| 結束 | `interaction_end_activity` | 任何階段（草稿／進行中／鎖定／揭曉）→ `ended`；未揭曉的作答不計分 |

狀態機：`draft → open →（locked → revealed →<問答下一題回到 open>）→ ended`。投票沒有 lock／reveal 步驟：`draft → open → ended`，逾時自動結束並公布結果；預測的自動逾時只鎖定，不自動揭曉。

## Host 訊息（`InteractionHostMessage`，`type` 小寫）

| `type` | 欄位 | 語意 |
|---|---|---|
| `welcome` | `participantId`、`protocolVersion`、`snapshot` | 指派參與者 ID 並附個人版 snapshot（VPS 重連時含 Relay 快取的觀眾版 snapshot，隨後主持人會再以 targeted snapshot 補上個人狀態） |
| `snapshot` | `snapshot` | 狀態更新：廣播為觀眾版（`viewer` 缺席）；定向送給單一參與者時為該人的個人版（含 `viewer`） |
| `rejected` | `requestId`、`activityId?`、`code`、`message` | 拒絕回應；活動操作/IPC 錯誤以 `requestId=""` 表示 |

`InteractionErrorCode`（snake_case，不變）：`invalid_message`、`invalid_input`、`not_joined`、`no_active_activity`、`activity_not_found`、`activity_closed`、`activity_exists`、`already_submitted`、`wrong_action`、`option_not_found`、`unsupported_action`、`rate_limited`、`host_offline`、`too_many_participants`、`internal`。

- `already_submitted`：`allowChange=false` 的活動中同一參與者再次（新 requestId）提交。
- `wrong_action`：action 與目前活動種類／題型／投票模式不符（例如對簡答題送 `choice`、對多選投票送單選 `choice`）；先前版本此情形回 `unsupported_action`，已改為正確的 `wrong_action`。
- `activity_closed` 涵蓋鎖定後、揭曉後、結束後與逾時後的作答拒絕，`message` 會指出具體狀態。
- `rate_limited`（soft）：5 秒 12 則；Quick／Relay 超過 48 則（4×）關線（1008）。
- `host_offline`（VPS）：Host signal 不在線時丟棄 client 的 interaction 訊息並回 rejected。

## Snapshot 形狀

同一個 `InteractionSnapshot` 有三種檢視，revision 相同、由伺服器依對象過濾：

1. **完整版（host-only）**：Tauri `event:interaction`／`interaction_get_state`。含全部 `tallies`、未揭曉的 `correctOptionId`／`acceptedAnswers`／`songTitle`，問答含完整 `questions` 設定。
2. **觀眾版（broadcast）**：Quick 廣播（每 socket 實際收到的是再加上個人狀態的版本）、VPS `interaction-broadcast`／Relay 快取、本機 OBS 圖層。規則：
   - 問答：`questions` 永遠清空；`tallies`、`correctCount`、`correctOptionId`、`correctText`、`acceptedAnswers`、`songTitle` 在揭曉前全部剔除（`submittedCount` 照常公開）；揭曉後全部公開。
   - 投票：公開即時結果或投票結束後才有 `tallies` 與 `submittedCount`；隱藏期間兩者皆剔除（觀眾無法由封包推算票數，不只是隱藏畫面）。
   - 預測：`tallies`、`correctCount`、`correctOptionId` 在揭曉前剔除；`submittedCount` 照常公開。
   - `viewer` 永遠缺席。
3. **個人版（targeted）**：觀眾版再加 `viewer`：`{participantId, submitted, optionId?, optionIds, textSubmitted, correct?, pointsEarned}`。文字作答不回傳內容（僅 `textSubmitted` 布林）。`correct` 只在揭曉計分後出現。VPS 在 join 成功、作答成功、重複請求重送，以及主持人 lock／reveal／correct／end 後以 targeted 推送；Quick 每個 socket 的所有幀皆為個人版。

`InteractionActivityView` 新增 additive 欄位（缺省可忽略）：`questionType?`、`selectionMode?`、`showLiveResults`（true 才輸出）、`durationSecs`（非 0 才輸出）、`startedAt?`、`endsAt?`、`lockedAt?`、`revealedAt?`、`submittedCount`、`correctCount?`、`correctOptionId?`、`correctText?`、`acceptedAnswers`、`questionIndex?`、`totalQuestions?`、`singer?`、`songTitle?`、`questions`（僅完整版）。問答的 `prompt` 為目前題目文字；其餘活動為活動說明。

狀態值新增小寫 `locked`、`revealed`。Revision 在單場直播內單調遞增；客戶端僅接受 `revision >= 已見值` 或 `revision == 0`（session reset），遲到舊幀不得使畫面倒退。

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
| `INTERACTION_QUIZ_QUESTIONS_MAX` / `INTERACTION_ACCEPTED_ANSWERS_MAX` | 20 / 20 |
| `INTERACTION_DURATION_SECS_MIN` / `INTERACTION_DURATION_SECS_MAX` | 5 / 3600（0 = 不限時／由主持人控制） |
| `INTERACTION_QUIZ_POINTS` / `INTERACTION_PREDICTION_POINTS` | 10 / 10 |
| `INTERACTION_GOAL_MAX_STEP` / `INTERACTION_GOAL_DEFAULT_TARGET` | 5 / 100 |
| `INTERACTION_PARTICIPANTS_MAX` / `INTERACTION_DEDUPE_CAP` | 5000 / 4096 |

## 本機 OBS 圖層（3002）

`ws://127.0.0.1:3002/interaction/live` 僅 loopback、免 token；連線即送目前**觀眾版** `InteractionSnapshot`，Host 更新時推送新觀眾版 snapshot。OBS 頁面只被動渲染活動、伺服器已公布的結果列與排行榜前五名，不發送任何寫入訊息；隱藏票數與未揭曉答案不會出現在圖層上。

## 桌面 IPC（Tauri）

見 `desktop/src-tauri/src/lib.rs` 的 `generate_handler!` 與 `desktop/src/lib/bridge.ts`：既有 `interaction_get_state`、`interaction_create_activity`、`interaction_start_activity`、`interaction_update_activity`、`interaction_end_activity`，新增 `interaction_replace_draft_activity`、`interaction_lock_activity`、`interaction_reveal_activity`、`interaction_next_question`、`interaction_correct_prediction`，皆經 `event:interaction` 推送完整版 snapshot；互動資料不共用原有 `event:live` 或 `event:state` 的欄位形狀。

延伸文件：[互動架構](interaction-architecture.md)、[互動資安模型](interaction-security.md)。
