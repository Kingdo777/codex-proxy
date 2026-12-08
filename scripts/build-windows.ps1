param(
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../release'),
    [string]$CacheDirectory = (Join-Path ([IO.Path]::GetTempPath()) 'codex-proxy-windows-build-deps')
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitOperatingSystem) { throw 'Build on Windows x64.' }
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$utf8 = [Text.UTF8Encoding]::new($false)
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$output = [IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($OutputDirectory)).FullName
$cache = [IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($CacheDirectory)).FullName
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$workName = 'codex-proxy-build-' + [guid]::NewGuid().ToString('N')
$work = [IO.Directory]::CreateDirectory((Join-Path $tempRoot $workName)).FullName

function Get-Dependency([string]$file, [string]$url, [string]$sha256) {
    $target = Join-Path $cache $file
    if (!(Test-Path -LiteralPath $target) -or (Get-FileHash -LiteralPath $target).Hash -ne $sha256) {
        $download = Join-Path $work $file
        & curl.exe --fail --silent --show-error --location --retry 3 --max-time 240 --output $download $url
        if ($LASTEXITCODE -ne 0) { throw "Download failed: $url" }
        if ((Get-FileHash -LiteralPath $download).Hash -ne $sha256) { throw "Invalid SHA-256 for $file" }
        [IO.File]::Copy($download, $target, $true)
    }
    return $target
}

function Copy-FromArchive($zip, [string]$entryName, [string]$destination) {
    $entry = $zip.GetEntry($entryName)
    if (!$entry) { throw "Archive is missing $entryName" }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destination, $true)
}

