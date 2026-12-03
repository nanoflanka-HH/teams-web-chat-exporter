# Teams 自動訊息工作台 0.2.0（預覽版）

一次設定後，由獨立 Teams 分頁巡覽網頁列出的聊天、直接讀取 DOM、逐輪向前補歷史，去重後自動保存到本機。Windows 訊息匣自動匯入；選用本機 Ollama 可自動產生摘要、待辦、待確認問題及回覆草稿。**不自動發送訊息，也不是完整 Teams 備份工具。**

這是自行改寫的最小 MV3 擴充與 .NET 10 WinForms 程式，不需原版擴充、npm、Graph 管理員授權或另一個應用程式註冊。仍須正常登入 Teams、遵守公司政策及 MFA。此版本供載入解壓縮測試，**不是 Edge／Chrome 擴充商店上架**。

## 首次設定／從 0.1 更新

1. 在 `edge://extensions` 或 `chrome://extensions`，對原本載入的本目錄 `extension` 按「重新載入」；首次使用則開啟開發人員模式，選「載入解壓縮」。建議獨立瀏覽器設定檔，僅登入單一商用工作帳號。
2. 開啟擴充面板，確認下載資料夾不是 OneDrive 等自動同步位置。勾選首次同意後，按「開始自動掃描」。**逐一點開聊天可能把訊息標記為已讀。**
3. 按「開啟掃描分頁」，在專用分頁正常登入 Teams／MFA。保持在聊天清單，不要手動切換其中的對話；其他日常 Teams 分頁不受巡覽控制。
4. 圖片／附件是選用項目，首次可一次核准支援的 Microsoft 網域。取消勾選仍可保存文字。瀏覽器每次詢問儲存位置、企業政策或下載封鎖可能需要處理，程式不會繞過。
5. 本機開啟 PowerShell，執行 ` .\TeamsCollector\Start.ps1`（需要 .NET 10 SDK）。不會安裝套件或繞過 PowerShell 執行原則。若下載預先建置的桌面 ZIP，解壓後執行 `WorkAssistant.Desktop.exe`，需要 .NET 10 Windows Desktop Runtime。
6. 桌面程式首次選擇瀏覽器下載位置下的 **`WorkAssistant\Inbox`**；若尚未產生可先建立該目錄。之後自動監看／每 30 秒核對，不必手動匯入每個檔案。可選擇 Windows 登入時啟動；未勾選不修改啟動登錄。

桌面 ZIP 為未簽章的框架相依程式，不包含 .NET 執行階段。Smart App Control、公司軟體政策或防毒仍可能阻擋；先前的封裝／側載限制不視為已解決，也不建議停用安全保護來執行。

之後只要瀏覽器與桌面程式保持執行，約每分鐘觸發下一輪（長輪不重疊）。關閉擴充面板不會停止；關閉瀏覽器則不再掃描。關閉桌面視窗會停止本機匯入／AI，不是縮到系統匣。

## 訊息與檔案在哪裡

| 資料 | 位置與行為 |
|---|---|
| 已掃描訊息／去重／重試 | 擴充的 `storage.local`，限制信任的擴充環境存取；移除擴充會失去這份瀏覽器存檔 |
| 訊息匯出 | 瀏覽器下載根目錄的 `WorkAssistant\Inbox\<對話雜湊>\<批次雜湊>.json`；只匯出新增／變更，不覆蓋整個聊天 |
| 圖片與附件 | 同下載位置的 `WorkAssistant\Attachments\<對話雜湊>\<附件雜湊>-<安全檔名>`；不會自動開啟 |
| 桌面彙整 | `%LOCALAPPDATA%\WorkAssistant\Teams\archive.json`，按帳號／對話／訊息隔離、保留修訂，原子寫入；128 MiB／25 萬則上限，達上限會報錯而非覆蓋舊資料 |
| 桌面設定／摘要 | 同一個本機 Teams 資料目錄；摘要分開保存於 `Summaries` 子目錄 |

文字優先輸出，附件失敗不阻塞其他待輸出的文字。下載確認完成才移除持久佇列；失敗退避重試，3 次後需按「重試失敗下載」。面板顯示已存訊息、上一輪對話數、待下載與錯誤碼。桌面訊息分頁顯示作者／時間／文字；**目前沒有 Windows 新訊息彈出通知**。

「暫停」停止巡覽，不刪檔。「停用並撤銷授權」另撤銷選用網站權限與設定，**不刪除訊息、下載、桌面存檔或登出 Teams**。若下載尚在處理，可能顯示 `DOWNLOADS_BUSY`，待下載結束後重試。切換帳號會自動停止；重新設定前請確認資料仍保留。

## 本機 AI（選用）

- 另行安裝可信任的 Ollama 與本機模型，例如 `qwen3:4b`；本程式不自動安裝或下載模型。
- 將 Ollama 設定為離線模式 `OLLAMA_NO_CLOUD=1` 後重新啟動其服務。程式拒絕已知 cloud 模型名稱／URL，但無法控制獨立執行的 Ollama 伺服器行為。
- 桌面端勾「啟用本機 AI」、填入已安裝模型名稱、按「套用 AI 設定／重試」。之後有變更會自動重新摘要，不需每天手動按。
- 唯一推論位置為 `http://127.0.0.1:11434/api/chat`，停用 proxy、cookies 及轉址；每次最多 90 秒。沒有使用雲端 AI API。
- 每對話最多選 100 則、每則最多 4,000 字且總內容有上限；不是對一年所有聊天的完整推論。訊息當作不可信資料，無工具呼叫、不執行聊天指令、不開附件、不發送草稿。生成內容須人工核對。
- 未裝 Ollama 或未啟用時，訊息保存照常。AI 失敗可見且 3 次後暫停，按套用設定重試。

