using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace WorkAssistant.Desktop;

internal sealed record AttachmentDto
{
    public required string Url { get; init; }
    public required string Label { get; init; }
    public required string Kind { get; init; }
}

internal sealed record MessageDto
{
    public required string Id { get; init; }
    public required string Author { get; init; }
    public required string AuthorId { get; init; }
    public required string Timestamp { get; init; }
    public required string Text { get; init; }
    public required string Type { get; init; }
    public required string Version { get; init; }
    public required bool Edited { get; init; }
    public required bool Deleted { get; init; }
    public required List<AttachmentDto> Attachments { get; init; }
    public required List<string> Warnings { get; init; }
}

internal sealed record BatchDto
{
    public required int Schema { get; init; }
    public required string Account { get; init; }
    public required string ConversationId { get; init; }
    public required string Title { get; init; }
    public required string ScannedAt { get; init; }
    public required List<string> Warnings { get; init; }
    public required List<MessageDto> Messages { get; init; }
}

internal sealed record MessageRevision(DateTimeOffset ObservedAt, MessageDto Message);
internal sealed record ArchivedMessage(string Id, List<MessageRevision> Versions)
{
    [JsonIgnore]
    public MessageDto Latest => Versions.OrderByDescending(v => v.ObservedAt)
        .ThenByDescending(v => JsonData.Hash(v.Message), StringComparer.Ordinal).First().Message;
}

internal sealed record Conversation(string Account, string ConversationId, string Title,
    DateTimeOffset ScannedAt, List<string> Warnings, List<ArchivedMessage> Messages)
{
    [JsonIgnore] public string Key => Account + "\n" + ConversationId;
    [JsonIgnore] public string Revision => JsonData.Hash(new
    {
        Title,
        Messages = Messages.Select(m => m.Latest).OrderBy(m => m.Id, StringComparer.Ordinal)
    });
    public override string ToString() => $"{Title}  ·  {Messages.Count} messages  ·  {Account[..8]}…";
}

internal sealed record ArchiveDto(int Schema, List<Conversation> Conversations);
internal sealed record Settings(string? Inbox = null, bool AiEnabled = false,
    string Model = "qwen3:4b", bool Autostart = false);

