using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Dwarfwatch.Overlay;

// The page's Browser panels: one per session Dwarfwatch runs, a WebView2 of its own laid over the panel (a web page
// can't be framed in ours: many refuse it, and we couldn't drive one that isn't ours). The page sends "web-open"
// (id, session, url), "web-place" (where the panel is, in device pixels, or show: false while something of the page
// is over it), "web-go" (an address, back, forward, reload, stop), "web-answer" (your answer to a site prompt),
// "web-close", "web-tools" (Claude's browser tools on or off) and "web-reset" when it (re)loads; this sends back
// "web-state" (address, title, loading, back/forward), "web-ask" (a site Claude wants to open), "web-busy" (what
// Claude is doing in it) and "web-ensure" (open the panel of a session whose Claude asked for its browser).
//
// What the pages in it can do is kept small: their own browser profile (DataDir\Browser), apart from the
// Dwarfwatch page's; http and https only; never Dwarfwatch's own server; no downloads, no permissions (camera,
// location, notifications...), no window.chrome.webview; a new window opens in the same panel; script dialogs are
// answered and told to Claude. Claude opens a site only once you allowed it (once, or for the session); what you
// open yourself is allowed while you are on it. A file of yours reaches a page only when Claude puts it in a file
// field (browser_upload) and you said yes to that file, for that site, that time ("web-ask" with a file).
sealed partial class OverlayForm
{
    sealed class BrowserView
    {
        public required string Id, Session;
        public required WebView2 View;
        public CoreWebView2? Core;
        public readonly TaskCompletionSource Ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly HashSet<string> Allowed = new(StringComparer.OrdinalIgnoreCase); // sites allowed for the session
        public string OnceSite = "";      // the site allowed while you stay on it (Allow once, or opened by you)
        public string ApprovedNext = "";  // a navigation Claude was just allowed: let it through once
        public DateTime ClaudeUntil;      // navigations before this are Claude's doing (its actions, and a moment after)
        public bool Loading;
        public TaskCompletionSource<bool>? Asking; // a prompt waiting for your answer: a site, or a file for one
        public string AskingSite = "";
        public string AskingFile = "";    // the file, when the prompt is about attaching one
        public int AskSeq;
        public readonly List<string> Notes = new(); // dialogs, blocked downloads: told with the next answer
        public Rectangle Place;
        public bool Shown;
    }

    readonly Dictionary<string, BrowserView> _browsers = new();
    readonly Dictionary<string, TaskCompletionSource<BrowserView?>> _browserWaits = new(); // web-ensure asked, by id
    CoreWebView2Environment? _browserEnv;
    Task<CoreWebView2Environment>? _browserEnvTask;
    bool _browserToolsOn = true;

    static string BrowserIdOf(string session) => "web:" + session;

