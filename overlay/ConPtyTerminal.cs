using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Dwarfwatch.Overlay;

// A shell in a Windows pseudo console (ConPTY), for a Terminal panel: what the shell writes comes out as text
// (Output, on a background thread, with its escape sequences, for xterm.js to draw); what you type goes in with
// Write; Resize follows the panel. Disposing it closes the pseudo console, which ends the shell. Nothing here
// knows about the window or the page (TerminalPanels.cs does), so it can be tried on its own.
sealed class ConPtyTerminal : IDisposable
{
    public event Action<string>? Output;  // on a background thread
    public event Action<int>? Exited;     // the shell's exit code, on a background thread

    IntPtr _pc;                            // the pseudo console
    readonly SafeFileHandle _input, _output; // our ends: what we write in, what we read out
    readonly IntPtr _process, _thread;
    readonly FileStream _writer;
    int _disposed;

    ConPtyTerminal(IntPtr pc, SafeFileHandle input, SafeFileHandle output, IntPtr process, IntPtr thread)
    {
        _pc = pc; _input = input; _output = output; _process = process; _thread = thread;
        _writer = new FileStream(_input, FileAccess.Write, 1, false);
        new Thread(ReadLoop) { IsBackground = true, Name = "ConPTY output" }.Start();
        new Thread(WaitForExit) { IsBackground = true, Name = "ConPTY exit" }.Start();
    }

    /// <summary>Starts commandLine in a new pseudo console of cols x rows, in cwd (null: ours).</summary>
    public static ConPtyTerminal Start(string commandLine, string? cwd, short cols, short rows)
    {
        if (!CreatePipe(out var inRead, out var inWrite, IntPtr.Zero, 0)) throw new Win32Exception();
        if (!CreatePipe(out var outRead, out var outWrite, IntPtr.Zero, 0)) throw new Win32Exception();
        var hr = CreatePseudoConsole(new COORD { X = Math.Max((short)1, cols), Y = Math.Max((short)1, rows) }, inRead, outWrite, 0, out var pc);
        // the pseudo console keeps its own copies of its ends
        inRead.Dispose();
        outWrite.Dispose();
        if (hr != 0) { inWrite.Dispose(); outRead.Dispose(); throw new Win32Exception(hr); }

        var size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        var attrs = Marshal.AllocHGlobal(size);
        try
        {
            if (!InitializeProcThreadAttributeList(attrs, 1, 0, ref size)) throw new Win32Exception();
            if (!UpdateProcThreadAttribute(attrs, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, pc, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception();
            var si = new STARTUPINFOEX { lpAttributeList = attrs };
            si.StartupInfo.cb = Marshal.SizeOf<STARTUPINFOEX>();
            // no standard handles of ours: the shell gets the pseudo console's (a program started with its output
            // redirected would otherwise hand those down)
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            var cmd = new StringBuilder(commandLine);
            if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                    IntPtr.Zero, string.IsNullOrEmpty(cwd) ? null : cwd, ref si, out var pi))
            {
                var err = Marshal.GetLastWin32Error();
                ClosePseudoConsole(pc);
                inWrite.Dispose();
                outRead.Dispose();
                throw new Win32Exception(err);
            }
            return new ConPtyTerminal(pc, inWrite, outRead, pi.hProcess, pi.hThread);
        }
        finally
        {
            DeleteProcThreadAttributeList(attrs);
            Marshal.FreeHGlobal(attrs);
        }
    }

    public void Write(string text)
    {
        if (_disposed != 0 || text.Length == 0) return;
        try
        {
            var bytes = Encoding.UTF8.GetBytes(text);
            _writer.Write(bytes, 0, bytes.Length);
            _writer.Flush();
        }
        catch (IOException) { /* the shell has gone */ }
        catch (ObjectDisposedException) { }
    }

    public void Resize(short cols, short rows)
    {
        if (_disposed == 0 && _pc != IntPtr.Zero) ResizePseudoConsole(_pc, new COORD { X = Math.Max((short)1, cols), Y = Math.Max((short)1, rows) });
    }

    void ReadLoop()
    {
        var decoder = Encoding.UTF8.GetDecoder(); // keeps a character split across two reads whole
        var bytes = new byte[8192];
        var chars = new char[Encoding.UTF8.GetMaxCharCount(bytes.Length)];
        try
        {
            using var reader = new FileStream(_output, FileAccess.Read, 1, false);
            int n;
            while ((n = reader.Read(bytes, 0, bytes.Length)) > 0)
            {
                var c = decoder.GetChars(bytes, 0, n, chars, 0);
                if (c > 0) Output?.Invoke(new string(chars, 0, c));
            }
        }
        catch (IOException) { /* the pseudo console closed */ }
        catch (ObjectDisposedException) { }
    }

    void WaitForExit()
    {
        WaitForSingleObject(_process, INFINITE);
        GetExitCodeProcess(_process, out var code);
        Exited?.Invoke((int)code);
        // closing the pseudo console lets the last output through and ends the read loop
        ClosePc();
    }

    void ClosePc()
    {
        var pc = Interlocked.Exchange(ref _pc, IntPtr.Zero);
        if (pc != IntPtr.Zero) ClosePseudoConsole(pc);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        ClosePc(); // the shell ends with its console
        if (WaitForSingleObject(_process, 2000) != 0) TerminateProcess(_process, 1);
        try { _writer.Dispose(); } catch (IOException) { }
        _output.Dispose();
        CloseHandle(_thread);
        CloseHandle(_process);
    }

    /// <summary>The shell for a terminal: PowerShell 7 (pwsh) when it is on the PATH, else Windows PowerShell.</summary>
    public static string DefaultShell()
    {
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            try { if (dir.Length > 0 && File.Exists(Path.Combine(dir, "pwsh.exe"))) return "pwsh.exe -NoLogo"; }
            catch (ArgumentException) { /* a malformed PATH entry */ }
        }
        return "powershell.exe -NoLogo";
    }

    /* ---------- Windows ---------- */

    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000, CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016, STARTF_USESTDHANDLES = 0x00000100;
    const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X, Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string? lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [DllImport("kernel32.dll")]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

    [DllImport("kernel32.dll")]
    static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

    [DllImport("kernel32.dll")]
    static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, IntPtr lpPipeAttributes, int nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize,
        IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string? lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
        bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string? lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr hObject);
}