internal static class JsonData
{
    public const int MaxBatchBytes = 4 * 1024 * 1024;
    public const int MaxArchiveBytes = 128 * 1024 * 1024;
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        PropertyNameCaseInsensitive = false,
        MaxDepth = 32
    };

    public static string Hash<T>(T value) => Convert.ToHexStringLower(
        SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(value, Options)));

    public static async Task<byte[]> ReadBoundedAsync(string path, int limit, CancellationToken ct)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read,
            FileShare.Read, 65536, FileOptions.Asynchronous | FileOptions.SequentialScan);
        if (stream.Length > limit) throw new InvalidDataException($"File exceeds the {limit / 1024} KiB limit.");
        using var output = new MemoryStream();
        var buffer = new byte[65536];
        int read;
        while ((read = await stream.ReadAsync(buffer, ct)) != 0)
        {
            if (output.Length + read > limit) throw new InvalidDataException("File grew beyond its size limit.");
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    public static async Task WriteAtomicAsync<T>(string path, T value, int limit, CancellationToken ct)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(value, Options);
        if (bytes.Length > limit) throw new InvalidDataException("Local file reached its storage limit; existing data was preserved.");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var staging = path + "." + Guid.NewGuid().ToString("N") + ".pending";
        try
        {
            await using (var file = new FileStream(staging, FileMode.CreateNew, FileAccess.Write,
                FileShare.None, 65536, FileOptions.WriteThrough | FileOptions.Asynchronous))
            {
                await file.WriteAsync(bytes, ct);
                await file.FlushAsync(ct);
                file.Flush(true);
            }
            ct.ThrowIfCancellationRequested();
            if (File.Exists(path)) File.Replace(staging, path, null);
            else File.Move(staging, path);
        }
        finally
        {
            if (File.Exists(staging)) File.Delete(staging);
        }
    }

    public static T Deserialize<T>(byte[] bytes) => JsonSerializer.Deserialize<T>(bytes, Options)
        ?? throw new InvalidDataException("JSON must not be null.");

    public static void Text(string? value, int max, string field, bool empty = true)
    {
        if (value is null || value.Length > max || (!empty && string.IsNullOrWhiteSpace(value))
            || value.Any(c => char.IsControl(c) && c is not '\n' and not '\r' and not '\t'))
            throw new InvalidDataException($"Invalid {field} (maximum {max} characters).");
    }

    public static DateTimeOffset Timestamp(string? value, string field)
    {
        if (value is null || value.Length > 40
            || !Regex.IsMatch(value, @"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]\d{2}:\d{2})$", RegexOptions.CultureInvariant)
            || !DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.None, out var parsed))
            throw new InvalidDataException($"Invalid ISO timestamp: {field}.");
        return parsed;
    }

    public static void Identity(string? account, string? conversationId)
    {
        if (account is null || !Regex.IsMatch(account,
            @"^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}\.[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$", RegexOptions.CultureInvariant))
            throw new InvalidDataException("Account must be a uuid.uuid identifier.");
        if (conversationId is null || conversationId.Length > 1024
            || !Regex.IsMatch(conversationId, @"^(19:[a-zA-Z0-9_.@:-]+|48:notes)$", RegexOptions.CultureInvariant))
            throw new InvalidDataException("Invalid Teams conversation ID.");
    }

    public static void Warnings(List<string>? warnings)
    {
        if (warnings is null || warnings.Count > 100) throw new InvalidDataException("Invalid warnings list.");
        foreach (var warning in warnings) Text(warning, 2048, "warning");
    }

    public static void Message(MessageDto? m)
    {
        if (m is null) throw new InvalidDataException("Null message.");
        Text(m.Id, 512, "message ID", false);
        if (m.Id.Any(char.IsWhiteSpace)) throw new InvalidDataException("Message ID contains whitespace.");
        Text(m.Author, 1024, "author");
        Text(m.AuthorId, 1024, "author ID");
        Text(m.Timestamp, 256, "message timestamp");
        Warnings(m.Warnings);
        if (!m.Warnings.Contains("TIMESTAMP_NOT_ISO")) Timestamp(m.Timestamp, "message timestamp");
        Text(m.Text, 200000, "message text");
        Text(m.Version, 256, "version", false);
        if (m.Type != "dom") throw new InvalidDataException("Message type must be dom.");
        if (m.Attachments is null || m.Attachments.Count > 100) throw new InvalidDataException("Invalid attachments list.");
        foreach (var a in m.Attachments)
        {
            if (a is null) throw new InvalidDataException("Null attachment.");
            Text(a.Url, 8192, "attachment URL");
            Text(a.Label, 2048, "attachment label");
            Text(a.Kind, 128, "attachment kind");
            if (a.Url.Length != 0 && (!Uri.TryCreate(a.Url, UriKind.Absolute, out var uri)
                || (uri.Scheme != "https" && uri.Scheme != "http") || uri.UserInfo.Length != 0))
                throw new InvalidDataException("Attachment URL must be empty or HTTP(S), without credentials.");
        }
    }

    public static void Batch(BatchDto b)
    {
        if (b.Schema != 1) throw new InvalidDataException("Unsupported batch schema.");
        Identity(b.Account, b.ConversationId);
        Text(b.Title, 1024, "title");
        Timestamp(b.ScannedAt, "scannedAt");
        Warnings(b.Warnings);
        if (b.Messages is null || b.Messages.Count > 2000) throw new InvalidDataException("Batch exceeds 2000 messages.");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in b.Messages)
        {
            Message(m);
            if (!ids.Add(m.Id)) throw new InvalidDataException("Duplicate message ID within one batch.");
        }
    }

    public static string ApproveInbox(string path)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        if (!string.Equals(Path.GetFileName(full), "Inbox", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(Path.GetFileName(Path.GetDirectoryName(full)), "WorkAssistant", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Select only the browser's WorkAssistant\\Inbox folder, not the Downloads folder or a parent.");
        EnsureNoReparse(full);
        return full;
    }

    public static void EnsureNoReparse(string path)
    {
        for (var current = Path.GetFullPath(path); !string.IsNullOrEmpty(current); current = Path.GetDirectoryName(current))
            if ((File.Exists(current) || Directory.Exists(current))
                && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("Inbox paths must not contain symbolic links or junctions.");
    }
}

internal sealed class ArchiveStore(string root)
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private ArchiveDto _archive = new(1, []);
    private bool _loaded;
    public string Root { get; } = Path.GetFullPath(root);
    private string ArchivePath => Path.Combine(Root, "archive.json");

    public async Task LoadAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct);
        try
        {
            _loaded = false;
            var candidate = File.Exists(ArchivePath)
                ? JsonData.Deserialize<ArchiveDto>(await JsonData.ReadBoundedAsync(ArchivePath, JsonData.MaxArchiveBytes, ct))
                : new ArchiveDto(1, []);
            ValidateArchive(candidate);
            _archive = candidate;
            _loaded = true;
        }
        finally { _gate.Release(); }
    }

    private static void ValidateArchive(ArchiveDto archive)
    {
        if (archive.Schema != 1 || archive.Conversations is null || archive.Conversations.Count > 10000)
            throw new InvalidDataException("Invalid local archive; it will not be overwritten.");
        var keys = new HashSet<string>(StringComparer.Ordinal);
        var total = 0;
        foreach (var c in archive.Conversations)
        {
            if (c is null) throw new InvalidDataException("Null archived conversation.");
            JsonData.Identity(c.Account, c.ConversationId);
            if (c.Account != c.Account.ToLowerInvariant() || !keys.Add(c.Key) || c.ScannedAt == default)
                throw new InvalidDataException("Duplicate/noncanonical archive identity or invalid observation time.");
            JsonData.Text(c.Title, 1024, "archived title");
            JsonData.Warnings(c.Warnings);
            if (c.Messages is null || (total += c.Messages.Count) > 250000) throw new InvalidDataException("Invalid archive message count.");
            var ids = new HashSet<string>(StringComparer.Ordinal);
            foreach (var m in c.Messages)
            {
                if (m is null || !ids.Add(m.Id) || m.Versions is null || m.Versions.Count is < 1 or > 1000)
                    throw new InvalidDataException("Invalid archived message versions.");
                foreach (var v in m.Versions)
                {
                    if (v is null || v.ObservedAt == default) throw new InvalidDataException("Invalid archived revision/time.");
                    JsonData.Message(v.Message);
                    if (v.Message.Id != m.Id) throw new InvalidDataException("Archived message identity mismatch.");
                }
            }
        }
    }

    public async Task<bool> ImportAsync(string path, string approvedInbox, CancellationToken ct = default)
    {
        var inbox = JsonData.ApproveInbox(approvedInbox);
        var full = Path.GetFullPath(path);
        if (!full.StartsWith(inbox + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(Path.GetExtension(full), ".json", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Only JSON files inside the approved Inbox can be imported.");
        JsonData.EnsureNoReparse(full);
        var batch = JsonData.Deserialize<BatchDto>(await JsonData.ReadBoundedAsync(full, JsonData.MaxBatchBytes, ct));
        JsonData.Batch(batch);
        var account = batch.Account.ToLowerInvariant();
        var observed = JsonData.Timestamp(batch.ScannedAt, "scannedAt");
        await _gate.WaitAsync(ct);
        try
        {
            if (!_loaded) throw new InvalidOperationException("Archive is not loaded; import is blocked to preserve existing data.");
            var original = _archive.Conversations.FirstOrDefault(c => c.Account == account && c.ConversationId == batch.ConversationId);
            var messages = original?.Messages.Select(m => m with { Versions = [.. m.Versions] }).ToList() ?? [];
            var byId = messages.ToDictionary(m => m.Id, StringComparer.Ordinal);
            var changed = original is null || observed > original.ScannedAt;
            foreach (var incoming in batch.Messages)
            {
                if (!byId.TryGetValue(incoming.Id, out var message))
                {
                    message = new(incoming.Id, []);
                    messages.Add(message);
                    byId.Add(incoming.Id, message);
                }
                var hash = JsonData.Hash(incoming);
                var existingIndex = message.Versions.FindIndex(v => JsonData.Hash(v.Message) == hash);
                if (existingIndex < 0)
                {
                    message.Versions.Add(new(observed, incoming));
                    changed = true;
                }
                else if (observed > message.Versions[existingIndex].ObservedAt)
                {
                    message.Versions[existingIndex] = new(observed, incoming);
                    changed = true;
                }
            }
            var newer = original is null || observed > original.ScannedAt;
            if (newer && original is not null && (original.Title != batch.Title
                || !original.Warnings.SequenceEqual(batch.Warnings))) changed = true;
            if (!changed) return false;
            var conversation = new Conversation(account, batch.ConversationId,
                newer ? batch.Title : original!.Title,
                newer ? observed : original!.ScannedAt,
                newer ? batch.Warnings : original!.Warnings, messages);
            var all = _archive.Conversations.Where(c => c.Key != conversation.Key).ToList();
            all.Add(conversation);
            var candidate = new ArchiveDto(1, all);
            ValidateArchive(candidate);
            await JsonData.WriteAtomicAsync(ArchivePath, candidate, JsonData.MaxArchiveBytes, ct);
            _archive = candidate;
            return true;
        }
        finally { _gate.Release(); }
    }

    public async Task<List<Conversation>> SnapshotAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct);
        try { return _archive.Conversations.OrderByDescending(c => c.ScannedAt).ToList(); }
        finally { _gate.Release(); }
    }
}

