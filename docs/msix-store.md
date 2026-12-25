# MSIX 與 Microsoft Store 建置／提交手冊

本文件說明 MSIX 套件的產生方式、正式 Microsoft Store Identity、與 NSIS／GitHub Release 的關係、套件內容驗證、Microsoft Store 合規檢查結果，以及提交／更新上架的人工步驟。本專案已上架 Microsoft Store（v2.0.0，https://apps.microsoft.com/detail/9pc5v0cfmt98）。

**定位釐清（重要）**：本專案**已上架 Microsoft Store**（v2.0.0，https://apps.microsoft.com/detail/9pc5v0cfmt98），上架主因是避開 Smart App Control（SAC）對未簽章 NSIS 安裝包的直接阻擋；Windows 一般使用者建議從商店安裝，商店交付版由微軟重新簽章，是「下載即受信任」的管道。GitHub Releases 保留為其他平台（Linux AppImage/deb、macOS dmg、Linux ARM64 Relay、SHA256SUMS）與 Windows NSIS 的下載管道，原流程不變。本專案自行產出的任何 MSIX（未簽署提交套件、開發自簽套件）仍不得宣稱為受微軟簽章——只有經商店交付給使用者的版本才是（見 `docs/signing.md` 的套件區分）。

## 正式 Microsoft Store Identity（唯一正確來源）

維護者已完成 Partner Center 開發者驗證並保留名稱；以下值來自「產品管理 → 產品身分證明（Product management → Product identity）」，逐字使用、區分大小寫，不得自行修改或互相代填：

| 項目 | 值 | 用途／注意事項 |
|---|---|---|
| Identity Name | `corn323.Fan-Interactify` | `Package.appxmanifest` 的 `Identity/@Name` |
| Publisher | `CN=28872353-F7BD-4081-9A07-F78441E64297` | `Identity/@Publisher`，完整 DN 字串 |
| PublisherDisplayName | `corn323` | `Properties/PublisherDisplayName`（商店顯示的發行商名稱） |
| Package Family Name | `corn323.Fan-Interactify_xyb6xbqgc9rce` | 由 Windows 以 Name+Publisher 衍生，僅供安裝後以 `Get-AppxPackage` 對照；**不得**填入 Identity Name |
| Store ID | `9PC5V0CFMT98` | 產品識別，僅供 Partner Center／商店連結使用；不得填入 Publisher 或 Identity Name |
| Store URL | https://apps.microsoft.com/detail/9pc5v0cfmt98 | 已上架的商店頁面，Windows 一般使用者的主要下載管道（GitHub Releases 保留不變） |

設定位置：`desktop/msix/Package.appxmanifest`（正式身分）。`desktop/scripts/pack-msix.mjs` 在正式模式下會逐字比對上表三項，不符即拒絕打包；`msix-build.yml` 與 `release-rust.yml` 的 validate 步驟也各自驗證。Tauri 的 `identifier`（`com.faninteractify.app`）**不**改：它是本機資料路徑等既有行為的一部分，與 MSIX Identity 是不同概念。

暫時開發身分（`FanInteractifyDevTemporary` / `CN=FanInteractify Dev Temporary` / `FanInteractify Dev (Temporary)`）已移至獨立檔案 `desktop/msix/Package.Dev.appxmanifest`，僅供開發自簽側載測試與 GitHub Release 附加的測試 MSIX 使用。兩個身分刻意分離，避免把開發套件誤交商店、或把正式身分套件誤裝到開發機。

## 目前能產出什麼

| 套件 | 產生方式 | 身分 | 簽章 | 用途 |
|---|---|---|---|---|
| `Fan-Interactify_<版>_x64_UnsignedForStore.msix` | `pack-msix.mjs --no-sign` | 正式 Store 身分 | **未簽章**（Store 審核後重新簽章；依 Microsoft 現行文件，MSIX 提交不需自備憑證） | 上傳 Partner Center |
| `Fan-Interactify_<版>_arm64_UnsignedForStore.msix` | `pack-msix.mjs --no-sign --arch arm64` | 同上 | 同上 | 與 x64 分別上傳，或與 x64 打成 bundle（見下） |
| `Fan-Interactify_<版>_UnsignedForStore.msixbundle` | `pack-msix.mjs --no-sign --bundle` | 同上（兩架構 manifest 僅 `ProcessorArchitecture` 不同） | 同上 | 單一檔案 bundle，兩架構一次提交；內含兩支 `.msix` |
| `Fan-Interactify_<版>_<架構>_StoreIdentityDevSignedLocalOnly.msix` | `pack-msix.mjs --store-dev-sign` | 正式 Store 身分 | 開發自簽（憑證主體 = 正式 Publisher，檔案 `desktop/msix/store-devcert.pfx`） | **僅**本機安裝冒煙／Windows App Certification Kit 驗證，不得作為提交產物 |
| `Fan-Interactify_<版>_<架構>_DevSelfSigned.msix` | `pack-msix.mjs`（預設） | 暫時開發身分 | 開發自簽（`desktop/msix/devcert.pfx`，預設密碼 `password` 為公開值） | 僅本機/CI 側載驗證；GitHub Release 的「測試用 MSIX」即此類，須先信任開發憑證（管理員），一般使用者不要用這個安裝 |

### 架構支援狀況（以實際建置證據為準）

