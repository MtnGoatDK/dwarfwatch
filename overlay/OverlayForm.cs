using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Dwarfwatch.Overlay;

/// <summary>
/// An always-on-top window with no title bar that shows http://localhost:4777/?overlay=1.
/// The page's status bar is a drag region (CSS app-region: drag, handled by WebView2), and its buttons
/// post "open" and "close" messages here. Like MRAkdown, the window keeps its normal frame so it can
/// be resized from the sides and bottom and keeps its shadow and rounded corners; only the caption is
/// given to the page. If nothing answers on the port, the window starts server.js itself and stops it
/// again when it closes.
/// Its ❐ button switches to a normal window (title bar, taskbar button, minimize and maximize, not on top,
/// no snapping) and back; each mode keeps its own spot, and the mode is remembered.
/// A global hotkey (Win+Shift+D unless overlay.json says otherwise) brings it to the front and tells the
/// page to open the session that has waited longest for you; pressing it again moves to the next one.
/// As a normal window, its taskbar button carries a badge with how many sessions need you.
/// </summary>
sealed partial class OverlayForm : Form
{
    static readonly string Port = Environment.GetEnvironmentVariable("DWARFWATCH_PORT") ?? Environment.GetEnvironmentVariable("AGENT_WATCH_PORT") ?? "4777";
    static readonly string Origin = $"http://localhost:{Port}";
    static readonly string DataDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Dwarfwatch");
    static readonly string BoundsFile = Path.Combine(DataDir, "overlay.json");