internal sealed class InboxMonitor : IAsyncDisposable
{
    private readonly ArchiveStore _store;
    private readonly string _inbox;
    private readonly FileSystemWatcher _watcher;
    private readonly SemaphoreSlim _wake = new(0, 1);
    private readonly CancellationTokenSource _stop = new();
    private readonly Dictionary<string, (long Length, DateTime Stamp)> _done = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, (int Attempts, DateTime Retry)> _failed = new(StringComparer.OrdinalIgnoreCase);
    private readonly Task _worker;
    public event Action? Changed;
    public event Action<string, bool>? Status;

    public InboxMonitor(ArchiveStore store, string inbox)
    {
        _store = store;
        _inbox = JsonData.ApproveInbox(inbox);
        Directory.CreateDirectory(_inbox);
        _watcher = new FileSystemWatcher(_inbox, "*.json")
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.DirectoryName
        };
        _watcher.Created += (_, _) => Wake();
        _watcher.Changed += (_, _) => Wake();
        _watcher.Renamed += (_, _) => Wake();
        _watcher.Error += (_, _) => { Status?.Invoke("Inbox watcher overflow/unavailable; periodic reconciliation remains active.", true); Wake(); };
        _watcher.EnableRaisingEvents = true;
        _worker = Task.Run(LoopAsync);
    }

    public void Wake() { try { _wake.Release(); } catch (SemaphoreFullException) { } }

    private async Task LoopAsync()
    {
        var ct = _stop.Token;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(750, ct);
                    var changed = false;
                    var errors = 0;
                    var files = Directory.EnumerateFiles(_inbox, "*.json", new EnumerationOptions
                    {
                        RecurseSubdirectories = true,
                        AttributesToSkip = FileAttributes.ReparsePoint,
                        IgnoreInaccessible = false,
                        MaxRecursionDepth = 8
                    });
                    foreach (var path in files)
                    {
                        ct.ThrowIfCancellationRequested();
                        if (_failed.TryGetValue(path, out var failure) && failure.Retry > DateTime.UtcNow) { errors++; continue; }
                        try
                        {
                            var file = new FileInfo(path);
                            var signature = (file.Length, file.LastWriteTimeUtc);
                            if (_done.TryGetValue(path, out var previous) && previous == signature) continue;
                            changed |= await _store.ImportAsync(path, _inbox, ct);
                            _done[path] = signature;
                            _failed.Remove(path);
                        }
                        catch (Exception ex) when (ex is not OperationCanceledException)
                        {
                            errors++;
                            var attempts = Math.Min(failure.Attempts + 1, 5);
                            _failed[path] = (attempts, DateTime.UtcNow.AddMinutes(Math.Min(15, Math.Pow(2, attempts - 1))));
                            Status?.Invoke($"Import rejected ({Path.GetFileName(path)}): {SafeError(ex)}", true);
                        }
                    }
                    if (changed) Changed?.Invoke();
                    Status?.Invoke($"Inbox monitored locally · {_done.Count} accepted files · {errors} pending errors · reconciles every 30 s", errors != 0);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    Status?.Invoke("Inbox reconciliation failed: " + SafeError(ex), true);
                }
                await _wake.WaitAsync(TimeSpan.FromSeconds(30), ct);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
    }

    public static string SafeError(Exception ex) => ex switch
    {
        JsonException => "Invalid or incomplete JSON/schema; source and archive were preserved.",
        IOException => "Local file I/O failed; check access, available space, and file completion.",
        UnauthorizedAccessException => "Access denied to a required local resource.",
        InvalidDataException or InvalidOperationException => ex.Message,
        _ => "Unexpected local processing error (" + ex.GetType().Name + ")."
    };

    public async ValueTask DisposeAsync()
    {
        _watcher.Dispose();
        await _stop.CancelAsync();
        await _worker;
        _stop.Dispose();
        _wake.Dispose();
    }
}