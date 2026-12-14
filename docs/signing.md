# Windows Code Signing（預留，本次未實施）

## 現況

- 目前建置為**未簽章**安裝包（`Fan-Interactify_<version>_x64-setup.exe`；每次建置內容可能不同，正式發布以 workflow 產物 SHA256SUMS 為準）。
- 未簽章可能觸發 SmartScreen / Smart App Control 信任提示。CI 中簽章相關 env 皆為空，建置不因此失敗；產物名稱與 workflow 標籤明示 `unsigned`，不假裝已取得信任。

## 預留位置（GitHub Secrets，將來填入即可啟用）

| Secret / Var | 用途 |
|---|---|
| `WINDOWS_CERTIFICATE` | Authenticode 憑證（PFX base64） |
| `WINDOWS_CERTIFICATE_PASSWORD` | PFX 密碼 |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri updater 簽章（與 Authenticode 分開） |
| 時間戳記 | `http://timestamp.digicert.com` 等 RFC3161 服務（工作流步驟預留） |

現行 workflow：`.github/workflows/rust-ci.yml`（desktop-windows job）、`release-rust.yml`。
啟用方式：在 build 步驟以 `signtool sign /fd SHA256 /tr <timestamp> /td SHA256` 對 NSIS 與主程式簽章，之後以 `Get-AuthenticodeSignature` 驗證並改產物標籤為 `signed`（雙產物並存防呆）。

## 未來憑證選項與限制（僅資訊，未採購）

| 類型 | 大致成本/限制 |
|---|---|
| OV 憑證（USB token 或雲端 HSM） | 年費約數百美元；新憑證無即時信譽，仍可能有 SmartScreen 提示直至下載量累積 |
| EV 憑證 | 較貴、需實體驗證；信譽建立較快，但多已改雲端簽章服務 |
| Azure Trusted Signing | 微軟託管、按量計費、低成本選項之一；需 Azure 帳號與身分驗證，CI 以 OIDC 簽章 |
| 自簽憑證 | 僅內部分發可用，不解決公眾信任 |

本次不購買、不導入任何付費簽章服務；Repository 不存放憑證或私鑰。
