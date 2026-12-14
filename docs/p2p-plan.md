# P2P WebRTC 資料面實施評估

狀態：**主播端資料面已實作並完成本機互通驗證**（選項 A / webrtc-rs）。本文件保留最初評估與 §7 門檻對照；尚未完成的驗收明確列在文末，不宣稱已通過實機 spike。

實作現況：`crates/fi-transport` 在 `p2p-webrtc` feature（桌面版啟用）下建立主播端 PeerConnection 應答器：接收觀眾 offer、回 answer、雙向 trickle ICE（Google STUN ×2，與觀眾端一致）、DataChannel 訊息經同一 seq 去重進入 `HostEvent::Audience`；peer 上限、失敗/逾時 fallback、觀眾主動 fallback、ClientLeft 關閉 peer 皆已接線。未啟用 feature 的建置維持 fallback 行為。

已驗證（本機）：Rust 互通測試（webrtc-rs offerer ↔ Host 應答器，DataChannel motion 到達且無 fallback）與桌面 E2E（Playwright Chromium 觀眾頁 ↔ 桌面 App，host UI 顯示 P2P 1）。未驗證：跨 NAT/行動網路成功率、50–200 peer 資源量測、24h soak、無 TURN 的可達性邊界（見 §7）。

## 1. 現況（程式碼事實）

| 項目 | 現況 |
|---|---|
| Host（Rust）資料面 | `p2p-webrtc` feature 已接 webrtc-rs 0.21 應答器（桌面版啟用）；未啟用時維持下方 fallback 行為。 |
| Host 行為（vps-p2p 模式） | 觀眾加入時先標記 negotiating 等待 offer；協商成功走 DataChannel（`p2pCount` 如實計數），失敗/上限/觀眾 fallback 時逐人送 `SignalData::Fallback` 改走 Relay（計入 fallback 計數）。未啟用 feature 的建置在加入時即送 `p2p_disabled_in_build` fallback。 |
| Audience（瀏覽器）信令 | `audience.js` 已有完整發起端：`welcome` 且 `hostOnline` 後建立 `RTCPeerConnection`（Google STUN ×2）、送 offer/ICE、12 秒逾時、最多 2 次重試後單次切換 Relay（`fallbackDone` 守衛），DataChannel 名稱為 `fan-interactify`。 |
| 信令通道 | Relay `/signal` WebSocket 轉送 `signal` 訊息（host↔client 雙向），已驗證可用。 |
| 事件整合 | Host 端 `Shared.note_audience` 以 seq 去重；P2P 事件以 `via_p2p=true`、Relay 事件以 `via_p2p=false` 統一進入 `HostEvent::Audience`，上層不需分流。 |
| 預設模式 | 預設仍是 Relay 資料面；未啟用 `p2p-webrtc` 時行為正確且已測。 |

結論（已實作後）：Host 端應答器已補上，其餘協定、信令、金鑰、去重、fallback 狀態機沿用既有設計；剩餘風險在 NAT 穿透率與規模量測（§7 未驗項目）。

## 2. Host 端 WebRTC 實作選項

### 選項 A：Rust `webrtc` crate（webrtc-rs）

- 純 Rust 實作（Pion 的移植），在 `fi-transport` 內建立 PeerConnection，
  與現有 Tokio 架構一致，可無頭測試、與 UI 生命週期解耦（系統匣隱藏視窗不影響）。
- **導入前必須驗證**（不得憑印象取捨）：
  - 維護狀態：近一年 release 頻率、issue 回應、單一維護者風險、MSRV 與我們 toolchain 的相容性。
  - API 穩定性：DataChannel、ICE gathering、DTLS/SCTP 的公開 API 是否夠用且文件完整。
  - 互通性：與瀏覽器 Chrome / Safari（iOS）/ Android Chrome 的 offer/answer、ICE、DataChannel 訊息互通（見 §7 Spike）。
  - 授權與傳遞依賴安全（`cargo audit` 需通過，現行 CI 要求）。
- 主要風險：API 變動頻繁、每 Peer 一個 PC 的資源模型、錯誤診斷資訊較瀏覽器少。

### 選項 B：WebView2 內建 WebRTC（前端 JS）

- Host UI 已是 WebView2（Chromium 系）中的 Svelte 頁面，瀏覽器的
  `RTCPeerConnection` 是最成熟的實作，Audience 端程式幾乎可對稱複用。
- 信令需經 Tauri IPC（Rust core ↔ 前端）雙向橋接：offer/answer/ICE 與事件都要跨 IPC，
  延遲與序列化成本增加，且核心邏輯被綁進 UI 層，難以無頭測試。
