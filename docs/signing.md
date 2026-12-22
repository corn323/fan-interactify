# Windows 簽章與下載來源說明

## 目前狀態（2.0.0）

| 下載來源 | 檔案 | 簽章狀態 | 狀態 |
|---|---|---|---|
| GitHub Releases | Windows NSIS 安裝包 `Fan-Interactify_<版>_x64-setup.exe` | **未簽章**（Authenticode） | 正式發布管道之一；未簽章，可能被 Smart App Control 直接阻擋，Windows 一般使用者建議改用下方 Store 版 |
| GitHub Releases（附加） | `Fan-Interactify_2.0.0.0_x64_DevSelfSigned.msix` | **開發自簽**（暫時身分 `CN=FanInteractify Dev Temporary`，預設密碼的開發憑證；manifest 為 `desktop/msix/Package.Dev.appxmanifest`） | 僅供本機/CI 側載驗證，**不是**受信任簽章 |
| Microsoft Store | 商店交付的 MSIX（提交套件為 `Fan-Interactify_<版>_<架構>_UnsignedForStore.msix`，正式身分、未簽章） | 提交本身未簽章；認證通過後由 Microsoft Store 以其憑證**重新簽章**後交付 | **已上架**（v2.0.0，[商店頁面](https://apps.microsoft.com/detail/9pc5v0cfmt98)，Store ID `9PC5V0CFMT98`，身分 `corn323.Fan-Interactify`）；上架主因是避開 Smart App Control 對未簽章程式的阻擋，Windows 一般使用者建議由此安裝，見 `docs/msix-store.md` |
| GitHub Releases（未來，核准後） | NSIS 安裝包 | SignPath Foundation 憑證（經 SignPath.io 簽章） | **尚未申請核准**，GitHub Actions 整合已預備但預設停用（見下節） |

本專案**不購買**任何程式碼簽章憑證、不使用付費服務、不在 Repository 存放憑證或私鑰。GitHub Releases 的產物一律如上標示，不得宣稱受信任；唯一受信任的交付是 Microsoft Store 版（由微軟重新簽章）。

## 桌面多平台建置現況（2.0.0 起）

Release 另附下列桌面安裝包，皆由 `.github/workflows/desktop-platforms.yml`（rust-ci 會呼叫驗證、release-rust 會呼叫並附加到 Release）建置，**全部未簽章**：

| 平台 | 檔案 | 簽章 | 驗證程度 |
|---|---|---|---|
| macOS Apple Silicon | `Fan-Interactify_<版>_aarch64.dmg` | 未公證（ad-hoc 簽章） | CI 建置通過；未實機操作驗收，Gatekeeper 可能阻擋首次打開 |
| macOS Intel | `Fan-Interactify_<版>_x64.dmg` | 未公證（ad-hoc 簽章） | CI 交叉建置通過；未實機驗收 |
| Linux x64 | `Fan-Interactify_<版>_amd64.AppImage` / `.deb` | 無（Linux 不用 Authenticode） | CI 建置通過；未實機驗收 |
| Linux ARM64（桌面） | `Fan-Interactify_<版>_aarch64.AppImage` / `_arm64.deb` | 無 | CI 原生建置通過；未實機驗收 |
| Windows ARM64 | `Fan-Interactify_<版>_arm64-setup.exe`（NSIS） | 未簽章；內含 amd64 版 cloudflared（上游無 windows-arm64 版，以系統 x64 模擬執行） | CI 建置通過並核對內含 ARM64 主程式；Quick Tunnel 未實測 |

## 先分清楚四種不同的信任機制

寫安裝說明或回報問題時，請勿混用以下概念：

1. **SmartScreen 下載信譽警告**：瀏覽器/Windows 依「檔案是否具受信任憑證簽章 + 下載信譽」顯示的提示。未簽章或新簽章檔案可能出現；點「更多資訊」確認來源後執行是標準做法，**不需要也不應關閉 Defender / SmartScreen**。
2. **Smart App Control（SAC）**：Windows 11 的應用程式信任阻擋機制。新出現或未受信任的程式可能被直接阻擋（不是只跳警告）。具受信任憑證簽章或經 Microsoft Store 交付的程式較不受影響；**開發自簽憑證不能通過 SAC，MSIX 本身也不保證繞過 SAC**。本專案上架 Microsoft Store（[商店頁面](https://apps.microsoft.com/detail/9pc5v0cfmt98)）正是為了避開 SAC：被 SAC 擋下時不要關閉 SAC，改裝 Store 版即可。
3. **Microsoft Store 簽章與交付**：提交的套件經 Store 審核後，由 Microsoft 以與該應用程式身分綁定的憑證重新簽章，再透過 Store 交付使用者。這是唯一「下載即受信任」的管道——本專案已通過審核上架（v2.0.0，[商店頁面](https://apps.microsoft.com/detail/9pc5v0cfmt98)），使用者從商店安裝的即是微軟重新簽章的版本。
4. **自簽憑證 vs 受信任憑證**：自簽憑證（如 WinApp CLI `winapp cert generate` 產出的 `devcert.pfx`，預設密碼 `password` 為公開值）只能讓本機側載安裝（需先把憑證裝入受信任儲存區），其他電腦不會信任它，也不能拿來對使用者宣稱安全。只有由受信任 CA 核發、或經 SignPath Foundation / Microsoft Store 等正式管道完成之簽章，才具跨電腦信任意義。

## MSIX 三種套件（不可混稱）

| # | 套件 | 簽章 | 用途 |
|---|---|---|---|
| 1 | 提交 Microsoft Store 的套件 | 未簽章（`winapp pack --no-sign`）且 manifest 帶 **Partner Center 正式身分**（`desktop/msix/Package.appxmanifest`） | 上傳 Partner Center，等待審核（x64；ARM64 與 `.msixbundle` 視 CI 驗證狀況，見 `docs/msix-store.md`） |
| 2 | Store 審核通過後交付使用者的套件 | Microsoft Store 重新簽章 | 使用者經 Microsoft Store 下載/安裝 |
| 3 | GitHub Releases 附加的 MSIX | 開發自簽（暫時身分，見 `desktop/msix/Package.Dev.appxmanifest`） | 本機/CI 側載驗證；安裝前需信任開發憑證 |
| 4 | 正式身分本機冒煙套件（`--store-dev-sign`） | 開發自簽（憑證主體 = 正式 Publisher） | 僅本機安裝/WACK 驗證，**不得**作為提交產物（提交一律用第 1 種未簽署套件） |

第 1 種已可由本機與 CI 產出（身分已保留並逐字驗證）；第 2 種由 Microsoft 完成，專案無法自行產出。主程式 exe 本身未做 Authenticode 簽署（套件信任來自 MSIX 套件簽章與 Store 重新簽章）；釘選的 `cloudflared.exe` 保留上游 Cloudflare 自行簽署的 Authenticode，不以本專案名義重新簽署。

## SignPath Foundation 申請評估

官方來源：<https://signpath.org/>、條件 <https://signpath.org/terms>。SignPath Foundation 為開源專案提供免費 Authenticode 簽章（憑證核發予 SignPath Foundation 基金會，經 SignPath.io 的 HSM 簽章服務以自動化方式簽署「確實由公開原始碼建置」的產物）。以下逐項對照條款與本專案證據（2026-12 檢查 HEAD 時點）：

| 條款要求 | 本專案情形 | 評估 |
|---|---|---|
| No malware / PUP | 桌面互動工具，無捆綁安裝程式、無廣告軟體；連線行為皆為使用者主動啟動（Quick Tunnel / VPS Relay / VPS P2P） | 符合 |
| OSI-approved 授權（全部元件） | 本專案 MIT（`LICENSE`）；以 `cargo metadata --locked` 全圖譜檢查 597 個 crates，授權皆為 MIT / Apache-2.0 / BSD / ISC / Zlib / Unicode-3.0 / MPL-2.0 / CC0 / Unlicense / CDLA-Permissive 等 OSI 核准形式，無 proprietary 或 `LicenseRef`（`r-efi` 的 LGPL-2.1-or-later 是 MIT/Apache/LGPL 三選一，其中 MIT/Apache 可選用） | 符合；申請時附檢查方法 |
| No proprietary code | 隨附第三方程式僅：`cloudflared.exe`（Cloudflare，Apache-2.0 上游官方版本，SHA256 釘選）、WebView2 執行期（安裝時由 bootstrapper 下載，未內嵌）、Windows 系統函式庫 | 符合（系統函式庫為條款明示例外） |
| Sign your own binaries only；上游二進制不得以本專案名額簽署、但可未簽署包含於簽署套件 | 只會以 SignPath 簽署**本專案自行建置**的 NSIS 安裝包與主程式；`cloudflared.exe` 全部以其上游原檔身分包含在安裝包內、不以本專案名額簽署（Windows 版上游原檔本身帶 Cloudflare, Inc. 的 Authenticode 簽章，保持原樣；條款明示得包含未經本專案簽署的上游 OSS 二進制於已簽署套件內，申請時主動揭露來源與 SHA256 釘選） | 符合，須在申請中明確揭露 cloudflared |
| No hacking tools | 功能為直播互動同步；無漏洞利用、掃描偵測或繞過安全機制的設計（本機控制服務僅 loopback） | 符合 |
| Maintained | 近期持續有版次與維護提交（1.0.0 / 1.1.0 已發布、2.0.0 開發中） | 符合 |
| Released | 已在 GitHub Releases 發布 V1.0.0、V1.1.0（2.0.0 發布前完成後再以正式版申請） | 符合 |
| Documented | README 描述功能、下載與使用方式 | 符合 |
| Privacy / system changes / uninstall | 正式隱私政策：<https://github.com/corn323/fan-interactify/blob/main/docs/privacy-policy.md>（`docs/privacy-policy.md`，2026-12-15 依 HEAD 程式碼稽核撰寫）。資料傳送皆源於操作者/觀眾的主動行為並於政策中逐項揭露：啟動所選連線模式（Quick Tunnel 經 Cloudflare、VPS Relay 經維護者 Relay、VPS P2P 經 Relay 信令＋Google STUN＋直連 DataChannel）、按下「產生短網址」送出完整加入網址、點擊外部連結；並揭露 P2P 可能暴露雙方 IP、Relay／Cloudflare／短網址服務端的處理與保存邊界（短網址伺服器與 VPS 主機層 log 不在本 repo，政策不宣稱其保存期限）。下方草稿聲明與正式政策一致（傳輸皆經使用者／操作者要求，並以正式政策連結補充例外細節）；NSIS 與 MSIX 皆有標準解除安裝（NSIS 使用者資料夾不隨解除安裝自動刪除，MSIX 套件資料隨套件移除，細節見政策 Data Deletion）。待確認：SignPath 條款要求「未指定系統」傳輸須於安裝時揭露——本程式傳輸皆為操作者主動啟動，但安裝程式目前未內建隱私告知頁，申請時需向 SignPath 確認此揭露方式是否足夠，或另加安裝告知步驟 | 符合（申請時提供正式隱私政策網址，見上方待確認項） |
| Contributors: MFA + 角色分工 | **尚待維護者完成**：GitHub 帳號須啟用雙因素認證；角色（Authors / Reviewers / Approvers）目前為單一維護者模式（皆 `corn323`），申請時如實揭露、內部保留簽核紀錄（每版發行前人工核准簽章請求） | 待維護者操作 |
| Code signing policy 公示於首頁 | 核准後於 README 增加「Code signing policy」章節（草稿見下）；核准前不得使用 "Free code signing provided by SignPath.io…" 等生效文字 | 待核准後啟用 |
| Artifact configuration（metadata 強制） | 在 SignPath 專案設定：Product name = `Fan-Interactify`，Product version = 每版發行版本；上游 cloudflared 不得設定簽署規則 | 待申請時在 SignPath.io 設定 |

### 申請與啟用流程（維護者逐步執行，皆為人工操作）

1. 在 <https://signpath.org/apply> 提交申請（專案說明、原始碼庫、發行紀錄、本評估表內容，含 cloudflared 揭露）。
2. 核准後在 SignPath.io 建立 Organization / Project / Signing Policy / Artifact Configuration（簽署對象僅限本專案 NSIS 與主程式；metadata 限制見上表）。
3. 在 GitHub Repository 設定（Settings → Secrets and variables → Actions）：
   - Secret：`SIGNPATH_API_TOKEN`（具 submitter 權限之 API token）
   - Variables：`SIGNPATH_ENABLED=true`、`SIGNPATH_ORGANIZATION_ID`、`SIGNPATH_PROJECT_SLUG`、`SIGNPATH_SIGNING_POLICY_SLUG`
4. `.github/workflows/release-rust.yml` 的 `sign-windows` job 在變數啟用前**保持 skipped**；啟用後它會對本次建置的 NSIS 送出簽章請求（`signpath/github-action-submit-signing-request`，需在 SignPath.io 人工核准該次請求），成功時 `publish` 會以已簽署安裝包**取代**未簽署版並在 Release 標題/說明改標示已簽署，未成功則維持未簽署發布（不會卡住正式發布）。
5. 核准後在 README 首頁加入 Code signing policy（文字見下，屆時將「草稿」改為正式聲明並補上團隊連結）。

### Code signing policy 草稿（申請核准後才生效，核准前勿宣稱已提供）

> **Code signing policy**
>
> Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).
>
> - Authors / Reviewers / Approvers：GitHub 維護者 corn323（單一維護者模式；每次簽章請求由維護者核准）
> - Privacy policy：<https://github.com/corn323/fan-interactify/blob/main/docs/privacy-policy.md>（正式政策，依目前程式行為撰寫，包含下方例外細節）。This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. 例外皆為操作者／觀眾主動行為且已於正式政策揭露：啟動 Quick Tunnel 時本機服務經 Cloudflare Tunnel 公開；選擇 VPS Relay 時工作階段資料經維護者宣告的 Relay 中繼（可能經 Cloudflare 代理）；選擇 VPS P2P 時另經 Relay 信令傳送 SDP/ICE、聯絡 Google STUN 並建立直連 DataChannel（可能暴露雙方 IP）；按下「產生短網址」時將完整加入網址（含工作階段權杖）送交短網址服務。

## GitHub Secrets / Variables 預留表

| 名稱 | 類型 | 用途 |
|---|---|---|
| `WINDOWS_CERTIFICATE` | Secret（未來若改用自購憑證） | Authenticode 憑證（PFX base64）；目前不使用 |
| `WINDOWS_CERTIFICATE_PASSWORD` | Secret | PFX 密碼；目前不使用 |
| `TAURI_SIGNING_PRIVATE_KEY` | Secret | Tauri updater 簽章（與 Authenticode 分開）；目前工作流皆顯式設為空 |
| `SIGNPATH_API_TOKEN` | Secret | SignPath.io API token（核准後才設定） |
| `SIGNPATH_ENABLED` | Variable | `true` 才啟用 release-rust.yml 的 `sign-windows` job |
| `SIGNPATH_ORGANIZATION_ID` / `SIGNPATH_PROJECT_SLUG` / `SIGNPATH_SIGNING_POLICY_SLUG` | Variable | SignPath 專案識別（核准後才設定） |

原則不變：任何私鑰、憑證密碼、Token 不入 Repository；CI 中簽章相關設定缺席時，建置仍須成功（未簽章產物）。
