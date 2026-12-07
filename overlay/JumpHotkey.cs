using System.Runtime.InteropServices;
using System.Text.Json;

namespace Dwarfwatch.Overlay;

/// <summary>
/// The jump hotkey (Win+Shift+D unless overlay.json says otherwise): registered once for the app, on a
/// message-only window of its own, so it works whichever of the two windows is open. Windows lets a program
/// that receives its hotkey take the foreground, so it works from any app.
/// </summary>
sealed class JumpHotkey : NativeWindow, IDisposable
{
    public const string Default = "Win+Shift+D";
    const int WM_HOTKEY = 0x0312, Id = 1;
    const uint MOD_ALT = 0x1, MOD_CONTROL = 0x2, MOD_SHIFT = 0x4, MOD_WIN = 0x8, MOD_NOREPEAT = 0x4000;

    readonly Action _pressed;
    string _key; // "" turns it off
    bool _on;

    public JumpHotkey(Action pressed)
    {
        _pressed = pressed;
        _key = Saved.Load()?.Hotkey ?? Default;
        CreateHandle(new CreateParams { Parent = new IntPtr(-3) }); // HWND_MESSAGE
        Register();
    }

    /// <summary>"Win+Shift+D", "Ctrl+Alt+F9" and the like: modifiers, then one key named as in
    /// System.Windows.Forms.Keys. Null when it is not one.</summary>
    static (uint Mods, Keys Key)? Parse(string text)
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

    void Register()
    {
        if (_key.Length == 0) return;
        _on = Parse(_key) is { } k && RegisterHotKey(Handle, Id, k.Mods | MOD_NOREPEAT, (uint)k.Key);
    }

    /// <summary>For the page, which names the key in its hints and says so when it is taken.</summary>
    public string StateJson(string tried = "", string triedState = "")
    {
        var state = _key.Length == 0 ? "off" : _on ? "on" : Parse(_key) is null ? "invalid" : "taken";
        return JsonSerializer.Serialize(new { type = "hotkey", key = _key, state, tried, triedState });
    }

    /// <summary>Takes the new key at once and saves it, or keeps the old one when the new one is taken or not
    /// a hotkey. Returns the answer for the page that asked (tried, triedState).</summary>
    public string Set(string key)
    {
        key = key.Trim();
        var parsed = key.Length == 0 ? null : Parse(key);
        if (key.Length > 0 && parsed is null) return StateJson(key, "invalid");
        var wasOn = _on;
        if (_on) { UnregisterHotKey(Handle, Id); _on = false; }
        if (parsed is { } k && !RegisterHotKey(Handle, Id, k.Mods | MOD_NOREPEAT, (uint)k.Key))
        {
            if (wasOn) Register(); // taken: the old one stays
            return StateJson(key, "taken");
        }
        _on = parsed is not null;
        _key = key;
        Saved.Update(s => s with { Hotkey = key });
        return StateJson(key, key.Length == 0 ? "off" : "on");
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_HOTKEY && (int)m.WParam == Id) { _pressed(); return; }
        base.WndProc(ref m);
    }

    public void Dispose()
    {
        if (_on) UnregisterHotKey(Handle, Id);
        _on = false;
        DestroyHandle();
    }

    [DllImport("user32.dll")]
    static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);

    [DllImport("user32.dll")]
    static extern bool UnregisterHotKey(IntPtr hwnd, int id);
}