- **生命週期風險**：視窗 hide-on-close 後 WebView2 是否節流背景 JS、系統匣模式下
  DataChannel 是否穩定收訊，屬未驗證項；視窗重建/重整即遺失所有 Peer 連線。
- 僅當選項 A 的 Spike 失敗時才考慮，且必須先驗證背景存活條件。

**初步建議（待 Spike 結果覆核）**：以選項 A 為主線；B 只作為 A 不可行時的備案。

## 3. DataChannel 相容性

- 現有 Audience 在選項落地前就可能先行建立 DataChannel 並送出事件 JSON
  （`{type,seq,ts,gamma}` / heartbeat / bye）。Host 端應答後必須能直接解析同一格式，
  不新增協定版本（`PROTOCOL_VERSION` 維持 1），fallback 與 P2P 兩路徑共用
  `note_audience` 去重——同一 clientId 切換路徑時 seq 單調遞增，不可因路徑切換重複計數。
- DataChannel 設定：`ordered: true`（與 Audience 端一致）；訊息為文字 JSON（與 Relay 路徑同格式）。
- 注意：瀏覽器 DataChannel 有緩衝上限與 `bufferedAmount` 背壓；Host 端讀取迴圈必須持續排空
  （與 tunnel.rs 本輪修好的「持續排空」原則相同），慢速 Host 視窗不得讓單一 Peer 阻塞其他 Peer。

## 4. ICE / STUN / NAT 穿透現實

- 目前 Audience 端 ICE 伺服器只有 Google 公共 STUN（免費）。
- 直播主位於家用 NAT 後、手機多在行動網路 CGNAT 後：**僅靠 STUN，雙方皆在對稱型 NAT 時
  連線會失敗**。因此 P2P 只能定義為「機會型最佳化」，Relay 永遠是必要 fallback，
  不可假設連線成功率 100%。
- 免費 TURN 資源有限（需註冊、額度與條款限制），且本輪明確不增付費資源；
  是否引入免費 TURN（如 Cloudflare Calls 的 TURN 服務需查其免費額度與條款）列為 Spike 後的
  獨立決策，需另行查證現行條款，不得在本文件宣稱可用。
- Host 端必須支援瀏覽器發來的完整 ICE candidate 集合（host/srflx/relay），
  並在 12 秒協商窗內用盡候選（與 Audience 端 `PEER_TIMEOUT_MS` 對齊）。

## 5. Peer 數量與資源上限

- 現有目標上限寫死為 500（`p2p_max_peers` 設定存在但實作中為常數 500）。
  每個 Peer = 1 個 PeerConnection（DTLS、SCTP association、ICE agent、緩衝區），
  500 個 PC 的記憶體/CPU 成本必須實測，不可假設可行。
- 量化方向（Spike 必測）：在目標機型（i5-12400 / 32GB）上以 50 / 100 / 200 個合成 Peer
  量測 RSS、CPU、協商成功率與延遲，再決定上線上限（可能遠低於 500）。
- 超限策略已存在且正確：`negotiating + p2p` 達上限時回 `fallback`，觀眾繼續以 Relay 傳送。
  上限調整只能經實測數據，不得為了數字好看而調高。

## 6. 直播主負擔與隱私 / DDoS 取捨

- **頻寬**：觀眾 motion 為小訊息（約每人 10 訊息/秒、上百位元組），1000 人量級的上行主要是
  協定ACK而非內容；真正的瓶頸是串流編碼上行，與 P2P 增量相比小得多，
  但協商風暴（大量同時加入）會造成短時 CPU 尖峰，需以並行協商上限與佇列削峰。
- **CPU**：加解密（DTLS/SRTP 協商後為資料通道加解密）與每 Peer 狀態機由 Host 承擔，
  Relay 模式下這部分由 VPS 承擔。此點與「P2P 省 VPS 成本」的收益互為取捨，須實測。
- **IP 暴露（重要）**：P2P 連通時觀眾會得知 Host 的 srflx candidate（家用寬頻公網 IP）。
  這是 Relay 模式沒有的暴露面：知道 IP 者可對 Host 家用連線發動 UDP/TCP 洪水，
  家用路由器/ISP 側無法在本產品內防禦。此風險無法靠程式完全消除，
  產品面應由直播主自行選擇（vps-relay 模式即不暴露）。
- **信令濫用**：信令只經 Relay 以 credential 認證轉送，未持有 credential 者無法向 Host
  發起協商——此防線在 P2P 落地後必須維持，不可開放直連信令。
- **DDoS 改善面**：Relay 模式下 VPS 承受全部觀眾流量，P2P 成功者移走流量可降低 VPS 暴露面；
  但整體風險是「轉移」而非「消除」（見上 IP 暴露）。

