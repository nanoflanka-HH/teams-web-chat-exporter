"use strict";
const P = CollectorPolicy;
const element = id => document.getElementById(id);
let state = {};
let working = false;
const labels = {
 brand: "WINDOWS 工作助理", title: "Teams 訊息工作台", version: `自動掃描 ${chrome.runtime.getManifest().version}`,
 privacy: "本機保存 / 不使用雲端 AI", notice: "直接巡覽聊天畫面，不以訊息 API 取訊。開始一次，之後背景接續；可隨時暫停。",
 scanTitle: "自動巡覽聊天清單", saved: "已保存訊息", visited: "上輪巡覽對話", pending: "待匯出／下載",
 start: "開始自動掃描", pause: "暫停掃描", open: "開啟掃描分頁", setup: "首次設定",
 sideEffect: "先在專用分頁正常登入單一工作帳號。巡覽會逐一點開聊天，Teams 可能因此把訊息標記為已讀。",
 consent: "我同意巡覽可見聊天及標記已讀的副作用，並確認瀏覽器預設下載位置不是 OneDrive 等同步資料夾。",
 downloads: "自動下載支援的 Microsoft 圖片與 SharePoint 附件（首次一次授權；不自動開啟）。",
 policy: "公司政策、登入失效與 MFA 仍須正常處理。使用前請確認公司允許本機保存。",
 localTitle: "在 Windows 訊息匣查看", desktop: "首次執行 TeamsCollector 內的 Start.ps1，選擇 Inbox 資料夾後會自動匯入。本機 AI 需另有 Ollama 與已安裝模型，並在桌面端啟用。",
 location: "瀏覽器下載資料夾 → WorkAssistant → Inbox\n圖片附件 → WorkAssistant → Attachments",
 retry: "重試失敗下載", reset: "停用並撤銷授權",
 evidenceTitle: "第一階段 · 本輪驗收證據", diagnose: "更新版型診斷", report: "匯出本機驗收報告",
 diagnosticPrivacy: "診斷只讀既有掃描分頁，不點擊、不重載。報告僅含固定狀態、數量與結構分類，無聊天、姓名、網址、帳號或權杖；不自動上傳。桌面是否匯入與內容正確性仍須在本機確認。"
};
for (const item of document.querySelectorAll("[data-i18n]")) item.textContent = labels[item.dataset.i18n];
document.title = labels.title;
const explanations = {
 SCAN_CONSENT_REQUIRED: "請先確認首次設定的同意事項。",
 SIGN_IN_REQUIRED: "請在掃描分頁正常登入 Teams，之後會自動接續。",
 SIGN_IN_IN_SCANNER_TAB: "請在掃描分頁完成登入或 MFA，不會繞過驗證。",
 MULTIPLE_ACCOUNTS_NOT_SUPPORTED: "請使用只登入單一工作帳號的瀏覽器設定檔。",
 ACCOUNT_CHANGED: "帳號變更，已暫停。請停用並撤銷授權再重新設定；舊資料不刪除。",
 ACCOUNT_OR_CHAT_CHANGED: "帳號或對話在巡覽中變更，已暫停。請勿手動操作專用分頁。",
 CHAT_LIST_NOT_SUPPORTED: "已嘗試等待載入、進入聊天及展開已辨識區段，仍無法辨識清單；不是沒有新訊息。請查看本輪驗收證據與自動版型診斷。",
 CHAT_NAVIGATION_AMBIGUOUS: "出現多個聊天入口，為避免點錯已停止；需適配目前 Teams 導覽。",
 SCANNER_TAB_NOT_OPEN: "尚無專用掃描分頁。首次請按開始、正常登入；診斷本身不會建立分頁。",
 SCANNER_VERSION_MISMATCH: "分頁仍載入舊版擴充，請重新整理專用 Teams 分頁後再診斷。",
 SCANNER_NOT_LOADED_CHECK_SITE_ACCESS: "讀取程式未載入，請檢查擴充的 Teams 網站存取權限。",
 SCANNER_LOAD_TIMEOUT: "掃描分頁載入逾時，請檢查登入與網路。",
 HOST_PERMISSION_REQUIRED: "附件權限不足，請重新開始並允許附件下載。文字仍會保存。",
 TOKEN_MISSING_OR_EXPIRED: "附件登入資訊缺少或過期；請先在 Teams 正常開啟該附件，再重試下載。",
 ACCESS_DENIED: "Microsoft 拒絕下載；文字仍會保存，不放寬限制。",
 DOWNLOAD_INTERRUPTED: "下載中斷，請檢查瀏覽器下載清單與公司政策。",
 DOWNLOAD_NOT_CONFIRMED: "未確認下載完成，請檢查瀏覽器是否正在詢問儲存位置。"
};
async function rpc(command) {
 const result = await chrome.runtime.sendMessage(command);
 if (!result?.ok) throw new P.Fault(result?.code || "BROWSER_OPERATION_FAILED");
 return result.data;
}
function setStatus(text, tone) {
 element("status-panel").dataset.tone = tone;
 element("status-label").textContent = {idle:"尚未啟用／已暫停",busy:"處理中",success:"自動巡覽已啟用",error:"需要留意"}[tone];
 element("status").setAttribute("role",tone === "error" ? "alert" : "status");
 element("status").setAttribute("aria-live",tone === "error" ? "assertive" : "polite");
 element("status").textContent = text;
}
function render() {
 const enabled = state.config?.enabled === true;
 const status = state.status || {};
 element("connection").textContent = enabled ? "自動巡覽已啟用" : "尚未啟用／已暫停";
 element("connection").dataset.selected = String(enabled);
 element("message-count").textContent = String(state.stats?.messages || 0);
 element("conversation-count").textContent = String(status.conversations ?? "—");
 element("pending-count").textContent = String(state.pending || 0);
 element("candidate").textContent = status.currentTitle ? `最近掃描：${status.currentTitle}` : "建立專用 Teams 分頁，不搶你目前正在閱讀的對話。";
 element("setup").hidden = enabled;
 for (const button of document.querySelectorAll("button")) button.disabled = working;
 element("start").disabled = working || enabled;
 element("pause").disabled = working || !enabled;
 element("retry").disabled = working || !state.pending || !enabled;
 element("workspace").setAttribute("aria-busy",String(working));
 if (status.exportPath) element("location").textContent = `最近匯出：${status.exportPath}\n附件位於下載資料夾的 WorkAssistant\\Attachments。`;
 element("page").textContent = `${status.lastSweep ? `上輪巡覽：${new Date(status.lastSweep).toLocaleString("zh-TW")}。` : "尚未完成整輪巡覽。"}${status.errors?.length ? ` ${status.errors.length} 個對話失敗：${status.errors.map(error => error.code).join("、")}。` : ""} 僅涵蓋網頁列出的聊天；一年歷史會分輪向前補掃，不保證完整。`;
 const stages = {PAGE:"等待分頁與讀取程式",SESSION:"已辨識帳號，尋找清單",LIST:"已找到清單，準備切換對話",NAVIGATION:"已確認對話，讀取訊息",MESSAGES:"訊息已獲本機保存 ACK",HISTORY:"正在向前回捲",CHAT_COMPLETE:"單一對話本輪處理完成",COMPLETE:"本輪巡覽結束（不代表完整歷史）"};
 const evidence = status.run;
 element("run-evidence").textContent = evidence
  ? `${evidence.finishedAt && evidence.stage !== "COMPLETE" ? "本輪中止於：" : "目前階段："}${stages[evidence.stage] || "未知階段"}\n本輪起始：${new Date(evidence.startedAt).toLocaleString("zh-TW")}\n確認導航 ${evidence.navigated}／處理完成 ${evidence.completed} 個對話；回捲 ${evidence.historySteps} 次\n讀取 ${evidence.messages} 則／新增或變更 ${evidence.changed} 則；對話失敗 ${evidence.failures}\n時間待確認 ${evidence.timestampWarnings}／作者未提供 ${evidence.authorWarnings} 則\n自更新後確認文字下載 ${status.confirmedTextExports || 0} 批（跨輪累計）；待下載 ${state.pending || 0}`
  : "尚無本輪證據；已保存的累計數量不代表這次掃描成功。";
 const inspection = status.inspection;
 element("inspection").textContent = !inspection ? "尚無版型診斷；掃描失敗會自動讀取，也可按下方按鈕更新。" : inspection.error
  ? `診斷未取得：${explanations[inspection.error] || "請保留診斷錯誤碼。"} [${inspection.error}]`
  : `診斷時間：${new Date(inspection.capturedAt).toLocaleString("zh-TW")}\n帳號：${inspection.snapshot.session || "已辨識"}；目前對話：${inspection.snapshot.conversation === "NOT_CHECKED" ? "未檢查" : inspection.snapshot.conversation || "已辨識"}\n清單列 ${inspection.snapshot.counts.matchingRows}／語意列 ${inspection.snapshot.counts.semanticRows}／訊息 ${inspection.snapshot.layout.messageBodies}${inspection.snapshot.rowError ? `；列解析錯誤 ${inspection.snapshot.rowError}` : ""}。`;
 if (working) return;
 const code = status.error || status.downloadError;
  if (code) setStatus(`${explanations[code] || "操作未完成，請保留錯誤碼供排查，不代表沒有新訊息。"} [${code}]${status.diagnostics ? ` 清單列 ${status.diagnostics.matchingRows}／語意列 ${status.diagnostics.semanticRows}／含 ID ${status.diagnostics.identifiedRows}／樹狀清單 ${status.diagnostics.trees}／入口 ${status.diagnostics.navigation}。` : ""}`,"error");
 else if (status.errors?.length) setStatus("部分對話未能讀取，已繼續其他對話，歷史不可視為完整。","error");
 else if (enabled) setStatus(status.phase === "scanning" ? "正在專用分頁直接掃描，關閉這個面板不會停止。" : "背景已啟用，約每分鐘檢查並接續，瀏覽器必須保持開啟。",status.phase === "scanning" ? "busy" : "success");
 else setStatus("首次確認後按開始，之後無須逐次手動取訊。暫停不刪除已保存資料。","idle");
}
async function refresh() { state = await rpc({type:"AUTO_STATE"}); render(); }
async function run(action) {
 working = true; render(); setStatus("正在設定…","busy");
 let failure;
 try { await action(); await refresh(); }
 catch(error) { failure = error instanceof P.Fault ? error.code : "BROWSER_OPERATION_FAILED"; }
 finally { working = false; render(); }
 if (failure) setStatus(`${explanations[failure] || "瀏覽器操作未完成，請檢查權限與下載狀態。"} [${failure}]`,"error");
}
element("start").addEventListener("click",() => run(async () => {
 P.requireValue(element("consent").checked,"SCAN_CONSENT_REQUIRED");
 const downloads = element("downloads").checked;
 if(downloads) P.requireValue(await chrome.permissions.request({origins:["https://*.asm.skype.com/*","https://*.asyncgw.teams.microsoft.com/*","https://*.sharepoint.com/*"]}),"HOST_PERMISSION_REQUIRED");
 await rpc({type:"AUTO_START",consent:true,downloads});
}));
element("pause").addEventListener("click",() => run(() => rpc({type:"AUTO_PAUSE"})));
element("open").addEventListener("click",() => run(() => rpc({type:"AUTO_OPEN"})));
element("retry").addEventListener("click",() => run(() => rpc({type:"AUTO_RETRY"})));
element("reset").addEventListener("click",() => run(() => rpc({type:"AUTO_RESET"})));
element("diagnose").addEventListener("click",() => run(() => rpc({type:"AUTO_DIAGNOSE"})));
element("report").addEventListener("click",() => run(async () => {
 element("report-result").textContent = "正在確認驗收報告下載…";
 try {
  const result = await rpc({type:"AUTO_REPORT"});
  element("report-result").textContent = `驗收報告已下載：${result.path}。這不是聊天存檔，也不代表桌面已匯入。`;
 } catch (error) { element("report-result").textContent = "報告下載未完成，請查看下方錯誤。"; throw error; }
}));
void refresh().catch(() => setStatus("無法載入背景狀態，請重新載入擴充。","error"));
setInterval(() => { if(!working) void refresh().catch(() => setStatus("背景連線失敗，請檢查擴充管理頁。","error")); },2500);
