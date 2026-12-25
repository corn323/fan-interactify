# 直播互動協定（v1 additive，第三階段：文字雲／Q&A／抽獎）

權威形狀定義於 `crates/fi-protocol/src/lib.rs`；桌面前端型別在 `desktop/src/lib/types.ts`。本協定與螢光棒 v1 事件平行、共用 WebSocket 連線但**使用獨立封裝與限流**，不嵌套於 `AudienceEvent`、`DisplayPayload` 或 `LiveState`。`PROTOCOL_VERSION = 1` 不變；互動版本另有 `INTERACTION_PROTOCOL_VERSION = 1`。第二、三階段全部為 additive 欄位／新 action kind；第三階段新增一個錯誤碼 `participant_blocked` 與狀態外的審核列舉（僅出現在主持人檢視）。

## VPS Relay 同步（第二階段已完成）

Relay 已同步本階段 `fi-protocol`（含 `locked`/`revealed` status、
`multi_choice` action 與新 snapshot 欄位），並在既有封裝上補齊：

Relay 注意事項：

1. Relay 以 `fi-protocol` 型別解析 `interaction-broadcast` 與 Host→Client targeted `InteractionHostMessage`。舊版 Relay 遇到新 status（`locked`/`revealed`）或新欄位時，serde 會忽略未知欄位，但**未知 enum 值會使整份 snapshot 解析失敗而被丟棄**（`ws.rs` 的 broadcast 分支）。因此 VPS 必須先同步 `fi-protocol` 並重新部署 Relay，主持端第二階段活動才會經 Relay 正常廣播；舊 Relay + 新主持端期間，`test`/`draft`/`open`/`ended` 活動不受影響，只有進入 `locked`/`revealed` 的快照會被舊 Relay 丟棄。
2. 廣播快照現在一律是「觀眾版」：`viewer` 永遠缺席、`questions` 永遠清空，隱藏票數與未揭曉答案不會出現在廣播或 Relay 快取中（見「Snapshot 形狀」）。Relay 的 revision 單調快取邏輯不需改動即可沿用。
3. 個人狀態走既有 targeted 通道（`HostToServerMessage::Interaction { clientId, message }` → `InteractionHostMessage::Snapshot`），不新增封裝型別，Relay 的 targeted 轉送邏輯不需改動。
4. `ServerToClientMessage::Interaction` 最大變體變大（clippy `large_enum_variant` 警告）。如需 Box 化必須 Relay 與主持端同步修改，本階段未做。
5. 第三階段稽核（Relay 程式碼無需修改，僅需同步 `fi-protocol` 後重新部署）：新 action（`word_cloud_submit`、`qa_ask`、`qa_like`、`qa_report`、`raffle_enter` 實作）經既有 `InteractionClientMessage` 封裝轉送；舊版 Relay 會以 `invalid_message` 拒絕新 action（不崩潰、不轉送）。觀眾版 snapshot 的新欄位（`wordCloudEntries`、`qaQuestions`、`winners` 等）在舊版 Relay 上屬未知欄位，serde 直接忽略；但其中新錯誤碼 `participant_blocked` 出現在定向 `rejected` 幀時，舊版 Relay 解析失敗會丟棄該幀（主持人的封鎖判定仍由 Core 執行，觀眾在下一個 snapshot 取得 `viewer.blocked`）。部署順序與第二階段相同：先同步 `fi-protocol` 並重新部署 Relay，再啟用第三階段主持端。
6. **Relay 幀大小預算（第三階段硬约束）**：Relay Host socket 入站上限為 `SIGNAL_MESSAGE_MAX_BYTES`（16 KiB，`ws.rs` 超限即斷線），大於文檔記載的 64 KiB 廣播檢查。因此觀眾版 snapshot 必須保守低於 16 KiB：Core 對文字雲觀眾聚合列截斷至 50、Q&A 公開列截斷至 20（置頂優先、其餘新到舊，OBS 再截前 12）、每場得獎者總數上限 100；`fi-core` 單元測試以最長 CJK 文字逐一驗證觀眾版與個人版序列化長度 < 16 KiB。個人版（targeted）與廣播共用同一上限預算。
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
| `word_cloud_submit` | `text`（1..=40 字） | 文字雲提交（待審核）；同一參與者冷卻 2 秒、每活動最多 10 個；Core 以 `normalize_interaction_answer` 顯示形式作聚合鍵 |
| `qa_ask` | `text`（1..=120 字） | Q&A 提問（待審核）；冷卻 5 秒、每人最多 5 題 |
| `qa_like` | `questionId` | 對已公開問題按讚；同一參與者對同一問題僅一次（`already_submitted`） |
| `qa_report` | `questionId` | 檢舉已公開問題給主持人；同一參與者對同一問題僅一次（`already_submitted`） |
| `raffle_enter` | — | 抽獎參加登記；每參與者僅一次（`already_submitted`） |

