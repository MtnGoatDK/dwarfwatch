namespace Dwarfwatch.Overlay;

static class Program
{
    [STAThread]
    static void Main()
    {
        // One app at a time: starting it again does nothing while it runs.
        using var single = new Mutex(true, @"Local\Dwarfwatch.Overlay", out var first);
        if (!first) return;
        ApplicationConfiguration.Initialize();
        Application.Run(new DwarfwatchApp());
    }
}