    readonly WebView2 _web = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(18, 14, 11) };
    readonly System.Windows.Forms.Timer _retry = new() { Interval = 3000 };
    readonly System.Windows.Forms.Timer _saveSoon = new() { Interval = 500 }; // saves the position shortly after a move
    bool _placed; // set once the saved position has been applied, so that first move is not saved back
    static Process? _server; // only set when this app started the server; kept across a switch of mode
    SavedBounds? _saved; // as loaded or last saved, so saving one mode keeps the other's spot
    readonly bool _windowed; // a normal window rather than the overlay

    /// <summary>Closed to reopen in the other mode (Program then starts the next form).</summary>
    public bool Switching { get; private set; }

    public OverlayForm()
    {
        _saved = LoadSaved();
        _windowed = _saved?.Windowed ?? false;
        Text = "Dwarfwatch";
        // the dwarf from icon.ico, with all its sizes, for the taskbar and Alt+Tab: read from the copy built into
        // the exe, not through Windows' icon cache (which can hand back an older icon after a rebuild)
        using (var ico = typeof(OverlayForm).Assembly.GetManifestResourceStream("dwarfwatch-icon.ico"))
            Icon = ico is not null ? new Icon(ico) : Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Color.FromArgb(18, 14, 11);
        FormBorderStyle = FormBorderStyle.Sizable;
        // As an overlay, no maximize/minimize styles: without WS_MAXIMIZEBOX, Windows Snap leaves the window
        // alone, so a drag to the screen edge keeps its size (our own snapping lines it up) instead of tiling
        // it to half the screen, and a double-click on the bar does not maximize it.
        MaximizeBox = _windowed;
        MinimizeBox = _windowed;
        ShowInTaskbar = _windowed; // the overlay lives in a corner; close it with the ✕ in its bar
        TopMost = !_windowed;
        StartPosition = FormStartPosition.Manual;
        Controls.Add(_web);
        _retry.Tick += async (_, _) =>
        {
            _retry.Stop();
            try { await EnsureServerAsync(); } // the server may have been stopped since: start our own
            catch (Win32Exception) { /* node could not start; the waiting page stays up */ }
            Navigate();
        };
        FormClosing += (_, _) => { SaveBounds(); _builds?.Dispose(); if (!Switching) StopServer(); };
        _buildSettled.Tick += (_, _) => { _buildSettled.Stop(); UpdateToNewBuild(); };
        // Save as soon as it has been moved or resized (dragging, snapping, a monitor change), not only on
        // close, so the spot survives the app being killed or Windows shutting down.
        _saveSoon.Tick += (_, _) => { _saveSoon.Stop(); SaveBounds(); };
        Move += (_, _) => SaveSoon();
        Resize += (_, _) => SaveSoon();
        // The invisible resize borders are only known once the window is on screen: line it up with the
        // edges it was snapped to now (the saved spot may be from another resolution or taskbar size).
        Shown += (_, _) => ReAnchor();
    }

    void SaveSoon()
    {
        if (!_placed) return;
        _saveSoon.Stop();
        _saveSoon.Start();
    }

    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        MinimumSize = LogicalToDeviceUnits(new Size(240, 160));
        if (_windowed)
        {
            var w = _saved?.Window;
            var rect = w is null ? Rectangle.Empty : new Rectangle(w.X, w.Y, w.Width, w.Height);
            Bounds = OnScreen(rect) ? rect : DefaultWindowBounds();
            if (w is { Maximized: true }) WindowState = FormWindowState.Maximized;
        }
        else
        {
            var rect = _saved is null ? Rectangle.Empty : new Rectangle(_saved.X, _saved.Y, _saved.Width, _saved.Height);
            var ok = OnScreen(rect);
            Bounds = ok ? rect : DefaultBounds();
            _anchor = ok ? (Edge)_saved!.Anchor : Edge.Right | Edge.Bottom;
        }
        _placed = true;
        WatchForBuilds();
        try
        {
            await EnsureServerAsync();
            await InitWebViewAsync();
            Navigate();
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "Dwarfwatch could not start:\n\n" + ex.Message, "Dwarfwatch",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    /* ---------- page ---------- */

    async Task InitWebViewAsync()
    {
        var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "WebView2"));
        await _web.EnsureCoreWebView2Async(env);
        var core = _web.CoreWebView2;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsReputationCheckingRequired = false; // local page; skip the SmartScreen lookup
        core.Settings.IsNonClientRegionSupportEnabled = true; // app-region: drag on the status bar moves the window
        core.WebMessageReceived += OnWebMessage;
        InitEditor(core); // the File panel's MRAkdown (EditorHost.cs)
        InitWindowTitleBar(); // as a normal window, the page's bar is its title bar (WindowTitleBar.cs)
        InitTerminalTools(); // Claude's terminal tools reach the page through here (TerminalTools.cs)
        core.NewWindowRequested += (_, e) => { e.Handled = true; OpenExternal(e.Uri); };
        core.NavigationCompleted += (_, e) =>
        {
            if (e.IsSuccess && core.Source.StartsWith(Origin, StringComparison.OrdinalIgnoreCase))
            {
                TellPageHotkey(); // the page names the key in its hints, and says so when it is taken
                UpdateWindowState(tell: true); // a normal window: maximized or not, for the page's button
                return;
            }
            if (e.IsSuccess || !core.Source.StartsWith(Origin, StringComparison.OrdinalIgnoreCase)) return;
            // The server is not answering (yet): say so, and try again in a few seconds; less often when
            // the server we started found the port taken by some other program.
            core.NavigateToString(_problem ?? (PortBusy ? PortBusyPage : WaitingPage));
            _retry.Interval = _problem is not null || PortBusy ? 15000 : 3000;
            _retry.Start();
        };
    }

    void Navigate()
    {
        SetChatWidth(0); // a fresh page has no chat open
        SetWaiting(0);   // nor a count, until it says
        _web.CoreWebView2?.Navigate(Origin + "/?overlay=1" + (_windowed ? "&window=1" : ""));
    }

    /* ---------- room for the docked chat ---------- */
    // Opening the page's docked chat panel widens the window by the panel's width, so the mine keeps its
    // size. Resizing the panel then takes the room from the mine and leaves the window alone, until the
    // mine would get narrower than MinMine: only then does the window grow. The window grows away from the
    // screen edge it is snapped to (or towards the side with more room) and only as far as the screen
    // allows; closing the chat takes all the added width back, from the side that is not snapped. The saved
    // position never includes it.

    const int MinMine = 200; // CSS px of mine kept before a wider chat grows the window
    int _chatExtra;          // device px added for the chat
    bool _chatGrewLeft;      // which side it was added on

    void SetChatWidth(int cssWidth)
    {
        if (_windowed || WindowState != FormWindowState.Normal) return; // a normal window keeps the size you gave it
        int want;
        if (cssWidth <= 0) want = 0; // closed
        else if (_chatExtra == 0) want = LogicalToDeviceUnits(cssWidth); // opened: room for all of it
        else
        {
            // resized: the panel takes the mine's room first
            int deficit = LogicalToDeviceUnits(MinMine) - (ClientSize.Width - LogicalToDeviceUnits(cssWidth));
            if (deficit <= 0) return;
            want = _chatExtra + deficit;
        }
        if (want == _chatExtra) return;
        bool opening = _chatExtra == 0, side = ChatSideLeft(); // the side the width is on now
        var b = WithoutChat(Bounds);
        _chatExtra = 0;
        if (want > 0)
        {
            var ins = Insets();
            var wa = Screen.FromRectangle(b).WorkingArea;
            int roomLeft = b.Left + ins.Left - wa.Left, roomRight = wa.Right - (b.Right - ins.Right);
            // A side is chosen when the chat opens; a resize grows on the side the width is already on, so a
            // window that was moved since does not jump.
            _chatGrewLeft = opening ? _anchor.HasFlag(Edge.Right) || (!_anchor.HasFlag(Edge.Left) && roomLeft > roomRight) : side;
            want = Math.Min(want, Math.Max(0, _chatGrewLeft ? roomLeft : roomRight));
            if (_chatGrewLeft) b.X -= want;
            b.Width += want;
            _chatExtra = want;
        }
        Bounds = b;
    }

    /// <summary>The window as it would be without the chat's extra width.</summary>
    Rectangle WithoutChat(Rectangle r)
    {
        if (_chatExtra <= 0) return r;
        if (ChatSideLeft()) r.X += _chatExtra;
        r.Width = Math.Max(MinimumSize.Width, r.Width - _chatExtra);
        return r;
    }

    /// <summary>Which side the chat's width is taken back from (and a resize adds to): the side that is not
    /// snapped to a screen edge, in case it was dragged to another edge since; unsnapped, where it was added.</summary>
    bool ChatSideLeft() => _anchor.HasFlag(Edge.Right) || (!_anchor.HasFlag(Edge.Left) && _chatGrewLeft);

    void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            switch (root.GetProperty("type").GetString())
            {
                case "close":
                    Close();
                    break;
                case "set-hotkey": // the settings panel: another jump hotkey, or "" for none
                    SetHotkey(root.GetProperty("key").GetString() ?? "");
                    break;
                case "get-node": // the "Node.js is missing" page: its download page, in your browser
                    Process.Start(new ProcessStartInfo("https://nodejs.org/") { UseShellExecute = true });
                    break;
                case "mode": // the ❐ button: reopen as a normal window, or back as the overlay
                    Switching = true; // closing saves the other mode as the one to start in
                    Close();
                    break;
                case "open":
                    var hash = root.TryGetProperty("hash", out var h) ? h.GetString() ?? "" : "";
                    OpenExternal(Origin + "/" + (hash.StartsWith('#') ? hash : ""));
                    break;
                case "waiting": // how many sessions need you, whenever that changes
                    SetWaiting(Math.Clamp(root.GetProperty("n").GetInt32(), 0, 999));
                    break;
                case "minimize" when _windowed: // the window buttons in the page's bar (WindowTitleBar.cs)
                    WindowState = FormWindowState.Minimized;
                    break;
                case "maximize" when _windowed:
                    WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                    break;
                case "chat": // the docked chat panel opened (width in CSS px) or closed (0)
                    SetChatWidth(Math.Clamp(root.GetProperty("width").GetInt32(), 0, 1200));
                    break;
                case "mrakdown": // the File panel's MRAkdown asks its host something (EditorHost.cs)
                    OnEditorMessage(root.GetProperty("msg"));
                    break;
                case "editor-root": // a folder to open in the File panel's MRAkdown
                    EditorRoot(root);
                    break;
                case "term-open": case "term-input": case "term-resize": case "term-close": case "term-reset":
                    OnTerminalMessage(root.GetProperty("type").GetString()!, root, e.Source); // the Terminal panels (TerminalPanels.cs)
                    break;
                case "term-tool-result": // the page answers Claude's terminal tools (TerminalTools.cs)
                    OnTerminalToolResult(root, e.Source);
                    break;
            }
        }
        catch (Exception ex) when (ex is JsonException or KeyNotFoundException or InvalidOperationException or FormatException)
        {
            // not one of ours; ignore
        }
    }

    static void OpenExternal(string url)
    {
        if (!url.StartsWith(Origin + "/", StringComparison.OrdinalIgnoreCase)) return; // only our own page
        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
    }

    // A page of its own in the window, for when the mine can't be shown: what is wrong, and buttons (web
    // messages, as the page's own bar sends them). The page can be dragged by any spot but its buttons.
    // Close is always there, as the overlay has no title bar.
    static string MessagePage(string text, params (string Type, string Label)[] buttons) =>
        "<html><body style=\"margin:0;height:100vh;display:grid;place-items:center;background:#120e0b;" +
        "color:#b3a594;font:13px/1.5 system-ui;text-align:center;padding:0 16px;box-sizing:border-box;app-region:drag\">" +
        "<div>" + text + "<p style=\"margin-top:16px\">" +
        string.Concat(buttons.Append((Type: "close", Label: "Close")).Select(b =>
            "<button style=\"app-region:no-drag;font:inherit;margin:0 4px;padding:5px 14px;border-radius:999px;cursor:pointer;" +
            "border:1px solid #4a3a2c;background:#2a2018;color:#f3e9dc\" onclick=\"chrome.webview.postMessage({type:'" + b.Type + "'})\">" +
            b.Label + "</button>")) +
        "</p></div><style>code{color:#f3e9dc}</style></body></html>";

    // Why the server can't be started, as a page; null when nothing stands in the way.
    string? _problem;

    static readonly string NoNodePage = MessagePage(
        "Dwarfwatch needs <b>Node.js 18 or later</b> to run its server, and it isn't installed.<br><br>" +
        "Install it, then start Dwarfwatch again (a program only sees what is installed after it starts).",
        ("get-node", "Get Node.js"));

    static string OldNodePage(string version) => MessagePage(
        $"Dwarfwatch needs <b>Node.js 18 or later</b>; this computer has {version}.<br><br>" +
        "Install a newer one, then start Dwarfwatch again.", ("get-node", "Get Node.js"));

    static readonly string NoServerPage = MessagePage(
        "<code>server.js</code> wasn't found next to Dwarfwatch.exe.<br><br>" +
        "Unzip the whole release into one folder, or start the server yourself with <code>node server.js</code>.");

    /// <summary>Node's version, from <c>node --version</c>: (false, 0, "") when there is no node to run.</summary>
    static (bool Found, int Major, string Version) NodeVersion()
    {
        try
        {
            using var p = Process.Start(new ProcessStartInfo("node", "--version")
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
            });
            if (p is null) return (false, 0, "");
            var text = p.StandardOutput.ReadToEnd();
            p.WaitForExit(5000);
            var m = Regex.Match(text, @"v(\d+)\.\d+\.\d+");
            return m.Success ? (true, int.Parse(m.Groups[1].Value), m.Value) : (true, 0, text.Trim());
        }
        catch (Win32Exception)
        {
            return (false, 0, "");
        }
    }

    static readonly string WaitingPage = MessagePage($"Waiting for the Dwarfwatch server on localhost:{Port}…");

    static readonly string PortBusyPage = MessagePage(
        $"Port {Port} is in use by another program, so the Dwarfwatch server can't start.<br><br>" +
        "Close that program, or set DWARFWATCH_PORT to a free port and start Dwarfwatch again.");

    /// <summary>The server this window started stopped because its port was taken (server.js exits with 2).</summary>
    bool PortBusy => _server is { HasExited: true, ExitCode: 2 };

    /* ---------- server ---------- */

    static async Task<bool> ServerUpAsync()
    {
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
            // 127.0.0.1, not localhost: the server only listens on IPv4, and on Windows a refused
            // connection to ::1 takes about 2 s before .NET moves on to the IPv4 address.
            using var res = await http.GetAsync($"http://127.0.0.1:{Port}/api/state");
            return res.IsSuccessStatusCode;
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            return false;
        }
    }

    /// <summary>Starts server.js (found next to or above this program) when nothing answers on the port.</summary>
    async Task EnsureServerAsync()
    {
        _problem = null;
        if (await ServerUpAsync()) return;
        if (_server is { HasExited: false }) return; // ours is still starting up
        var script = FindServerScript();
        if (script is null) { _problem = NoServerPage; return; } // one started by hand is still picked up
        var node = await Task.Run(NodeVersion);
        if (!node.Found) { _problem = NoNodePage; return; }
        if (node.Major < 18) { _problem = OldNodePage(node.Version); return; }
        _server = Process.Start(new ProcessStartInfo("node", $"\"{script}\"")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(script)!,
            Environment = { ["PORT"] = Port },
        });
        if (_server is not null) KillWithThisApp(_server);
        for (var i = 0; i < 20 && _server is not { HasExited: true } && !await ServerUpAsync(); i++) await Task.Delay(250);
    }

    static string? FindServerScript()
    {
        var env = Environment.GetEnvironmentVariable("DWARFWATCH_SERVER") ?? Environment.GetEnvironmentVariable("AGENT_WATCH_SERVER");
        if (!string.IsNullOrEmpty(env) && File.Exists(env)) return env;
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "server.js");
            if (File.Exists(candidate) && File.Exists(Path.Combine(dir.FullName, "mine.js"))) return candidate;
        }
        return null;
    }

    void StopServer()
    {
        try
        {
            if (_server is { HasExited: false }) _server.Kill(entireProcessTree: true);
        }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception) { /* already gone or going */ }
    }

    // A job object that ends the processes in it when this app's handle to it closes, which Windows
    // does when the app exits in any way, including being killed in Task Manager. Without it, a killed
    // overlay left its node server running on the port, and the next start would use it and never stop it.
    static IntPtr _job;

    static void KillWithThisApp(Process p)
    {
        try
        {
            if (_job == IntPtr.Zero)
            {
                var job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return;
                var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                int size = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
                if (!SetInformationJobObject(job, 9 /* JobObjectExtendedLimitInformation */, ref info, size)) return;
                _job = job; // kept open (never closed) for the life of the app
            }
            AssignProcessToJobObject(_job, p.Handle);
        }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception) { /* exited already */ }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong Read, Write, Other, ReadBytes, WriteBytes, OtherBytes; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string? name);

    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size);

    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    /* ---------- new builds ---------- */
    // For working on Dwarfwatch itself: a build published to overlay\app-next, next to this app's folder,
    // takes over from this one. The app starts scripts\refresh-overlay.ps1 and closes; the script copies the
    // build over this folder and starts it. A session that Dwarfwatch drives can't do that swap itself:
    // whatever it starts is in the server's job object and ends with this app. Release builds have no
    // scripts folder next to server.js, so they never watch.

    FileSystemWatcher? _builds;
    readonly System.Windows.Forms.Timer _buildSettled = new() { Interval = 3000 }; // after the publish's last write
    string _here = "", _next = "", _refreshScript = "";

    void WatchForBuilds()
    {
        _here = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        var parent = Path.GetDirectoryName(_here);
        var server = FindServerScript();
        if (parent is null || server is null) return;
        _next = Path.Combine(parent, "app-next");
        _refreshScript = Path.Combine(Path.GetDirectoryName(server)!, "scripts", "refresh-overlay.ps1");
        if (!File.Exists(_refreshScript) || string.Equals(_here, _next, StringComparison.OrdinalIgnoreCase)) return;
        // the parent, as app-next may not exist yet; changes under bin\ and obj\ are left out below
        _builds = new FileSystemWatcher(parent, "Dwarfwatch.dll")
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size,
            SynchronizingObject = this,
        };
        FileSystemEventHandler changed = (_, e) =>
        {
            if (!string.Equals(Path.GetDirectoryName(e.FullPath), _next, StringComparison.OrdinalIgnoreCase)) return;
            _buildSettled.Stop();
            _buildSettled.Start();
        };
        _builds.Created += changed;
        _builds.Changed += changed;
        _builds.Renamed += (s, e) => changed(s, e);
        _builds.EnableRaisingEvents = true;
    }

    void UpdateToNewBuild()
    {
        try
        {
            var dll = Path.Combine(_next, "Dwarfwatch.dll");
            if (!File.Exists(dll) || File.ReadAllBytes(dll).AsSpan().SequenceEqual(File.ReadAllBytes(Path.Combine(_here, "Dwarfwatch.dll"))))
                return; // the same build as this one
            Process.Start(new ProcessStartInfo("powershell.exe",
                $"-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{_refreshScript}\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            Close();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or Win32Exception)
        {
            // still being written, or PowerShell would not start: the next write tries again
        }
    }

    /* ---------- position ---------- */

    Rectangle DefaultBounds()
    {
        // first start: bottom-right of the main screen (afterwards it reopens where it was left)
        var area = (Screen.PrimaryScreen ?? Screen.AllScreens[0]).WorkingArea;
        var size = LogicalToDeviceUnits(new Size(440, 320));
        var gap = LogicalToDeviceUnits(16);
        return new Rectangle(area.Right - size.Width - gap, area.Bottom - size.Height - gap, size.Width, size.Height);
    }

    Rectangle DefaultWindowBounds()
    {
        // first time as a normal window: in the middle of the main screen
        var area = (Screen.PrimaryScreen ?? Screen.AllScreens[0]).WorkingArea;
        var size = LogicalToDeviceUnits(new Size(900, 640));
        size = new Size(Math.Min(size.Width, area.Width), Math.Min(size.Height, area.Height));
        return new Rectangle(area.Left + (area.Width - size.Width) / 2, area.Top + (area.Height - size.Height) / 2, size.Width, size.Height);
    }

    // only if it is still (mostly) on a screen, e.g. not on a monitor that has been unplugged
    static bool OnScreen(Rectangle rect) =>
        !rect.IsEmpty && Screen.AllScreens.Any(s => s.WorkingArea.IntersectsWith(rect) &&
            Rectangle.Intersect(s.WorkingArea, rect).Width > 80);

    static SavedBounds? LoadSaved()
    {
        try
        {
            // the project used to be called Agent Watch: bring its saved window position over once
            var old = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentWatch", "overlay.json");
            if (!File.Exists(BoundsFile) && File.Exists(old)) { Directory.CreateDirectory(DataDir); File.Copy(old, BoundsFile); }
            return JsonSerializer.Deserialize<SavedBounds>(File.ReadAllText(BoundsFile));
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /* ---------- the taskbar badge ---------- */
    // As a normal window, the taskbar button shows how many sessions need you, as a small green disc with
    // the number (9+ above nine) over the dwarf, like the page's own favicon count; the title says it too,
    // for Alt+Tab and the button's tooltip. The overlay has no taskbar button, so only its title changes.

    int _waiting;
    ITaskbarList3? _taskbar;
    Icon? _badge;
    static readonly int WM_TASKBARBUTTONCREATED = RegisterWindowMessage("TaskbarButtonCreated");

    void SetWaiting(int n)
    {
        Text = n > 0 ? $"({n}) Dwarfwatch" : "Dwarfwatch";
        if (n == _waiting) return;
        _waiting = n;
        ShowBadge();
    }

    void ShowBadge()
    {
        if (!_windowed || !IsHandleCreated) return;
        try
        {
            if (_taskbar is null)
            {
                _taskbar = (ITaskbarList3)new TaskbarList();
                _taskbar.HrInit();
            }
            var old = _badge;
            _badge = _waiting > 0 ? DrawBadge(_waiting) : null;
            _taskbar.SetOverlayIcon(Handle, _badge?.Handle ?? IntPtr.Zero,
                _waiting > 0 ? $"{_waiting} session{(_waiting == 1 ? "" : "s")} need{(_waiting == 1 ? "s" : "")} you" : "");
            old?.Dispose();
        }
        catch (Exception ex) when (ex is COMException or InvalidCastException)
        {
            // no taskbar (Explorer restarting, or none at all): the title still says it
        }
    }

    Icon DrawBadge(int n)
    {
        var size = SystemInformation.SmallIconSize.Width; // 16 at 100%, scaled with the screen
        using var bmp = new Bitmap(size, size);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            using var fill = new SolidBrush(Color.FromArgb(61, 220, 151)); // the page's "needs you" green
            using var ring = new Pen(Color.FromArgb(18, 14, 11), Math.Max(1f, size / 16f));
            g.FillEllipse(fill, 0.5f, 0.5f, size - 1.5f, size - 1.5f);
            g.DrawEllipse(ring, 0.5f, 0.5f, size - 1.5f, size - 1.5f);
            var text = n > 9 ? "9+" : n.ToString();
            using var font = new Font("Segoe UI", size * (text.Length > 1 ? 0.5f : 0.66f), FontStyle.Bold, GraphicsUnit.Pixel);
            using var ink = new SolidBrush(Color.FromArgb(16, 38, 28));
            using var centre = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
            g.DrawString(text, font, ink, new RectangleF(0, 0.5f, size, size), centre);
        }
        var h = bmp.GetHicon();
        try { return (Icon)Icon.FromHandle(h).Clone(); }
        finally { DestroyIcon(h); }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int RegisterWindowMessage(string name);

    [DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr icon);

    [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090"), ClassInterface(ClassInterfaceType.None)]
    class TaskbarList { }

    // ITaskbarList, ITaskbarList2 and ITaskbarList3 in their vtable order; only HrInit and SetOverlayIcon are used.
    [ComImport, Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITaskbarList3
    {
        void HrInit();
        void AddTab(IntPtr hwnd);
        void DeleteTab(IntPtr hwnd);
        void ActivateTab(IntPtr hwnd);
        void SetActiveAlt(IntPtr hwnd);
        void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);
        void SetProgressValue(IntPtr hwnd, ulong completed, ulong total);
        void SetProgressState(IntPtr hwnd, int flags);
        void RegisterTab(IntPtr tab, IntPtr mdi);
        void UnregisterTab(IntPtr tab);
        void SetTabOrder(IntPtr tab, IntPtr insertBefore);
        void SetTabActive(IntPtr tab, IntPtr mdi, uint reserved);
        void ThumbBarAddButtons(IntPtr hwnd, uint count, IntPtr buttons);
        void ThumbBarUpdateButtons(IntPtr hwnd, uint count, IntPtr buttons);
        void ThumbBarSetImageList(IntPtr hwnd, IntPtr imageList);
        void SetOverlayIcon(IntPtr hwnd, IntPtr icon, [MarshalAs(UnmanagedType.LPWStr)] string description);
        void SetThumbnailTooltip(IntPtr hwnd, [MarshalAs(UnmanagedType.LPWStr)] string tip);
        void SetThumbnailClip(IntPtr hwnd, IntPtr clip);
    }

    /* ---------- the jump hotkey ---------- */
    // Registered for this window's handle (so again after a switch of mode, which makes a new window).
    // Windows lets a program that receives its hotkey take the foreground, so this works from any app.

    const string DefaultHotkey = "Win+Shift+D";
    const int WM_HOTKEY = 0x0312, HotkeyId = 1;
    const uint MOD_ALT = 0x1, MOD_CONTROL = 0x2, MOD_SHIFT = 0x4, MOD_WIN = 0x8, MOD_NOREPEAT = 0x4000;
    string Hotkey => _saved?.Hotkey ?? DefaultHotkey; // "" turns it off
    bool _hotkeyOn;

    /// <summary>"Win+Shift+D", "Ctrl+Alt+F9" and the like: modifiers, then one key named as in
    /// System.Windows.Forms.Keys. Null when it is not one.</summary>
    static (uint Mods, Keys Key)? ParseHotkey(string text)
    {
        uint mods = 0;
        var parts = text.Split('+', StringSplitOptions.TrimEntries);
        for (int i = 0; i < parts.Length - 1; i++)
        {
            switch (parts[i].ToLowerInvariant())
            {
                case "ctrl": case "control": mods |= MOD_CONTROL; break;
                case "alt": mods |= MOD_ALT; break;
                case "shift": mods |= MOD_SHIFT; break;
                case "win": case "windows": mods |= MOD_WIN; break;
                default: return null;
            }
        }
        var last = parts[^1];
        if (last.Length == 1 && char.IsDigit(last[0])) last = "D" + last; // "Ctrl+Alt+1": the D1 key
        if (mods == 0 || !Enum.TryParse<Keys>(last, true, out var key) || (key & Keys.Modifiers) != 0 || key == Keys.None) return null;
        return (mods, key);
    }

    void RegisterJumpHotkey()
    {
        if (Hotkey.Length == 0) return;
        var hk = ParseHotkey(Hotkey);
        _hotkeyOn = hk is { } k && RegisterHotKey(Handle, HotkeyId, k.Mods | MOD_NOREPEAT, (uint)k.Key);
    }

    void TellPageHotkey(string tried = "", string triedState = "")
    {
        var state = Hotkey.Length == 0 ? "off" : _hotkeyOn ? "on" : ParseHotkey(Hotkey) is null ? "invalid" : "taken";
        _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "hotkey", key = Hotkey, state, tried, triedState }));
    }

    /// <summary>From the settings panel: takes the new key at once and saves it, or keeps the old one when
    /// the new one is taken or not a hotkey; the page is told either way (tried, triedState).</summary>
    void SetHotkey(string key)
    {
        key = key.Trim();
        var parsed = key.Length == 0 ? null : ParseHotkey(key);
        if (key.Length > 0 && parsed is null) { TellPageHotkey(key, "invalid"); return; }
        var wasOn = _hotkeyOn;
        if (_hotkeyOn) { UnregisterHotKey(Handle, HotkeyId); _hotkeyOn = false; }
        if (parsed is { } k && !RegisterHotKey(Handle, HotkeyId, k.Mods | MOD_NOREPEAT, (uint)k.Key))
        {
            if (wasOn) RegisterJumpHotkey(); // taken: the old one stays
            TellPageHotkey(key, "taken");
            return;
        }
        _hotkeyOn = parsed is not null;
        var saved = LoadSaved() ?? _saved ?? FromRect(DefaultBounds(), Edge.Right | Edge.Bottom);
        WriteSaved(saved with { Hotkey = key });
        TellPageHotkey(key, key.Length == 0 ? "off" : "on");
    }

    void OnJumpHotkey()
    {
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Show();
        Activate();
        SetForegroundWindow(Handle);
        _web.Focus();
        _web.CoreWebView2?.PostWebMessageAsJson("{\"type\":\"next\"}");
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        if (_hotkeyOn) UnregisterHotKey(Handle, HotkeyId);
        _hotkeyOn = false;
        base.OnHandleDestroyed(e);
    }

    [DllImport("user32.dll")]
    static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);

    [DllImport("user32.dll")]
    static extern bool UnregisterHotKey(IntPtr hwnd, int id);

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hwnd);

    void SaveBounds()
    {
        var r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        var startWindowed = _windowed != Switching; // the mode to start in next: the other one when switching
        // written out even when it is the default, so the file shows where to change it; one edited into the
        // file while the app runs is kept (it applies from the next start)
        var hotkey = LoadSaved()?.Hotkey ?? Hotkey;
        if (_windowed)
        {
            var b = _saved ?? FromRect(DefaultBounds(), Edge.Right | Edge.Bottom); // no overlay spot yet: its default
            WriteSaved(b with { Windowed = startWindowed, Window = new SavedWindow(r.X, r.Y, r.Width, r.Height, WindowState == FormWindowState.Maximized), Hotkey = hotkey });
        }
        else WriteSaved(FromRect(WithoutChat(r), _anchor) with { Windowed = startWindowed, Window = _saved?.Window, Hotkey = hotkey });
    }

    static SavedBounds FromRect(Rectangle r, Edge anchor) => new(r.X, r.Y, r.Width, r.Height, (int)anchor);

    // plain "+" in the hotkey (the default encoder writes +), as people edit this file by hand
    static readonly JsonSerializerOptions SaveJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    void WriteSaved(SavedBounds b)
    {
        _saved = b;
        try
        {
            Directory.CreateDirectory(DataDir);
            File.WriteAllText(BoundsFile, JsonSerializer.Serialize(b, SaveJson));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // not worth bothering anyone about
        }
    }

    // X to Anchor: the overlay's spot; Anchor: the screen edges it was snapped to (Edge flags), none in files
    // from before snapping. Windowed: start as a normal window, at Window (none until it has been one).
    // Hotkey: the jump hotkey ("Win+Shift+D" when missing, "" for none).
    sealed record SavedBounds(int X, int Y, int Width, int Height, int Anchor = 0, bool Windowed = false, SavedWindow? Window = null, string? Hotkey = null);
    sealed record SavedWindow(int X, int Y, int Width, int Height, bool Maximized);

    /* ---------- snapping to the screen's edges and corners ---------- */
    // Dragged or resized within SnapDistance of an edge of the screen's work area (the screen minus the
    // taskbar), the window's visible frame lines up with it; near a corner it snaps to both edges. Hold
    // Alt to place it freely. The edges it ends up against are remembered, so it stays in its corner
    // when the resolution, the scaling or the taskbar changes, and when it starts again.

    [Flags]
    enum Edge { None = 0, Left = 1, Right = 2, Top = 4, Bottom = 8 }

    Edge _anchor;
    int SnapDistance => LogicalToDeviceUnits(24);

    const int WM_SIZING = 0x0214, WM_MOVING = 0x0216, WM_ENTERSIZEMOVE = 0x0231, WM_EXITSIZEMOVE = 0x0232;

    // Where a drag or resize started. Windows proposes each step as the current window plus the latest
    // mouse movement, so once snapped, a slow pull never got past the snap distance; positions are
    // worked out from the start of the drag instead, and the window lets go as soon as the pointer has.
    RECT _startRect;
    Point _startCursor;
    bool _dragging;
    const int WM_DISPLAYCHANGE = 0x007E, WM_SETTINGCHANGE = 0x001A, WM_DPICHANGED = 0x02E0, SPI_SETWORKAREA = 0x002F;

    /// <summary>How far the visible frame sits inside the window rectangle (the invisible resize borders).</summary>
    RECT Insets()
    {
        if (!GetWindowRect(Handle, out var win) ||
            DwmGetWindowAttribute(Handle, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, out RECT vis, Marshal.SizeOf<RECT>()) != 0)
            return default;
        return new RECT { Left = vis.Left - win.Left, Top = vis.Top - win.Top, Right = win.Right - vis.Right, Bottom = win.Bottom - vis.Bottom };
    }

    static Rectangle WorkAreaAt(Point p) => Screen.FromPoint(p).WorkingArea;

    /// <summary>Moving: shift the whole window onto the nearest edges of the screen under the pointer.</summary>
    void SnapMove(ref RECT r)
    {
        if (!_dragging) return; // moved with the keyboard: leave Windows' steps alone
        {
            var c = Cursor.Position;
            int w = r.Right - r.Left, h = r.Bottom - r.Top;
            r.Left = _startRect.Left + c.X - _startCursor.X; r.Top = _startRect.Top + c.Y - _startCursor.Y;
            r.Right = r.Left + w; r.Bottom = r.Top + h;
        }
        if ((ModifierKeys & Keys.Alt) != 0) return;
        var ins = Insets();
        var wa = WorkAreaAt(Cursor.Position);
        int d = SnapDistance, dx = 0, dy = 0;
        int left = r.Left + ins.Left, right = r.Right - ins.Right, top = r.Top + ins.Top, bottom = r.Bottom - ins.Bottom;
        if (Math.Abs(left - wa.Left) <= d) dx = wa.Left - left;
        else if (Math.Abs(right - wa.Right) <= d) dx = wa.Right - right;
        if (Math.Abs(top - wa.Top) <= d) dy = wa.Top - top;
        else if (Math.Abs(bottom - wa.Bottom) <= d) dy = wa.Bottom - bottom;
        r.Left += dx; r.Right += dx; r.Top += dy; r.Bottom += dy;
    }

    /// <summary>Resizing: snap only the edges being dragged (wParam: WMSZ_LEFT 1 … WMSZ_BOTTOMRIGHT 8).</summary>
    void SnapSize(int side, ref RECT r)
    {
        if (!_dragging) return; // sized with the keyboard: leave Windows' steps alone
        {
            var c = Cursor.Position;
            int dx = c.X - _startCursor.X, dy = c.Y - _startCursor.Y;
            var min = MinimumSize;
            if (side is 1 or 4 or 7) r.Left = Math.Min(_startRect.Left + dx, r.Right - min.Width);
            if (side is 2 or 5 or 8) r.Right = Math.Max(_startRect.Right + dx, r.Left + min.Width);
            if (side is 3 or 4 or 5) r.Top = Math.Min(_startRect.Top + dy, r.Bottom - min.Height);
            if (side is 6 or 7 or 8) r.Bottom = Math.Max(_startRect.Bottom + dy, r.Top + min.Height);
        }
        if ((ModifierKeys & Keys.Alt) != 0) return;
        var ins = Insets();
        var wa = WorkAreaAt(Cursor.Position);
        int d = SnapDistance;
        if (side is 1 or 4 or 7 && Math.Abs(r.Left + ins.Left - wa.Left) <= d) r.Left = wa.Left - ins.Left;
        if (side is 2 or 5 or 8 && Math.Abs(r.Right - ins.Right - wa.Right) <= d) r.Right = wa.Right + ins.Right;
        if (side is 3 or 4 or 5 && Math.Abs(r.Top + ins.Top - wa.Top) <= d) r.Top = wa.Top - ins.Top;
        if (side is 6 or 7 or 8 && Math.Abs(r.Bottom - ins.Bottom - wa.Bottom) <= d) r.Bottom = wa.Bottom + ins.Bottom;
    }

    /// <summary>Which work-area edges the visible frame touches right now.</summary>
    Edge TouchingEdges()
    {
        var ins = Insets();
        var b = Bounds;
        var wa = Screen.FromRectangle(b).WorkingArea;
        var e = Edge.None;
        if (Math.Abs(b.Left + ins.Left - wa.Left) <= 1) e |= Edge.Left;
        else if (Math.Abs(b.Right - ins.Right - wa.Right) <= 1) e |= Edge.Right;
        if (Math.Abs(b.Top + ins.Top - wa.Top) <= 1) e |= Edge.Top;
        else if (Math.Abs(b.Bottom - ins.Bottom - wa.Bottom) <= 1) e |= Edge.Bottom;
        return e;
    }

    /// <summary>Puts the window back against the edges it was snapped to, on its current screen.</summary>
    void ReAnchor()
    {
        if (_dragging || _anchor == Edge.None || WindowState != FormWindowState.Normal) return; // never mid-drag
        var ins = Insets();
        var b = Bounds;
        var wa = Screen.FromRectangle(b).WorkingArea;
        int x = b.X, y = b.Y;
        if (_anchor.HasFlag(Edge.Left)) x = wa.Left - ins.Left;
        else if (_anchor.HasFlag(Edge.Right)) x = wa.Right + ins.Right - b.Width;
        if (_anchor.HasFlag(Edge.Top)) y = wa.Top - ins.Top;
        else if (_anchor.HasFlag(Edge.Bottom)) y = wa.Bottom + ins.Bottom - b.Height;
        if (x != b.X || y != b.Y) Location = new Point(x, y);
    }

    /* ---------- no caption, normal frame ---------- */

    const int WM_NCCALCSIZE = 0x0083;

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        RegisterJumpHotkey();
        // Recalculate the frame now, so the caption is gone from the first paint: the page's bar takes its place
        // (in the overlay, and in a normal window, where the bar has the window's buttons; see WindowTitleBar.cs).
        SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0020);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_HOTKEY && (int)m.WParam == HotkeyId) { OnJumpHotkey(); return; }
        if (m.Msg == WM_TASKBARBUTTONCREATED && WM_TASKBARBUTTONCREATED != 0) { base.WndProc(ref m); ShowBadge(); return; }
        if (_windowed) { WindowedWndProc(ref m); return; } // a normal window: its caption is the page's bar, Windows snaps it
        switch (m.Msg)
        {
            case WM_MOVING:
            case WM_SIZING:
                var r = Marshal.PtrToStructure<RECT>(m.LParam);
                if (m.Msg == WM_MOVING) SnapMove(ref r); else SnapSize((int)m.WParam, ref r);
                Marshal.StructureToPtr(r, m.LParam, false);
                m.Result = (IntPtr)1;
                return;
            case WM_ENTERSIZEMOVE:
                // A mouse drag holds a button down; Alt+Space → Move/Size does not. (Physical buttons,
                // either one, so it also works with swapped buttons and while WebView2 owns the click.)
                _dragging = (GetAsyncKeyState(0x01) < 0 || GetAsyncKeyState(0x02) < 0) && GetWindowRect(Handle, out _startRect);
                _startCursor = Cursor.Position;
                break;
            case WM_EXITSIZEMOVE: // a drag or resize ended: remember what it is snapped to
                _dragging = false;
                _anchor = TouchingEdges();
                SaveSoon();
                break;
            case WM_DPICHANGED when _dragging:
                // dragged onto a monitor with other scaling: Windows resizes the window around the pointer
                // (lParam); carry on from there, or the window would keep the old offset from the pointer
                base.WndProc(ref m);
                _startRect = Marshal.PtrToStructure<RECT>(m.LParam);
                _startCursor = Cursor.Position;
                return;
            case WM_DISPLAYCHANGE:
            case WM_DPICHANGED:
            case WM_SETTINGCHANGE when (int)m.WParam == SPI_SETWORKAREA:
                base.WndProc(ref m);
                BeginInvoke(ReAnchor); // after Windows has moved things around
                return;
        }
        if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
        {
            // Let Windows compute the normal frame, then give the caption area back to the page.
            var top = Marshal.PtrToStructure<RECT>(m.LParam).Top;
            base.WndProc(ref m);
            var rect = Marshal.PtrToStructure<RECT>(m.LParam);
            rect.Top = top;
            Marshal.StructureToPtr(rect, m.LParam, false);
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll")]
    static extern short GetAsyncKeyState(int key);

    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT value, int size);

    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