## 7. 建議的 Spike（通過門檻才准進入正式實作）

前置條件：Relay / Desktop 驗收已完成（本輪報告所述項目），且選項 A 的依賴評估通過。

1. **互通性**：webrtc-rs 應答端 × {Android Chrome、iOS Safari、桌面 Chrome} ×
   {同網段（host candidate）、跨 NAT（srflx）}，記錄協商成功率與時間。
2. **連線成功率門檻**：在一般家用/行動網路樣本中，12 秒內成功率與典型延遲；
   失敗時 fallback 必須無遺失（heartbeat/bye/motion seq 連續）。
3. **資源量測**：50/100/200 Peer 下 RSS、CPU、協商吞吐（join storm）；
   決定正式 `p2p_max_peers` 上限。
4. **Fallback 正確性**：DataChannel 中途斷線（kill host PC、網路切換）、Host 重啟、
   觀眾重連後 clientId 不分裂（不得在兩條路徑各留一份幽靈連線）。
5. **24 小時 soak**：背景視窗（系統匣）下長連線穩定性、記憶體洩漏、ICE 重連行為。
6. **濫用測試**：無 credential 的協商請求被拒絕；單一 clientId 的重複 offer 不造成重複 Peer。

通過門檻（建議值，Spike 後覆核）：協商成功率 ≥ 70%（樣本成功的連線皆在 12 秒內）、
fallback 資料遺失 = 0（以 seq 計）、200 Peer 時 Host 額外 CPU < 單核的 50%、無洩漏。

## 8. 信令生命週期與狀態轉移（目標設計）

```text
Audience                          Relay                    Host
   |  POST connect (join token)     |                        |
   |<---------------- credentials + shard ----------------->|
   |  WS connect (credential)       |                        |
   |<---------------- hostOnline = true -------------------|
   |  offer (DataChannel) --------->|------ signal --------->|  PC 建立、ICE 收集
   |  ICE candidates -------------->|------ signal --------->|  answer + ICE 回送
   |<---------------- answer + ICE -------------------------|
   |=========== DataChannel (motion/heartbeat/bye) =========|
   |  12s 逾時 / failed / 超上限    |                        |
   |<---------------- fallback -----------------------------|
   |=========== Relay 路徑（seq 續接、去重） =================|
```

- Host 端每 clientId 單一狀態：`negotiating → p2p | relay_fallback`，與現有
  `negotiating / p2p_clients / relay_clients` 集合對應，不可同時存在於兩路徑。
- Audience 端行為不變：最多 2 次 P2P 重試，之後 `fallbackDone` 單次切換並通知 Host；
  Host 收到 fallback 訊息後清除該 clientId 的 negotiating 狀態。
- **negotiationId（已實作）**：每次協商嘗試由 Audience mint wire id（offer/ice/fallback 攜帶），
  Host 在 generation 上綁定並於 answer/ice/fallback 回顯；任一端收到與目前協商不符的
  Answer/ICE/Fallback 直接丟棄。這關閉了「舊協商的延遲封包污染新協商」的跨網路競態——
  Host 內部的 generation 無法自己驗證 Audience 送來的延遲 Fallback 屬於哪一次協商，
  必須由協定層的 id 負責。舊版 peer 不送/不回 id 時退回 legacy 路徑（見 protocol.md 矩陣）。
- **v2 序號（已實作）**：新版 id `n2-<seq>-<random>` 的 `seq` 由 Audience 以 IndexedDB
  交易（備援 Web Locks + localStorage）per-client identity 原子遞增，持久化跨 reload、
  跨分頁、與 wall clock 無關；兩層皆不可用時改取新 client identity（頁面載入級輪換），
  中途分配失敗則本次不 mint、直接 Relay。Host 只在同鍵空間（v2 seq / legacy
  `(epochMs, counter)`）以最大已接受鍵 + 有界最近 id 集合判定過期，確保「N2 結束後
  延遲的 N1」與「legacy N3 前的已知舊訊號」都被丟棄；ClientLeft 後的延遲訊號由
  epoch 閘門丟棄不復活 ghost。legacy 無 id 訊號缺乏順序資訊，屬誠實邊界（見下）。
- Host generation / epoch 機制（既有）必須涵蓋 P2P Peer：Host 換代（重新連線）時舊 Peer 全關閉，
  避免新舊雙份連線（對應本輪信令驗收中的 ghost client 問題）。

## 9. 明確不做的事

- 不宣稱未驗證的計數：`p2p_count` 只計 DataChannel 已開啟的 peer；協商中/失敗不計入直連（現況已如此）。
- 不引入付費 TURN；免費 TURN 的引入另立決策並查證條款。
- 不為 P2P 改變預設模式與 Relay fallback 的正確性；P2P 失敗必須退回與今日完全相同的 Relay 行為。
- UI 文案與實際能力一致：直連為機會型最佳化、失敗走中繼、暴露 IP 與負擔風險已提示；500 為設定上限而非實測容量承諾。