- **x64**：本機已完整建置並驗證（建置紀錄見文末；CI `msix-build.yml` 的 `msix-windows` job 在 windows-latest 上重現並做安裝/啟動驗證）。
- **ARM64**：Tauri 主程式的 ARM64 建置已由 CI 證明可行（`desktop-platforms.yml` 的 `windows-arm64` leg 在 windows-11-arm 原生 runner 成功建置 NSIS 套件，見 GitHub Actions run 49381052018）。ARM64 MSIX 已實際打包成功並驗證內容（見文末建置紀錄；主程式取自上述 CI 產物，原因見紀錄）。原生建置路徑新增於 `msix-build.yml` 的 `msix-windows-arm64` job（windows-11-arm 建置 + 打包 + 安裝/啟動驗證），但**該 job 尚未在遠端實際執行過**（本輪未 push），且 ARM64 套件的安裝/執行期行為尚未驗證，標示為「打包已驗證、執行未驗證、CI 原生建置待首次執行」。
  - 本機限制：開發機未安裝 MSVC ARM64 交叉工具（`Hostx64\arm64` 的 cl/link 與 `lib\arm64`），且目前使用者非系統管理員無法安裝；故本機無法連結 ARM64 主程式。程式碼層面的 ARM64 編譯檢查證據見文末建置紀錄。
  - 提交策略：優先在 CI（windows-11-arm）建置 ARM64 套件並驗證後，以 `.msixbundle` 一次提交雙架構；若 ARM64 套件首次 CI 驗證未通過，初次提交可僅上傳 x64 套件、ARM64 使用者改由 GitHub Release 的 ARM64 NSIS 下載，並在商店清單系統需求中明示。不得在未驗證前宣稱商店版支援 ARM64。
- ARM64 套件內附的 `cloudflared.exe` 為釘選的 win32-x64 版（上游無 windows-arm64 版），由 Windows ARM64 的 x64 模擬執行——與既有 Windows ARM64 NSIS 相同做法（該版 Quick Tunnel 原本即標示未實測，MSIX ARM64 的 Quick Tunnel 亦同）。

## 套件內容（不得只放主程式）

依 [Microsoft 官方 WinApp CLI Tauri 指南](https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/guides/tauri) 的 staged layout 方式，`pack-msix.mjs` 先組裝與 NSIS 安裝目錄相同結構的目錄，再以 `winapp pack` 打包（bundle 時組裝兩架構目錄）：

| 套件內路徑 | 來源 | 用途 |
|---|---|---|
| `fan-interactify-desktop.exe` | `target/release/`（x64）或 `target/aarch64-pc-windows-msvc/release/`（Tauri release 建置，`--no-bundle`） | 主程式（manifest 明示 `Executable`；套件內另有 `bin/cloudflared.exe` 第二個 exe，故不能用 `$targetnametoken$`）；打包前驗證 PE Machine 與目標架構相符（x64=`0x8664`、ARM64=`0xaa64`） |
| `public/` | `desktop/resources/public`（audience staged 後） | 觀眾頁、bootstrap、應援物圖示 |
| `interactionPage/` | `desktop/resources/interactionPage`（由 `interactionPage/` 產生） | OBS 互動頁面 |
| `bin/cloudflared.exe` | 釘選版本、上游原檔（SHA256 驗證後舞台化，見 `cloudflared` 章節） | Quick Tunnel 子程序，由套件主程式於使用者啟動服務時以子程序啟動 |
| `Assets/*.png` | `desktop/msix/Assets`（由 `desktop/src-tauri/icons/icon.png` 產生的 50/44/150/310x150 圖磚） | Store Logo 與開始功能表磚 |
| `Package.appxmanifest` | `desktop/msix/Package.appxmanifest`（ProcessorArchitecture 依架構模板化） | 套件身分、Capabilities、目標裝置 |
| `LICENSE.txt` | 根目錄 `LICENSE` | 本專案授權 |
| `THIRD-PARTY-NOTICES.txt` | `desktop/msix/THIRD-PARTY-NOTICES.txt` | `cloudflared` 上游來源、授權、SHA256 釘選與簽章揭露 |

解析路徑與 NSIS 版共用 `desktop/src-tauri/src/lib.rs` 的 `build_paths`（`resource_dir()/public|interactionPage|bin`），MSIX 下 `resource_dir()` 即套件安裝目錄，故資源解析邏輯無需為 MSIX 改架構。

CI（`.github/workflows/msix-build.yml`；與 Release 流程完全獨立，失敗不影響 NSIS/Relay 發布）除建置外會：驗證兩份 manifest 的版本與 `tauri.conf.json` 同步、驗證正式身分三值（腳本內與套件內驗證）、列出套件內容核對上表路徑、在 runner 上以管理員信任開發憑證後實際安裝→啟動開發身分套件→以 SHA256 核對安裝目錄內的 `cloudflared.exe` 為釘選版本（WindowsApps 內的執行檔不能由未打包程序直接以路徑啟動，`cloudflared` 係由套件程式本身以子程序啟動，故以雜湊驗證取代直接執行）→解除安裝。Release workflow 的 `build-msix` job 只打包（開發自簽、暫時身分）不上架驗證（避免拖住正式發布），其成功與否不影響既有產物（`continue-on-error`），成功時才以「測試版」名義附加到 GitHub Release 並納入 `SHA256SUMS`；正式未簽署套件**不**附加到 GitHub Release。

## cloudflared 相容性檢查

`cloudflared.exe` 是上游第三方程式（Cloudflare 官方 `cloudflared-windows-amd64.exe`，釘選版 **2026.12.0**），不是 Fan-Interactify 自行開發或建置的執行檔：

