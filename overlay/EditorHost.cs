using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using MRAkdown;

namespace Dwarfwatch.Overlay;

// The File panel in the app (the page calls it the editor): MRAkdown, run in a frame of the page. Its core (compiled in from external/MRAkdown) serves its
// page and its note API on a host name only this WebView knows, as MRAkdown's own window does. Its page talks to a
// host through window.chrome.webview; in the frame, a small script added to the page (BridgeScript) sends that to
// the Dwarfwatch page instead, which passes it on here as { type: "mrakdown", msg } and back the same way.
sealed partial class OverlayForm
{
    const string EditorOrigin = "https://mrakdown.dwarfwatch";
    bool _editorDirty;       // the editor has edits not saved yet (it says so with "dirty")
    bool _editorClosing;     // closing the window waits for the editor to save or give up

    void InitEditor(CoreWebView2 core)
    {
        // With the request sources: the older two-argument filter doesn't see requests made in iframes, and the
        // editor is one.
        core.AddWebResourceRequestedFilter(EditorOrigin + "/*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += OnEditorResource;
        Roots.Changed += root => PostEditor(new { type = "changed", root = root.Id });
    }

    void PostEditor(object msg) =>
        _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "mrakdown", msg }));

    async void OnEditorResource(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var request = e.Request;
        if (!request.Uri.StartsWith(EditorOrigin + "/", StringComparison.OrdinalIgnoreCase)) return;
        var uri = new Uri(request.Uri);
        if (uri.AbsolutePath == "/__dwarfwatch/bridge.js")
        {
            e.Response = EditorResponse(PageResponse.Ok(Encoding.UTF8.GetBytes(BridgeScript), "text/javascript"));
            return;
        }
        var pending = NoteServer.HandleAsync(request.Method, uri, () => ReadBody(request));
        var deferral = pending.IsCompleted ? null : e.GetDeferral(); // the tree waits for a folder's first scan
        try
        {
            e.Response = EditorResponse(WithBridge(uri.AbsolutePath, await pending));
        }
        finally
        {
            deferral?.Complete();
        }
    }

    // The page loads the bridge before its own script, and its script takes the bridge as its host.
    static PageResponse WithBridge(string path, PageResponse r)
    {
        if (r.Status != 200) return r;
        if (path == "/")
        {
            var html = Encoding.UTF8.GetString(r.Body);
            html = html.Replace("<script defer src=\"/__app/app.js\">", "<script src=\"/__dwarfwatch/bridge.js\"></script>\n  <script defer src=\"/__app/app.js\">");
            return r with { Body = Encoding.UTF8.GetBytes(html) };
        }
        if (path == "/__app/app.js")
        {
            var js = Encoding.UTF8.GetString(r.Body);
            js = js.Replace("const hostBridge = window.chrome?.webview ??", "const hostBridge = window.dwarfwatchHost ?? window.chrome?.webview ??");
            return r with { Body = Encoding.UTF8.GetBytes(js) };
        }
        return r;
    }

    // In the frame, before MRAkdown's own script: its host messages go to the Dwarfwatch page (its origin is
    // ?host=), and what the page sends back for MRAkdown comes in as { mrakdown: msg }. It looks like Dwarfwatch
    // (dark, its colours and amber accent); its folder panel is left out (Dwarfwatch's Folder panel picks the
    // files); and its settings keep only the keyboard shortcuts, as saving is set in Dwarfwatch's settings: given
    // in the address (?autosave=1|0&disk=ask|keep|take) and, when changed, as { dwarfwatch: { autoSave, diskChange } }.
    // (Those are MRAkdown's own stored settings, and setAutoSave its function, in web/app.js.)
    const string BridgeScript = """
        (() => {
          const params = new URLSearchParams(location.search);
          document.documentElement.dataset.theme = 'dark';
          const style = document.createElement('style');
          style.textContent = [
            '#sidebar, #resizer, #show-side, .toggle-side { display: none !important; }',
            ':root:root { color-scheme: dark; --bg: #17120e; --bg-side: #1b1511; --text: #f3e9dc; --muted: #b3a594; --faint: #8a7d6e;',
            '  --border: #3a2e24; --code-bg: #120e0b; --accent-light: #c8962c; --accent-dark: #c8962c; }',
            '#settings > :not(:nth-last-child(-n+2)) { display: none !important; }',
          ].join('\n');
          document.head.append(style);
          const settings = (s) => {
            try {
              if (['ask', 'keep', 'take'].includes(s.diskChange)) localStorage.setItem('diskChange', JSON.stringify(s.diskChange));
              if (typeof s.autoSave === 'boolean') {
                localStorage.setItem('autoSave', JSON.stringify(s.autoSave));
                if (typeof window.setAutoSave === 'function') window.setAutoSave(s.autoSave); // once its script runs
              }
              localStorage.setItem('theme', JSON.stringify('dark'));
            } catch { /* storage unavailable: its defaults */ }
          };
          settings({ autoSave: params.get('autosave') === '1', diskChange: params.get('disk') || 'ask' });
          const host = params.get('host') || '';
          const listeners = [];
          window.addEventListener('message', (e) => {
            if (e.source !== window.parent || e.origin !== host || !e.data) return;
            if (e.data.dwarfwatch) { settings(e.data.dwarfwatch); return; }
            if (!e.data.mrakdown) return;
            for (const fn of listeners) fn({ data: e.data.mrakdown });
          });
          window.dwarfwatchHost = {
            postMessage: (msg) => window.parent.postMessage({ mrakdown: msg }, host),
            addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
          };
        })();
        """;

    static byte[] ReadBody(CoreWebView2WebResourceRequest request)
    {
        if (request.Content is null) return [];
        using var ms = new MemoryStream();
        request.Content.CopyTo(ms);
        return ms.ToArray();
    }

    CoreWebView2WebResourceResponse EditorResponse(PageResponse r) =>
        _web.CoreWebView2.Environment.CreateWebResourceResponse(
            new MemoryStream(r.Body), r.Status, r.Status == 200 ? "OK" : "Error",
            $"Content-Type: {r.ContentType}; charset=utf-8\r\nCache-Control: no-store");

    // The page asks for a folder to open in the editor: MRAkdown's id for it.
    void EditorRoot(JsonElement m)
    {
        var folder = m.TryGetProperty("folder", out var f) ? f.GetString() : null;
        var seq = m.TryGetProperty("seq", out var s) ? s.GetInt32() : 0;
        if (string.IsNullOrEmpty(folder) || !Directory.Exists(folder))
        {
            _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "editor-root", seq, error = "That folder is not there." }));
            return;
        }
        var root = Roots.Get(folder);
        _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "editor-root", seq, root = root.Id, rootName = root.Name }));
    }

    // What MRAkdown's page asks of its host, answered as its own window does (MainForm.cs in MRAkdown.Windows);
    // what only makes sense for a window of its own (more windows, dragging tabs out, the title bar) is left out.
    void OnEditorMessage(JsonElement m)
    {
        string? Str(string name) => m.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        void Reply(object? value) => PostEditor(new { type = "reply", id = m.GetProperty("id").GetInt32(), value });
        switch (Str("type"))
        {
            case "askSave":
                Reply(MessageBox.Show(this, $"Do you want to save \"{Str("title")}\"?", "Dwarfwatch",
                    MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question) switch
                {
                    DialogResult.Yes => "yes",
                    DialogResult.No => "no",
                    _ => "cancel",
                });
                break;
            case "confirm":
                Reply(MessageBox.Show(this, Str("message"), Str("title") ?? "Dwarfwatch",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes);
                break;
            case "saveAs":
                Reply(SaveNewNote(Str("root"), Str("text") ?? "", Str("name")));
                break;
            case "open": // a web link in a note: in your browser
                if (Uri.TryCreate(Str("url"), UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https" or "mailto")
                    Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
                break;
            case "openFile": // a link to a file it can't show: with its own app
                if (Roots.Find(Str("root"))?.FullPath(Str("path") ?? "") is { } full && File.Exists(full))
                    Process.Start(new ProcessStartInfo(full) { UseShellExecute = true });
                break;
            case "openFileDialog":
                using (var dialog = new OpenFileDialog
                {
                    Title = "Open file",
                    Filter = "All files (*.*)|*.*|Markdown files (*.md)|*.md;*.markdown|Text files (*.txt)|*.txt",
                    Multiselect = true,
                    InitialDirectory = Roots.Find(Str("root"))?.Root ?? "",
                })
                {
                    if (dialog.ShowDialog(this) != DialogResult.OK) break;
                    foreach (var file in dialog.FileNames)
                    {
                        var root = Roots.ForFile(file);
                        PostEditor(new { type = "openTab", root = root.Id, rootName = root.Name, path = Path.GetRelativePath(root.Root, file).Replace('\\', '/') });
                    }
                }
                break;
            case "openFolder":
                using (var dialog = new FolderBrowserDialog { Description = "Choose a folder", UseDescriptionForTitle = true })
                {
                    if (dialog.ShowDialog(this) != DialogResult.OK) break;
                    var root = Roots.Get(dialog.SelectedPath);
                    PostEditor(new { type = "openFolder", root = root.Id, rootName = root.Name });
                }
                break;
            case "dragOut": // no other windows to drop a tab on: it stays
                PostEditor(new { type = "dragOutResult", id = m.GetProperty("id").GetInt32(), moved = false });
                break;
            case "dirty":
                _editorDirty = m.GetProperty("value").GetBoolean();
                break;
            case "closeReady": // saved (or given up) when the window closes: close it now
                _editorDirty = false;
                if (_editorClosing) Close();
                break;
            case "closeCancelled":
                _editorClosing = false;
                break;
        }
    }

    object? SaveNewNote(string? rootId, string text, string? suggestedName)
    {
        var root = Roots.Find(rootId);
        using var dialog = new SaveFileDialog
        {
            Title = "Save file",
            Filter = "Markdown files (*.md)|*.md",
            DefaultExt = "md",
            AddExtension = true,
            OverwritePrompt = true,
            FileName = string.IsNullOrWhiteSpace(suggestedName) ? "Untitled.md" : suggestedName + ".md",
            InitialDirectory = root?.Root ?? Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments),
        };
        if (dialog.ShowDialog(this) != DialogResult.OK) return null;
        try
        {
            return Roots.SaveNewNote(root, dialog.FileName, text);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            MessageBox.Show(this, $"Could not save the file.\n\n{ex.Message}", "Dwarfwatch", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return null;
        }
    }

    // Closing the window with edits not saved: the editor saves them (or asks) first, then says closeReady.
    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (_editorDirty && !_editorClosing && _web.CoreWebView2 is not null && e.CloseReason != CloseReason.WindowsShutDown)
        {
            e.Cancel = true;
            _editorClosing = true;
            PostEditor(new { type = "saveAndClose" });
            return;
        }
        base.OnFormClosing(e);
    }
}