作答規則（Rust `InteractionManager` 為唯一權威）：

- 只能在活動 `open` 且未超過伺服器截止時間（`endsAt`）時作答；`locked`/`revealed`/`ended` 一律拒絕（`activity_closed`）。截止以伺服器時間判斷，不採信觀眾端本機時間。
- `allowChange=false` 時同一參與者第二次以新 `requestId` 提交回 `already_submitted`；`true` 時在開放期間可覆寫先前的作答（票數／統計即時以最新作答重算）。
- 重複 `requestId` 為冪等重送：不重複套用，伺服器以該參與者的個人 snapshot 定向重送目前狀態（Quick 直接回送該 socket，VPS 走 targeted `Snapshot`），第一次回應遺失時重送仍得到答覆。
- 文字答案判定：`normalize_interaction_answer`（Unicode NFC、正規化空白與大小寫、移除零寬字元），與主持人設定之可接受答案逐一完全相等才算正確；不使用模糊比對。
- 計分只在揭曉時發生：問答每題答對 `INTERACTION_QUIZ_POINTS = 10`，預測答對 `INTERACTION_PREDICTION_POINTS = 10`，同場跨活動累積＋排行榜。投票、反應、共同目標、連線測試不計分。
- 文字雲：提交先入 `pending`，主持人通過（`approved`）後才計入公開聚合；`hidden` 不公開但保留紀錄可再通過，`remove` 直接删除該筆。聚合鍵為顯示形式再經 `normalize_interaction_answer`（NFC、摺疊空白、小寫、去零寬字元）；標點與措辭差異不合併。觀眾端公開列依數量降冪、文字升冪排序並截斷至 50。文字一律以純文字形式在三端渲染（`textContent`／Svelte 插值），不允許 HTML／Markdown 執行。
- Q&A：問題先入 `pending`，通過後才公開（置頂優先、其餘新到舊，截斷至 20）；已回答與置頂為獨立旗標。按讚與檢舉都以參與者集合去重；檢舉人與檢舉數僅在主持人檢視。主持人封鎖參與者（本場次範圍，`blockedParticipantIds` 僅主持人檢視）後，該參與者的 `word_cloud_submit`／`qa_ask`／`qa_like`／`qa_report` 一律回 `participant_blocked`；反應、共同目標、問答作答與抽獎參加不受封鎖影響。封鎖不寫入永久紀錄，Session reset 即清除。
- 抽獎：`draft → open`（參加開放）→ `locked`（關閉參加；可由主持人或 `durationSecs` 逾時自動）→ 抽獎後 `revealed`。抽獎只能在 `locked`／`revealed` 執行：從「參加者 − 排除名單 − 已得獎者」中，以作業系統亂數來源（`rand::thread_rng`）的無偏部分 Fisher–Yates 抽出 `winnerCount`（1..=25，少於符合資格人數時全抽）位不重複得獎者；再次抽選只會append新得獎者，絕不重複同一場次得獎者，每場總得獎者上限 100。抽獎不使用 JavaScript `Math.random()`，觀眾端不產生任何亂數。無法辨識同一真人的多個裝置（無帳號系統），僅以既有參與者身分防重複登記。文字雲／Q&A／抽獎都不計入排行榜。

## 活動輸入（`InteractionActivityInput`，主持人建立／草稿修改）

既有欄位：`kind`、`title`、`prompt?`、`options`、`allowChange`、`correctOptionId?`。第二階段 additive 欄位：

