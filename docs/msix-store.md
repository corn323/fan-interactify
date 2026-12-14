# MSIX 與 Microsoft Store 建置／提交手冊

本文件說明 MSIX 套件的產生方式、與 NSIS 的關係、套件內容驗證，以及提交 Microsoft Store 尚缺的人工步驟。

**定位釐清（重要）**：GitHub Releases 仍是正式且唯一的既有發布管道（Windows NSIS + Linux ARM64 Relay，本次不變）。MSIX 是**額外**管道；Microsoft Store 上架後才是「Microsoft 簽章並交付」的管道。任何人不得把本專案目前能產出的套件宣稱為上架或受信任（見 `docs/signing.md` 的三種套件區分）。

## 目前能產出什麼

| 套件 | 產生方式 | 身分 | 可安裝？ |
|---|---|---|---|
| `Fan-Interactify_2.0.0.0_x64_DevSelfSigned.msix` | `desktop/scripts/pack-msix.mjs`（預設）：WinApp CLI 產生開發憑證並簽署 | manifest 內**暫時身分** `FanInteractifyDevTemporary` / `CN=FanInteractify Dev Temporary`（未在 Partner Center 保留） | 僅本機/CI：須先信任開發憑證（管理員），一般使用者不要用這個安裝 |
| `Fan-Interactify_2.0.0.0_x64_UnsignedForStore.msix` | `pack-msix.mjs --no-sign` | 同上暫時身分 | 否（未簽署）；換上正式身分後才是提交 Partner Center 的格式，由 Store 重新簽章 |

架構：**僅 x64 已建置與驗收**（與 NSIS 相同平台）。ARM64 Desktop 未建置、未測試，不得宣稱支援、不得提交 ARM64 套件。

## 套件內容（不得只放主程式）

依 [Microsoft 官方 WinApp CLI Tauri 指南](https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/guides/tauri) 的 staged layout 方式，`pack-msix.mjs` 先組裝與 NSIS 安裝目錄相同結構，再以 `winapp pack` 打包：

| 套件內路徑 | 來源 | 用途 |
|---|---|---|
| `fan-interactify-desktop.exe` | `target/release/`（Tauri release 建置，`--no-bundle`） | 主程式（manifest 明示 `Executable`；套件內另有 `bin/cloudflared.exe` 第二個 exe，故不能用 `$targetnametoken$`） |
| `public/` | `desktop/resources/public`（audience staged 後） | 觀眾頁、bootstrap、應援物圖示 |
| `interactionPage/` | `desktop/resources/interactionPage`（由 `interactionPage/` 產生） | OBS 互動頁面 |
| `bin/cloudflared.exe` | 釘選版本 SHA256 驗證後舞台化 | Quick Tunnel 子程序 |
| `Assets/*.png` | `desktop/msix/Assets`（由 `desktop/src-tauri/icons/icon.png` 產生的 50/44/150/310x150 圖磚） | Store Logo 與開始功能表磚 |
| `Package.appxmanifest` | `desktop/msix/Package.appxmanifest` | 套件身分、Capabilities、目標裝置 |
| `LICENSE.txt` | 根目錄 `LICENSE` | 授權揭露 |

解析路徑與 NSIS 版共用 `desktop/src-tauri/src/lib.rs` 的 `build_paths`（`resource_dir()/public|interactionPage|bin`），MSIX 下 `resource_dir()` 即套件安裝目錄，故資源解析邏輯無需為 MSIX 改架構。

CI（`.github/workflows/msix-build.yml`）除建置外會：驗證 manifest Version 四段式與 `tauri.conf.json` 同步、驗證開發憑證主體與 manifest Publisher 一致、列出套件內容核對上表路徑、在 runner 上以管理員信任憑證後實際安裝 → 啟動套件程式 → 以 SHA256 核對安裝目錄內的 `cloudflared.exe` 為釘選版本（WindowsApps 內的執行檔不能由未打包程序直接以路徑啟動，`cloudflared` 係由套件程式本身以子程序啟動，故以雜湊驗證取代直接執行）→ 解除安裝。Release workflow 的 `build-msix` job 只打包不上架驗證（避免拖住正式發布），其成功與否不影響既有產物（`continue-on-error`），成功時才附加到 GitHub Release 並納入 `SHA256SUMS`。

