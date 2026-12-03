using System.Runtime.InteropServices;
using System.Text.Json;

namespace Dwarfwatch.Overlay;

// As a normal window, there is no separate title bar: the page's bar takes its place, with the window's minimize,
// maximize and close buttons at its right (drawn by the page, which sends "minimize", "maximize" and "close"), as
// MRAkdown's window does (MainForm.TitleBar.cs there). The window keeps its normal frame, so resizing, the shadow,
// rounded corners and snapping still work; only the caption is given to the page. The bar's empty parts are drag
// regions (CSS app-region, handled by WebView2: drag to move, double-click to maximize, right-click for the window
// menu). Hovering the page's maximize button doesn't bring up Windows 11's snap layouts: WebView2 only lets a page
// mark drag regions in a window like this one.
sealed partial class OverlayForm
{
    // The page's window buttons, in CSS px (see .ov-cap in index.html): the top resize strip stops before them,
    // so they reach the top edge like real ones.
    const int WindowButtonsWidth = 3 * 46;

    // The page covers the whole client area, so resizing from the top edge needs a thin strip of our own over the
    // top of the page (the other edges keep the normal, invisible resize borders). Hidden while maximized.
    readonly ResizeStrip _topStrip = new();
    bool _maximizedSaid;

    int TopStripHeight => LogicalToDeviceUnits(4);

    void InitWindowTitleBar()
    {
        if (!_windowed) return;
        _topStrip.BackColor = BackColor;
        Controls.Add(_topStrip);
        _topStrip.BringToFront();
        Resize += (_, _) => UpdateWindowState();
        DpiChanged += (_, _) => UpdateWindowState();
        UpdateWindowState();
    }

    // The top strip, and the page's maximize/restore button, in step with the window.
    void UpdateWindowState(bool tell = false)
    {
        if (!_windowed || !IsHandleCreated) return;
        var maximized = WindowState == FormWindowState.Maximized;
        _topStrip.Visible = !maximized;
        _topStrip.Bounds = new Rectangle(0, 0, Math.Max(0, ClientSize.Width - LogicalToDeviceUnits(WindowButtonsWidth)), TopStripHeight);
        if (maximized == _maximizedSaid && !tell) return;
        _maximizedSaid = maximized;
        _web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "window-state", maximized }));
    }

    void WindowedWndProc(ref Message m)
    {
        if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
        {
            // Let Windows compute the normal frame, then give the caption back to the client area.
            var top = Marshal.PtrToStructure<RECT>(m.LParam).Top;
            base.WndProc(ref m);
            var rect = Marshal.PtrToStructure<RECT>(m.LParam);
            // A maximized window reaches past the screen edges by its frame thickness; keep that part hidden.
            rect.Top = top + (IsZoomed(Handle) ? FrameThickness() : 0);
            Marshal.StructureToPtr(rect, m.LParam, false);
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
    }

    int FrameThickness() =>
        GetSystemMetricsForDpi(33 /* SM_CYFRAME */, (uint)DeviceDpi) + GetSystemMetricsForDpi(92 /* SM_CXPADDEDBORDER */, (uint)DeviceDpi);

    // The top resize strip: shows the resize cursor, and pressing it starts a resize from the top edge (or the
    // top-left corner), as if the press had been on the window's own frame.
    sealed class ResizeStrip : Panel
    {
        const int HTTOP = 12, HTTOPLEFT = 13, WM_NCLBUTTONDOWN = 0x00A1;
        int CornerWidth => LogicalToDeviceUnits(16);

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            Cursor = e.X < CornerWidth ? Cursors.SizeNWSE : Cursors.SizeNS;
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Left || FindForm() is not { } form) return;
            ReleaseCapture();
            SendMessage(form.Handle, WM_NCLBUTTONDOWN, e.X < CornerWidth ? HTTOPLEFT : HTTOP, IntPtr.Zero);
        }
    }

    [DllImport("user32.dll")]
    static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr hwnd, int msg, int wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool IsZoomed(IntPtr hwnd);

    [DllImport("user32.dll")]
    static extern int GetSystemMetricsForDpi(int index, uint dpi);
}
