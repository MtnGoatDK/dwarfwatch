using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace Dwarfwatch.Overlay;

// Claude's browser tools, for the sessions Dwarfwatch runs (terminal-mcp.js offers them, and asks here over the
// same pipe as the terminal tools): each session has its own Browser panel (BrowserPanels.cs), opened the first time
// it asks. They are answered here, with the WebView's own calls: Navigate, ExecuteScriptAsync (the page's text and
// its buttons, links and fields, each with a ref), CapturePreviewAsync (a screenshot) and the DevTools protocol for
// input and for a file field's file (CallDevToolsProtocolMethodAsync: no debugging port is opened). You see each
// step in the panel, and are asked there before a file of yours goes into a page (AskForFile).
sealed partial class OverlayForm
{
    const int ClaudeGraceMs = 3000; // navigations this long after an action are still its doing

    async Task<(bool ok, string text, string? image)> BrowserToolAsync(string tool, JsonElement m)
    {
        if (!_browserToolsOn) return (false, "The browser tools are turned off in Dwarfwatch's Settings.", null);
        string Str(string name) => m.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
        double Num(string name) => m.TryGetProperty(name, out var v) && v.TryGetDouble(out var d) ? d : double.NaN;
        var session = Str("session");
        if (session.Length == 0) return (false, "This tool only works in sessions Dwarfwatch runs.", null);
        var b = await (await InvokeAsync(() => EnsureBrowser(session)));
        if (b?.Core is null) return (false, "Couldn't open a Browser panel for this session. Is the Dwarfwatch window open?", null);
        try
        {
            return await InvokeAsync(async () =>
            {
                var busy = tool switch
                {
                    "browser_navigate" => "Claude is opening a page", "browser_read" => "Claude is reading the page",
                    "browser_screenshot" => "Claude is looking at the page", "browser_click" => "Claude is clicking",
                    "browser_type" => "Claude is typing", "browser_key" => "Claude is pressing a key",
                    "browser_upload" => "Claude is attaching a file",
                    "browser_scroll" => "Claude is scrolling", _ => "Claude is waiting for the page",
                };
                PostBrowser(new { type = "web-busy", id = b.Id, text = busy });
                try { return await RunBrowserTool(b, tool, Str, Num); }
                finally { PostBrowser(new { type = "web-busy", id = b.Id, text = "" }); }
            }).Unwrap();
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.Runtime.InteropServices.COMException or JsonException or ArgumentException)
        {
            return (false, "The browser couldn't do that: " + ex.Message, null);
        }
    }

    // The session's browser, its panel opened first when it has none (the page makes the panel, which opens it).
    async Task<BrowserView?> EnsureBrowser(string session)
    {
        var id = BrowserIdOf(session);
        if (_browsers.TryGetValue(id, out var have)) { await have.Ready.Task; PostBrowser(new { type = "web-ensure", session }); return have; }
        if (!_browserWaits.TryGetValue(id, out var wait))
        {
            wait = new TaskCompletionSource<BrowserView?>(TaskCreationOptions.RunContinuationsAsynchronously);
            _browserWaits[id] = wait;
        }
        PostBrowser(new { type = "web-ensure", session });
        var done = await Task.WhenAny(wait.Task, Task.Delay(TimeSpan.FromSeconds(20)));
        _browserWaits.Remove(id);
        return done == wait.Task ? wait.Task.Result : null;
    }

