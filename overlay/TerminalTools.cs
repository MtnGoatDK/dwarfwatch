using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Dwarfwatch.Overlay;

// Claude's terminal tools (terminal_read, terminal_run) for the sessions Dwarfwatch runs: the MCP server the
// Claude CLI starts for them (terminal-mcp.js) asks here, on a named pipe, and this asks the page, which has the
// terminals' screens (the "term-tool" handler in index.html), and passes its answer back.
//
// The pipe only takes connections from this Windows user (PipeOptions.CurrentUserOnly), and each request must
// carry a secret made fresh at every start. Its name and that secret are in terminal-tools.json in the data
// folder, which only this user can read, and which goes when the app closes.
sealed partial class OverlayForm
{
    static readonly string ToolsFile = Path.Combine(DataDir, "terminal-tools.json");
    const int ToolRequestMax = 64 * 1024;
    string _pipeName = "", _pipeSecret = "";
    readonly Dictionary<int, TaskCompletionSource<(bool ok, string text)>> _toolWaits = new();
    int _toolSeq;

    void InitTerminalTools()
    {
        _pipeName = $"dwarfwatch-terminals-{Environment.ProcessId}";
        _pipeSecret = Convert.ToHexString(RandomNumberGenerator.GetBytes(24));
        var info = JsonSerializer.Serialize(new { pipe = @"\\.\pipe\" + _pipeName, secret = _pipeSecret });
        try
        {
            Directory.CreateDirectory(DataDir);
            File.WriteAllText(ToolsFile, info);
        }
        catch (IOException) { return; } // no tools then; the terminals still work
        FormClosed += (_, _) =>
        {
            try { if (File.Exists(ToolsFile) && File.ReadAllText(ToolsFile) == info) File.Delete(ToolsFile); }
            catch (IOException) { }
        };
        _ = Task.Run(ServeToolPipe);
    }

    async Task ServeToolPipe()
    {
        while (!IsDisposed)
        {
            NamedPipeServerStream pipe;
            try
            {
                pipe = new NamedPipeServerStream(_pipeName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                await pipe.WaitForConnectionAsync();
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException or UnauthorizedAccessException)
            {
                await Task.Delay(1000);
                continue;
            }
            _ = Task.Run(() => AnswerToolPipe(pipe));
        }
    }

    // One request per connection: a line of JSON { secret, tool, session, cwd, ... }, and one line back:
    // { ok, text, image? } (a screenshot, base64).
    async Task AnswerToolPipe(NamedPipeServerStream pipe)
    {
        await using var _ = pipe;
        try
        {
            var line = await ReadLineAsync(pipe);
            var (ok, text, image) = line is null ? (false, "No request.", null) : await AskPageForTool(line);
            var answer = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { ok, text, image }) + "\n");
            await pipe.WriteAsync(answer);
            await pipe.FlushAsync();
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or JsonException) { /* the caller went */ }
    }

    static async Task<string?> ReadLineAsync(Stream s)
    {
        var buf = new List<byte>();
        var one = new byte[1];
        using var cut = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (buf.Count < ToolRequestMax)
        {
            if (await s.ReadAsync(one, cut.Token) == 0) break;
            if (one[0] == (byte)'\n') return Encoding.UTF8.GetString(buf.ToArray());
            buf.Add(one[0]);
        }
        return null;
    }

    async Task<(bool ok, string text, string? image)> AskPageForTool(string line)
    {
        using var doc = JsonDocument.Parse(line);
        var m = doc.RootElement;
        string Str(string name) => m.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
        int Num(string name) => m.TryGetProperty(name, out var v) && v.TryGetInt32(out var n) ? n : 0;
        if (!CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(Str("secret")), Encoding.UTF8.GetBytes(_pipeSecret)))
            return (false, "Not allowed.", null);
        var tool = Str("tool");
        if (tool.StartsWith("browser_")) return await BrowserToolAsync(tool, m.Clone()); // the Browser panels' (BrowserTools.cs)
        if (tool is not ("read" or "run")) return (false, "Unknown tool.", null);
        var timeout = Math.Clamp(Num("timeout") is > 0 and var t ? t : 60, 1, 600);
        var wait = new TaskCompletionSource<(bool, string)>(TaskCreationOptions.RunContinuationsAsynchronously);
        var asked = await InvokeAsync(() =>
        {
            if (_web.CoreWebView2 is null) return false;
            var id = ++_toolSeq;
            _toolWaits[id] = wait;
            _web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new
            {
                type = "term-tool", reqId = id, tool, session = Str("session"), cwd = Str("cwd"),
                lines = Num("lines"), command = Str("command"), timeout,
            }));
            _ = Task.Delay(TimeSpan.FromSeconds(timeout + 30)).ContinueWith(_ => BeginInvoke(() =>
            {
                if (_toolWaits.Remove(id, out var w)) w.TrySetResult((false, "Dwarfwatch's page didn't answer. Is the overlay showing it?"));
            }));
            return true;
        });
        if (!asked) return (false, "Dwarfwatch's page isn't loaded.", null);
        var (ok, text) = await wait.Task;
        return (ok, text, null);
    }

    // the page's answer to a "term-tool" request
    void OnTerminalToolResult(JsonElement m, string source)
    {
        if (!source.StartsWith(Origin + "/", StringComparison.OrdinalIgnoreCase)) return;
        if (!m.TryGetProperty("reqId", out var r) || !r.TryGetInt32(out var id) || !_toolWaits.Remove(id, out var wait)) return;
        var ok = m.TryGetProperty("ok", out var o) && o.ValueKind == JsonValueKind.True;
        var text = m.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() ?? "" : "";
        wait.TrySetResult((ok, text));
    }
}
