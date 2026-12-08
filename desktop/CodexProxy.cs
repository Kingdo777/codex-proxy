using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class DesktopApp
{
    internal const string Name = "Codex Proxy";
    internal static readonly string App = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd('\\');
    internal static readonly string Install = InstallationRoot();
    internal static readonly string Data = Path.GetFullPath(Environment.GetEnvironmentVariable("CODEX_PROXY_DATA_DIR") ??
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "codex-proxy"));
    internal static readonly Uri Home = ManagementAddress();
    internal static readonly bool Diagnostics = Environment.GetEnvironmentVariable("CODEX_PROXY_DESKTOP_DIAGNOSTICS") == "1";

    internal static void Trace(string message)
    {
        if (!Diagnostics) return;
        try {
            Directory.CreateDirectory(Data);
            File.AppendAllText(Path.Combine(Data,"desktop-diagnostics.log"),DateTime.UtcNow.ToString("O")+" "+
                Process.GetCurrentProcess().Id+" "+message.Replace('\r',' ').Replace('\n',' ')+Environment.NewLine);
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    internal static void TraceError(Exception ex)
    {
        for (var cause = ex; cause != null; cause = cause.InnerException)
            Trace(cause.GetType().FullName+" HRESULT=0x"+cause.HResult.ToString("X8")+" "+cause.Message);
    }

    private static Uri ManagementAddress()
    {
        int port;
        if (!Int32.TryParse(Environment.GetEnvironmentVariable("CODEX_PROXY_PORT") ?? "4317", out port) || port < 1 || port > 65535)
            throw new ArgumentException("CODEX_PROXY_PORT 需要有效的端口号。");
        return new Uri("http://127.0.0.1:" + port + "/");
    }

    private static string InstallationRoot()
    {
        var folder = new DirectoryInfo(App);
        if (folder.Parent != null && folder.Parent.Parent != null && folder.Parent.Parent.Parent != null &&
            folder.Parent.Name.Equals("versions", StringComparison.OrdinalIgnoreCase) &&
            folder.Parent.Parent.Name.Equals(".codex-proxy-updates", StringComparison.OrdinalIgnoreCase))
            return folder.Parent.Parent.Parent.FullName;
        return App;
    }

    internal static Version VersionOf(string folder)
    {
        var json = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(folder, "package.json")));
        return Version.Parse((string)json["version"]);
    }

    internal static string Selected()
    {
        try {
            var updates = Path.Combine(Install, ".codex-proxy-updates");
            var versionText = File.ReadAllText(Path.Combine(updates, "current")).Trim();
            if (!Regex.IsMatch(versionText, @"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")) return Install;
            var version = Version.Parse(versionText);
            var folder = Path.Combine(updates, "versions", versionText);
            if (version.CompareTo(VersionOf(Install)) <= 0 || !version.Equals(VersionOf(folder))) return Install;
            foreach (var file in new[] { "CodexProxy.exe", "server.mjs", "public/index.html", "Microsoft.Web.WebView2.Core.dll",
                    "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll" })
                if (!File.Exists(Path.Combine(folder, file))) return Install;
            return folder;
        } catch (IOException) { return Install; }
        catch (UnauthorizedAccessException) { return Install; }
        catch (ArgumentException) { return Install; }
        catch (FormatException) { return Install; }
        catch (OverflowException) { return Install; }
        catch (KeyNotFoundException) { return Install; }
        catch (InvalidOperationException) { return Install; }
    }

    internal static void Launch(string folder)
    {
        using (Process.Start(new ProcessStartInfo {
            FileName = Path.Combine(folder, "CodexProxy.exe"),
            WorkingDirectory = folder, UseShellExecute = false
        })) { }
    }

    internal static string Key()
    {
        using (var hash = SHA256.Create()) {
            return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(Data.TrimEnd('\\').ToUpperInvariant()+"|"+Home.Port)))
                .Replace("-", "").Substring(0, 24);
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool registerShortcut = args.Length == 1 && args[0] == "--register-start-menu";
        try {
            if (registerShortcut) { TaskbarIdentity.UpdateStartMenuShortcut(); return 0; }
            TaskbarIdentity.SetProcess();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var selected = Selected();
            if (!selected.Equals(App, StringComparison.OrdinalIgnoreCase)) {
                Launch(selected);
                return 0;
            }
            bool owner, restart;
            string key = @"Local\CodexProxy-" + Key();
            using (var activate = new EventWaitHandle(false, EventResetMode.AutoReset, key + "-show"))
            using (var gate = new Mutex(true, key, out owner)) {
                if (!owner) { activate.Set(); return 0; }
                // An in-app update can start here with a shortcut created by an older installer.
                try { TaskbarIdentity.UpdateStartMenuShortcut(); }
                catch (Exception ex) when (ex is COMException || ex is IOException || ex is UnauthorizedAccessException) { TraceError(ex); }
                Trace("starting version "+VersionOf(App)+"; x64="+Environment.Is64BitProcess+"; userInteractive="+Environment.UserInteractive);
                CoreWebView2Environment.SetLoaderDllFolderPath(App);
                using (var window = new ProxyWindow()) {
                    var listener = ThreadPool.RegisterWaitForSingleObject(activate,
                        delegate(object unused, bool timeout) { window.ActivateFromAnotherLaunch(); }, null, Timeout.Infinite, false);
                    try { Application.Run(window); restart = window.Restart; }
                    finally { listener.Unregister(null); }
                }
                gate.ReleaseMutex();
            }
            if (restart) Launch(Install);
            return 0;
        } catch (Exception ex) {
            TraceError(ex);
            if (registerShortcut) return 1;
            MessageBox.Show(ex.GetBaseException().Message, Name, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}

internal sealed class ProxyWindow : Form
{
    private readonly LinkLabel notice;
    private readonly WebView2 browser;
    private Process service;
    private ulong currentNavigation;
    private Uri navigationTarget;
    private bool closing, finished, updateWaiting;
    internal bool Restart { get; private set; }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try { TaskbarIdentity.SetWindow(Handle, false); }
        catch (COMException ex) { DesktopApp.TraceError(ex); }
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        try { TaskbarIdentity.SetWindow(Handle, true); }
        catch (COMException ex) { DesktopApp.TraceError(ex); }
        base.OnHandleDestroyed(e);
    }

    internal ProxyWindow()
    {
        Text = DesktopApp.Name;
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1240, 840); MinimumSize = new Size(700, 500);
        AutoScaleMode = AutoScaleMode.Dpi;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch (ArgumentException) { }
        browser = new WebView2 { Dock = DockStyle.Fill };
        notice = new LinkLabel { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
            Text = "正在连接本机 Codex Proxy…", BackColor = Color.FromArgb(246,247,244) };
        notice.Links.Clear();
        notice.LinkClicked += delegate {
            if (!closing && navigationTarget != null) browser.CoreWebView2.Navigate(navigationTarget.AbsoluteUri);
        };
        Controls.Add(browser); Controls.Add(notice);
        notice.BringToFront();
    }

    internal void ActivateFromAnotherLaunch()
    {
        if (!IsHandleCreated || IsDisposed) return;
        try {
            BeginInvoke((Action)delegate {
                if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                Show(); Activate(); BringToFront();
            });
        } catch (InvalidOperationException) { }
    }

    private static async Task<Dictionary<string,object>> ReadStatus()
    {
        return await Task.Run(delegate {
            var request = (HttpWebRequest)WebRequest.Create(new Uri(DesktopApp.Home, "/api/desktop/status"));
            request.Proxy = null; request.AllowAutoRedirect = false; request.Timeout = 700; request.ReadWriteTimeout = 700;
            try {
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8)) {
                    if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > 4096) return null;
                    var buffer = new char[4097];
                    int count = reader.ReadBlock(buffer,0,buffer.Length);
                    if (count >= buffer.Length) return null;
                    var status = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(new string(buffer,0,count));
                    object product;
                    return status != null && status.TryGetValue("product", out product) && Equals(product, "codex-proxy") ? status : null;
                }
            } catch (WebException) { return null; }
            catch (IOException) { return null; }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
        });
    }

    private async Task StartOrAttach()
    {
        if (await ReadStatus() != null || closing) return;
        var runtime = Path.Combine(DesktopApp.Install, "runtime", "node.exe");
        if (!File.Exists(runtime)) throw new FileNotFoundException("没有找到随包的 runtime\\node.exe，请完整安装 Windows 应用。");
        if (!File.Exists(Path.Combine(DesktopApp.App,"server.mjs"))) throw new FileNotFoundException("安装目录缺少 server.mjs。");
        var start = new ProcessStartInfo {
            FileName = runtime, Arguments = "server.mjs", WorkingDirectory = DesktopApp.App,
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true, StandardErrorEncoding = Encoding.UTF8
        };
        start.EnvironmentVariables["CODEX_PROXY_INSTALL_ROOT"] = DesktopApp.Install;
        start.EnvironmentVariables["CODEX_PROXY_APP_ROOT"] = DesktopApp.App;
        start.EnvironmentVariables["CODEX_PROXY_DATA_DIR"] = DesktopApp.Data;
        start.EnvironmentVariables["CODEX_PROXY_DESKTOP_HOST"] = "1";
        var child = new Process { StartInfo = start };
        string error = null;
        child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
            if (!String.IsNullOrWhiteSpace(e.Data) && e.Data.StartsWith("Codex Proxy 启动失败",StringComparison.Ordinal)) error = e.Data;
        };
        try { child.Start(); } catch { child.Dispose(); throw; }
        service = child;
        service.BeginErrorReadLine(); service.BeginOutputReadLine();
        var timer = Stopwatch.StartNew();
        while (!closing && timer.Elapsed < TimeSpan.FromSeconds(25)) {
            var status = await ReadStatus();
            if (closing) return;
            if (status != null) {
                object pid;
                if (status.TryGetValue("pid",out pid) && Convert.ToInt32(pid) == service.Id) return;
                // A concurrently started website owns the service. Drop only this child.
                await ReleaseService();
                return;
            }
            if (closing) return;
            if (service.HasExited) {
                throw new InvalidOperationException(error ?? "本机服务未能启动。请检查管理端口、回调端口和数据目录是否已被占用。");
            }
            await Task.Delay(160);
        }
        if (!closing) throw new TimeoutException("等待本机服务启动超时。");
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        try {
            await StartOrAttach();
            if (closing) return;
            DesktopApp.Trace("backend ready; "+(service == null ? "attached" : "owned"));
            browser.Visible = true;
            browser.CreateControl();
            DesktopApp.Trace("WebView2 HWND="+browser.Handle.ToInt64()+"; SDK="+typeof(WebView2).Assembly.GetName().Version);
            var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "CodexProxy", "WebView2", DesktopApp.Key());
            Directory.CreateDirectory(profile);
            var environment = await OpenEnvironment(profile);
            if (closing) return;
            DesktopApp.Trace("WebView2 environment "+environment.BrowserVersionString);
            await browser.EnsureCoreWebView2Async(environment);
            if (closing) return;
            DesktopApp.Trace("WebView2 controller ready; browser fills client area="+browser.Bounds.Equals(ClientRectangle));
            var core = browser.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            DesktopApp.Trace("WebView2 status bar enabled="+core.Settings.IsStatusBarEnabled);
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs nav) {
                Uri dest;
                if (!Uri.TryCreate(nav.Uri, UriKind.Absolute, out dest) || !Local(dest)) {
                    nav.Cancel = true;
                    if (nav.IsUserInitiated) OpenExternal(dest);
                    return;
                }
                currentNavigation = nav.NavigationId;
                navigationTarget = dest;
                DesktopApp.Trace("navigation "+currentNavigation+" started");
                if (notice.Links.Count > 0) {
                    notice.Links.Clear();
                    notice.Text = "正在加载本机控制台…";
                }
            };
            core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs nav) {
                nav.Handled = true;
                Uri dest;
                if (!nav.IsUserInitiated || !Uri.TryCreate(nav.Uri, UriKind.Absolute, out dest)) return;
                if (Local(dest)) core.Navigate(dest.AbsoluteUri); else OpenExternal(dest);
            };
            core.WebMessageReceived += OnWebMessage;
            core.NavigationCompleted += OnNavigationCompleted;
            core.ProcessFailed += delegate(object sender, CoreWebView2ProcessFailedEventArgs failure) {
                if (failure.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                    failure.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                    Fail("WebView2 进程已退出，请重新打开 Codex Proxy。");
            };
            core.Navigate(DesktopApp.Home.AbsoluteUri);
        } catch (WebView2RuntimeNotFoundException ex) {
            DesktopApp.TraceError(ex);
            Fail("桌面窗口需要 Microsoft Edge WebView2 Runtime。请安装运行时后重新打开应用。");
        } catch (Exception ex) { DesktopApp.TraceError(ex); Fail(ex.GetBaseException().Message); }
    }

    private static async Task<CoreWebView2Environment> OpenEnvironment(string profile)
    {
        string selected = null;
        try { return await CoreWebView2Environment.CreateAsync(null,profile,null); }
        catch (WebView2RuntimeNotFoundException ex) {
            DesktopApp.TraceError(ex);
            // Some Windows Server images retain the Evergreen binaries without
            // the per-user registration. Try the installed Microsoft runtime.
            var highest = new Version(0,0);
            foreach (var root in new[] { Environment.SpecialFolder.ProgramFilesX86,Environment.SpecialFolder.ProgramFiles,
                                        Environment.SpecialFolder.LocalApplicationData }) {
                var application=Path.Combine(Environment.GetFolderPath(root),"Microsoft","EdgeWebView","Application");
                if (!Directory.Exists(application)) continue;
                foreach (var directory in Directory.GetDirectories(application)) {
                    Version candidate;
                    if (Version.TryParse(Path.GetFileName(directory),out candidate) && candidate.CompareTo(highest)>0 &&
                        File.Exists(Path.Combine(directory,"msedgewebview2.exe"))) { selected=directory; highest=candidate; }
                }
            }
            if (selected==null) throw;
            DesktopApp.Trace("retry installed Microsoft WebView2 "+highest);
        }
        return await CoreWebView2Environment.CreateAsync(selected,profile,null);
    }

    private static bool Local(Uri url)
    {
        var home = DesktopApp.Home;
        return url.Scheme == home.Scheme && url.Host == home.Host && url.Port == home.Port && String.IsNullOrEmpty(url.UserInfo);
    }

    private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        var id = e.NavigationId;
        if (closing || id != currentNavigation) return;
        var status = e.WebErrorStatus;
        DesktopApp.Trace("navigation "+id+" "+(e.IsSuccess ? "completed" : status.ToString()));
        if (e.IsSuccess) { notice.Visible = false; return; }

        if (status == CoreWebView2WebErrorStatus.ConnectionAborted || status == CoreWebView2WebErrorStatus.OperationCanceled) {
            // A link can be followed from an already interactive document before
            // WebView2 dispatches NavigationStarting for its replacement.
            await Task.Delay(200);
            if (closing || id != currentNavigation) return;
            try {
                var rendered = await browser.CoreWebView2.ExecuteScriptAsync(
                    "document.readyState !== 'loading' && !!document.querySelector('#main h1') ? location.href : null");
                var href = new JavaScriptSerializer().Deserialize<string>(rendered);
                Uri visible;
                if (closing || id != currentNavigation) return;
                if (Uri.TryCreate(href,UriKind.Absolute,out visible) && visible.Equals(navigationTarget)) {
                    notice.Visible = false;
                    return;
                }
            } catch (Exception error) { DesktopApp.TraceError(error); }
        }
        if (closing || id != currentNavigation) return;
        // Keep the host and its running turns alive after a real page failure.
        const string retry = "重新加载";
        notice.Links.Clear();
        notice.Text = "无法加载本机页面（"+status+"）。\r\n"+retry;
        notice.Links.Add(notice.Text.Length-retry.Length,retry.Length);
        notice.Visible = true;
        notice.BringToFront();
    }

    private static void OpenExternal(Uri url)
    {
        if (url == null || (url.Scheme != "https" && url.Scheme != "http")) return;
        try { using (Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { } }
        catch (System.ComponentModel.Win32Exception ex) { MessageBox.Show(ex.Message, DesktopApp.Name); }
    }

    private async void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        Uri source;
        if (closing || updateWaiting || !Uri.TryCreate(e.Source, UriKind.Absolute, out source) || !Local(source)) return;
        string command;
        try { command = e.TryGetWebMessageAsString(); } catch (ArgumentException) { return; }
        if (DesktopApp.Diagnostics && command != null && Regex.IsMatch(command,@"^codex-proxy:probe:[a-z-]{1,40}$")) {
            DesktopApp.Trace(command);
            return;
        }
        if (command != "codex-proxy:restart") return;
        var selected = DesktopApp.Selected();
        if (selected.Equals(DesktopApp.App, StringComparison.OrdinalIgnoreCase) ||
            DesktopApp.VersionOf(selected).CompareTo(DesktopApp.VersionOf(DesktopApp.App)) <= 0) return;
        if (service == null) {
            MessageBox.Show(this,"当前窗口连接的是独立运行的 Codex Proxy 服务。请先关闭该服务，再重新打开桌面应用以使用新版。",
                DesktopApp.Name, MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        updateWaiting = true;
        try {
            while (!closing) {
                var status = await ReadStatus();
                if (closing) return;
                if (status == null) throw new InvalidOperationException("无法确认后台任务状态，请稍后重新打开应用完成更新。");
                object busy;
                if (!status.TryGetValue("busy",out busy) || !Equals(busy,true)) break;
                Text = "Codex Proxy · 正在等待当前任务完成后更新";
                await Task.Delay(1200);
            }
            if (!closing) { Restart = true; Close(); }
        } catch (Exception ex) { if (!closing) MessageBox.Show(this,ex.Message,DesktopApp.Name); }
        finally { updateWaiting = false; }
    }

    private async Task ReleaseService()
    {
        var owned = service;
        service = null;
        if (owned == null) return;
        await Task.Run(delegate {
            using (owned) {
                try {
                    owned.StandardInput.WriteLine("shutdown");
                    owned.StandardInput.Close();
                } catch (InvalidOperationException) { } catch (IOException) { }
                // The parameterless overload can wait forever for inherited
                // stdout/stderr handles even after this Node process has exited.
                if (owned.WaitForExit(6500)) return;
                DesktopApp.Trace("owned backend exceeded its shutdown deadline");
                try { owned.Kill(); owned.WaitForExit(750); }
                catch (InvalidOperationException) { } // Exited between the wait and Kill.
                catch (System.ComponentModel.Win32Exception ex) { DesktopApp.TraceError(ex); }
            }
        });
    }

    private void Fail(string message)
    {
        if (closing || IsDisposed) return;
        DesktopApp.Trace("window error: "+message);
        MessageBox.Show(this, message, DesktopApp.Name, MessageBoxButtons.OK, MessageBoxIcon.Error);
        Close();
    }

    protected override async void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (finished) return;
        e.Cancel = true;
        if (closing) return;
        closing = true;
        browser.Visible = false; notice.Visible = true;
        notice.Text = "正在关闭本机服务…";
        try { await ReleaseService(); }
        catch (Exception ex) { DesktopApp.TraceError(ex); }
        finally { finished = true; BeginInvoke((Action)Close); }
    }
}
