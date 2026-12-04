# Windows 工作助理：自動巡覽預覽版

此 Fork 新增獨立的 [TeamsCollector 0.2.2](TeamsCollector/README.md)：直接巡覽 Teams 聊天畫面、自動本機匯出，並由 Windows 訊息匣自動匯入，選用 Ollama 本機摘要。載入 `TeamsCollector\extension`，不是下方原版擴充的打包成品；不需要 npm 或原版擴充。0.2.2 新增本輪分階段證據、失敗自動唯讀診斷與去識別本機驗收報告；報告不包含聊天、姓名、帳號、網址或權杖，也不自動上傳。保留 0.2.1 的入口恢復及多版型辨識；桌面端維持 0.2.0。首次設定及下載見 [預覽版 Release](https://github.com/nanoflanka-HH/teams-web-chat-exporter/releases/tag/v0.2.2-preview)。

目前以合成 Teams 頁面驗證，真實租用戶版型／模型仍待驗收；點開聊天可能標記已讀，不保證完整一年歷史。**瀏覽器仍為受限規則自動化，操作型 AI Agent 尚未實作；本機 AI 只做摘要。** 此為本機載入／GitHub 預覽發布，**未上架擴充商店**。原版原始碼保留供來源與比較，不代表已核准其所有外連或商店成品。

---

# Teams Chat Exporter（上游說明）

Browser extension for exporting Microsoft Teams web chat data.

Free and open source under the MIT license. It runs entirely as the signed-in user, on your own machine, with the access you already have. Nothing to install or run server-side.

Supports Chrome, Edge, and Firefox. Works with commercial, GCC High, and MCAS-proxied Teams environments.

**Live site and interactive demo: [teamschatexporter.com](https://teamschatexporter.com)**

![Teams Chat Exporter popup](screenshots/default-light.png)

> [!IMPORTANT]
> You are responsible for following your organization's and Microsoft's policies when exporting conversations.

## Why this exists

Teams has no built-in, on-demand way to save a single chat: its data export is a delayed, account-wide archive, and the alternatives are admin tooling you do not control or paid server-side tools. This extension does that directly: open a chat, click the icon, save a file. Good for leaving a job, handing work over, feeding chats to an LLM, or keeping your own copy.

## What it exports

- **Formats:** JSON, CSV, HTML, TXT, PDF. Pick one or several; multi-format runs come out as a single `bundle.zip`.
- **Sources:** chats and team channels, one at a time or as a multi-chat bundle (one zip, a folder per chat).
- **Per message:** text, timestamp, and author, plus forwards, mentions, reactions (with reactor names), and file metadata, wherever the format supports it.
- **Per-export options:** date range, plus toggles for replies, reactions, system messages, avatars, and inline images.
- **Inline media:** images, GIFs, and voice messages are embedded when the images toggle is on; video is linked with a thumbnail.
- **File attachments:** optionally download shared SharePoint/OneDrive files into an `attachments/` folder beside the export, with per-run size, type, and date-stamp controls.
- **History:** the popup lists this session's exports, with re-open and show-in-folder.

## How it works

The extension reads messages from the Teams Chat Service API using your existing session. If the API cannot be reached for a single chat, it falls back to reading messages off the Teams web UI as it scrolls. That fallback is a last resort: it reads only what Teams has rendered as you scroll, so it can miss older history and captures reactions, attachments, and some metadata in reduced form. It runs only when the API path is unavailable. In a multi-chat bundle, any unreachable chat is recorded in `FAILURES.txt` and the run continues; DOM fallback is off in bundle mode, since it would scrape whatever chat is on screen rather than the target. The result is built into your chosen format and saved on your machine. The extension talks only to Microsoft's own Teams and SharePoint endpoints, the ones you are already signed in to. Nothing goes to any third-party server.

## Install

[![Available in the Chrome Web Store](docs/badges/available-in-the-chrome-web-store.png)](https://chromewebstore.google.com/detail/teams-chat-exporter/jmghclbfbbapimhbgnpffbimphlpolnm) [![Get it from Microsoft Edge](docs/badges/English_Get-it-from-Microsoft-Edge.png)](https://microsoftedge.microsoft.com/addons/detail/teams-chat-exporter/phlomfiieaggnbfpacmjmidcjdlaiplp) [![Get the Add-on for Firefox](docs/badges/mozilla-firefox-get-the-addon.png)](https://addons.mozilla.org/en-US/firefox/addon/teams-chat-exporter/)

Manual install: [docs/MANUAL_INSTALL.md](docs/MANUAL_INSTALL.md)

## Basic use

1. Open Teams on the web and open a chat or channel.
2. Click the extension icon.
3. Pick format, date range, and include options.
4. Click export.
5. Wait for the export to finish. The download starts automatically.

## Filing a bug report

If something is broken, the fastest path is to share a diagnostic report alongside your issue. See [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md) for the steps.

## Development docs

- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
