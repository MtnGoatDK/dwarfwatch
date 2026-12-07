using System.ComponentModel;
using System.Diagnostics;

namespace Dwarfwatch.Overlay;

/// <summary>
/// The app: two windows, either or both open. The overlay is the mine, small and always on top, a bar of
/// shortcuts to your sessions; the Dwarfwatch window holds the panels (chats, folders, files, terminals).
/// They share the server, the jump hotkey and the watch for new builds, which live here. The app ends when
/// both are closed, and next time opens the ones that were open when it ended.
/// </summary>
sealed class DwarfwatchApp : ApplicationContext
{
    public static DwarfwatchApp Current { get; private set; } = null!;

    OverlayForm? _overlay, _window;
    readonly JumpHotkey _hotkey;
    bool _quitting; // closing both for a new build: each stays marked as open for the next start
    SynchronizationContext? _ui;

    public DwarfwatchApp()
    {
        Current = this;
        _hotkey = new JumpHotkey(OnJumpHotkey);
        var saved = Saved.Load();
        // files from before both could be open say which one to start in (Windowed)
        var window = saved?.WindowOpen ?? saved?.Windowed ?? false;
        var overlay = saved?.OverlayOpen ?? !(saved?.Windowed ?? false);
        if (window) Open(windowed: true);
        if (overlay || !window) Open(windowed: false);
        _ui = SynchronizationContext.Current; // WinForms' own, installed by the first form
        _buildSettled.Tick += (_, _) => { _buildSettled.Stop(); UpdateToNewBuild(); };
        WatchForBuilds();
    }

    IEnumerable<OverlayForm> Forms => new[] { _overlay, _window }.OfType<OverlayForm>();

    /// <summary>Shows the overlay or the window, opening it if it is not open; brought to the front either way.</summary>
    public OverlayForm Open(bool windowed)
    {
        var form = windowed ? _window : _overlay;
        if (form is not null) { form.BringUp(); return form; }
        form = new OverlayForm(windowed);
        if (windowed) _window = form; else _overlay = form;
        Saved.Update(s => windowed ? s with { WindowOpen = true } : s with { OverlayOpen = true });
        form.FormClosed += (_, e) => Closed(form, e.CloseReason);
        form.Show();
        return form;
    }

    void Closed(OverlayForm form, CloseReason reason)
    {
        var windowed = form == _window;
        if (windowed) _window = null; else _overlay = null;
        var other = windowed ? _overlay : _window;
        // closed by you while the other stays: not open next time (the last one to close is)
        if (other is not null && !_quitting && reason == CloseReason.UserClosing)
            Saved.Update(s => windowed ? s with { WindowOpen = false } : s with { OverlayOpen = false });
        if (other is not null) return;
        _builds?.Dispose();
        _hotkey.Dispose();
        OverlayForm.StopServer();
        ExitThread();
    }

    /* ---------- the jump hotkey ---------- */
    // The overlay takes it when it is open (it opens each session where it runs), else the window.

    void OnJumpHotkey()
    {
        var form = _overlay ?? _window;
        if (form is null) return;
        form.BringUp();
        form.TellPage("{\"type\":\"next\"}");
    }

    /// <summary>The hotkey's state, for a page that has just loaded.</summary>
    public void TellHotkey(OverlayForm form) => form.TellPage(_hotkey.StateJson());

    /// <summary>From a page's settings: another hotkey, or "" for none. That page hears how it went; the other the new state.</summary>
    public void SetHotkey(OverlayForm from, string key)
    {
        var answer = _hotkey.Set(key);
        foreach (var f in Forms) f.TellPage(f == from ? answer : _hotkey.StateJson());
    }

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
        var server = OverlayForm.FindServerScript();
        if (parent is null || server is null || _ui is null) return;
        _next = Path.Combine(parent, "app-next");
        _refreshScript = Path.Combine(Path.GetDirectoryName(server)!, "scripts", "refresh-overlay.ps1");
        if (!File.Exists(_refreshScript) || string.Equals(_here, _next, StringComparison.OrdinalIgnoreCase)) return;
        // the parent, as app-next may not exist yet; changes under bin\ and obj\ are left out below
        _builds = new FileSystemWatcher(parent, "Dwarfwatch.dll")
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size,
        };
        FileSystemEventHandler changed = (_, e) =>
        {
            if (!string.Equals(Path.GetDirectoryName(e.FullPath), _next, StringComparison.OrdinalIgnoreCase)) return;
            _ui.Post(_ => { _buildSettled.Stop(); _buildSettled.Start(); }, null); // on the UI thread, where the timer lives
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
            _quitting = true;
            foreach (var f in Forms.ToList()) f.Close();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or Win32Exception)
        {
            // still being written, or PowerShell would not start: the next write tries again
        }
    }
}
