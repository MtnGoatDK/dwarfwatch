using System.Text.Encodings.Web;
using System.Text.Json;

namespace Dwarfwatch.Overlay;

/// <summary>
/// overlay.json in Dwarfwatch's data folder: where the overlay and the window were, which were open, and the
/// jump hotkey. Each part is read, changed and written back on its own, so a change keeps the rest (also what
/// was edited into the file by hand meanwhile).
/// </summary>
static class Saved
{
    public static readonly string DataDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Dwarfwatch");
    static readonly string File_ = Path.Combine(DataDir, "overlay.json");

    // plain "+" in the hotkey (the default encoder writes +), as people edit this file by hand
    static readonly JsonSerializerOptions Json = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    public static SavedBounds? Load()
    {
        try
        {
            // the project used to be called Agent Watch: bring its saved window position over once
            var old = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentWatch", "overlay.json");
            if (!File.Exists(File_) && File.Exists(old)) { Directory.CreateDirectory(DataDir); File.Copy(old, File_); }
            return JsonSerializer.Deserialize<SavedBounds>(File.ReadAllText(File_));
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    public static void Update(Func<SavedBounds, SavedBounds> change)
    {
        var b = change(Load() ?? new SavedBounds(0, 0, 0, 0)); // no spot yet: the overlay's default place
        // the hotkey written out even when it is the default, so the file shows where to change it
        b = b with { Hotkey = b.Hotkey ?? JumpHotkey.Default };
        try
        {
            Directory.CreateDirectory(DataDir);
            File.WriteAllText(File_, JsonSerializer.Serialize(b, Json));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // not worth bothering anyone about
        }
    }
}

// X to Anchor: the overlay's spot; Anchor: the screen edges it was snapped to (Edge flags), none in files
// from before snapping. Window: the Dwarfwatch window's spot (none until it has been open). OverlayOpen and
// WindowOpen: which to open at the start; files from before both could be open have Windowed instead (the
// one to start). Hotkey: the jump hotkey ("Win+Shift+D" when missing, "" for none).
sealed record SavedBounds(int X, int Y, int Width, int Height, int Anchor = 0, bool Windowed = false, SavedWindow? Window = null,
    string? Hotkey = null, bool? OverlayOpen = null, bool? WindowOpen = null);
sealed record SavedWindow(int X, int Y, int Width, int Height, bool Maximized);