## 10. 驗證狀態對照（§7 門檻）

- 互通性：本機已驗證（webrtc-rs offerer ↔ Host、Chromium 觀眾頁 ↔ 桌面 Host，皆經 Relay 信令轉送）。跨 NAT/行動網路樣本未驗。
- Fallback 正確性：未啟用 feature 的 fallback 行為有既有測試；啟用後逐人 fallback（上限/失敗/觀眾 fallback）已接線，瀏覽器自動 fallback 的完整流程待覆核。
- negotiationId：Rust 端有過期 Fallback 不殺新協商、peer-cap fallback 回顯 id 的測試；Audience 端有 stub DOM/WebRTC 行為測試（`tests/browser/audience-negotiation-test.mjs`：過期 Answer/ICE/Fallback 丟棄、matching 套用、legacy 無 id 接受）；webrtc-rs 互通測試驗證 Host 的 Answer/ICE 回顯 offer 的 id。真實跨網路舊封包延遲情境仍無法在本機重現，以上述協定層測試為準。
- Offer 順序/重複（2026-12-14 補強）：Audience id 改為可排序前綴 `<epochMs>-<counter>-<random>`；Host 記錄每 client 最後被接受的 id 與最大排序鍵（membership epoch 內有效），Offer 閘門丟棄完全重複的 Offer（雙節點重複投遞、已結束協商的延遲副本）與排序鍵不新於已接受最大的 Offer（舊嘗試晚到）。「舊 Offer 在新 Offer 之後抵達」「同 id 重複 Offer」「結束後延遲 Fallback」皆有狀態機測試（`delayed_duplicate_and_old_offers_do_not_rebuild_peer`、`offer_gate_duplicate_and_out_of_order`）；present-but-malformed id（空/超長）直接丟棄而非退回 legacy（`malformed_negotiation_id_signals_are_dropped` + Audience scenario 3）。未排序的舊版 UUID id 僅享有完全重複抑制；實際舊版 binary 互通仍為協定形狀層證據，未宣稱 binary PASS。
- **v2 持久化序號（本輪）**：Audience id 改為 `n2-<seq>-<random>`，seq 由 IndexedDB 交易原子分配（備援 Web Locks + localStorage；皆不可用時輪換 client identity；分配失敗不 mint 而走 Relay），與 wall clock 解耦——同毫秒、reload、multi-tab 併發、時鐘前後跳的情境皆有測試（`tests/browser/audience-negotiation-test.mjs` scenario 4–8：共享 fake IndexedDB 的 reload/clock-skew 連續性與雙分頁併發不重號、locks 層 reload 連續、儲存損毀不 mint、降級輪換 vs 持久化重用）。Host 端（`fi-transport`）：seen 記錄改為「最近 ids 有界集合 + v2 seq 最大值 + legacy 鍵最大值（雙鍵空間)」；stale 判定改用 proved-not-newer（max + 集合），涵蓋「N1、N2 接受後 N2 結束、N1 延遲抵達」「其後 legacy N3 不被已知舊訊號污染」「ClientLeft 後延遲訊號不復活 ghost」（`ended_n1_signals_stay_stale_through_termination_and_legacy_n3`、`delayed_signals_after_client_left_do_not_resurrect`、`v2_sequence_ordering_independent_of_wall_clock_and_legacy_space`）。溢位 seq 解析為 unordered 不 wrap。誠實邊界：真正無 id 的 legacy 訊號無法證明順序，只能靠 epoch/generation 限制；中間版 UUID 僅 exact/最近集合抑制。
- 資源量測（50/100/200 peer）：**Relay 資料面已於 VPS1 ARM64 loopback 實測**
  （200 clients × 10 motion/s：RSS 約 33 MiB、零 dropped、latency p95 49ms，
  見 `field-validation-hardening.md` §D）；**Host 端 200 個 WebRTC Peer 的資源
  量測仍未驗**，500 上限維持設定值、不宣稱實測。
- 24h soak：未驗（已備 `tools/soak/relay-soak.mjs` 可重複腳本）；30 分鐘
  bounded soak（200 clients、10/s）已於 VPS1 完成（3,588,702 motion、零 dropped、
  RSS 平穩，見同報告 §D）。
- 濫用測試：信令仍只經 credential 認證的 Relay 連線轉送；重複 offer 以 replace peer 處理，無 credential 的直連信令入口不存在（Host 不監聽任何直連信令埠）。