## 本機建置與側載測試

前置：Windows、Rust stable、Node 24、已舞台化並驗證的 `cloudflared`，以及 WinApp CLI：

```powershell
winget install Microsoft.WinAppCli --source winget
cd desktop
npm ci
npm run pack:msix          # 建置 release exe（--no-bundle）+ 打包開發自簽 MSIX
# 或已有建置產物時：
node scripts/pack-msix.mjs --skip-build
# 產生未簽署（提交 Store 用）套件：
node scripts/pack-msix.mjs --no-sign
```

產物在 `desktop/msix/*.msix`（開發憑證 `desktop/msix/devcert.pfx` 已 gitignore，**不可提交**；其預設密碼 `password` 為公開值，僅限開發）。

本機安裝驗證（需管理員，使用者自行執行）：

```powershell
winapp cert install desktop/msix/devcert.pfx   # 管理員 PowerShell，信任開發憑證
Add-AppxPackage desktop/msix/Fan-Interactify_2.0.0.0_x64_DevSelfSigned.msix
Get-AppxPackage -Name FanInteractifyDevTemporary
# 從開始功能表啟動 Fan-Interactify，確認視窗出現；結束後：
Get-AppxPackage -Name FanInteractifyDevTemporary | Remove-AppxPackage
```

注意：未啟用 Developer Mode 時 `winapp run` 的 loose-layout 註冊會失敗，這與正式 MSIX 側載（憑證信任後 `Add-AppxPackage`）是兩條不同路徑；CI 使用後者。

## Manifest 欄位與需要維護者提供的 Identity 資料

檔案：`desktop/msix/Package.appxmanifest`。目前為**明確標記的暫時身分**，值**不得自行捏造為正式值**。在 Partner Center 完成產品名稱保留（Reserve name）後，於「產品管理 → 產品身分證明（Product management → Product identity）」頁面取得下列值，逐字填入（不得自創、不得加前綴）：

| 欄位 | 目前暫時值 | 需提供之正式值（Partner Center 產品身分證明頁） |
|---|---|---|
| `Identity/@Name` | `FanInteractifyDevTemporary` | Package/Identity/Name（例如 `12345Corn323.Fan-Interactify` 形式） |
| `Identity/@Publisher` | `CN=FanInteractify Dev Temporary` | Package/Identity/Publisher（`CN=...` DN） |
| `Properties/PublisherDisplayName` | `FanInteractify Dev (Temporary)` | Package/Properties/PublisherDisplayName |
| `Identity/@Version` | `2.0.0.0` | 維持四段式，與 Cargo workspace、`desktop/package.json`、`desktop/src-tauri/tauri.conf.json` 版本同步（`X.Y.Z.0`）；Release workflow 會驗證 |
| `Identity/@ProcessorArchitecture` | `x64` | 僅 x64；未完成 ARM64 建置驗收前不可改為 neutral/arm64 宣稱多架構 |

其他欄位維持：`DisplayName=Fan-Interactify`、目標 `Windows.Desktop 10.0.18362.0` 起、`Applications/Application[@Id=FanInteractifyApp, Executable=fan-interactify-desktop.exe, EntryPoint=Windows.FullTrustApplication]`、`uap10:TrustLevel=mediumIL`、`RuntimeBehavior=packagedClassicApp`。換身分後移除或更新檔首的 TEMPORARY 註解，重新以 `--no-sign` 建置提交套件。

### Capabilities 與權限說明

- `runFullTrust`（restricted）：full-trust 桌面程式，行為等同 NSIS 版（程序權限、系統匣、單一實例、檔案開啟對話框皆不需額外能力）。
- `internetClient`：使用者主動發起的連線（VPS Relay / Quick Tunnel / 短網址）所需。
- 不宣告其他 restricted capability；無背景工作、管理員安裝、開機啟動等特殊權限需求。
- 程式不需要提升權限（NSIS 維持 currentUser 安裝模式）；安裝位置為系統控管的套件目錄（唯讀），程式資料不寫入安裝目錄。

### 資料儲存、更新與解除安裝（MSIX 差異）

