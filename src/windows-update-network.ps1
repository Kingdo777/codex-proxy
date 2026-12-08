# Network helpers for Windows PowerShell 5.1. Never return raw network errors:
# redirect URLs, proxy credentials and GitHub tokens can all be sensitive.
function Stop-UpdateRequest([string] $Code, [int] $Status = 0, [string] $RouteSource) {
    $message = 'CODEX_UPDATE_ERROR ' + $Code
    if ($Status) { $message += ' ' + $Status }
    if ($RouteSource) { $message += ' ' + $RouteSource }
    throw $message
}

function Get-UpdateEnvironment($Name, $Target) {
    return [Environment]::GetEnvironmentVariable($Name, $Target)
}

function Test-UpdateBypass([Uri] $Url, [string] $Bypass) {
    $hostName = $Url.IdnHost.TrimEnd('.')
    foreach ($entry in ($Bypass -split '[,;\s]+')) {
        if ($entry -eq '*') { return $true }
        if ($entry -notmatch '^(?<host>\[[^\]]+\]|[^:]+?)(?::(?<port>\d+))?$') { continue }
        if ($Matches.port -and $Matches.port -ne [string]$Url.Port) { continue }
        $suffix = $Matches.host.TrimStart('*').TrimStart('.').TrimEnd('.')
        if ($suffix -and ($hostName -eq $suffix -or $hostName.EndsWith('.' + $suffix, [StringComparison]::OrdinalIgnoreCase))) {
            return $true
        }
    }
    return $false
}

function Get-UpdateSystemProxy { return [Net.WebRequest]::GetSystemWebProxy() }