- **不得**使用 Fan-Interactify 的 SignPath 設定替它簽名（SignPath 條款明示僅得簽署自有二進制；上游二進制保持原樣、未簽署包含於套件內是被允許的做法，但見下）。
- **保留 SHA256 驗證**：`desktop/scripts/download-cloudflared.mjs` 下載後驗證 SHA256（`d0e5ea55…cba`，win32-x64），`prepare-resources.mjs` 舞台化時再次嚴格驗證，不符即建置失敗；MSIX CI 還會核對安裝目錄內的檔案雜湊。
- **上游原檔自帶簽章**：釘選檔案本身帶 Cloudflare, Inc. 的 Authenticode 簽章（DigiCert Trusted G4，驗證時有效）。本專案不移除、不覆蓋、不重新簽署它；SHA256 釘選與上游簽章是兩層獨立檢查。套件層級的完整性由 MSIX 的 AppxBlockMap 與 Store 重新簽章後的套件簽章保證。
- **執行方式**：僅當使用者啟動 Quick Tunnel 時，主程式以子程序方式啟動 `bin\cloudflared.exe tunnel --url http://127.0.0.1:3001 --no-autoupdate`，並以 `CREATE_NO_WINDOW` 隱藏主控台、管線讀取其輸出解析 `trycloudflare.com` 網址；停止服務時終止程序樹。它**不**在安裝時執行、不自行更新（`--no-autoupdate`）、不下載任何程式碼。
- **授權揭露**：上游為 Apache License 2.0；套件內 `THIRD-PARTY-NOTICES.txt` 明示版本、來源、授權、SHA256 與「未由 Fan-Interactify 簽署」。
- **Store 政策對應**：封裝後的完整信任桌面程式內含隨附執行檔屬正常封裝形態；政策 10.2.2 禁止的是以動態方式下載並執行未揭露的遠端程式碼，本專案不下載程式（cloudflared 於建置時取得、驗證後入套件，執行期 `--no-autoupdate`），10.2.3 禁止的是安裝與產品功能無關的他廠軟體，本執行檔直接構成 Quick Tunnel 核心功能。殘餘風險與因應（認證備註揭露、WACK 資訊項說明）列於合規章節。

## 本機建置

前置：Windows、Rust stable、Node 24、WinApp CLI，以及（ARM64 交叉建置時）MSVC ARM64 工具與 `aarch64-pc-windows-msvc` target；`cloudflared` 由舞台化步驟嚴格驗證後取得。

```powershell
winget install Microsoft.WinAppCli --source winget
cd desktop
npm ci
npm run pack:msix                          # 建置 x64 release exe + 開發自簽（暫時身分，僅側載測試）
npm run pack:msix:store                    # 建置 x64 + 正式身分未簽署套件（提交用）
# 或已有建置產物時：
node scripts/pack-msix.mjs --skip-build --no-sign
# ARM64（需 aarch64-pc-windows-msvc target 與 MSVC ARM64 工具；或在 ARM64 主機原生建置）：
node scripts/pack-msix.mjs --arch arm64 --no-sign
# 雙架構 bundle（兩架構 exe 都存在/可建置時）：
npm run pack:msix:store:bundle
# 本機安裝冒煙（正式身分 + 開發憑證；產物僅本機測試，勿提交）：
node scripts/pack-msix.mjs --no-sign --store-dev-sign   # 見下方 flag 組合說明
node scripts/pack-msix.mjs --skip-build --store-dev-sign
```

注意 flags 組合：`--no-sign`、`--store-dev-sign`、`--bundle` 互斥；`--bundle` 固定為正式身分未簽署。產物在 `desktop/msix/*.msix*`（開發憑證 `desktop/msix/*.pfx` 已 gitignore，**不可提交**；其預設密碼 `password` 為公開值，僅限開發）。

本機安裝驗證（需管理員，使用者自行執行）：

```powershell
# 開發身分套件（CI 同路徑）：
winapp cert install desktop/msix/devcert.pfx   # 管理員 PowerShell
Add-AppxPackage desktop/msix/Fan-Interactify_2.0.0.0_x64_DevSelfSigned.msix
Get-AppxPackage -Name FanInteractifyDevTemporary
# 從開始功能表啟動 Fan-Interactify，確認視窗出現；結束後：
Get-AppxPackage -Name FanInteractifyDevTemporary | Remove-AppxPackage

# 正式身分本機冒煙（--store-dev-sign 產物；安裝後對照正式 Package Family Name）：
winapp cert install desktop/msix/store-devcert.pfx
Add-AppxPackage desktop/msix/Fan-Interactify_2.0.0.0_x64_StoreIdentityDevSignedLocalOnly.msix
Get-AppxPackage -Name corn323.Fan-Interactify   # PackageFamilyName 應為 corn323.Fan-Interactify_xyb6xbqgc9rce
```

注意：未啟用 Developer Mode 時 `winapp run` 的 loose-layout 註冊會失敗，這與正式 MSIX 側載（憑證信任後 `Add-AppxPackage`）是兩條不同路徑；CI 使用後者。暫時身分與正式身分屬不同 Package Family，同一台機器可並存安裝（開始功能表會出現兩個同名入口），本機測試正式身分套件前建議先解除安裝暫時身分套件，避免混淆。

## Manifest 欄位

檔案：`desktop/msix/Package.appxmanifest`（正式）與 `desktop/msix/Package.Dev.appxmanifest`（開發暫時身分，值域相同結構）。

| 欄位 | 正式值 | 說明 |
|---|---|---|
| `Identity/@Name` | `corn323.Fan-Interactify` | Partner Center Product identity |
| `Identity/@Publisher` | `CN=28872353-F7BD-4081-9A07-F78441E64297` | Partner Center Product identity |
| `Properties/PublisherDisplayName` | `corn323` | Partner Center Product identity |
| `Identity/@Version` | `2.0.0.0` | 四段式，與 Cargo workspace、`desktop/package.json`、`desktop/src-tauri/tauri.conf.json` 版本同步（`<semver>.0`）；Release workflow 會驗證 |
| `Identity/@ProcessorArchitecture` | `x64`（基底檔） | 打包時依 `--arch` 模板化為 `x64`／`arm64`；bundle 內兩份 manifest 除此欄位外必須完全相同 |
| `DisplayName`／`Application/@Id` | `Fan-Interactify`／`FanInteractifyApp` | 與暫時身分套件相同，確保商店與 GitHub 名稱一致 |
| 目標裝置 | `Windows.Desktop` `MinVersion=10.0.18362.0`、`MaxVersionTested=10.0.26100.0` | 維持既有門檻；WebView2 依賴見下 |