- NSIS 版資料：`%APPDATA%\fan-interactify\`（`fan-interactify.db`、`waving-items/`；邏輯在 `lib.rs::resolve_user_data_dir`，本次**不改**）。
- MSIX 打包下 `%APPDATA%` 會由系統虛擬化至套件資料區，因此 MSIX 版資料與 NSIS 版**不在同一位置、也不自動遷移**。慣用 NSIS 版的使用者若改裝 MSIX，請先備份 `%APPDATA%\fan-interactify\` 資料夾內的 `fan-interactify.db` 與 `waving-items/`，再依執行時顯示的資料路徑還原（或重新設定偏好；設備紀錄在 Relay 側為臨時狀態可重建）。
- 更新：以更高四段式版本、同身分的套件重新安裝即升級（適用下次版本發行；因身分取代關係，暫時身分套件與未來正式身分套件視為**不同套件**，需先解除安裝舊者）。
- 解除安裝：標準 MSIX 解除安裝會一併移除該套件的虛擬化資料。重要備份請於解除安裝前自資料夾複製留存。

### WebView2 依賴（提交前確認項）

MSIX 套件未內嵌 WebView2 執行期（與 NSIS 以 bootstrapper 下載安裝不同）。未安裝 WebView2 Evergreen Runtime 的機器以側載 MSIX 啟動將無法顯示介面。提交 Store 前，依 Partner Center/WinApp 最新文件確認 WebView2 框架依賴的宣告方式（套件依賴或 Store 託管選項），並在上架說明中揭露最低需求；驗收記錄不可宣稱「未裝 WebView2 可啟動」。

## 提交 Microsoft Store 的人工步驟（皆須維護者親自完成）

1. 註冊/登入 [Partner Center](https://partner.microsoft.com/dashboard) 開發者帳號（依當下個人開發者註冊流程與費用規則，僅人工操作，不透過 Repository）。
2. 建立新應用程式並**保留名稱**（Fan-Interactify）；於 Product identity 取得上表三個正式身分值。
3. 將三值填入 `desktop/msix/Package.appxmanifest`（同步更新檔首註解、檢查 Version），執行 `node desktop/scripts/pack-msix.mjs --no-sign` 產生**未簽署**提交套件（`..._UnsignedForStore.msix`）——Store 會在審核後自行重新簽章，不需事先以自簽憑證簽署。
4. 在 Partner Center 建立提交：上傳套件、商店清單（描述、截圖、分類、`Free` 定價等）、年齡分級問卷、隱私權政策 URL（若資料傳送/收集揭露需要——本程式會把工作階段資料送往使用者選擇的 Relay / Quick Tunnel / 短網址服務，政策文字可參考 `docs/signing.md` 的 Code signing policy 草稿段落改寫為商店用隱私政策，並提供公開 URL，如 GitHub Pages 或 repo 檔案連結，提交時以 Partner Center 當下要求為準）。
5. 提交前自檢：僅 x64；應用程式不需登入帳號即可使用主要功能；建置來源可由公開原始碼在 GitHub Actions 驗證；套件語言 en-us 與商店清單敘述一致。
6. 等待 Store 認證；結果為通過後，使用者經 Store 下載的才是最終簽署、受信任的版本（微軟交付），與 GitHub 上的開發自簽/MSIX 未簽署提交檔完全不同。

## 自動驗證覆蓋與未驗證項目

已自動化：MSIX 打包內容清單、身分/版本同步、憑證主體核對、CI runner 實際安裝 + 啟動程序存活 + 安裝目錄內 `cloudflared.exe` 的 SHA256 與釘選值一致、解除安裝清理、既有 NSIS/ARM64 與前端/核心/E2E CI 不退化。

尚未由自動化證明（打包情境需人工冒煙）：
- 套件版內三種連線模式（Quick Tunnel 實際建立公開網址、VPS Relay 雙節點、VPS P2P/WebRTC）完整操作——本機開發者請於啟動後在設定頁逐模式啟動服務，再以手機掃碼加入驗證；OBS 來源 `http://localhost:3001/interactionPage/` 顯示亦同。
- 自訂應援物圖片匯入（系統檔案對話框）於打包情境可正常開啟與存入資料區。
- 單一實例（重複啟動只聚焦既有視窗）、系統匣開啟/結束於打包情境的行為。
- WebView2 未安裝機器的啟動失敗提示與提交時依賴宣告（見上「WebView2 依賴」）。

以上各項在本手冊標示為未驗證前，不得對外宣稱 MSIX 版功能已通過全部驗收。
