param([Parameter(Mandatory)][int]$ProcessId)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class WindowIdentity {
    delegate bool EnumWindow(IntPtr hwnd, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindow callback, IntPtr state);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int id);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);

    [StructLayout(LayoutKind.Sequential, Pack=4)] struct PropertyKey { public Guid format; public uint id; }
    [StructLayout(LayoutKind.Explicit, Size=24)] struct PropVariant {
        [FieldOffset(0)] public ushort type;
        [FieldOffset(8)] public IntPtr value;
    }
    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {
        void GetCount(out uint count);
        void GetAt(uint position, out PropertyKey key);
        void GetValue(ref PropertyKey key, out PropVariant value);
        void SetValue(ref PropertyKey key, ref PropVariant value);
        void Commit();
    }
    [DllImport("shell32.dll", PreserveSig=false)] static extern void SHGetPropertyStoreForWindow(
        IntPtr hwnd, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant value);
    public static IntPtr Find(int pid) {
        var result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
            int owner; GetWindowThreadProcessId(hwnd, out owner);
            if (owner != pid) return true;
            var title = new StringBuilder(128);
            GetWindowText(hwnd, title, title.Capacity);
            if (title.ToString() != "Codex Proxy") return true;
            result = hwnd;
            return false;
        }, IntPtr.Zero);
        if (result == IntPtr.Zero) throw new InvalidOperationException("Tested window was not found.");
        return result;
    }
    public static string Property(IntPtr hwnd, uint id) {
        var iid = typeof(IPropertyStore).GUID;
        IPropertyStore store; SHGetPropertyStoreForWindow(hwnd, ref iid, out store);
        try {
            var key = new PropertyKey { format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), id = id };
            PropVariant value; store.GetValue(ref key, out value);
            try { return value.type == 31 ? Marshal.PtrToStringUni(value.value) : null; }
            finally { PropVariantClear(ref value); }
        } finally { Marshal.ReleaseComObject(store); }
    }
}
'@
$hwnd = [WindowIdentity]::Find($ProcessId)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
[PSCustomObject]@{
    handle = $hwnd.ToInt64().ToString()
    minimized = [WindowIdentity]::IsIconic($hwnd)
    appId = [WindowIdentity]::Property($hwnd, 5)
    relaunch = [WindowIdentity]::Property($hwnd, 2)
} | ConvertTo-Json -Compress