其他欄位維持：`Applications/Application[@Executable=fan-interactify-desktop.exe, EntryPoint=Windows.FullTrustApplication]`、`uap10:TrustLevel=mediumIL`、`RuntimeBehavior=packagedClassicApp`。exe 本體的 FileDescription／ProductName 為 `Fan-Interactify`，`bundle.publisher` 設為 `corn323` 使安裝程式與檔案資訊的廠商欄位與 PublisherDisplayName 一致（Tauri `identifier` 不動）。

### Capabilities 與權限說明

- `runFullTrust`（restricted）：full-trust 桌面程式（Tauri 打包的 Win32 程式），行為等同 NSIS 版（程序權限、系統匣、單一實例、檔案對話框、啟動隨附 `cloudflared.exe` 子程序皆是桌面程式的正常行為）。Partner Center 提交時此能力需在 Submission options 填寫理由（草稿見合規章節）。
- `internetClient`：使用者主動發起的連線（VPS Relay／Quick Tunnel／短網址／P2P 信令）所需。
- 不宣告其他 restricted capability；無背景工作、管理員安裝、開機啟動等特殊權限需求。
- 程式不需要提升權限（NSIS 維持 currentUser 安裝模式）；安裝位置為系統控管的套件目錄（唯讀），程式資料不寫入安裝目錄；本機服務僅綁定 loopback（3001 觀眾頁／3002 本機控制），不開啟外來連接埠、不修改防火牆規則。

### 資料儲存、更新與解除安裝（MSIX 差異）