    void OnBrowserMessage(string type, JsonElement m, string source)
    {
        if (!source.StartsWith(Origin + "/", StringComparison.OrdinalIgnoreCase)) return; // our page only
        string Str(string name) => m.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
        int Num(string name) => m.TryGetProperty(name, out var v) && v.TryGetDouble(out var d) ? (int)Math.Round(d) : 0;
        var id = Str("id");
        _browsers.TryGetValue(id, out var b);
        switch (type)
        {
            case "web-open":
                if (id.Length == 0 || b is not null || !id.StartsWith("web:")) return;
                _ = OpenBrowser(id, Str("session"), Str("url"));
                break;
            case "web-place":
                if (b is null) return;
                b.Place = new Rectangle(Num("x"), Num("y"), Math.Max(0, Num("w")), Math.Max(0, Num("h")));
                b.Shown = m.TryGetProperty("show", out var s) && s.ValueKind == JsonValueKind.True && b.Place.Width > 0 && b.Place.Height > 0;
                PlaceBrowser(b);
                break;
            case "web-go":
                if (b?.Core is null) return;
                var to = Str("to");
                if (to == "back") { if (b.Core.CanGoBack) b.Core.GoBack(); }
                else if (to == "forward") { if (b.Core.CanGoForward) b.Core.GoForward(); }
                else if (to == "reload") b.Core.Reload();
                else if (to == "stop") b.Core.Stop();
                else if (AddressOf(to) is { } uri)
                {
                    if (BlockedReason(uri) is { } why) { PostBrowser(new { type = "web-state", id, error = why }); return; }
                    b.OnceSite = SiteOf(uri); // you opened it: allowed while you are on it
                    b.ApprovedNext = uri.AbsoluteUri;
                    b.Core.Navigate(uri.AbsoluteUri);
                }
                else PostBrowser(new { type = "web-state", id, error = "That isn't a web address." });
                break;
            case "web-answer":
                if (b?.Asking is null || Num("req") != b.AskSeq) return;
                var answer = Str("answer");
                // a file: yes to this one only, and nothing about the site changes
                if (b.AskingFile.Length > 0) { b.Asking.TrySetResult(answer == "attach"); break; }
                var site = Str("site");
                if (answer == "session" && site.Length > 0) b.Allowed.Add(site);
                if (answer == "once" && site.Length > 0) b.OnceSite = site;
                b.Asking.TrySetResult(answer is "session" or "once");
                break;
            case "web-close":
                if (b is not null) CloseBrowser(b);
                break;
            case "web-tools":
                _browserToolsOn = m.TryGetProperty("on", out var on) && on.ValueKind != JsonValueKind.False;
                break;
            case "web-reset": // the page (re)loaded: its panels are made again, and open their browsers again
                foreach (var x in _browsers.Values.ToList()) CloseBrowser(x);
                break;
        }
    }

