using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

internal static class TaskbarIdentity
{
    private const string AppId = "Kingdo.CodexProxy.Desktop";
    private static readonly Guid AppModel = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
    private enum Property : uint { RelaunchCommand = 2, RelaunchIcon = 3, RelaunchName = 4, Id = 5 }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyKey { internal Guid Format; internal Property Id; }

    // PROPVARIANT is 24 bytes in the x64 desktop host.
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PropVariant {
        [FieldOffset(0)] internal ushort Type;
        [FieldOffset(8)] internal IntPtr String;
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore {
        void GetCount(out uint count);
        void GetAt(uint index, out PropertyKey key);
        void GetValue(ref PropertyKey key, out PropVariant value);
        void SetValue(ref PropertyKey key, ref PropVariant value);
        void Commit();
    }

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int capacity, IntPtr findData, uint flags);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, PreserveSig = false)]
    private static extern void SetCurrentProcessExplicitAppUserModelID(string id);
    [DllImport("shell32.dll", ExactSpelling = true, PreserveSig = false)]
    private static extern void SHGetPropertyStoreForWindow(IntPtr window, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);
    [DllImport("shell32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern void SHChangeNotify(int events, uint flags, string path, IntPtr unused);
    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant value);

    private static void Set(IPropertyStore store, Property property, string text)
    {
        var key = new PropertyKey { Format = AppModel, Id = property };
        var value = new PropVariant();
        if (text != null) {
            value.Type = (ushort)VarEnum.VT_LPWSTR;
            value.String = Marshal.StringToCoTaskMemUni(text);
        }
        try { store.SetValue(ref key, ref value); }
        finally { PropVariantClear(ref value); }
    }

    internal static void SetProcess() { SetCurrentProcessExplicitAppUserModelID(AppId); }

    internal static void SetWindow(IntPtr window, bool clear)
    {
        var iid = typeof(IPropertyStore).GUID;
        IPropertyStore store;
        SHGetPropertyStoreForWindow(window, ref iid, out store);
        try {
            var launcher = Path.Combine(DesktopApp.Install, "CodexProxy.exe");
            Set(store, Property.RelaunchCommand, clear ? null : "\"" + launcher + "\"");
            Set(store, Property.RelaunchIcon, clear ? null : launcher + ",0");
            Set(store, Property.RelaunchName, clear ? null : DesktopApp.Name);
            // Set the ID last so Explorer sees the relaunch metadata when grouping the window.
            Set(store, Property.Id, clear ? null : AppId);
        } finally { Marshal.ReleaseComObject(store); }
    }

    internal static void UpdateStartMenuShortcut()
    {
        var shortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), DesktopApp.Name + ".lnk");
        if (!File.Exists(shortcut)) return;
        var link = new ShellLink();
        try {
            var file = (IPersistFile)link;
            file.Load(shortcut, 2); // STGM_READWRITE permits changing the link's property store.
            var path = new StringBuilder(32768);
            ((IShellLinkW)link).GetPath(path, path.Capacity, IntPtr.Zero, 0);
            if (!String.Equals(path.ToString(), Path.Combine(DesktopApp.Install, "CodexProxy.exe"), StringComparison.OrdinalIgnoreCase)) return;
            var store = (IPropertyStore)link;
            var key = new PropertyKey { Format = AppModel, Id = Property.Id };
            PropVariant value;
            store.GetValue(ref key, out value);
            try {
                if (value.Type == (ushort)VarEnum.VT_LPWSTR && Marshal.PtrToStringUni(value.String) == AppId) return;
            } finally { PropVariantClear(ref value); }
            Set(store, Property.Id, AppId);
            store.Commit();
            file.Save(shortcut, true);
            SHChangeNotify(0x2000, 5, shortcut, IntPtr.Zero); // SHCNE_UPDATEITEM, SHCNF_PATHW
        } finally { Marshal.ReleaseComObject(link); }
    }
}