- NSIS 版資料：`%APPDATA%\fan-interactify\`（`fan-interactify.db`、`waving-items/`；邏輯在 `lib.rs::resolve_user_data_dir`，本次**不改**）。
- MSIX 打包下 `%APPDATA%` 會由系統虛擬化至套件資料區，因此 MSIX 版資料與 NSIS 版**不在同一位置、也不自動遷移**。慣用 NSIS 版的使用者若改裝 MSIX，請先備份 `%APPDATA%\fan-interactify\` 資料夾內的 `fan-interactify.db` 與 `waving-items/`，再依執行時顯示的資料路徑還原（或重新設定偏好；設備紀錄在 Relay 側為臨時狀態可重建）。
- 更新：以更高四段式版本、同正式身分的套件重新安裝即升級（正式身分跨版一致；暫時開發身分套件與正式套件屬不同 Package Family，轉換時建議先解除安裝開發套件）。
- 解除安裝：標準 MSIX 解除安裝（設定 → 應用程式）一併移除該套件的虛擬化資料；重要備份請於解除安裝前自資料夾複製留存。隱私政策的 Data Deletion 章節已載明此行為。

### WebView2 依賴（提交前確認項，未完全驗證）

MSIX 套件未內嵌 WebView2 執行期（與 NSIS 以 bootstrapper 下載安裝不同）。現代 Windows 10（近期版本）與 Windows 11 已內含 WebView2 Evergreen Runtime，Microsoft Store 認證機亦然，故商店交付版預期可直接啟動；但未安裝 Runtime 的舊系統以側載 MSIX 啟動將無法顯示介面。提交時：於商店清單「系統需求」與認證備註明示「需要內建 WebView2 Runtime 的 Windows 10／11」（草稿見合規章節）；驗收紀錄不可宣稱「未裝 WebView2 可啟動」。是否另以 App Installer 的外部相依宣告（`win32dependencies:ExternalDependency`）處理，屬提交時依 Partner Center 當下指引的人工確認項，不在本輪程式碼範圍（本輪不改 UI／功能）。

## Microsoft Store 合規檢查

對照 Microsoft Store Policies v7.20（2026-09-15 發布、2026-10-22 生效；<https://learn.microsoft.com/en-us/windows/apps/publish/store-policies>）與 MSIX 套件要求，逐項如下。結論分三類：**符合**（有程式碼/套件證據）、**提交時處理**（Partner Center 人工填寫）、**風險注意**（可能被認證要求說明或補件）。

| 政策 | 要求摘要 | 本專案狀況 | 結論 |
|---|---|---|---|
| 套件格式 | MSIX 身分三值與 Partner Center 一致、版本四段式、檔名 ANSI | 正式 manifest 三值以外來值逐字設定，腳本＋CI 強迫比對；版本 `2.0.0.0` 與桌面三處版本同步 | 符合 |
| 簽章 | MSIX 提交不需自備伺服器，Store 認證後重新簽章 | 提交未簽署套件；主程式 exe 未簽章屬常見形態（WACK 僅資訊警告「未簽名檔案」，非硬性失敗）；`cloudflared.exe` 保留上游 Cloudflare 簽章 | 符合取代簽章模式；WACK 報告留存備查 |
| 10.1 價值與如實描述 | 標題、描述、截圖必須如實反映功能；第一執行畫面價值明確 | 描述草稿（見下）如實列三種模式、限制（需網際網路、手機瀏覽器、低延遲非保證等）；名稱全程 `Fan-Interactify` | 提交時處理：使用草稿文字，截圖取材實際套件畫面 |
| 10.1.2 完整功能 | 對目標系統完整可用 | 套件版三種模式的操作驗證尚未全部完成（見未驗證項目）；不得在驗證完成前宣稱通過 | 進行中：提交前以套件版實測三模式並留紀錄 |
| 10.2.2 動態程式碼 | 不得以動態方式下載並執行未揭露程式碼 | 執行期不下載/不執行遠端程式碼；`cloudflared` 建置期取得驗證後入套件且 `--no-autoupdate`；WebView2 由系統提供（非本程式下載執行） | 符合（認證備註主動說明） |
| 10.2.3／10.2.4 第三方軟體與相依揭露 | 不得安裝與功能無關的他廠軟體；相依非整合軟體/服務應於描述開頭揭露 | 隨附 `cloudflared` 為 Quick Tunnel 核心元件（整合入套件），並額外相依網路服務（Cloudflare、專案 Relay、Google STUN、短網址服務） | 風險注意→提交時處理：描述開頭加相依揭露句（草稿已備）、認證備註說明 cloudflared 來源/雜湊/簽章 |
| 10.2.7 解除安裝 | 明確可乾淨解除安裝 | MSIX 標準解除安裝；NSIS 版亦有標準解除安裝 | 符合 |
| 10.3 可測性 | 不需帳號或提供測試帳號；伺服器功能需正常 | 無帳號可直接使用；VPS 模式預設中繼（`relay.corn323.com`／`relay2.corn323.com`）須於提交時確認在線，認證備註附三模式測試步驟 | 提交時處理：提交前 `curl /health` 確認雙節點；備註附測試指引 |
| 10.4 可用性 | 目標裝置相容、啟動迅速、優雅關機、例外不崩潰 | 維持既有桌面版行為（不改功能）；WebView2 缺失的舊系統啟動失敗為已知例外，清單揭露最低需求 | 符合＋揭露 |
| 10.5.1 隱私權政策 | 存取/收集/傳輸個資（含 Desktop Bridge/Win32 產品）必須在 Partner Center 提供隱私政策 URL，內容須涵蓋資料類型、用途、保存、安全、揭露對象與使用者控制 | 正式政策 `docs/privacy-policy.md` 已依實際程式行為撰寫（不宣稱「不收集任何資料」），Partner Center 填「是」並附 URL：https://github.com/corn323/fan-interactify/blob/main/docs/privacy-policy.md | 符合（提交時填寫該 URL） |
| 10.5.2 同意與撤回 | 向第三方公開個資前須於 UI 說明並取得明確同意、並提供日後撤回機制 | 傳輸皆由操作者/觀眾明確動作觸發（啟動模式、掃碼加入、按短網址按鈕、點外部連結），政策已逐項揭露對象與內容；但 UI 內無獨立「資料傳輸同意」開關，撤回機制為停止服務/不啟動該模式/不按按鈕 | 風險注意：認證備註說明觸發點；如認證要求更明確 UI 提示，列為後續版本（本輪不改 UI） |
| 10.5.4 安全傳輸 | 以現代加密傳輸個資 | Relay/WSS、Quick Tunnel、短網址皆 HTTPS；P2P 資料通道為 DTLS；中繼端 token 僅存 SHA-256 雜湊、短效憑證 HMAC | 符合 |
| 10.5.7 位置 | 接收裝置位置者須提供開關 | 僅讀取裝置方向（orientation）作傾斜輸入，不使用 Geolocation API、不取精確位置 | 符合（問卷如實回答） |
| 10.5.8 兒童 | 遵守各地兒童安全/個資法 | 政策明示非針對 13 歲以下、不知情收集兒童個資、无帳號不問姓名聯絡資訊 | 符合 |
| 10.6 能力 | 宣告能力須與功能相符 | 僅 `runFullTrust`（桌面程式本質）與 `internetClient`（使用者發起連線），理由草稿備於認證備註 | 符合＋提交時填理由 |
| 10.7 在地化 | 宣告語言須有對應描述文字在地化 | manifest 語言 `en-us`；商店清單僅提交有完整文字的語言（英文為主，如加繁中清單須附完整在地化文字） | 提交時處理 |
| 10.8 財務 | 內購/捐款走指定管道 | 無內購、無捐款、無廣告、免費 | 不適用 |
| 10.9 通知 | 通知須尊重系統設定 | 無推播通知（僅系統匣圖示） | 不適用 |
| 10.10 廣告 | 廣告行為揭露 | 無廣告、無追蹤 | 不適用 |
| 11.1–11.9 內容 | 內容分級與一般內容規範 | 中繼/隧道內容為使用者即時互動數據（傾斜值、選擇與經主持人審核、通過後才公開的文字雲詞語與 Q&A 問題），無預置敏感內容；商店版 2.0.0 尚無 2.1.0 互動文字功能 | 符合（商店版）；2.1.0 送審前依下節複核 |
| 11.11 年齡分級 | 提交時完成 IARC 問卷並取得分級 | 人工問卷（建議答案見下）；分級由 IARC 決定 | 提交時處理 |
| 11.12 使用者生成內容 | UGC 需服務條款、檢舉/移除機制等 | 2.1.0（開發中、未發布）新增觀眾文字內容：文字雲詞語（≤40 字）與 Q&A 問題（≤120 字），皆為待審核、主持人通過後才公開；簡答／猜歌答案不公開展示，暱稱（≤24 字）會顯示於分數與已核准內容。機制：通過／隱藏／移除、檢舉去重（僅主持端可見）、本場次封鎖、觀眾頁內容規範提示、純文字渲染。詳見下節；問卷、條款與政策審查未完成前不宣稱通過 | 進行中／提交時處理：2.1.0 送審前完成問卷如實作答、服務條款／內容規範發布與審查確認（見下節待確認清單） |
| 10.2.9 EXE/MSI 直連提交（不適用本路徑） | 以 HTTPS 直連提交安裝檔者須自備 CA 簽章並支援靜默安裝 | 本路徑是 MSIX 套件提交（非 10.2.9 直連），不適用；NSIS 的 `/S` 靜默安裝能力僅供參照 | 不適用 |

### 11.12 使用者生成內容與抽獎（2.1.0 草稿，未通過審查）

本節僅記錄 2.1.0 程式實際行為與待確認事項，**不構成 Microsoft Store 政策符合宣稱，也不等同正式合規審查完成**。目前商店版仍為 2.0.0（無下列文字 UGC）；2.1.0 正式送審前必須完成待確認清單並依 Partner Center 當下問卷如實作答。

**UGC 類型（2.1.0）**

- 文字雲：觀眾提交短詞（≤40 字），待主持人通過後以聚合詞公開於觀眾頁與 OBS；待審核與隱藏詞不公開。
- Q&A：觀眾提問（≤120 字），主持人通過後公開（不顯示作者識別）；檢舉僅主持端可見，可隱藏／移除問題、置頂、標記已回答。
- 暱稱（≤24 字）：觀眾自訂，顯示於排行榜與已核准內容旁；屬使用者提供文字。
- 問答簡答／猜歌答案：僅主持端 Core 判定，不公開展示原文（只回傳對錯與分數狀態）。

**內容治理機制（程式已實作）**

- 審核流程：待審核（pending）→ 通過（approve）公開／隱藏（hide）不公開保留紀錄／移除（remove）刪除；按讚與檢舉以參與者去重，主持人可本場次封鎖違規參與者（Session 結束清除，不建永久名單）。
- 觀眾頁在文字雲與 Q&A 提交區有簡短規範提示：勿提交個人敏感資料或廣告、仇恨、攻擊性、違法內容；內容經主持人審核，主持人可隱藏／移除並封鎖違規參與者。
- 資料層過濾：Core 與 Relay 在廣播／快取／節點同步／OBS 交付前剔除待審核內容、作者識別、檢舉紀錄、抽獎參加者名單與封鎖名單（非僅前端隱藏）；文字一律純文字渲染。
- 記憶體保存：互動文字內容僅於 Session 期間存於主持端（與 Relay 快取的觀眾版 snapshot）記憶體，不寫入資料庫、不永久保存（見 `docs/privacy-policy.md`）。

**抽獎實際規則（2.1.0）**

- 免費參加：觀眾以參與者身分登記一次，不需付費、不用投注、不用虛擬貨幣，無購買行為；每批得獎人數 1–25，同一場次不重複得獎，排除名單者不可被抽中。
- 抽選由主持端 Rust Core 以 OS 熵種子的 `rand::thread_rng` 無偏抽樣（不使用客戶端亂數），得獎者僅公開顯示名稱（暱稱或短標籤），不公開內部參與者識別。
- 送審前仍需確認：當地抽獎／贈獎法規、獎品來源與公告方式、年齡限制（如有）等宣傳與合規事項；程式設計本身不處理金錢、投注或虛擬貨幣交換。

**2.1.0 送審前待確認清單（人工）**

1. Partner Center 年齡分級（IARC）問卷：使用者互動／UGC 相關題目須依 2.1.0 事實如實作答（有經審核的使用者文字、線上互動、與他人互動），不得沿用商店版「無使用者文字張貼」的舊答案，也不得預設分級結果。
2. 服務條款與內容規範：正式發布使用者條款（禁止內容、主持人審核與封鎖權、責任歸屬、未成年使用）並依問卷要求提供存取方式；此為文件發布事項，非程式碼完成即可宣稱通過。
3. 隱私政策 URL：以已更新的 `docs/privacy-policy.md`（含 2.1.0 資料流草稿）為準，送審時再次核對與實際行為一致。
4. 商店清單：描述、截圖與功能列舉須包含 2.1.0 互動模組與 UGC 揭露（見下方清單草稿更新）；不得以 2.0.0 清單送審 2.1.0 套件。

### 三種連線模式的政策分析

- **Quick Tunnel（預設）**：主程式在本機 loopback（3001）提供服務，`cloudflared` 以**出方向**連線取得臨時 `*.trycloudflare.com` 公開網址；不開啟入站連接埠、不修改防火牆。風險點：認證人員可能質疑「將本機服務公開上網」。證據與緩解：公開入口的存取需工作階段權杖（QR/連結內嵌）、網址隨隧道停止即失效、服務僅 loopback 綁定、cloudflared 版本釘選且不自動更新、政策文件逐項揭露 Cloudflare 處理的資料與目的。本模式屬使用者明確啟動的核心功能，非背景行為。
- **VPS Relay**：主播端與觀眾端連至專案中繼（預設雙節點，可由環境變數改自架節點），中繼僅記憶體保存工作階段（預設 12 小時到期）、token 以雜湊存放、motion 即時轉送不落盤。政策對應：10.3.2 伺服器可用性（提交前健康檢查）、10.5 揭露（政策已完整描述處理項目與保存），與 10.5.2 同上備註同意觸發方式。
- **VPS P2P（WebRTC）**：先經中繼信令，再嘗試直連 DataChannel，失敗自動回退 Relay；建立連線時雙方依 ICE 交換候選位址（含公開 IP），並連線 Google 公開 STUN（`stun.l.google.com`／`stun1.l.google.com`）發現公開位址，無 TURN。政策（隱私政策 P2P 章節）已明示「雙方可得知對方公開 IP、主機因此直接可達、想避免者應改用 Relay 模式」。殘餘風險：認證測試若在受限網路下測 P2P 可能失敗，但產品自動回退 Relay 仍可用；備註需說明此回退路徑。

其餘資料流（短網址按鈕送出完整加入連結含權杖至 `shorten.corn323.com`、外部連結以預設瀏覽器開啟、安裝時 NSIS bootstrapper 下載 WebView2 僅限 NSIS 版）皆已在隱私政策逐項揭露且為使用者動作觸發；MSIX 版無安裝時下載行為。

### 提交時 Partner Center 填寫建議（人工，皆須維護者親自操作）

1. **身分覆核**：產品身分頁三值與本文件表格逐字一致（已套用如上）。
2. **套件**：上傳 x64 正式未簽署套件；ARM64 CI 驗證通過後改上 `.msixbundle`（或雙套件並列）。不要上傳 `*DevSelfSigned*`、`*StoreIdentityDevSignedLocalOnly*` 或舊暫時身分產物。
3. **定價與發行**：Free；市場依維護者決定；發行模式選手動發布先行（或視需要排程）。
4. **屬性（Properties）**：
   - 類別：建議主類別 **Entertainment**（直播互動工具；Utilities 為次選，二擇一即可）。
   - 系統需求文字：Windows 10 1903 以上或 Windows 11（x64；ARM64 視套件狀況）、需內建 WebView2 Runtime、需網際網路連線與手機瀏覽器（觀眾端掃碼加入）。
   - 隱私權問題回答「是」；隱私政策 URL：`https://github.com/corn323/fan-interactify/blob/main/docs/privacy-policy.md`
   - 支援連絡資訊：`contact@corn323.com`；網站：`https://web.corn323.com`（或 GitHub 專案頁）。
   - 版權：維護者確認的著作權標示（`LICENSE` 為 MIT，`Copyright (c) 2022 Gurvan` 係範本遺留字樣，上架前應更正為實際權利人樣式，屬文件修正非功能變更）。