    async Task<BrowserView?> OpenBrowser(string id, string session, string url)
    {
        var view = new WebView2 { Visible = false, DefaultBackgroundColor = Color.White };
        var b = new BrowserView { Id = id, Session = session, View = view };
        _browsers[id] = b;
        Controls.Add(view);
        view.BringToFront();
        try
        {
            _browserEnvTask ??= CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "Browser"));
            _browserEnv = await _browserEnvTask;
            await view.EnsureCoreWebView2Async(_browserEnv);
        }
        catch (Exception ex) when (ex is WebView2RuntimeNotFoundException or InvalidOperationException or ArgumentException or System.Runtime.InteropServices.COMException)
        {
            PostBrowser(new { type = "web-state", id, error = "The browser could not start: " + ex.Message });
            CloseBrowser(b);
            return null;
        }
        if (!_browsers.TryGetValue(id, out var still) || still != b) return null; // closed meanwhile
        var core = view.CoreWebView2;
        b.Core = core;
        core.Settings.IsWebMessageEnabled = false;      // no window.chrome.webview for the pages in it
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.AreDefaultScriptDialogsEnabled = false; // answered here (ScriptDialogOpening)
        core.Settings.IsStatusBarEnabled = true;
        // Dwarfwatch's own server, from any page or frame in it: refused
        foreach (var host in new[] { "localhost", "127.0.0.1", "[::1]" })
            core.AddWebResourceRequestedFilter($"*://{host}:{Port}/*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) => e.Response = _browserEnv.CreateWebResourceResponse(null, 403, "Forbidden", "");
        core.NavigationStarting += (_, e) => OnBrowserNavigating(b, e);
        core.NavigationCompleted += (_, e) =>
        {
            b.Loading = false;
            if (!e.IsSuccess && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                b.Notes.Add($"The page did not load ({e.WebErrorStatus}).");
            BrowserState(b);
        };
        core.SourceChanged += (_, _) => BrowserState(b);
        core.DocumentTitleChanged += (_, _) => BrowserState(b);
        core.HistoryChanged += (_, _) => BrowserState(b);
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true; // in the same panel, through the same checks
            if (AddressOf(e.Uri) is { } u) core.Navigate(u.AbsoluteUri);
        };
        core.DownloadStarting += (_, e) =>
        {
            e.Cancel = true;
            b.Notes.Add($"A download was blocked: {Path.GetFileName(e.ResultFilePath)}. Dwarfwatch's browser doesn't download files.");
            PostBrowser(new { type = "web-state", id, error = "Downloads are blocked in this browser." });
        };
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.ScriptDialogOpening += (_, e) =>
        {
            var kind = e.Kind switch
            {
                CoreWebView2ScriptDialogKind.Alert => "an alert",
                CoreWebView2ScriptDialogKind.Confirm => "a confirm box (answered OK)",
                CoreWebView2ScriptDialogKind.Prompt => "a prompt (answered with its default)",
                _ => "a leave-this-page box (answered Leave)",
            };
            if (e.Kind == CoreWebView2ScriptDialogKind.Prompt) e.ResultText = e.DefaultText;
            e.Accept();
            b.Notes.Add($"The page showed {kind}: \"{Clip(e.Message, 300)}\"");
        };
        core.ProcessFailed += (_, e) => PostBrowser(new { type = "web-state", id, error = $"The browser's page stopped ({e.ProcessFailedKind}). Reload to try again." });
        b.Ready.TrySetResult();
        if (_browserWaits.Remove(id, out var wait)) wait.TrySetResult(b);
        if (AddressOf(url) is { } start && BlockedReason(start) is null)
        {
            b.OnceSite = SiteOf(start); // opened again with the layout: as if you had
            b.ApprovedNext = start.AbsoluteUri;
            core.Navigate(start.AbsoluteUri);
        }
        PlaceBrowser(b);
        BrowserState(b);
        return b;
    }

    void OnBrowserNavigating(BrowserView b, CoreWebView2NavigationStartingEventArgs e)
    {
        var uri = AddressOf(e.Uri);
        var why = uri is null ? "Only http and https pages open in this browser." : BlockedReason(uri);
        if (uri is null || why is not null)
        {
            if (e.Uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase)) return;
            e.Cancel = true;
            var said = why;
            b.Notes.Add($"Not opened: {Clip(e.Uri, 200)}. {said}");
            PostBrowser(new { type = "web-state", id = b.Id, error = said });
            return;
        }
        var site = SiteOf(uri);
        if (b.ApprovedNext == uri.AbsoluteUri) b.ApprovedNext = "";
        else if (!b.Allowed.Contains(site) && !site.Equals(b.OnceSite, StringComparison.OrdinalIgnoreCase))
        {
            if (DateTime.UtcNow < b.ClaudeUntil)
            {
                // Claude's click (or a page it opened) leads to a site you haven't allowed: asked first
                e.Cancel = true;
                _ = AskThenGo(b, uri);
                return;
            }
            b.OnceSite = site; // you went there: allowed while you are on it
        }
        if (!site.Equals(b.OnceSite, StringComparison.OrdinalIgnoreCase) && b.Allowed.Contains(site)) b.OnceSite = "";
        b.Loading = true;
        BrowserState(b);
    }

    async Task AskThenGo(BrowserView b, Uri uri)
    {
        if (await AskForSite(b, uri) && b.Core is not null)
        {
            b.ApprovedNext = uri.AbsoluteUri;
            b.Core.Navigate(uri.AbsoluteUri);
        }
        else b.Notes.Add($"You didn't allow {SiteOf(uri)}, so it wasn't opened.");
    }

    // Asks you in the panel whether Claude may open this site; true once you allowed it.
    async Task<bool> AskForSite(BrowserView b, Uri uri)
    {
        var site = SiteOf(uri);
        if (b.Allowed.Contains(site) || site.Equals(b.OnceSite, StringComparison.OrdinalIgnoreCase)) return true;
        b.Asking?.TrySetResult(false); // one question at a time: a newer one replaces it
        var ask = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        b.Asking = ask;
        b.AskingSite = site;
        b.AskingFile = "";
        var req = ++b.AskSeq;
        PostBrowser(new { type = "web-ask", id = b.Id, req, site, url = Clip(uri.AbsoluteUri, 300) });
        var done = await Task.WhenAny(ask.Task, Task.Delay(TimeSpan.FromMinutes(5)));
        if (b.Asking == ask) { b.Asking = null; b.AskingSite = ""; }
        PostBrowser(new { type = "web-ask", id = b.Id, req, done = true });
        return done == ask.Task && ask.Task.Result;
    }

    // Asks you in the panel whether Claude may put this file in a file field of the page that is open; true once
    // you said yes. Asked every time: there is no "always", and the answer changes nothing about the site.
    async Task<bool> AskForFile(BrowserView b, FileInfo file, string site)
    {
        b.Asking?.TrySetResult(false); // one question at a time: a newer one replaces it
        var ask = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        b.Asking = ask;
        b.AskingSite = site;
        b.AskingFile = file.FullName;
        var req = ++b.AskSeq;
        PostBrowser(new { type = "web-ask", id = b.Id, req, site, file = file.Name, folder = file.DirectoryName ?? "", size = file.Length });
        var done = await Task.WhenAny(ask.Task, Task.Delay(TimeSpan.FromMinutes(5)));
        if (b.Asking == ask) { b.Asking = null; b.AskingSite = ""; b.AskingFile = ""; }
        PostBrowser(new { type = "web-ask", id = b.Id, req, done = true });
        return done == ask.Task && ask.Task.Result;
    }

    void PlaceBrowser(BrowserView b)
    {
        if (b.Shown)
        {
            var r = b.Place;
            r.Offset(_web.Left, _web.Top);
            b.View.Bounds = r;
            b.View.Visible = true;
            b.View.BringToFront();
            if (_windowed) _topStrip.BringToFront();
        }
        else b.View.Visible = false;
    }

    void BrowserState(BrowserView b)
    {
        var c = b.Core;
        if (c is null) return;
        PostBrowser(new { type = "web-state", id = b.Id, url = c.Source, title = c.DocumentTitle, loading = b.Loading, back = c.CanGoBack, forward = c.CanGoForward });
    }

    void CloseBrowser(BrowserView b)
    {
        _browsers.Remove(b.Id);
        b.Asking?.TrySetResult(false);
        Controls.Remove(b.View);
        b.View.Dispose();
    }

    void PostBrowser(object msg) => _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(msg));

    // ---------- addresses ----------

    // What was typed or asked for, as an address: a scheme added when there is none (http for this PC, else https).
    static Uri? AddressOf(string text)
    {
        text = (text ?? "").Trim();
        if (text.Length == 0 || text.Length > 4000) return null;
        if (!text.Contains("://") && !text.StartsWith("about:", StringComparison.OrdinalIgnoreCase))
        {
            if (text.Contains(' ') || !(text.Contains('.') || text.StartsWith("localhost", StringComparison.OrdinalIgnoreCase))) return null;
            var local = text.StartsWith("localhost", StringComparison.OrdinalIgnoreCase) || text.StartsWith("127.0.0.1");
            text = (local ? "http://" : "https://") + text;
        }
        return Uri.TryCreate(text, UriKind.Absolute, out var u) ? u : null;
    }

    static string? BlockedReason(Uri u)
    {
        if (u.Scheme != Uri.UriSchemeHttp && u.Scheme != Uri.UriSchemeHttps) return "Only http and https pages open in this browser.";
        if ((u.IsLoopback || u.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase)) && u.Port.ToString() == Port)
            return "That is Dwarfwatch itself, which this browser doesn't open.";
        return null;
    }

    // A site: its host, and its port when it isn't the usual one (localhost:3000 and localhost:5173 are different apps)
    static string SiteOf(Uri u) => (u.IsDefaultPort ? u.Host : $"{u.Host}:{u.Port}").ToLowerInvariant();

    static string Clip(string s, int n) => s.Length <= n ? s : s[..n] + "…";
}
