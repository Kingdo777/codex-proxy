# Windows PowerShell 5.1 uses the user's Windows proxy settings for HTTPS.
param(
    [Parameter(Mandatory)][ValidateSet('metadata', 'download', 'expand')][string] $Operation,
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
    $url = [Uri]$Source
    if ($url.Host -ne 'api.github.com') { throw 'Invalid update endpoint.' }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    for ($redirects = 0; $redirects -lt 6; $redirects++) {
        if ($url.Scheme -ne 'https' -or $url.Port -ne 443 -or $url.UserInfo -or $url.Host -notin $allowedHosts) {
            throw 'Invalid update location.'
        }
        $request = [Net.HttpWebRequest]::Create($url)
        $request.AllowAutoRedirect = $false
        $request.UserAgent = 'CodexProxy-Windows-Updater'
        $request.Accept = if ($Operation -eq 'metadata') { 'application/vnd.github+json' } else { 'application/octet-stream' }
        $request.Timeout = 25000
        $request.ReadWriteTimeout = 30000
        if ($request.Proxy) { $request.Proxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials }
        if ($url.Host -eq 'api.github.com' -and $env:CODEX_PROXY_UPDATE_TOKEN) {
            $request.Headers['Authorization'] = 'Bearer ' + $env:CODEX_PROXY_UPDATE_TOKEN
        }
        $response = $request.GetResponse()
        try {
            $status = [int]$response.StatusCode
            if ($status -in @(301,302,303,307,308)) {
                $location = $response.Headers['Location']
                if (!$location) { throw 'Missing redirect location.' }
                $url = New-Object Uri($url, $location)
                continue
            }
            if ($status -ne 200 -or $response.ContentLength -gt $Maximum) { throw 'Invalid HTTP response.' }
            if ($Operation -eq 'metadata') { $outputStream = New-Object IO.MemoryStream }
            else { $outputStream = [IO.File]::Open($Destination, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None) }
            try {
                $received = Copy-Limited $response.GetResponseStream() $outputStream $Maximum
                if ($Operation -eq 'metadata') { [Console]::Write([Text.Encoding]::UTF8.GetString($outputStream.ToArray())) }
                elseif ($received -ne $Maximum) { throw 'Incomplete download.' }
            } finally { $outputStream.Dispose() }
            return
        } finally { $response.Dispose() }
    }
    throw 'Too many update redirects.'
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

if ($Operation -eq 'expand') { Expand-Application } else { Get-ReleaseData }