5. **年齡分級問卷（IARC）**：如實依產品事實作答。商店版 2.0.0 預期事實：無暴力、無性內容、無賭博、無毒品、無髒話、無內購、無使用者文字張貼。**2.1.0 送審時須改依新事實**：新增經主持人審核的使用者文字（文字雲、Q&A、暱稱）與線上互動、抽獎（免費參加、無投注），凡問卷觸及「使用者互動／使用者生成內容／與第三方共享個人資訊／位置資訊」之題，皆按 2.1.0 實際行為誠實回答，由 IARC 決定分級，不得預設宣稱等級（見上節待確認清單）。
6. **商店清單（Store listings）**：至少英文版；描述開頭先放相依揭露（政策 10.2.4），草稿：
   > Fan-Interactify is a live-stream interaction tool: viewers tilt their phone and animated light sticks move in the streamer's OBS overlay. It connects over the internet to third parties you choose or start: Cloudflare Quick Tunnel (bundled, hash-verified cloudflared; optional), the project's relay servers at relay.corn323.com / relay2.corn323.com (VPS Relay / P2P signaling), Google's public STUN servers (P2P mode only), and an optional URL shortener. Mobile viewers join in a phone browser by scanning a QR code; no account is required.
   >
    > Features: three connection modes (Quick Tunnel, VPS Relay, VPS P2P with automatic relay fallback); QR-code join; OBS browser-source overlay; customizable light-stick appearance including your own image. Requirements: Windows 10 (1903+) or Windows 11 with the WebView2 Runtime, an internet connection, and a phone browser for viewers. Local settings and custom images are stored only on your computer; see the privacy policy for the data flows of each mode.
    >
    > Version 2.1.0 (only when that version is submitted) adds host-moderated live interaction: quiz/song guessing, voting, prediction, reactions, a community goal, a word cloud and audience Q&A (submitted text is published only after the host approves it; the host can hide, remove, and report-moderate content and block a participant for the session), and a free-entry raffle (no payment, betting, or virtual currency; winners are drawn on the host's computer). Update this listing, the age-rating questionnaire, and the terms/content policy before submitting 2.1.0; do not submit this text with the 2.0.0 package.
   - 繁體中文清單僅在備妥完整在地化文字時才新增（10.7）。
   - 截圖：擷取**套件版**實際畫面（主視窗、啟動服務後狀態、OBS 疊加效果），至少達 Partner Center 要求解析度（1366×768 起、建議 1920×1080）；以描述如實呈現，不得美化誤導。
7. **認證備註（Notes for certification）草稿**（可直接貼上並依實際狀況微調）：
   > No account or login is required; all features are usable immediately. How to test: (1) Quick Tunnel: press Start service (default mode), wait for the trycloudflare.com URL/QR code, open it in a browser or phone. (2) VPS Relay: switch connection mode to VPS Relay, Start service, scan the QR code with a phone (or open the OBS source at http://localhost:3001/interactionPage/). Default relays relay.corn323.com and relay2.corn323.com are operated by the publisher and functional. (3) VPS P2P: enable P2P mode; the app signals via the relay, contacts Google STUN, then tries a direct WebRTC data channel and automatically falls back to the relay if direct connection fails. Both peers can see each other's public IP address in P2P mode (disclosed in the privacy policy).
   >
   > runFullTrust justification: Fan-Interactify is a packaged classic Win32 desktop application (Tauri/WebView2); internetClient is used only for user-initiated connections. Local servers bind to loopback only (ports 3001/3002); no inbound ports are opened and no firewall settings are changed. The bundled bin\cloudflared.exe is the unmodified upstream Cloudflare binary (version 2026.12.0, Apache-2.0, SHA256-pinned at build time, carries Cloudflare's own Authenticode signature, not signed by the publisher) and is launched only when the user starts Quick Tunnel, with --no-autoupdate; the app downloads no executable code or scripts at runtime. The optional short-URL button (pressed explicitly by the host) sends the session join URL to shorten.corn323.com; see the privacy policy URL in the submission for full data-flow disclosure.
8. **Submission options 的 runFullTrust 理由欄**：填「packaged classic Win32 desktop app (Desktop Bridge)」式短句 + 上段理由摘要。
9. **提交前自檢**：以 WACK（Windows App Certification Kit，SDK 內 `appcert.exe`）對本機安裝的正式身分套件跑一次並保存報告（需管理員安裝 `--store-dev-sign` 產物於測試機執行；資訊性警告如 unsigned 內部 exe、blocked executable（隨附 cloudflared 子程序）預先於備註說明）；確認雙 Relay `/health` 在線；確認套件版本與來源可由公開原始碼於 GitHub Actions 重現。
10. **送審與後續**：送出後等待認證（通常數個工作天）；通過後由 Store 簽章交付，GitHub Release 管道不受影響、續行既有發布節奏。

## 自動驗證覆蓋與未驗證項目

已自動化並留有紀錄：MSIX 打包內容清單（路徑/雜湊）、正式/開發 manifest 身分與版本同步、憑證主體核對、CI runner 實際安裝 + 啟動程序存活 + 安裝目錄內 `cloudflared.exe` SHA256 與釘選值一致、解除安裝清理、既有 NSIS/ARM64 與前端/核心/E2E CI 不退化。

尚未由自動化證明（需人工冒煙，提交前補做並留紀錄）：
- 套件版內三種連線模式完整操作（Quick Tunnel 建立公開網址、VPS Relay 雙節點、VPS P2P/WebRTC 含回退）——本機開發者請於啟動後在設定頁逐模式啟動服務，再以手機掃碼加入驗證；OBS 來源 `http://localhost:3001/interactionPage/` 顯示亦同。
- 自訂應援物圖片匯入（系統檔案對話框）於打包情境可正常開啟與存入套件資料區。
- 單一實例（重複啟動只聚焦既有視窗）、系統匣開啟/結束於打包情境的行為。
- WebView2 未安裝機器的啟動失敗提示與提交時依賴宣告方式（見上）。
- ARM64 MSIX 套件本身（本機未連結、CI job 待首次遠端執行）；Windows ARM64 桌面 NSIS 既有 CI 證據不等同 MSIX ARM64 驗收。
- WACK 正式報告（需於可安裝的測試環境執行，見提交自檢第 9 項）。

以上各項在本手冊標示為未驗證前，不得對外宣稱 MSIX 版功能已通過全部驗收。

## 建置紀錄（2026-12-15 本機，HEAD a7a3278 + 本輪變更）

正式套件（未簽章，`Get-AuthenticodeSignature` = `NotSigned`，符合 Store 重新簽章模式）：

| 產物 | 大小 (bytes) | SHA256 | 驗證 |
|---|---|---|---|
| `Fan-Interactify_2.0.0.0_x64_UnsignedForStore.msix` | 28,636,170 | `850efd90a8512d70f0f2ff346680cc9941c928bd0ebe179624ad5b74a2a078f6` | 套件內 manifest：Name=`corn323.Fan-Interactify`、Publisher=`CN=28872353-F7BD-4081-9A07-F78441E64297`、Version=`2.0.0.0`、Arch=`x64`、PublisherDisplayName=`corn323`；Capabilities 僅 `runFullTrust`＋`internetClient`；主程式 PE Machine `0x8664`；內含 `bin/cloudflared.exe` SHA256=`d0e5ea55…cba`（釘選值） |
| `Fan-Interactify_2.0.0.0_arm64_UnsignedForStore.msix` | 28,041,181 | `8d8c3db93a88215edbcb2bbe46332f869683bfa0a082731b546bf27af9b69082` | 同上，Arch=`arm64`、主程式 PE Machine `0xaa64`（見下方來源說明） |
| `Fan-Interactify_2.0.0.0_UnsignedForStore.msixbundle` | 56,679,346 | `c837817522087eaac1679b72265f3d944a5172e727229a354d53a230baf7d0c9` | 內含 `corn323.Fan-Interactify_x64.msix` 與 `corn323.Fan-Interactify_arm64.msix`＋`AppxBundleManifest.xml`；兩份內部 manifest 身分一致、僅 ProcessorArchitecture 不同 |

主程式來源與限制（誠實標示）：

- x64 主程式沿用同日 02:55 的既有 release 建置（Rust/前端來源未在此之後變更，HEAD 其後僅文件提交；封裝時的 PE Machine 與雜湊均有驗證）。本輪 `bundle.publisher` 設定需經 Tauri 重新建置才會寫入 exe 的廠商資訊，本機套件內的 exe 仍為先前建置值；正式 manifest 的 PublisherDisplayName（商店權威欄位）不受影響，CI 重新建置後自動同步。
- 本機無法重新建置的原因：Application Control（SAC）政策阻擋未簽章原生模組與建置腳本執行（`os error 4551`：Tauri CLI / Rollup 的 `.node`、Cargo build script 與測試二進制皆被阻擋），且本機未安裝 MSVC ARM64 交叉工具、目前使用者非系統管理員。故 `cargo test`／`svelte-check` 本機執行亦被同一政策阻擋（非程式錯誤；`cargo fmt --check` 通過）。
- ARM64 主程式取自 CI 產物（GitHub Actions run 49381052018 的 `desktop-windows-arm64` artifact 內 NSIS 解出的 `fan-interactify-desktop.exe`，PE `0xaa64` 已驗證），其來源提交（25181da）之後 Rust/前端程式碼無變更。打包/bundle 路徑已以此 exe 實際驗證；可重現的原生 ARM64 建置路徑已備妥於 `msix-build.yml` 的 `msix-windows-arm64` job（windows-11-arm），待 push 後首次執行驗證——完成前，ARM64 執行期行為（安裝/啟動/Quick Tunnel 模擬執行）標示為**未驗證**。

套件版型式冒煙（未完成）：正式身分開發簽署套件（`Fan-Interactify_2.0.0.0_x64_StoreIdentityDevSignedLocalOnly.msix`，SHA256 `11c8f7c3…96ae4`）已建置、本機嘗試安裝回報 `0x800B0109`（憑證不被信任；需管理員將憑證裝入系統信任庫），故本機安裝/啟動冒煙與 WACK **未驗證**。`msix-build.yml` 已新增對步驟：於 runner（管理員）安裝正式身分套件、斷言 derived Package Family Name 為 `corn323.Fan-Interactify_xyb6xbqgc9rce`、啟動確認後移除——該證據待 workflow 首次遠端執行後取得。
