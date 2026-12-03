using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

namespace WorkAssistant.Desktop;

internal sealed class MainForm : Form
{
    private readonly string _root;
    private readonly string _settingsPath;
    private readonly ArchiveStore _archive;
    private readonly SummaryStore _summaries;
    private readonly SummaryWorker _ai;
    private InboxMonitor? _monitor;
    private Settings _settings = new();
    private bool _ready;
    private bool _closing;
    private bool _settingsWritable = true;
    private readonly CancellationTokenSource _stop = new();
    private readonly ListBox _conversations = new() { Dock = DockStyle.Fill, IntegralHeight = false };
    private readonly RichTextBox _messages = TextPane();
    private readonly RichTextBox _summary = TextPane();
    private readonly RichTextBox _events = TextPane();
    private readonly Label _inboxLabel = new() { AutoSize = true, Text = "尚未選擇 Inbox" };
    private readonly Label _importStatus = new() { AutoSize = true, Text = "正在載入本機訊息匣…" };
    private readonly Label _aiStatus = new() { AutoSize = true, Text = "本機 AI 預設停用" };
    private readonly CheckBox _aiEnabled = new() { AutoSize = true, Text = "啟用本機 AI（選用）" };
    private readonly TextBox _model = new() { Width = 150, Text = "qwen3:4b" };
    private readonly CheckBox _autostart = new() { AutoSize = true, Text = "Windows 登入時啟動（選用）" };
    private readonly Button _applyAi = new() { AutoSize = true, Text = "套用 AI 設定／重試" };
    private readonly Button _chooseInbox = new() { AutoSize = true, Text = "選擇 Inbox…" };
    private readonly Queue<string> _eventLines = new();
    private int _selectionGeneration;