function Resolve-UpdateProxy([Uri] $Url) {
    $bypass = Get-UpdateEnvironment NO_PROXY Process
    if (!$bypass) { $bypass = Get-UpdateEnvironment NO_PROXY User }
    if (Test-UpdateBypass $Url $bypass) { return @{ Kind='direct'; Source='NO_PROXY'; Uri=$null; Credentials=$null } }
    $value = $null
    foreach ($scope in @('Process','User')) {
        foreach ($key in @('HTTPS_PROXY','HTTP_PROXY','ALL_PROXY')) {
            $value = Get-UpdateEnvironment $key $scope
            if ($value -and $value.Trim()) { break }
        }
        if ($value -and $value.Trim()) { break }
    }
    if (!$value -or !$value.Trim()) {
        try { $proxy = Get-UpdateSystemProxy } catch { Stop-UpdateRequest PROXY 0 WINDOWS }
        return @{ Kind='system'; Source='WINDOWS'; Uri=$null; Credentials=[Net.CredentialCache]::DefaultNetworkCredentials; Proxy=$proxy }
    }
    try {
        $value = $value.Trim()
        if ($value -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') { $value = 'http://' + $value }
        $uri = [Uri]$value
        if ($uri.Scheme -notin @('http','https','socks4','socks4a','socks5','socks5h') -or !$uri.Host -or
            $uri.AbsolutePath -notin @('','/') -or $uri.Query -or $uri.Fragment) { Stop-UpdateRequest PROXY }
        $credentials = $null
        if ($uri.UserInfo) {
            $parts = $uri.UserInfo.Split([char[]]':',2)
            $password = if ($parts.Count -eq 2) { [Uri]::UnescapeDataString($parts[1]) } else { '' }
            $credentials = New-Object Net.NetworkCredential([Uri]::UnescapeDataString($parts[0]), $password)
        }
        $builder = New-Object UriBuilder($uri)
        $builder.UserName = ''
        $builder.Password = ''
        return @{ Kind='proxy'; Source=$key; Uri=$builder.Uri; Credentials=$credentials }
    } catch { Stop-UpdateRequest PROXY 0 $key }
}

function Get-UpdateStatusError($Status, $Headers) {
    if ($Status -eq 429 -or ($Status -eq 403 -and
        ($Headers['X-RateLimit-Remaining'] -eq '0' -or $Headers['Retry-After']))) { Stop-UpdateRequest RATE_LIMIT $Status }
    if ($Status -in @(401,403)) { Stop-UpdateRequest AUTH $Status }
    if ($Status -eq 404) { Stop-UpdateRequest NOT_FOUND $Status }
    if ($Status -eq 407) { Stop-UpdateRequest PROXY $Status }
    Stop-UpdateRequest HTTP $Status
}

function Open-WindowsUpdateResponse($Url, $Route, $Accept, $Token) {
    $request = [Net.HttpWebRequest]::Create($Url)
    $request.AllowAutoRedirect = $false
    $request.UserAgent = 'CodexProxy-Windows-Updater'
    $request.Accept = $Accept
    $request.Timeout = 25000
    $request.ReadWriteTimeout = 30000
    if ($Route.Kind -eq 'direct') { $request.Proxy = $null }
    elseif ($Route.Kind -eq 'system') { $request.Proxy = $Route.Proxy }
    else { $request.Proxy = New-Object Net.WebProxy($Route.Uri) }
    if ($request.Proxy) { $request.Proxy.Credentials = $Route.Credentials }
    if ($Token) { $request.Headers['Authorization'] = 'Bearer ' + $Token }
    try { $response = $request.GetResponse() }
    catch [Net.WebException] {
        $failure = $_.Exception
        while ($failure -isnot [Net.WebException] -and $failure.InnerException) { $failure = $failure.InnerException }
        $response = $failure.Response
        if (!$response) {
            switch ([string]$failure.Status) {
                'ProxyNameResolutionFailure' { Stop-UpdateRequest PROXY }
                'NameResolutionFailure' { Stop-UpdateRequest DNS }
                'TrustFailure' { Stop-UpdateRequest TLS }
                'SecureChannelFailure' { Stop-UpdateRequest TLS }
                'Timeout' { Stop-UpdateRequest TIMEOUT }
                'ConnectFailure' { if ($Route.Kind -eq 'proxy') { Stop-UpdateRequest PROXY } }
            }
            Stop-UpdateRequest NETWORK
        }
    }
    return @{ Response=$response; Status=[int]$response.StatusCode; Headers=$response.Headers;
        Stream=$response.GetResponseStream() }
}

function Format-CurlValue([string] $Value) {
    if ($Value -match '[\x00-\x1F\x7F]') { Stop-UpdateRequest PROXY }
    return '"' + $Value.Replace('\','\\').Replace('"','\"') + '"'
}

function Assert-CurlExit($Process, $Diagnostic) {
    $Process.WaitForExit()
    $code = $Process.ExitCode
    if ($code -eq 0) { return }
    # Keep curl's diagnostic private. Old and new Windows versions word a
    # rejected HTTPS CONNECT differently; only retain the status number.
    if ($Diagnostic.GetAwaiter().GetResult() -match '(?:response 407\b|HTTP code 407 from proxy)') { Stop-UpdateRequest PROXY 407 }
    if ($code -in @(5,7,97)) { Stop-UpdateRequest PROXY }
    if ($code -eq 6) { Stop-UpdateRequest DNS }
    if ($code -eq 28) { Stop-UpdateRequest TIMEOUT }
    if ($code -in @(35,51,58,59,60,77,83,90,91)) { Stop-UpdateRequest TLS }
    if ($code -in @(18,63)) { Stop-UpdateRequest SIZE }
    Stop-UpdateRequest NETWORK
}

function Close-UpdateResponse($Reply) {
    if ($Reply.Response) { $Reply.Response.Dispose() }
    if ($Reply.Process) {
        try { if (!$Reply.Process.HasExited) { $Reply.Process.Kill(); $Reply.Process.WaitForExit() } }
        finally { $Reply.Process.Dispose() }
    }
}

# .NET Framework WebProxy cannot transport TLS-to-proxy or SOCKS. Use Windows'
# shipped Schannel curl for these routes, without curlrc or automatic redirects.
function Open-CurlUpdateResponse($Url, $Route, $Accept, $Token, [int] $RemainingSeconds) {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = [IO.Path]::Combine([Environment]::GetFolderPath('System'), 'curl.exe')
    if (![IO.File]::Exists($start.FileName)) { Stop-UpdateRequest PROXY }
    $start.Arguments = '--disable --config -'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $options = @('silent','show-error','include','suppress-connect-headers','globoff','proto = "=https"',
        'noproxy = ""','connect-timeout = "25"', ('max-time = "' + $RemainingSeconds + '"'),
        'user-agent = "CodexProxy-Windows-Updater"', ('proxy = ' + (Format-CurlValue $Route.Uri.AbsoluteUri)),
        ('header = ' + (Format-CurlValue ('Accept: ' + $Accept))), ('url = ' + (Format-CurlValue $Url.AbsoluteUri)))
    if ($Token) { $options += 'header = ' + (Format-CurlValue ('Authorization: Bearer ' + $Token)) }
    if ($Route.Credentials) {
        $options += 'proxy-user = ' + (Format-CurlValue ($Route.Credentials.UserName + ':' + $Route.Credentials.Password))
        if ($Route.Uri.Scheme -eq 'https') { $options += 'proxy-anyauth' }
    }
    $process = [Diagnostics.Process]::Start($start)
    try {
        $diagnostic = $process.StandardError.ReadToEndAsync()
        # Keep proxy credentials, signed asset URLs and tokens out of process arguments.
        $bytes = [Text.Encoding]::UTF8.GetBytes(($options -join "`n") + "`n")
        $process.StandardInput.BaseStream.Write($bytes,0,$bytes.Length)
        $process.StandardInput.Close()
        $stream = $process.StandardOutput.BaseStream
        do {
            $buffer = New-Object IO.MemoryStream
            try {
                $tail = ''
                do {
                    $next = $stream.ReadByte()
                    if ($next -lt 0) { Assert-CurlExit $process $diagnostic; Stop-UpdateRequest NETWORK }
                    $buffer.WriteByte([byte]$next)
                    if ($buffer.Length -gt 65536) { Stop-UpdateRequest NETWORK }
                    $tail = ($tail + [char]$next)
                    if ($tail.Length -gt 4) { $tail = $tail.Substring($tail.Length - 4) }
                } until ($tail -eq "`r`n`r`n")
                $lines = [Text.Encoding]::ASCII.GetString($buffer.ToArray()) -split "\r\n"
            } finally { $buffer.Dispose() }
            if ($lines[0] -notmatch '^HTTP/[\d.]+ (\d{3})(?: |$)') { Stop-UpdateRequest NETWORK }
            $status = [int]$Matches[1]
        } while ($status -ge 100 -and $status -lt 200)
        $headers = New-Object Collections.Specialized.NameValueCollection
        foreach ($line in $lines) {
            if ($line -match '^([^: ]+):\s*(.*)$') { $headers.Add($Matches[1],$Matches[2].Trim()) }
        }
        return @{ Process=$process; Diagnostic=$diagnostic; Status=$status; Headers=$headers; Stream=$stream }
    } catch { Close-UpdateResponse @{Process=$process}; throw }
}