## 取訊範圍與已知限制

- **僅直接讀取目前 Teams 網頁能呈現的聊天 DOM**，不呼叫訊息服務 API、authsvc 探索、Graph、搜尋後門或隱藏私有資料庫。能否辨識真實租用戶版型仍待實測。
- 每輪每對話增加最多 6 個回捲步驟，上限 600，目標向前一年。每次先回到近期訊息，避免只補舊訊而漏掉新訊；背景節流或長清單會使一輪遠超過一分鐘。
- 未列出、摺疊、封存、需搜尋才出現的聊天、頻道討論、保留政策已刪除內容不保證涵蓋。觸及清單底部／回捲不動**不能證明完整帳號或歷史已取完**。
- 作者、時間、編輯／刪除標記限畫面提供。未知時間保留原文及 `TIMESTAMP_NOT_ISO`，不猜日期。卡片、回覆關聯、提及與系統事件不保證完整；未重新出現在畫面上的編輯／刪除也無法得知。
- 不支援 Teams Free、GCC、MCAS 代理與多帳號快取。版型／導航不符會明確報錯；部分對話失敗可繼續其他對話，不能把錯誤當成沒有新訊息。
- 無法保證背景關閉、休眠、未登入時仍可掃描；不處理密碼或繞過驗證。

## 隱私與連線邊界

| 用途 | 限制 |
|---|---|
| Teams 分頁 | 只注入 `teams.microsoft.com`、`teams.cloud.microsoft` 最上層的隔離腳本。Teams 網頁本身仍會正常連線 Microsoft |
| 圖片 | 只接受支援的 Microsoft 物件路徑。直接 AMS 圖片因未知區域明確拒絕 `IMAGE_REGION_NOT_SUPPORTED`；asyncgw 必須含同帳號 user UUID，不猜區域、不把 IC3 token 送給 AMS |
| 附件 | 僅接受 DOM 中的受限 Microsoft 圖片／SharePoint HTTPS URL，且需選用授權；SharePoint 須有同帳號、確切主機 audience 的現有權杖，不能保證所有檔案可下載 |
| 請求 | 憑證只在 Teams 隔離腳本記憶體，cookie／referrer 不隨附件請求送出、轉址直接拒絕，20 秒／10 MiB 上限；拒絕 HTML／SVG／XML／腳本 MIME |
| 本機輸出 | 純文字／白名單 JSON、下載檔名限制、無遠端預覽／頭像／字型／分析追蹤。來源與本機存檔**未額外加密**，請使用 Windows 磁碟加密與存取控制 |
| 擴充面板／背景 | CSP `connect-src 'none'`，無遠端程式碼。只使用瀏覽器下載橋接，不啟動 Native Messaging 或 localhost 入站伺服器 |

首次附件授權涵蓋所列 Microsoft 網域家族，不再逐一手工核准主機；實際每次請求仍驗證 URL 與同帳號權杖 audience。這不代表 Microsoft 網域上的文件絕對安全，也不限制 Teams、瀏覽器或其他擴充的網路活動。勿將未清理 HAR、登入快取、聊天或桌面資料放到公開 GitHub。

## 驗證（不讀真聊天）

從專案／Fork 根目錄執行，Node.js 22 以上、.NET 10 SDK、Windows Edge：

```powershell
node --test .\TeamsCollector\tests\collector.test.cjs .\TeamsCollector\tests\automation.test.cjs
.\TeamsCollector\Start.ps1 -SelfTest
$env:WORKASSISTANT_DESKTOP_TEST_DLL = (Resolve-Path '.\TeamsCollector\Desktop\bin\Release\net10.0-windows\WorkAssistant.Desktop.dll').Path
node .\TeamsCollector\tests\browser-smoke.cjs
```

Node 與桌面自測涵蓋去重、並行保存、暫停競態、切換帳號、權限撤銷、下載重試、未知時間及中文 AI 內容上限。Edge 測試使用臨時空白設定檔、外部 DNS 阻擋與合成 Teams 頁面，實際載入 manifest 隔離腳本、port／ACK、巡覽 4 個虛擬聊天及 8 則新舊訊息、下載 JSON，再由桌面匯入。另驗證深色、減少動態、320／360／560px、CSP、同意與忙碌狀態，結束移除合成資料。沒有使用日常瀏覽器設定檔、真帳號、真網路 AI 或啟動登錄。

**合成驗證不等於真實 Teams 租用戶與本機模型已驗收。** 首次請以非敏感對話核對作者、時間、舊訊息與下載；若錯誤只提供錯誤碼及去識別版型資料，不公開聊天／token。

## 來源授權

工作階段處理參考 `gediz/teams-web-chat-exporter` commit `ca606d2a9edcf07403986f58588f62a6c50e8b56`；原先 API 模型的歷史測試仍保留，但不注入或用於 DOM 取訊。完整 MIT 聲明在 `extension\THIRD-PARTY-NOTICES.txt`。不對原專案商店成品作安全背書。