    public MainForm(string root)
    {
        _root = root;
        _settingsPath = Path.Combine(root, "settings.json");
        _archive = new(root);
        _summaries = new(root);
        _ai = new(_archive, _summaries);
        Text = "Windows 工作助理 · Teams 本機訊息匣";
        StartPosition = FormStartPosition.CenterScreen;
        Size = new(1180, 800);
        MinimumSize = new(900, 640);
        Font = new("Segoe UI", 10);
        BackColor = SystemColors.Window;

        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 7, Padding = new Padding(12)
        };
        layout.RowStyles.Add(new(SizeType.AutoSize));
        layout.RowStyles.Add(new(SizeType.AutoSize));
        layout.RowStyles.Add(new(SizeType.AutoSize));
        layout.RowStyles.Add(new(SizeType.AutoSize));
        layout.RowStyles.Add(new(SizeType.Percent, 100));
        layout.RowStyles.Add(new(SizeType.Absolute, 24));
        layout.RowStyles.Add(new(SizeType.Absolute, 104));
        layout.Controls.Add(new Label
        {
            AutoSize = true,
            Text = "TEAMS 訊息工作台    |    本機保存 · 畫面摘錄 · 不自動開啟附件",
            Font = new Font(Font, FontStyle.Bold), Padding = new Padding(0, 0, 0, 8)
        }, 0, 0);
        var folderRow = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, WrapContents = true };
        folderRow.Controls.Add(_chooseInbox);
        folderRow.Controls.Add(_inboxLabel);
        layout.Controls.Add(folderRow, 0, 1);
        var aiRow = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, WrapContents = true };
        aiRow.Controls.AddRange([_aiEnabled, new Label { AutoSize = true, Text = "已安裝模型：" }, _model, _applyAi, _autostart]);
        layout.Controls.Add(aiRow, 0, 2);
        var statuses = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown };
        statuses.Controls.AddRange([_importStatus, _aiStatus]);
        layout.Controls.Add(statuses, 0, 3);
        var split = new SplitContainer { Dock = DockStyle.Fill, Width = 1100, SplitterDistance = 290, Panel1MinSize = 220, Panel2MinSize = 400 };
        split.Panel1.Controls.Add(_conversations);
        var tabs = new TabControl { Dock = DockStyle.Fill };
        var messagesTab = new TabPage("聊天訊息 · 本機畫面摘錄");
        messagesTab.Controls.Add(_messages);
        var summaryTab = new TabPage("AI 摘要 · 使用前請核對");
        summaryTab.Controls.Add(_summary);
        tabs.TabPages.AddRange([messagesTab, summaryTab]);
        split.Panel2.Controls.Add(tabs);
        layout.Controls.Add(split, 0, 4);
        layout.Controls.Add(new Label { AutoSize = true, Text = "狀態／錯誤（不記錄聊天內容）" }, 0, 5);
        _events.BackColor = SystemColors.Control;
        layout.Controls.Add(_events, 0, 6);
        Controls.Add(layout);

        _chooseInbox.Click += async (_, _) => await ChooseInboxAsync();
        _applyAi.Click += async (_, _) => await ApplyAiAsync();
        _autostart.Click += async (_, _) => await ChangeAutostartAsync();
        _aiEnabled.CheckedChanged += (_, _) =>
        {
            if (!_aiEnabled.Checked) _ai.Configure(false, _settings.Model);
        };
        _conversations.SelectedIndexChanged += async (_, _) => await ShowConversationAsync();
        _ai.Status += (text, error) => OnUi(() => SetStatus(_aiStatus, text, error));
        _ai.Changed += () => OnUi(async () => await ShowConversationAsync());
        Shown += async (_, _) => await InitializeAsync();
        FormClosing += ClosingAsync;
    }

    private static RichTextBox TextPane() => new()
    {
        Dock = DockStyle.Fill, ReadOnly = true, DetectUrls = false,
        BorderStyle = BorderStyle.FixedSingle, BackColor = SystemColors.Window,
        Font = new Font("Segoe UI", 10), WordWrap = true, HideSelection = false
    };

    private void OnUi(Action action)
    {
        if (_closing || IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(() => { if (!_closing && !IsDisposed) action(); }); }
        catch (InvalidOperationException) when (_closing || IsDisposed) { }
    }

    private void SetStatus(Label target, string text, bool error)
    {
        target.ForeColor = error ? Color.Firebrick : Color.DarkSlateGray;
        target.Text = text;
        if (error && (_eventLines.Count == 0 || !_eventLines.Last().EndsWith(text, StringComparison.Ordinal)))
        {
            _eventLines.Enqueue($"{DateTime.Now:HH:mm:ss}  {text}");
            while (_eventLines.Count > 100) _eventLines.Dequeue();
            _events.Text = string.Join(Environment.NewLine, _eventLines);
            _events.SelectionStart = _events.TextLength;
            _events.ScrollToCaret();
        }
    }

    private async Task InitializeAsync()
    {
        if (File.Exists(_settingsPath))
        {
            try
            {
                _settings = JsonData.Deserialize<Settings>(await JsonData.ReadBoundedAsync(_settingsPath, 16384, _stop.Token));
                LocalAiClient.ValidateModel(_settings.Model);
                if (_settings.Inbox is not null) JsonData.ApproveInbox(_settings.Inbox);
            }
            catch (Exception ex)
            {
                _settings = new();
                _settingsWritable = false;
                SetStatus(_importStatus, "Settings are corrupt and were preserved. Rename settings.json before saving new preferences. " + InboxMonitor.SafeError(ex), true);
            }
        }
        _model.Text = _settings.Model;
        _aiEnabled.Checked = _settings.AiEnabled;
        _autostart.Checked = _settings.Autostart;
        try
        {
            await _archive.LoadAsync(_stop.Token);
            _ready = true;
            await RefreshConversationsAsync();
            if (_settings.Inbox is not null) await StartMonitorAsync(_settings.Inbox);
            else SetStatus(_importStatus, "首次選擇瀏覽器下載位置的 WorkAssistant\\Inbox，即可自動匯入。", false);
            _ai.Configure(_settings.AiEnabled, _settings.Model);
            if (_settings.Inbox is null && _settingsWritable) await ChooseInboxAsync();
        }
        catch (Exception ex)
        {
            SetStatus(_importStatus, "Archive startup blocked; existing archive was NOT replaced. " + InboxMonitor.SafeError(ex), true);
        }
    }

    private async Task SaveSettingsAsync(Settings settings)
    {
        if (!_settingsWritable) throw new InvalidOperationException("Corrupt settings were preserved; rename settings.json before saving preferences.");
        await JsonData.WriteAtomicAsync(_settingsPath, settings, 16384, _stop.Token);
        _settings = settings;
    }

    private async Task ChooseInboxAsync()
    {
        if (!_ready) { SetStatus(_importStatus, "Archive unavailable; folder changes cannot start imports.", true); return; }
        using var dialog = new FolderBrowserDialog
        {
            Description = "僅選擇瀏覽器下載位置的 WorkAssistant\\Inbox。資料留在本機；尚未匯出時可先建立此目錄。",
            UseDescriptionForTitle = true,
            SelectedPath = _settings.Inbox ?? DefaultInbox(),
            ShowNewFolderButton = true
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        _chooseInbox.Enabled = false;
        try
        {
            var inbox = JsonData.ApproveInbox(dialog.SelectedPath);
            await StartMonitorAsync(inbox);
            await SaveSettingsAsync(_settings with { Inbox = inbox });
        }
        catch (Exception ex) { SetStatus(_importStatus, InboxMonitor.SafeError(ex), true); }
        finally { _chooseInbox.Enabled = true; }
    }

    private async Task StartMonitorAsync(string inbox)
    {
        JsonData.ApproveInbox(inbox);
        Directory.CreateDirectory(inbox);
        if (_monitor is not null) await _monitor.DisposeAsync();
        _monitor = new(_archive, inbox);
        _monitor.Status += (text, error) => OnUi(() => SetStatus(_importStatus, text, error));
        _monitor.Changed += () => OnUi(async () => { await RefreshConversationsAsync(); _ai.Wake(); });
        _inboxLabel.Text = inbox;
        _monitor.Wake();
    }

    private async Task ApplyAiAsync()
    {
        _applyAi.Enabled = false;
        try
        {
            LocalAiClient.ValidateModel(_model.Text.Trim());
            await SaveSettingsAsync(_settings with { AiEnabled = _aiEnabled.Checked, Model = _model.Text.Trim() });
            _ai.Configure(_settings.AiEnabled, _settings.Model);
        }
        catch (Exception ex) { SetStatus(_aiStatus, InboxMonitor.SafeError(ex), true); }
        finally { _applyAi.Enabled = true; }
    }

    private async Task ChangeAutostartAsync()
    {
        var enabled = _autostart.Checked;
        _autostart.Enabled = false;
        try
        {
            if (!_settingsWritable) throw new InvalidOperationException("Settings cannot be saved; Windows startup was not changed.");
            using var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true)
                ?? throw new InvalidOperationException("Unable to access your Windows startup preference.");
            var previous = key.GetValue("WorkAssistant.TeamsDesktop") as string;
            try
            {
                if (enabled)
                {
                    var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Executable path is unavailable.");
                    var command = "\"" + executable + "\"";
                    if (string.Equals(Path.GetFileNameWithoutExtension(executable), "dotnet", StringComparison.OrdinalIgnoreCase))
                        command += " \"" + Assembly.GetExecutingAssembly().Location + "\"";
                    key.SetValue("WorkAssistant.TeamsDesktop", command, RegistryValueKind.String);
                }
                else key.DeleteValue("WorkAssistant.TeamsDesktop", false);
                await SaveSettingsAsync(_settings with { Autostart = enabled });
            }
            catch
            {
                if (previous is null) key.DeleteValue("WorkAssistant.TeamsDesktop", false);
                else key.SetValue("WorkAssistant.TeamsDesktop", previous, RegistryValueKind.String);
                throw;
            }
            SetStatus(_importStatus, enabled ? "Windows sign-in startup enabled by your explicit choice." : "Windows sign-in startup disabled.", false);
        }
        catch (Exception ex)
        {
            _autostart.Checked = _settings.Autostart;
            SetStatus(_importStatus, "Startup setting failed: " + InboxMonitor.SafeError(ex), true);
        }
        finally { _autostart.Enabled = true; }
    }

    private async Task RefreshConversationsAsync()
    {
        try
        {
            var selected = (_conversations.SelectedItem as Conversation)?.Key;
            var conversations = await _archive.SnapshotAsync(_stop.Token);
            _conversations.BeginUpdate();
            try
            {
                _conversations.Items.Clear();
                _conversations.Items.AddRange(conversations.Cast<object>().ToArray());
                _conversations.SelectedItem = conversations.FirstOrDefault(c => c.Key == selected) ?? conversations.FirstOrDefault();
            }
            finally { _conversations.EndUpdate(); }
        }
        catch (OperationCanceledException) when (_closing) { }
        catch (Exception ex) { SetStatus(_importStatus, "Display refresh failed: " + InboxMonitor.SafeError(ex), true); }
    }

    private async Task ShowConversationAsync()
    {
        var generation = ++_selectionGeneration;
        if (_conversations.SelectedItem is not Conversation conversation)
        {
            _messages.Text = "尚未匯入訊息。瀏覽器只輸出畫面可見的摘錄，不代表完整 Teams 歷史。";
            _summary.Text = "本機 AI 為選用功能；不呼叫雲端 AI 服務。";
            return;
        }
        var builder = new StringBuilder();
        builder.AppendLine(conversation.Title);
        builder.AppendLine("帳號：" + conversation.Account);
        builder.AppendLine("對話：" + conversation.ConversationId);
        builder.AppendLine("僅畫面摘錄，不代表完整歷史；不自動開啟附件。");
        foreach (var warning in conversation.Warnings) builder.AppendLine("Warning: " + warning);
        builder.AppendLine();
        var latest = conversation.Messages.Select(m => (Message: m.Latest, Versions: m.Versions.Count))
            .OrderBy(m => DateTimeOffset.TryParse(m.Message.Timestamp, out var timestamp) ? timestamp : DateTimeOffset.MinValue).ToList();
        const int displayLimit = 500;
        const int displayCharacters = 500000;
        if (latest.Count > displayLimit) builder.AppendLine($"Showing latest {displayLimit} of {latest.Count} messages. All remain in the archive.");
        foreach (var (message, versions) in latest.TakeLast(displayLimit))
        {
            if (builder.Length >= displayCharacters) break;
            builder.AppendLine($"{message.Timestamp}  |  {message.Author}  |  ID {message.Id}  |  {versions} revision(s){(message.Edited ? " · edited" : "")}");
            var text = message.Deleted ? "[Deleted message — prior text is not displayed]" : message.Text;
            var take = Math.Min(text.Length, Math.Max(0, displayCharacters - builder.Length));
            builder.AppendLine(text[..take]);
            if (take < text.Length) builder.AppendLine("[Display truncated]");
            foreach (var attachment in message.Attachments) builder.AppendLine($"[Attachment metadata only] {attachment.Label} ({attachment.Kind})");
            foreach (var warning in message.Warnings) builder.AppendLine("Warning: " + warning);
            builder.AppendLine();
        }
        if (builder.Length >= displayCharacters)
        {
            builder.Length = displayCharacters;
            builder.AppendLine("\n[Display character limit reached; all source messages remain in the archive.]");
        }
        _messages.Text = builder.ToString();
        _summary.Text = "正在讀取本機摘要…";
        try
        {
            var saved = await _summaries.ReadAsync(conversation, _stop.Token);
            if (_closing || generation != _selectionGeneration) return;
            if (saved is null)
            {
                _summary.Text = "尚無 AI 摘要。若已安裝 Ollama 與本機模型，請勾選啟用本機 AI、輸入模型名稱並按套用。\n\n僅使用 http://127.0.0.1:11434/api/chat，不會安裝或下載模型，已知雲端模型名稱會被拒絕。請將 Ollama 設為離線模式（OLLAMA_NO_CLOUD=1）後重新啟動其服務；本程式無法控制獨立伺服器。\n\n未啟用 AI 也能正常保存訊息。";
                return;
            }
            var r = saved.Result;
            _summary.Text = $"本機 AI 生成 · 請核對內容\n模型：{saved.Model} · {saved.GeneratedAt.ToLocalTime():g}\n"
                + (saved.Revision != conversation.Revision ? "摘要已過期，來源更新後等待重新生成。\n" : "")
                + $"\n摘要\n{r.Summary}\n\n待辦\n{string.Join("\n", r.Todos.Select(t => "• " + t))}"
                + $"\n\n待確認問題\n{string.Join("\n", r.Questions.Select(t => "• " + t))}\n\n回覆草稿（不會自動送出）\n{r.ReplyDraft}";
        }
        catch (OperationCanceledException) when (_closing) { }
        catch (Exception ex)
        {
            if (generation != _selectionGeneration) return;
            _summary.Text = "Summary could not be read; source archive is unchanged.";
            SetStatus(_aiStatus, InboxMonitor.SafeError(ex), true);
        }
    }

    private async void ClosingAsync(object? sender, FormClosingEventArgs e)
    {
        if (_closing) return;
        e.Cancel = true;
        _closing = true;
        Enabled = false;
        await _stop.CancelAsync();
        try
        {
            if (_monitor is not null) await _monitor.DisposeAsync();
            await _ai.DisposeAsync();
        }
        finally
        {
            _stop.Dispose();
            Close();
        }
    }

    private static string DefaultInbox()
    {
        var downloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");
        var result = SHGetKnownFolderPath(in downloads, 0, IntPtr.Zero, out var pointer);
        try
        {
            var path = result == 0 ? Marshal.PtrToStringUni(pointer) : null;
            return Path.Combine(path ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads"), "WorkAssistant", "Inbox");
        }
        finally { if (pointer != IntPtr.Zero) Marshal.FreeCoTaskMem(pointer); }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHGetKnownFolderPath(in Guid rfid, uint flags, IntPtr token, out IntPtr path);
}