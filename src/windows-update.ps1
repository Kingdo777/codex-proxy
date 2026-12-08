# Runs under the Windows PowerShell 5.1 shipped with Windows.
param(
    [Parameter(Mandatory)][ValidateSet('metadata', 'download', 'checksums', 'downloadBounded', 'expand')][string] $Operation,
    [Parameter(Mandatory)][string] $Source,
    [string] $Destination,
    [long] $Maximum = 1048576
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Copy-Limited($InputStream, $OutputStream, [long] $Limit) {
    $buffer = New-Object byte[] 65536
    [long] $received = 0
    while (($count = $InputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $received += $count
        if ($received -gt $Limit) { throw 'Size limit exceeded.' }
        $OutputStream.Write($buffer, 0, $count)
    }
    return $received
}

function Get-ReleaseData {
    $allowedHosts = @('api.github.com', 'github.com', 'release-assets.githubusercontent.com',
        'objects.githubusercontent.com', 'github-releases.githubusercontent.com')
    $text = $Operation -in @('metadata','checksums')
    $website = $Operation -in @('checksums','downloadBounded')
    $versionPart = 'v(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}'
    $repoPart = '/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+'
    try { $url = [Uri]$Source } catch { Stop-UpdateRequest REDIRECT }
    $tag = $null
    $pinnedPath = $null
    if ($website) {
        if ($url.Host -ne 'github.com' -or $url.Query -or $url.Fragment) { Stop-UpdateRequest REDIRECT }
        if ($Operation -eq 'checksums') {
            if ($url.AbsolutePath -cnotmatch ('^(' + $repoPart + ')/releases/latest/download/SHA256SUMS\.txt$')) {
                Stop-UpdateRequest REDIRECT
            }
            $checksumPath = '^' + [Regex]::Escape($Matches[1]) + '/releases/download/(' + $versionPart + ')/SHA256SUMS\.txt$'
        } else {
            if ($url.AbsolutePath -cnotmatch ('^' + $repoPart + '/releases/download/' + $versionPart + '/CodexProxy-app-update\.zip$')) {
                Stop-UpdateRequest REDIRECT
            }
            $pinnedPath = $url.AbsolutePath
        }
    } elseif ($url.Host -ne 'api.github.com') { Stop-UpdateRequest REDIRECT }
    $cap = if ($Operation -eq 'checksums') { 16384 } elseif ($text) { 1048576 } else { 67108864 }
    if (!$text -and !$Destination) { Stop-UpdateRequest FILE }
    if ($Maximum -lt 1 -or ($Operation -eq 'download' -and $Maximum -gt $cap)) { Stop-UpdateRequest SIZE }
    $limit = [Math]::Min([long]$cap,$Maximum)
    $accept = if ($Operation -eq 'metadata') { 'application/vnd.github+json' } else { 'application/octet-stream' }
    $seconds = if ($text) { 35 } else { 210 }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    for ($redirects = 0; $redirects -lt 6; $redirects++) {
        if ($url.Scheme -ne 'https' -or $url.Port -ne 443 -or $url.UserInfo -or $url.Fragment -or $url.Host -notin $allowedHosts) {
            Stop-UpdateRequest REDIRECT
        }
        if ($website -and $redirects -gt 0) {
            if ($url.Host -eq 'api.github.com') { Stop-UpdateRequest REDIRECT }
            if ($url.Host -eq 'github.com' -and ($url.AbsolutePath -cne $pinnedPath -or $url.Query)) { Stop-UpdateRequest REDIRECT }
        }
        $token = if (!$website -and $url.Host -eq 'api.github.com') { $env:CODEX_PROXY_UPDATE_TOKEN }
        $script:updateRouteSource = $null
        $route = Resolve-UpdateProxy $url
        $script:updateRouteSource = $route.Source
        $remaining = $seconds - [int][Math]::Ceiling($clock.Elapsed.TotalSeconds)
        if ($remaining -le 0) { Stop-UpdateRequest TIMEOUT }
        $response = if ($route.Kind -eq 'proxy' -and $route.Uri.Scheme -ne 'http') {
            Open-CurlUpdateResponse $url $route $accept $token $remaining
        } else { Open-WindowsUpdateResponse $url $route $accept $token }
        try {
            $status = $response.Status
            if ($status -in @(301,302,303,307,308)) {
                $location = $response.Headers['Location']
                if (!$location) { Stop-UpdateRequest REDIRECT }
                try { $url = New-Object Uri($url, $location) } catch { Stop-UpdateRequest REDIRECT }
                if ($Operation -eq 'checksums' -and $redirects -eq 0) {
                    if ($url.Host -ne 'github.com' -or $url.Query -or $url.AbsolutePath -cnotmatch $checksumPath) { Stop-UpdateRequest REDIRECT }
                    $tag = $Matches[1]
                    $pinnedPath = $url.AbsolutePath
                }
                continue
            }
            if ($status -ne 200) { Get-UpdateStatusError $status $response.Headers }
            if ($Operation -eq 'checksums' -and !$tag) { Stop-UpdateRequest REDIRECT }
            [long] $length = -1
            $declared = $response.Headers['Content-Length']
            if ($null -ne $declared -and (![long]::TryParse($declared,[ref]$length) -or $length -lt 0 -or $length -gt $limit)) {
                Stop-UpdateRequest SIZE
            }
            try {
                $outputStream = if ($text) { New-Object IO.MemoryStream }
                    else { [IO.File]::Open($Destination, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None) }
            } catch { Stop-UpdateRequest FILE }
            try {
                $received = Copy-Limited $response.Stream $outputStream $limit
                if ($response.Process) { Assert-CurlExit $response.Process $response.Diagnostic }
                if ($received -lt 1 -or ($length -ge 0 -and $received -ne $length) -or
                    ($Operation -eq 'download' -and $received -ne $Maximum)) { Stop-UpdateRequest SIZE }
                if ($text) {
                    $content = [Text.Encoding]::UTF8.GetString($outputStream.ToArray())
                    if ($Operation -eq 'checksums') { $content = @{tag=$tag; checksums=$content} | ConvertTo-Json -Compress }
                    [Console]::Write($content)
                }
            } finally { $outputStream.Dispose() }
            return
        } finally { Close-UpdateResponse $response }
    }
    Stop-UpdateRequest REDIRECT
}

function Expand-Application {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($Source)
    $rootFiles = @('CodexProxy.exe','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll',
        'WebView2Loader.dll','WebView2-LICENSE.txt','package.json','server.mjs','README.md','LICENSE','LICENSE.txt')
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    [long] $total = 0
    try {
        if ($zip.Entries.Count -gt 2048) { throw 'Too many archive members.' }
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName.Replace('\','/')
            $directory = $name.EndsWith('/')
            $name = $name.TrimEnd('/')
            $parts = $name.Split('/')
            if (!$seen.Add($name) -or $name.Length -gt 240 -or ($entry.ExternalAttributes -band 1024) -or
                (($entry.ExternalAttributes -shr 16) -band 0xf000) -notin @(0,0x4000,0x8000)) { throw 'Invalid archive member.' }
            foreach ($part in $parts) {
                if ($part -cnotmatch '^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$' -or $part.EndsWith('.') -or
                    $part -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)') { throw 'Invalid archive path.' }
            }
            $tree = $parts[0] -cin @('src','public','desktop')
            if (!($tree -and ($directory -or $parts.Count -gt 1)) -and !(!$directory -and $name -cin $rootFiles)) {
                throw 'Unknown application file.'
            }
            $total += $entry.Length
            if ($total -gt 134217728) { throw 'Archive exceeds the installed size limit.' }
            $file = [IO.Path]::Combine($Destination, $name)
            if ($directory) { [void][IO.Directory]::CreateDirectory($file); continue }
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
            $sourceStream = $entry.Open()
            try {
                $targetStream = [IO.File]::Open($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                try {
                    $length = Copy-Limited $sourceStream $targetStream $entry.Length
                    if ($length -ne $entry.Length) { throw 'Incomplete archive entry.' }
                } finally { $targetStream.Dispose() }
            } finally { $sourceStream.Dispose() }
        }
    } finally { $zip.Dispose() }
}

if ($Operation -eq 'expand') { Expand-Application }
else {
    try {
        . (Join-Path $PSScriptRoot 'windows-update-network.ps1')
        Get-ReleaseData
    } catch {
        $message = $_.Exception.Message
        if ($message -eq 'Size limit exceeded.') { $message = 'CODEX_UPDATE_ERROR SIZE' }
        $routes = '(?:HTTPS_PROXY|HTTP_PROXY|ALL_PROXY|NO_PROXY|WINDOWS)'
        if ($message -cnotmatch ('^CODEX_UPDATE_ERROR [A-Z_]+(?: [0-9]{3})?(?: ' + $routes + ')?$')) {
            $message = 'CODEX_UPDATE_ERROR NETWORK'
        }
        if ($script:updateRouteSource -and $message -cnotmatch (' ' + $routes + '$')) { $message += ' ' + $script:updateRouteSource }
        [Console]::Error.WriteLine($message)
        exit 1
    }
}