| 欄位 | 型別 | 語意 |
|---|---|---|
| `questions` | `QuizQuestionInput[]` | 僅 `quiz`：1..=20 題 |
| `selectionMode` | `single\|multiple` | 僅 `vote`（預測固定單選） |
| `showLiveResults` | bool | 僅 `vote`：是否公開即時票數 |
| `durationSecs` | u64 | `vote`／`prediction`／`word-cloud`／`qa`／`raffle` 的活動秒數；0 = 不自動結束／鎖定，非 0 時 5..=3600（抽獎為參加開放秒數，逾時自動關閉參加） |
| `winnerCount` | u64 | 僅 `raffle`：每批得獎人數 1..=25（0/缺席視為 1） |
| `excludedParticipantIds` | string[] | 僅 `raffle`：建立時排除名單（≤100、格式同參與者識別、自動去重） |

`QuizQuestionInput`：`questionType`（`single`、`true-false`、`short-answer`、`song`）、`prompt`（題目，必填 ≤240 字）、`options`（單選：2..=12 項；是非自動正規化為 `true:是`、`false:否`；簡答／猜歌必須為空）、`correctOptionId`（單選／是非必填且須為選項之一；文字題必須缺席）、`acceptedAnswers`（簡答／猜歌必填 1..=20 個，單選／是非必須為空）、`durationSecs`（本題作答秒數，0 不限時）、`singer?`（猜歌歌手，公開給觀眾）、`songTitle?`（猜歌歌名，主持人專用，揭曉前絕不送給觀眾）。

猜歌不播放音樂、不串接第三方音樂 API；歌曲名稱與歌手皆由主持人自行填寫。

## Host 活動操作（Tauri IPC；wire 上無對應 client 訊息）

| 操作 | IPC command | 行為 |
|---|---|---|
| 建立 | `interaction_create_activity` | `draft`；進行中（`open`/`locked`/`revealed`）有活動時回 `activity_exists` |
| 修改草稿設定 | `interaction_replace_draft_activity` | 僅 `draft` 可整份替換設定（含題目清單），保留活動 ID |
| 修改標題／說明 | `interaction_update_activity` | `ended` 不可改；問答的說明欄改為目前題目文字 |
| 開始 | `interaction_start_activity` | `draft → open`，伺服器設定 `startedAt`／`endsAt` |
| 鎖定 | `interaction_lock_activity` | 問答／預測 `open → locked`（逾時自動鎖定者冪等成功）；抽獎用於手動關閉參加 |
| 審核詞語 | `interaction_moderate_word_cloud(submissionId, moderation)` | `moderation` ∈ `approve`／`hide`／`remove`；對已在目標狀態者冪等 no-op |
| 審核問題 | `interaction_moderate_qa(questionId, moderation)` | 同上 |
| 置頂／已回答 | `interaction_set_qa_pinned(questionId, pinned)`、`interaction_set_qa_answered(questionId, answered)` | Q&A 旗標，與審核狀態獨立 |
| 封鎖／解除封鎖 | `interaction_set_participant_blocked(participantId, blocked)` | 本場次文字互動封鎖；立即定向推送該參與者個人狀態 |
| 排除／取消排除 | `interaction_set_raffle_excluded(participantId, excluded)` | 抽獎排除名單單筆增減（建立時亦可整批給定） |
| 執行抽獎 | `interaction_draw_raffle` | 僅抽獎且參加已關閉（`locked`／`revealed`）；結果經廣播與定向個人推送同步 |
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

`InteractionErrorCode`（snake_case）：`invalid_message`、`invalid_input`、`not_joined`、`no_active_activity`、`activity_not_found`、`activity_closed`、`activity_exists`、`already_submitted`、`wrong_action`、`option_not_found`、`unsupported_action`、`rate_limited`、`host_offline`、`too_many_participants`、`participant_blocked`（第三階段新增）、`internal`。

- `participant_blocked`：參與者已被主持人本場次封鎖，其文字雲／Q&A 提交（提問、按讚、檢舉）一律拒絕；抽獎參加與既有問答作答不受影響。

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
   - 文字雲：`wordCloudSubmissions` 永遠清空；`wordCloudEntries` 只含已通過聚合（截斷至 50），`submittedCount` 改為已通過總數。
   - Q&A：`qaQuestions` 只含已公開問題，`participantId`／`nickname`／`reports` 剔除、`reportCount` 省略，依置頂優先＋新到舊排序並截斷至 20；`submittedCount` 為已公開總數。
   - 抽獎：`raffleEntrants` 與 `excludedParticipantIds` 永遠清空；`winners` 只含公開 `displayName`（剔除 `participantId`）。
   - `blockedParticipantIds` 永遠清空；`viewer` 永遠缺席。
