namespace Dwarfwatch.Overlay;

static class Program
{
    [STAThread]
    static void Main()
    {
        // One overlay at a time: starting it again does nothing while one is open.
        using var single = new Mutex(true, @"Local\Dwarfwatch.Overlay", out var first);
        if (!first) return;
        ApplicationConfiguration.Initialize();
        // Switching between the overlay and a normal window closes the form and opens a new one in the
        // other mode (a live window can't get a taskbar button without its handle being recreated, which
        // WebView2 does not survive).
        OverlayForm form;
        do Application.Run(form = new OverlayForm());
        while (form.Switching);
    }
}