function Relative-Files([string]$directory) {
    $prefix = $directory.TrimEnd('\') + '\'
    [string[]]$names = @([IO.Directory]::GetFiles($directory, '*', 'AllDirectories') | ForEach-Object {
        $_.Substring($prefix.Length).Replace('\', '/')
    })
    [Array]::Sort($names, [StringComparer]::Ordinal)
    return $names
}

function Write-Zip([string]$directory, [string]$destination) {
    $zip = [IO.Compression.ZipFile]::Open($destination, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in (Relative-Files $directory)) {
            $entry = $zip.CreateEntry($name, [IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
            $source = [IO.File]::OpenRead((Join-Path $directory $name))
            try {
                $stream = $entry.Open()
                try { $source.CopyTo($stream) } finally { $stream.Dispose() }
            } finally { $source.Dispose() }
        }
    } finally { $zip.Dispose() }
}

try {
    $version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
    if ($version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$' -or
        @($version.Split('.') | Where-Object { [long]$_ -gt 65535 }).Count) { throw 'Expected a three-part Windows release version.' }

    $nodeName = 'node-v24.23.0-win-x64'
    $nodeZip = Get-Dependency "$nodeName.zip" "https://nodejs.org/dist/v24.23.0/$nodeName.zip" '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'
    $sdkName = 'microsoft.web.webview2.1.0.2903.40.nupkg'
    $sdk = Get-Dependency $sdkName "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.2903.40/$sdkName" 'ef128016dd1e51c59178c827ed5b8aa3322c57afa8675d930f8109505542ad74'
    $roslynName = 'microsoft.net.compilers.toolset.4.14.0.nupkg'
    $roslyn = Get-Dependency $roslynName "https://api.nuget.org/v3-flatcontainer/microsoft.net.compilers.toolset/4.14.0/$roslynName" '941a9cf3ea618d88d01a3dd6b1a45a06bcf07716a9f81ce4031caa3edd24a845'
    $nsis = Get-Dependency 'nsis-3.13.zip' 'https://downloads.sourceforge.net/project/nsis/NSIS%203/3.13/nsis-3.13.zip' 'ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8'

    $stage = [IO.Directory]::CreateDirectory((Join-Path $work 'app')).FullName
    $artifacts = [IO.Directory]::CreateDirectory((Join-Path $work 'release')).FullName
    Copy-Item -LiteralPath (Join-Path $root 'package.json'), (Join-Path $root 'server.mjs') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $root 'public'), (Join-Path $root 'src') -Recurse -Destination $stage
    $hostScripts = @(Get-ChildItem -LiteralPath (Join-Path $root 'desktop') -File -Filter '*.mjs')
    if ($hostScripts.Count) {
        $hostDir = [IO.Directory]::CreateDirectory((Join-Path $stage desktop)).FullName
        $hostScripts | Copy-Item -Destination $hostDir
    }
    $sdkArchive = [IO.Compression.ZipFile]::OpenRead($sdk)
    try {
        foreach ($name in 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll') {
            Copy-FromArchive $sdkArchive "lib/net462/$name" (Join-Path $stage $name)
        }
        Copy-FromArchive $sdkArchive 'runtimes/win-x64/native/WebView2Loader.dll' (Join-Path $stage WebView2Loader.dll)
        Copy-FromArchive $sdkArchive 'LICENSE.txt' (Join-Path $stage WebView2-LICENSE.txt)
    } finally { $sdkArchive.Dispose() }
    $compilerDir = Join-Path $work compiler
    [IO.Compression.ZipFile]::ExtractToDirectory($roslyn, $compilerDir)
    $compiler = Join-Path $compilerDir 'tasks/net472/csc.exe'
    $nsisDir = Join-Path $work nsis
    [IO.Compression.ZipFile]::ExtractToDirectory($nsis, $nsisDir)
    $nsisCompiler = Join-Path $nsisDir 'nsis-3.13/makensis.exe'
    $attributes = Join-Path $work AssemblyInfo.cs
    [IO.File]::WriteAllLines($attributes, @(
        'using System.Reflection;',
        '[assembly: AssemblyProduct("Codex Proxy")]',
        '[assembly: AssemblyTitle("Codex Proxy")]',
        ('[assembly: AssemblyVersion("' + $version + '.0")]'),
        ('[assembly: AssemblyFileVersion("' + $version + '.0")]')
    ), $utf8)
    $compilerArgs = @('/nologo','/target:winexe','/platform:x64','/optimize+','/deterministic+','/codepage:65001',
        "/pathmap:$work=/_build,$root=/_src", "/out:$stage\CodexProxy.exe", "/win32manifest:$root\desktop\app.manifest",
        '/reference:System.dll,System.Core.dll,System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll',
        "/reference:$stage\Microsoft.Web.WebView2.Core.dll","/reference:$stage\Microsoft.Web.WebView2.WinForms.dll")
    $icon = Join-Path $root 'desktop/CodexProxy.ico'
    if (Test-Path -LiteralPath $icon) { $compilerArgs += "/win32icon:$icon" }
    & $compiler @compilerArgs $attributes (Join-Path $root 'desktop/CodexProxy.cs') (Join-Path $root 'desktop/TaskbarIdentity.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Desktop compilation failed.' }

    Write-Zip $stage (Join-Path $artifacts CodexProxy-app-update.zip)
    $runtime = [IO.Directory]::CreateDirectory((Join-Path $stage runtime)).FullName
    $nodeArchive = [IO.Compression.ZipFile]::OpenRead($nodeZip)
    try {
        Copy-FromArchive $nodeArchive "$nodeName/node.exe" (Join-Path $runtime node.exe)
        Copy-FromArchive $nodeArchive "$nodeName/LICENSE" (Join-Path $runtime Node-LICENSE.txt)
    } finally { $nodeArchive.Dispose() }
    Copy-Item -LiteralPath (Join-Path $root 'packaging/remove-updates.cjs') -Destination $runtime
    Copy-Item -LiteralPath (Join-Path $nsisDir 'nsis-3.13/COPYING') -Destination (Join-Path $runtime NSIS-LICENSE.txt)
    & (Join-Path $runtime node.exe) --version
    if ($LASTEXITCODE -ne 0) { throw 'Packaged Node.js failed to start.' }
    Write-Zip $stage (Join-Path $artifacts CodexProxy-Windows-x64.zip)

    $remove = [Collections.Generic.List[string]]::new()
    $subdirs = [Collections.Generic.HashSet[string]]::new()
    foreach ($file in (Relative-Files $stage)) {
        $rel = $file.Replace('/', '\')
        $remove.Add('Delete "$INSTDIR\' + $rel.Replace('$', '$$') + '"')
        $dir = [IO.Path]::GetDirectoryName($rel)
        while ($dir) { [void]$subdirs.Add($dir); $dir = [IO.Path]::GetDirectoryName($dir) }
    }
    foreach ($dir in ($subdirs | Sort-Object Length -Descending)) { $remove.Add('RMDir "$INSTDIR\' + $dir.Replace('$', '$$') + '"') }
    $uninstallFiles = Join-Path $work uninstall-files.nsh
    [IO.File]::WriteAllLines($uninstallFiles, $remove, $utf8)
    $installer = Join-Path $artifacts CodexProxy-Setup-x64.exe
    $nsisArgs = @('/V2','/INPUTCHARSET','UTF8',"/DAPP_VERSION=$version","/DPAYLOAD=$stage","/DOUTPUT_EXE=$installer","/DUNINSTALL_FILES=$uninstallFiles")
    if (Test-Path -LiteralPath $icon) { $nsisArgs += "/DAPP_ICON=$icon" }
    & $nsisCompiler @nsisArgs (Join-Path $root 'packaging/windows.nsi')
    if ($LASTEXITCODE -ne 0) { throw 'NSIS compilation failed.' }
    $checksums = @(Get-ChildItem -File -LiteralPath $artifacts | Sort-Object Name | ForEach-Object {
        (Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant() + '  ' + $_.Name
    })
    [IO.File]::WriteAllText((Join-Path $artifacts 'SHA256SUMS.txt'), ($checksums -join [char]10) + [char]10, $utf8)
    Copy-Item -Path (Join-Path $artifacts '*') -Destination $output -Force
    Write-Output "Built Codex Proxy $version in $output"
} finally {
    $verified = (Resolve-Path -LiteralPath $work).Path
    if ([IO.Path]::GetDirectoryName($verified) -eq $tempRoot -and [IO.Path]::GetFileName($verified) -eq $workName) {
        Remove-Item -LiteralPath $verified -Recurse -Force
    }
}