    async Task<(bool, string, string?)> RunBrowserTool(BrowserView b, string tool, Func<string, string> Str, Func<string, double> Num)
    {
        var core = b.Core!;
        switch (tool)
        {
            case "browser_navigate":
            {
                var to = Str("url").Trim();
                b.ClaudeUntil = DateTime.UtcNow.AddSeconds(30);
                if (to is "back" or "forward" or "reload")
                {
                    if (to == "back" && !core.CanGoBack) return (false, "There is no page to go back to.", null);
                    if (to == "forward" && !core.CanGoForward) return (false, "There is no page to go forward to.", null);
                    if (to == "back") core.GoBack(); else if (to == "forward") core.GoForward(); else core.Reload();
                }
                else
                {
                    if (AddressOf(to) is not { } uri) return (false, $"\"{Clip(to, 200)}\" isn't a web address.", null);
                    if (BlockedReason(uri) is { } why) return (false, why, null);
                    if (!await AskForSite(b, uri)) return (false, $"The user didn't allow {SiteOf(uri)}, so it wasn't opened.", null);
                    b.ApprovedNext = uri.AbsoluteUri;
                    b.Loading = true;
                    core.Navigate(uri.AbsoluteUri);
                }
                await Settle(b, 30);
                return (true, Where(b), null);
            }
            case "browser_read":
            {
                var max = double.IsNaN(Num("max_chars")) ? 20000 : Math.Clamp((int)Num("max_chars"), 500, 100000);
                using var page = await Script(core, ReadScript.Replace("%MAX%", max.ToString()));
                var r = page.RootElement;
                if (r.ValueKind != JsonValueKind.Object) return (false, "The page couldn't be read.", null);
                var text = r.GetProperty("text").GetString() ?? "";
                var els = r.GetProperty("elements").EnumerateArray().Select(x => x.GetString()).ToList();
                var said = $"{Where(b)}\n\n--- text ---\n{text}{(r.GetProperty("cut").GetBoolean() ? "\n(cut short: ask again with a larger max_chars for more)" : "")}"
                    + $"\n\n--- what can be clicked or typed in (use the ref) ---\n{(els.Count > 0 ? string.Join("\n", els) : "(nothing)")}";
                return (true, said, null);
            }
            case "browser_screenshot":
            {
                using var ms = new MemoryStream();
                await core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Jpeg, ms);
                return (true, Where(b) + "\n(x and y for browser_click are in this picture's pixels)", Convert.ToBase64String(ms.ToArray()));
            }
            case "browser_click":
            {
                b.ClaudeUntil = DateTime.UtcNow.AddSeconds(30);
                var (x, y, what) = await PointOf(b, Str("ref"), Num("x"), Num("y"));
                if (what is null) return (false, NoRef(Str("ref")), null);
                await Cdp(core, "Input.dispatchMouseEvent", new { type = "mouseMoved", x, y });
                await Cdp(core, "Input.dispatchMouseEvent", new { type = "mousePressed", x, y, button = "left", clickCount = 1 });
                await Cdp(core, "Input.dispatchMouseEvent", new { type = "mouseReleased", x, y, button = "left", clickCount = 1 });
                await Settle(b, 15);
                return (true, $"Clicked {what}.\n{Where(b)}", null);
            }
            case "browser_type":
            {
                b.ClaudeUntil = DateTime.UtcNow.AddSeconds(30);
                var text = Str("text");
                var r = Str("ref");
                if (r.Length > 0)
                {
                    var (x, y, what) = await PointOf(b, r, double.NaN, double.NaN);
                    if (what is null) return (false, NoRef(r), null);
                    await Cdp(core, "Input.dispatchMouseEvent", new { type = "mousePressed", x, y, button = "left", clickCount = 1 });
                    await Cdp(core, "Input.dispatchMouseEvent", new { type = "mouseReleased", x, y, button = "left", clickCount = 1 });
                }
                if (m_True(Str("clear"))) { await Key(core, "ctrl+a"); await Key(core, "Backspace"); }
                if (text.Length > 0) await Cdp(core, "Input.insertText", new { text });
                if (m_True(Str("submit"))) await Key(core, "Enter");
                await Settle(b, 15);
                return (true, $"Typed {text.Length} characters{(m_True(Str("submit")) ? " and pressed Enter" : "")}.\n{Where(b)}", null);
            }
            case "browser_upload":
            {
                var r = Str("ref").Trim();
                if (!System.Text.RegularExpressions.Regex.IsMatch(r, @"^e\d{1,4}$")) return (false, NoRef(r), null);
                if (FileToAttach(Str("path"), Str("cwd"), out var whyNot) is not { } file) return (false, whyNot, null);
                if (await FileFieldOf(core, r) is not { } field) return (false, NoRef(r), null);
                if (!field.IsFile) return (false, $"{r} isn't a file field (an <input type=\"file\">), so no file can be put in it. browser_read marks them \"file field\".", null);
                if (field.Disabled) return (false, $"The file field {r} is disabled on the page.", null);
                if (AddressOf(core.Source) is not { } at || BlockedReason(at) is not null) return (false, "There is no web page open to attach a file to.", null);
                var site = SiteOf(at);
                var stamp = (file.Length, file.LastWriteTimeUtc);
                if (!await AskForFile(b, file, site))
                    return (false, $"The user didn't allow {file.Name} to be attached on {site}, so it wasn't.\n{Where(b)}", null);
                // your yes was for this file on this site: both are checked again, as the answer can take minutes
                file.Refresh();
                if (!file.Exists || (file.Length, file.LastWriteTimeUtc) != stamp) return (false, $"{file.FullName} changed while the user was asked, so it wasn't attached. Ask again.", null);
                if (AddressOf(core.Source) is not { } now || SiteOf(now) != site) return (false, $"The page left {site} while the user was asked, so the file wasn't attached.\n{Where(b)}", null);
                using var found = JsonDocument.Parse(await Cdp(core, "Runtime.evaluate", new
                {
                    expression = $"document.querySelector('[data-dw-ref=\"{r}\"]')", objectGroup = "dw-upload",
                }));
                var objectId = found.RootElement.TryGetProperty("result", out var res) && res.TryGetProperty("objectId", out var oid) ? oid.GetString() : null;
                if (string.IsNullOrEmpty(objectId)) return (false, NoRef(r), null);
                try { await Cdp(core, "DOM.setFileInputFiles", new { files = new[] { file.FullName }, objectId }); }
                finally { await Cdp(core, "Runtime.releaseObjectGroup", new { objectGroup = "dw-upload" }); }
                await Task.Delay(200);
                var after = await FileFieldOf(core, r);
                if (after is null || after.Value.Files != 1) return (false, $"The page didn't take the file into {r}.\n{Where(b)}", null);
                var fits = field.Accept.Length == 0 || AcceptFits(field.Accept, file.Extension);
                return (true, $"Put {file.Name} ({SizeOf(file.Length)}) in the file field {r}{(field.Name.Length > 0 ? $" \"{field.Name}\"" : "")}. The form has not been sent."
                    + (fits ? "" : $"\nNote: the field asks for {Clip(field.Accept, 80)}, which {file.Extension} doesn't match.") + $"\n{Where(b)}", null);
            }
            case "browser_key":
            {
                b.ClaudeUntil = DateTime.UtcNow.AddSeconds(30);
                var key = Str("key");
                if (!await Key(core, key)) return (false, $"Unknown key \"{Clip(key, 40)}\". Use a name such as Enter, Tab, Escape, ArrowDown, or ctrl+a.", null);
                await Settle(b, 15);
                return (true, $"Pressed {key}.\n{Where(b)}", null);
            }
            case "browser_scroll":
            {
                var down = Str("direction") != "up";
                var amount = double.IsNaN(Num("amount")) ? 1 : Math.Clamp(Num("amount"), 0.1, 20);
                using var size = await Script(core, "({ w: innerWidth, h: innerHeight })");
                var w = size.RootElement.GetProperty("w").GetDouble();
                var h = size.RootElement.GetProperty("h").GetDouble();
                await Cdp(core, "Input.dispatchMouseEvent", new { type = "mouseWheel", x = w / 2, y = h / 2, deltaX = 0, deltaY = (down ? 1 : -1) * h * 0.8 * amount });
                await Task.Delay(400);
                using var at = await Script(core, "({ y: Math.round(scrollY), max: Math.round(document.documentElement.scrollHeight - innerHeight) })");
                return (true, $"Scrolled {(down ? "down" : "up")}: now at {at.RootElement.GetProperty("y")} of {at.RootElement.GetProperty("max")} pixels.", null);
            }
            case "browser_wait":
            {
                var seconds = double.IsNaN(Num("seconds")) ? 5 : Math.Clamp(Num("seconds"), 0.5, 60);
                var text = Str("text");
                var until = DateTime.UtcNow.AddSeconds(seconds);
                while (DateTime.UtcNow < until)
                {
                    if (text.Length > 0)
                    {
                        using var has = await Script(core, $"(document.body ? document.body.innerText : '').includes({JsonSerializer.Serialize(text)})");
                        if (has.RootElement.ValueKind == JsonValueKind.True) return (true, $"\"{Clip(text, 80)}\" is on the page.\n{Where(b)}", null);
                    }
                    await Task.Delay(300);
                }
                return text.Length > 0 ? (false, $"\"{Clip(text, 80)}\" didn't appear within {seconds} s.\n{Where(b)}", null) : (true, Where(b), null);
            }
        }
        return (false, "Unknown tool: " + tool, null);

        static bool m_True(string s) => s == "true";
    }

    // Waits for what the last action started: a prompt for a site, then the page loading (at most this long).
    static async Task Settle(BrowserView b, int seconds)
    {
        // your answer first, when it led to a site you haven't allowed (as long as the question stands: five minutes
        // at most), then the page loading
        await Task.Delay(350);
        if (b.Asking is not null)
        {
            while (b.Asking is not null) await Task.Delay(150);
            await Task.Delay(300); // (an allowed site starts loading just after the answer)
        }
        var until = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < until && b.Loading) await Task.Delay(150);
        b.ClaudeUntil = DateTime.UtcNow.AddMilliseconds(ClaudeGraceMs);
    }

    // Where the browser is now, and what happened meanwhile (dialogs, blocked downloads and sites).
    static string Where(BrowserView b)
    {
        var c = b.Core!;
        var said = $"Now at: {(string.IsNullOrWhiteSpace(c.DocumentTitle) ? "(no title)" : c.DocumentTitle)} — {c.Source}{(b.Loading ? " (still loading)" : "")}";
        if (b.Notes.Count > 0) { said += "\n" + string.Join("\n", b.Notes); b.Notes.Clear(); }
        if (b.Asking is not null)
            said += b.AskingFile.Length > 0
                ? $"\nThe user is being asked whether you may attach {Path.GetFileName(b.AskingFile)} on {b.AskingSite}; no answer yet."
                : $"\nThe user is being asked whether you may open {b.AskingSite}; no answer yet.";
        return said;
    }

    // The file to attach: its full path (a relative one is taken from the session's folder), or why not.
    static FileInfo? FileToAttach(string path, string cwd, out string why)
    {
        why = "";
        path = (path ?? "").Trim().Trim('"');
        if (path.Length == 0) { why = "Give the file's path."; return null; }
        try
        {
            if (!Path.IsPathFullyQualified(path))
            {
                if (!Path.IsPathFullyQualified(cwd) || !Directory.Exists(cwd)) { why = "Give the file's full path."; return null; }
                path = Path.Combine(cwd, path);
            }
            var full = Path.GetFullPath(path);
            if (Directory.Exists(full)) { why = $"{full} is a folder: give a file."; return null; }
            var file = new FileInfo(full);
            if (!file.Exists) { why = $"There is no file {full}."; return null; }
            // a link: what it points to is what would be sent, so that is what you are asked about
            if (file.ResolveLinkTarget(returnFinalTarget: true) is FileInfo target) file = target;
            if (!file.Exists) { why = $"There is no file {file.FullName}."; return null; }
            return file;
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            why = $"That file can't be used: {ex.Message}";
            return null;
        }
    }

    readonly record struct FileField(bool IsFile, bool Disabled, string Accept, string Name, int Files);

    // The element with this ref, as a file field: whether it is one, what it asks for, and how many files it holds.
    static async Task<FileField?> FileFieldOf(CoreWebView2 core, string r)
    {
        using var at = await Script(core, $$"""
            (() => {
              const el = document.querySelector('[data-dw-ref="' + {{JsonSerializer.Serialize(r)}} + '"]');
              if (!el) return null;
              const isFile = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file';
              const name = (el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
              return { isFile, disabled: !!el.disabled, accept: el.getAttribute('accept') || '', name, files: isFile && el.files ? el.files.length : 0 };
            })()
            """);
        var e = at.RootElement;
        if (e.ValueKind != JsonValueKind.Object) return null;
        return new FileField(e.GetProperty("isFile").GetBoolean(), e.GetProperty("disabled").GetBoolean(),
            e.GetProperty("accept").GetString() ?? "", e.GetProperty("name").GetString() ?? "", e.GetProperty("files").GetInt32());
    }

    // Whether a file with this extension is one a field's accept list asks for (".png", "image/*": by extension only,
    // so a list of types alone counts as fitting). The browser itself takes any file: this is only told to Claude.
    static bool AcceptFits(string accept, string extension)
    {
        var asked = accept.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        var byExtension = asked.Where(a => a.StartsWith('.')).ToList();
        return byExtension.Count < asked.Length || byExtension.Contains(extension, StringComparer.OrdinalIgnoreCase);
    }

    static string SizeOf(long bytes)
    {
        static string One(double n) => n.ToString("0.#", System.Globalization.CultureInfo.InvariantCulture);
        return bytes < 1024 ? $"{bytes} bytes" : bytes < 1024 * 1024 ? $"{One(bytes / 1024.0)} KB" : $"{One(bytes / (1024.0 * 1024))} MB";
    }

    static string NoRef(string r) => r.Length > 0
        ? $"There is no element {r} on the page now. Call browser_read again for fresh refs (they change when the page does)."
        : "Give a ref from browser_read, or x and y from browser_screenshot.";

    // Where to click, in the page's CSS pixels: an element by its ref (scrolled into view), or a point of a screenshot.
    static async Task<(double x, double y, string? what)> PointOf(BrowserView b, string r, double px, double py)
    {
        var core = b.Core!;
        if (r.Length > 0)
        {
            using var at = await Script(core, $$"""
                (() => {
                  const el = document.querySelector('[data-dw-ref="' + {{JsonSerializer.Serialize(r)}} + '"]');
                  if (!el) return null;
                  el.scrollIntoView({ block: 'center', inline: 'center' });
                  const q = el.getBoundingClientRect();
                  const name = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
                  return { x: q.left + q.width / 2, y: q.top + q.height / 2, name };
                })()
                """);
            var e = at.RootElement;
            if (e.ValueKind != JsonValueKind.Object) return (0, 0, null);
            var name = e.GetProperty("name").GetString();
            return (e.GetProperty("x").GetDouble(), e.GetProperty("y").GetDouble(), string.IsNullOrEmpty(name) ? r : $"{r} \"{name}\"");
        }
        if (double.IsNaN(px) || double.IsNaN(py)) return (0, 0, null);
        using var dpr = await Script(core, "devicePixelRatio");
        var scale = dpr.RootElement.TryGetDouble(out var d) && d > 0 ? d : 1;
        return (px / scale, py / scale, $"at ({px}, {py})");
    }

    static async Task<JsonDocument> Script(CoreWebView2 core, string script) => JsonDocument.Parse(await core.ExecuteScriptAsync(script));

    static Task<string> Cdp(CoreWebView2 core, string method, object args) =>
        core.CallDevToolsProtocolMethodAsync(method, JsonSerializer.Serialize(args));

    // A key, with ctrl+, alt+, shift+ before it: a named one (Enter, Tab, ArrowDown...) or a single character.
    static readonly Dictionary<string, (string code, int vk, string text)> KeyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ["Enter"] = ("Enter", 13, "\r"), ["Tab"] = ("Tab", 9, ""), ["Escape"] = ("Escape", 27, ""), ["Backspace"] = ("Backspace", 8, ""),
        ["Delete"] = ("Delete", 46, ""), ["ArrowUp"] = ("ArrowUp", 38, ""), ["ArrowDown"] = ("ArrowDown", 40, ""),
        ["ArrowLeft"] = ("ArrowLeft", 37, ""), ["ArrowRight"] = ("ArrowRight", 39, ""), ["Home"] = ("Home", 36, ""),
        ["End"] = ("End", 35, ""), ["PageUp"] = ("PageUp", 33, ""), ["PageDown"] = ("PageDown", 34, ""), ["Space"] = ("Space", 32, " "),
    };

    static async Task<bool> Key(CoreWebView2 core, string combo)
    {
        var parts = (combo ?? "").Split('+', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) return false;
        var mods = 0;
        foreach (var p in parts[..^1])
        {
            switch (p.ToLowerInvariant())
            {
                case "alt": mods |= 1; break;
                case "ctrl": case "control": mods |= 2; break;
                case "meta": case "cmd": mods |= 4; break;
                case "shift": mods |= 8; break;
                default: return false;
            }
        }
        var k = parts[^1];
        string key, code, text;
        int vk;
        if (KeyNames.TryGetValue(k, out var named)) { key = k == "Space" ? " " : named.code; (code, vk, text) = named; }
        else if (k.Length == 1)
        {
            var ch = k[0];
            key = k;
            var up = char.ToUpperInvariant(ch);
            code = char.IsLetter(ch) ? "Key" + up : char.IsDigit(ch) ? "Digit" + ch : "";
            vk = char.IsLetterOrDigit(ch) ? up : 0;
            text = (mods & 3) == 0 ? k : "";
        }
        else return false;
        if ((mods & 3) != 0) text = "";
        await Cdp(core, "Input.dispatchKeyEvent", new { type = text.Length > 0 ? "keyDown" : "rawKeyDown", modifiers = mods, key, code, windowsVirtualKeyCode = vk, text, unmodifiedText = text });
        await Cdp(core, "Input.dispatchKeyEvent", new { type = "keyUp", modifiers = mods, key, code, windowsVirtualKeyCode = vk });
        return true;
    }

    // The page's text, and what can be clicked or typed in, each marked with a ref (data-dw-ref) for the other tools.
    const string ReadScript = """
        (() => {
          const max = %MAX%;
          const shown = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
          const pick = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable=true],[onclick]';
          document.querySelectorAll('[data-dw-ref]').forEach((e) => e.removeAttribute('data-dw-ref'));
          const out = [];
          let n = 0;
          for (const el of document.querySelectorAll(pick)) {
            if (n >= 400) { out.push('(more not listed)'); break; }
            const tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase();
            // a file field is listed even when the page hides it behind a button of its own: browser_upload fills it by its ref
            const fileField = tag === 'input' && type === 'file', hidden = !shown(el) || !!el.closest('[aria-hidden="true"]');
            if (hidden && !fileField) continue;
            const ref = 'e' + (++n);
            el.setAttribute('data-dw-ref', ref);
            const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (type || 'text') + ' field' : tag);
            let name = el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) || (tag !== 'select' && el.innerText)
              || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || ((el.querySelector('img[alt]') || {}).alt) || '';
            name = String(name).replace(/\s+/g, ' ').trim().slice(0, 80);
            let line = '[' + ref + '] ' + role + (name ? ' "' + name + '"' : '');
            if (type === 'password') line += ' (password)';
            else if (fileField) line += (el.files && el.files.length ? ' = "' + [...el.files].map((f) => f.name).join(', ').slice(0, 60) + '"' : ' (no file chosen)')
              + (el.getAttribute('accept') ? ' (asks for ' + el.getAttribute('accept').slice(0, 40) + ')' : '') + (hidden ? ' (not shown on the page)' : '');
            else if (tag === 'select') line += ' = "' + ((el.selectedOptions[0] || {}).text || '') + '"';
            else if ((tag === 'input' || tag === 'textarea') && el.value && type !== 'checkbox' && type !== 'radio') line += ' = "' + String(el.value).slice(0, 60) + '"';
            if (el.checked) line += ' (checked)';
            if (el.disabled) line += ' (disabled)';
            out.push(line);
          }
          const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').trim();
          return { text: text.slice(0, max), cut: text.length > max, elements: out };
        })()
        """;
}