3. **個人版（targeted）**：觀眾版再加 `viewer`：`{participantId, submitted, optionId?, optionIds, textSubmitted, correct?, pointsEarned, textSubmissionCount, askedQuestionIds, likedQuestionIds, reportedQuestionIds, raffleEntered, raffleWon, blocked}`（第三階段欄位皆 additive、缺省為 0／空）。文字作答不回傳內容（僅 `textSubmitted` 布林與計數）。`correct` 只在揭曉計分後出現；`raffleWon` 只在該參與者已抽中後出現。VPS 在 join 成功、作答成功、重複請求重送、抽獎與封鎖後，以及主持人 lock／reveal／correct／end 後以 targeted 推送；Quick 每個 socket 的所有幀皆為個人版。

`InteractionActivityView` 新增 additive 欄位（缺省可忽略）：`questionType?`、`selectionMode?`、`showLiveResults`（true 才輸出）、`durationSecs`（非 0 才輸出）、`startedAt?`、`endsAt?`、`lockedAt?`、`revealedAt?`、`submittedCount`、`correctCount?`、`correctOptionId?`、`correctText?`、`acceptedAnswers`、`questionIndex?`、`totalQuestions?`、`singer?`、`songTitle?`、`questions`（僅完整版）。第三階段再加：`wordCloudEntries`（公開聚合）、`wordCloudSubmissions`（僅完整版）、`qaQuestions`（主持人含作者與檢舉、觀眾僅公開列）、`winnerCount`（非 0 才輸出）、`entrantCount`、`raffleEntrants`（僅完整版）、`excludedParticipantIds`（僅完整版）、`winners`。問答的 `prompt` 為目前題目文字；其餘活動為活動說明。`InteractionSnapshot.blockedParticipantIds` 僅完整版。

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
| `INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS` / `_PER_PARTICIPANT_MAX` / `_COOLDOWN_MS` / `_SUBMISSIONS_MAX` / `_AUDIENCE_ENTRIES_MAX` | 40 字 / 10 / 2000ms / 1000 / 50 |
| `INTERACTION_QA_TEXT_MAX_CHARS` / `_PER_PARTICIPANT_MAX` / `_COOLDOWN_MS` / `_QUESTIONS_MAX` / `_AUDIENCE_QUESTIONS_MAX` | 120 字 / 5 / 5000ms / 300 / 20 |
| `INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX` / `_WINNERS_TOTAL_MAX` / `_EXCLUDED_MAX` | 25 / 100 / 100 |
| `INTERACTION_ENTRY_ID_MAX_CHARS` | 32 |
| `INTERACTION_GOAL_MAX_STEP` / `INTERACTION_GOAL_DEFAULT_TARGET` | 5 / 100 |
| `INTERACTION_PARTICIPANTS_MAX` / `INTERACTION_DEDUPE_CAP` | 5000 / 4096 |

## 本機 OBS 圖層（3002）

`ws://127.0.0.1:3002/interaction/live` 僅 loopback、免 token；連線即送目前**觀眾版** `InteractionSnapshot`，Host 更新時推送新觀眾版 snapshot。OBS 頁面只被動渲染活動、伺服器已公布的結果列與排行榜前五名，不發送任何寫入訊息；隱藏票數與未揭曉答案不會出現在圖層上。

## 桌面 IPC（Tauri）

見 `desktop/src-tauri/src/lib.rs` 的 `generate_handler!` 與 `desktop/src/lib/bridge.ts`：既有 `interaction_get_state`、`interaction_create_activity`、`interaction_start_activity`、`interaction_update_activity`、`interaction_end_activity`，第二階段新增 `interaction_replace_draft_activity`、`interaction_lock_activity`、`interaction_reveal_activity`、`interaction_next_question`、`interaction_correct_prediction`，第三階段新增 `interaction_moderate_word_cloud`、`interaction_moderate_qa`、`interaction_set_qa_pinned`、`interaction_set_qa_answered`、`interaction_set_participant_blocked`、`interaction_set_raffle_excluded`、`interaction_draw_raffle`，皆經 `event:interaction` 推送完整版 snapshot；互動資料不共用原有 `event:live` 或 `event:state` 的欄位形狀。

延伸文件：[互動架構](interaction-architecture.md)、[互動資安模型](interaction-security.md)。
