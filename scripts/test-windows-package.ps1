param(
    [string]$ReleaseDirectory = (Join-Path $PSScriptRoot '../release'),
    [switch]$SkipInstaller
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$release = (Resolve-Path -LiteralPath $ReleaseDirectory).Path
$base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$name = 'codex-proxy-package-test-' + [guid]::NewGuid().ToString('N')
$work = [IO.Directory]::CreateDirectory((Join-Path $base $name)).FullName
$install = Join-Path $work 'temporary install'
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexProxy'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Proxy.lnk'
$uninstaller = Join-Path $install Uninstall.exe

function Check([bool]$ok, [string]$message) { if (!$ok) { throw $message } }
function Run-Uninstall {
    $process = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
    Check ($process.ExitCode -eq 0) "Uninstaller returned $($process.ExitCode)"
    for ($i = 0; $i -lt 100 -and (Test-Path -LiteralPath $uninstaller); $i++) { Start-Sleep -Milliseconds 100 }
    Check (!(Test-Path -LiteralPath $uninstaller)) 'Uninstaller did not finish.'
}

try {
    $expected = @('CodexProxy-Setup-x64.exe','CodexProxy-Windows-x64.zip','CodexProxy-app-update.zip')
    $lines = @(Get-Content -LiteralPath (Join-Path $release 'SHA256SUMS.txt'))
    Check ($lines.Length -eq $expected.Length) 'Unexpected checksum manifest.'
    foreach ($asset in $expected) {
        $digest = (Get-FileHash -LiteralPath (Join-Path $release $asset)).Hash.ToLowerInvariant()
        Check ($lines -ccontains ($digest + '  ' + $asset)) "SHA-256 mismatch: $asset"
    }
    $portable = Join-Path $work portable
    $payload = Join-Path $work payload
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $release 'CodexProxy-Windows-x64.zip'), $portable)
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $release 'CodexProxy-app-update.zip'), $payload)
    foreach ($asset in 'CodexProxy.exe','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll',
        'WebView2Loader.dll','WebView2-LICENSE.txt','server.mjs','src/windows-updater.mjs','src/windows-update.ps1',
        'src/windows-update-network.ps1','src/ssh.mjs','src/shared-codex.mjs','public/index.html',
        'public/workbench.js','public/workbench-render.js','public/workbench-tools.js','public/workbench-backends.js','public/workbench.css',
        'public/workbench-plugins/guide.md','public/workbench-plugins/backend.d.ts','public/workbench-plugins/example-backend.tgz',
        'src/simulator-agent.mjs','src/office-transport.mjs',
        'src/simulator-agent-projects.mjs','src/completion-content.mjs','src/workbench/config.json','src/workbench/index.mjs',
        'src/workbench/contract.mjs','src/workbench/plugin-package.mjs','src/workbench/npm-package.mjs',
        'src/workbench/plugin-storage.mjs','src/workbench/transport.mjs','src/workbench/sync.mjs',
        'src/workbench/delta.mjs','src/workbench/turn-text.mjs','src/workbench/backends/simulator/index.mjs') {
        Check (Test-Path -LiteralPath (Join-Path $payload $asset) -PathType Leaf) "Incomplete update: $asset"
    }
    $runtimeNode = Join-Path $portable 'runtime/node.exe'
    Check (Test-Path -LiteralPath $runtimeNode -PathType Leaf) 'Missing official Node runtime.'
    Check (Test-Path -LiteralPath (Join-Path $portable 'runtime/Node-LICENSE.txt') -PathType Leaf) 'Missing runtime license.'
    Check (!(Test-Path -LiteralPath (Join-Path $payload runtime))) 'Update unexpectedly contains the runtime.'
    $version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
    foreach ($dir in @($payload,$portable)) {
        Check (!(Test-Path -LiteralPath (Join-Path $dir 'public/workbench-plugins/example.codex-backend.json'))) 'Obsolete plugin example in package.'
        $pkg = Get-Content -Raw -LiteralPath (Join-Path $dir 'package.json') | ConvertFrom-Json
        Check ($pkg.version -eq $version -and $pkg.name -eq 'codex-proxy') 'Package identity mismatch.'
        Check ((Get-Item -LiteralPath (Join-Path $dir 'CodexProxy.exe')).VersionInfo.FileVersion -eq "$version.0") 'Desktop version mismatch.'
    }
    foreach ($file in [IO.Directory]::GetFiles($portable,'*','AllDirectories')) {
        $rel = $file.Substring($portable.Length + 1)
        if ($rel.StartsWith('runtime\')) { continue }
        Check ((Get-FileHash -LiteralPath $file).Hash -eq (Get-FileHash -LiteralPath (Join-Path $payload $rel)).Hash) "Update differs: $rel"
    }
    Push-Location $root
    try {
        & $runtimeNode --test
        if ($LASTEXITCODE -ne 0) { throw 'Tests failed under packaged Node.' }
        & $runtimeNode (Join-Path $PSScriptRoot 'desktop-smoke-backend.mjs') $portable $work
        if ($LASTEXITCODE -ne 0) { throw 'Packaged npm relay failed its loopback transport test.' }
    } finally { Pop-Location }
    Write-Output 'Portable and update contents, version, checksums and runtime tests passed.'
    if (!$SkipInstaller) {
        # Do not replace an existing user installation, its shortcut or uninstaller.
        Check (!(Test-Path -LiteralPath $key) -and !(Test-Path -LiteralPath $shortcut)) 'Run installer smoke on a clean user profile.'
        $process = Start-Process -FilePath (Join-Path $release 'CodexProxy-Setup-x64.exe') -ArgumentList ('/S /D=' + $install) -Wait -PassThru -WindowStyle Hidden
        Check ($process.ExitCode -eq 0) "Installer returned $($process.ExitCode)"
        Check ((Get-ItemProperty -LiteralPath $key).InstallLocation -eq $install) 'Per-user registration is missing.'
        Check (Test-Path -LiteralPath $shortcut) 'Start Menu shortcut was not installed.'
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
        Check ($link.TargetPath -eq (Join-Path $install CodexProxy.exe)) 'Incorrect Start Menu target.'
        $shell = New-Object -ComObject Shell.Application
        $programs = $shell.NameSpace([IO.Path]::GetDirectoryName($shortcut))
        $entry = $programs.ParseName([IO.Path]::GetFileName($shortcut))
        Check ($entry.ExtendedProperty('System.AppUserModel.ID') -ceq 'Kingdo.CodexProxy.Desktop') 'Incorrect Start Menu AppUserModelID.'
        foreach ($file in [IO.Directory]::GetFiles($portable,'*','AllDirectories')) {
            $rel = $file.Substring($portable.Length + 1)
            Check ((Get-FileHash -LiteralPath $file).Hash -eq (Get-FileHash -LiteralPath (Join-Path $install $rel)).Hash) "Installed file differs: $rel"
        }
        $versions = [IO.Directory]::CreateDirectory((Join-Path $install '.codex-proxy-updates/versions/0.1.1')).FullName
        [IO.File]::WriteAllText((Join-Path $versions 'package.json'), '{}')
        $sentinel = Join-Path $install user-file.txt
        [IO.File]::WriteAllText($sentinel, 'preserve me')
        Run-Uninstall
        Check (!(Test-Path -LiteralPath $key) -and !(Test-Path -LiteralPath $shortcut)) 'Uninstall left its registration behind.'
        Check (!(Test-Path -LiteralPath (Join-Path $install 'CodexProxy.exe'))) 'Uninstall left the application behind.'
        Check (!(Test-Path -LiteralPath $versions)) 'Uninstall left downloaded program versions behind.'
        Check (Test-Path -LiteralPath $sentinel) 'Uninstall removed a user-owned file.'
        Write-Output 'Per-user setup, installed files and uninstall passed.'
    }
} finally {
    if ((Test-Path -LiteralPath $uninstaller) -and (Test-Path -LiteralPath $key) -and
        ((Get-ItemProperty -LiteralPath $key).InstallLocation -eq $install)) { Run-Uninstall }
    $verified = (Resolve-Path -LiteralPath $work).Path
    if ([IO.Path]::GetDirectoryName($verified) -eq $base -and [IO.Path]::GetFileName($verified) -eq $name) {
        Remove-Item -LiteralPath $verified -Recurse -Force
    }
}
