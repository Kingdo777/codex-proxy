[CmdletBinding()]
param([Parameter(Mandatory)][string]$PortableZip)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('codex-proxy-window-' + [guid]::NewGuid().ToString('N'))
$testRoot = [IO.Path]::GetFullPath($testRoot)
$application = Join-Path $testRoot 'application'
try {
    [IO.Directory]::CreateDirectory($application) | Out-Null
    [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path -LiteralPath $PortableZip).Path, $application)
    & (Join-Path $application 'runtime/node.exe') (Join-Path $PSScriptRoot 'desktop-smoke.mjs') $application $testRoot
    if ($LASTEXITCODE -ne 0) { throw "Desktop smoke test failed ($LASTEXITCODE)." }
} finally {
    $target = [IO.Path]::GetFullPath($testRoot)
    $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    if ([IO.Path]::GetDirectoryName($target) -eq $temp -and [IO.Path]::GetFileName($target) -match '^codex-proxy-window-[0-9a-f]{32}$') {
        # WebView2 releases its profile asynchronously after the controller closes.
        foreach ($attempt in 1..12) {
            try { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction Stop; break }
            catch { if ($attempt -eq 12) { Write-Warning "Could not remove temporary smoke-test directory $target" } else { Start-Sleep -Milliseconds 400 } }
        }
    }
}
