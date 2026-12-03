using System.Text;
using System.Text.Json;

namespace Dwarfwatch.Overlay;

// The page's Terminal panels: each is a shell in a pseudo console here (ConPtyTerminal), by the panel's id. The page
// sends "term-open" (id, cwd, cols, rows), "term-input" (what was typed), "term-resize" and "term-close", and
// "term-reset" when it (re)loads, which ends any left from before; what the shells write goes back as
// "term-output" (batched, at most every TermFlushMs) and "term-exit". Only the Dwarfwatch page can ask: messages
// come from the WebView's top document, which only ever shows our own page; anything else is ignored.
sealed partial class OverlayForm
{
    const int TermFlushMs = 16;
    readonly Dictionary<string, ConPtyTerminal> _terms = new();
    readonly Dictionary<string, StringBuilder> _termOut = new(); // output not sent yet, by id (filled on the shells' threads)
    readonly System.Windows.Forms.Timer _termFlush = new() { Interval = TermFlushMs };
    bool _termsInit;

    void InitTerminals()
    {
        if (_termsInit) return;
        _termsInit = true;
        _termFlush.Tick += (_, _) => FlushTerminals();
        FormClosed += (_, _) => EndTerminals();
    }

    void OnTerminalMessage(string type, JsonElement m, string source)
    {
        if (!source.StartsWith(Origin + "/", StringComparison.OrdinalIgnoreCase)) return; // our page only
        InitTerminals();
        string? Str(string name) => m.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        short Num(string name, short fallback) => m.TryGetProperty(name, out var v) && v.TryGetInt32(out var n) ? (short)Math.Clamp(n, 1, 1000) : fallback;
        var id = Str("id") ?? "";
        switch (type)
        {
            case "term-open":
                if (id.Length == 0 || _terms.ContainsKey(id)) return;
                var cwd = Str("cwd");
                if (string.IsNullOrEmpty(cwd) || !Directory.Exists(cwd)) cwd = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                try
                {
                    var term = ConPtyTerminal.Start(ConPtyTerminal.DefaultShell(), cwd, Num("cols", 80), Num("rows", 24));
                    term.Output += text => { lock (_termOut) { (_termOut.TryGetValue(id, out var sb) ? sb : _termOut[id] = new StringBuilder()).Append(text); } };
                    term.Exited += code => BeginInvoke(() => TerminalExited(id, term, code));
                    _terms[id] = term;
                    _termFlush.Start();
                }
                catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or IOException)
                {
                    PostTerminal(new { type = "term-exit", id, code = -1, error = ex.Message });
                }
                break;
            case "term-input":
                if (_terms.TryGetValue(id, out var t) && Str("data") is { } data) t.Write(data);
                break;
            case "term-resize":
                if (_terms.TryGetValue(id, out var r)) r.Resize(Num("cols", 80), Num("rows", 24));
                break;
            case "term-close":
                if (_terms.Remove(id, out var c)) { c.Dispose(); lock (_termOut) _termOut.Remove(id); }
                break;
            case "term-reset": // the page (re)loaded: whatever it had open before is gone with it
                EndTerminals();
                break;
        }
    }

    void FlushTerminals()
    {
        List<(string id, string text)> batch;
        lock (_termOut)
        {
            batch = _termOut.Where(p => p.Value.Length > 0).Select(p => (p.Key, p.Value.ToString())).ToList();
            foreach (var sb in _termOut.Values) sb.Clear();
        }
        foreach (var (id, text) in batch) PostTerminal(new { type = "term-output", id, data = text });
        if (_terms.Count == 0) _termFlush.Stop();
    }

    void TerminalExited(string id, ConPtyTerminal term, int code)
    {
        if (!_terms.TryGetValue(id, out var current) || current != term) return; // closed meanwhile
        FlushTerminals(); // its last words first
        _terms.Remove(id);
        term.Dispose();
        lock (_termOut) _termOut.Remove(id);
        PostTerminal(new { type = "term-exit", id, code });
    }

    void EndTerminals()
    {
        foreach (var t in _terms.Values) t.Dispose();
        _terms.Clear();
        lock (_termOut) _termOut.Clear();
    }

    void PostTerminal(object msg) => _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(msg));
}
