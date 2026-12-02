#Requires -Version 5.1
# Install Trousse on 64-bit Windows.
# Override with TROUSSE_VERSION, TROUSSE_INSTALL_DIR, TROUSSE_REPO, and GITHUB_TOKEN or GH_TOKEN.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:OS -ne 'Windows_NT') { throw 'This installer supports Windows only. Use scripts/install.sh on macOS and Linux.' }

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # PowerShell 7 uses the OS TLS stack and may not expose ServicePointManager.
}

function ConvertTo-TrousseVersion {
  param([string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value -eq 'latest') { return 'latest' }
  if ($Value -match '^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$') { return "v$Value" }
  return $Value
}

function Get-UserPathRaw {
  $result = @{
    Value = ''
    Kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  }
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)
  if (-not $key) { return $result }
  try {
    $hasPath = $false
    foreach ($name in @($key.GetValueNames())) {
      if ($name -eq 'Path') { $hasPath = $true; break }
    }
    if (-not $hasPath) { return $result }
    $result.Kind = $key.GetValueKind('Path')
    $raw = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -ne $raw) { $result.Value = [string]$raw }
    return $result
  } finally { $key.Close() }
}

function Set-UserPathRaw {
  param(
    [Parameter(Mandatory = $true)][string]$Value,
    [Parameter(Mandatory = $true)][Microsoft.Win32.RegistryValueKind]$Kind
  )
  if ($Kind -ne [Microsoft.Win32.RegistryValueKind]::String -and $Kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) {
    $Kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  }
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  if (-not $key) { throw 'Could not open HKCU\Environment for writing.' }
  try { $key.SetValue('Path', $Value, $Kind) }
  finally { $key.Close() }
}

function Test-PathEntryPresent {
  param([AllowNull()][string]$Raw, [Parameter(Mandatory = $true)][string]$InstallDir)
  $target = $InstallDir.Trim().TrimEnd('\', '/')
  if ([string]::IsNullOrEmpty($Raw)) { return $false }
  foreach ($part in ($Raw -split ';')) {
    if ([string]::IsNullOrWhiteSpace($part)) { continue }
    $trimmed = $part.Trim().TrimEnd('\', '/')
    if ($trimmed -ieq $target) { return $true }
    $expanded = [Environment]::ExpandEnvironmentVariables($part)
    if ([string]::IsNullOrWhiteSpace($expanded)) { continue }
    if ($expanded.Trim().TrimEnd('\', '/') -ieq $target) { return $true }
  }
  return $false
}

function Send-EnvironmentSettingChange {
  if (-not ('Trousse.NativeMethods' -as [type])) {
    Add-Type -Namespace Trousse -Name NativeMethods -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)]
public static extern System.IntPtr SendMessageTimeoutW(
  System.IntPtr hWnd,
  uint Msg,
  System.UIntPtr wParam,
  string lParam,
  uint fuFlags,
  uint uTimeout,
  out System.UIntPtr lpdwResult);
'@
  }
  $broadcastResult = [UIntPtr]::Zero
  [void][Trousse.NativeMethods]::SendMessageTimeoutW([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$broadcastResult)
}

function Get-TrousseArchitecture {
  $arch = [string]$env:PROCESSOR_ARCHITECTURE
  if ($env:PROCESSOR_ARCHITEW6432) { $arch = [string]$env:PROCESSOR_ARCHITEW6432 }
  if (-not $arch) {
    $runtime = [type]::GetType('System.Runtime.InteropServices.RuntimeInformation', $false)
    if ($runtime) { $arch = [string][System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture }
  }
  switch -Regex ($arch.ToLowerInvariant()) {
    '^(amd64|x64)$' { return 'x64' }
    default { throw "Unsupported Windows architecture '$arch'. This installer supports x64 only." }
  }
}

function Save-TrousseUrl {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$Destination,
    [string]$Accept,
    [string]$Token
  )
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $false
  $client = New-Object System.Net.Http.HttpClient($handler)
  $client.Timeout = [TimeSpan]::FromMinutes(10)
  $current = $Uri
  $sendAuth = -not [string]::IsNullOrWhiteSpace($Token)
  try {
    for ($hop = 0; $hop -lt 6; $hop++) {
      $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $current)
      $response = $null
      try {
        [void]$request.Headers.TryAddWithoutValidation('User-Agent', 'trousse-install')
        [void]$request.Headers.TryAddWithoutValidation('X-GitHub-Api-Version', '2022-11-28')
        if ($Accept) { [void]$request.Headers.TryAddWithoutValidation('Accept', $Accept) }
        if ($sendAuth) { [void]$request.Headers.TryAddWithoutValidation('Authorization', "Bearer $Token") }
        $task = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead)
        try { $task.Wait() } catch { throw $_.Exception.GetBaseException() }
        if ($task.IsFaulted) { throw $task.Exception.GetBaseException() }
        $response = $task.Result
        $status = [int]$response.StatusCode
        if ($status -in 301, 302, 303, 307, 308) {
          $location = $response.Headers.Location
          if (-not $location) { throw "Redirect from $current did not include a Location header." }
          $base = New-Object System.Uri($current)
          $next = if ($location.IsAbsoluteUri) { $location } else { New-Object System.Uri($base, $location) }
          if ($base.Host -ne $next.Host) { $sendAuth = $false }
          $current = $next.AbsoluteUri
          continue
        }
        if ($status -lt 200 -or $status -ge 300) { throw "Download failed ($status) for $current" }
        $streamTask = $response.Content.ReadAsStreamAsync()
        try { $streamTask.Wait() } catch { throw $_.Exception.GetBaseException() }
        if ($streamTask.IsFaulted) { throw $streamTask.Exception.GetBaseException() }
        $stream = $streamTask.Result
        try {
          $file = [System.IO.File]::Create($Destination)
          try { $stream.CopyTo($file) } finally { $file.Dispose() }
        } finally { $stream.Dispose() }
        return
      } finally {
        if ($response) { $response.Dispose() }
        $request.Dispose()
      }
    }
    throw "Too many redirects downloading $Uri"
  } finally {
    $client.Dispose()
  }
}

$archName = Get-TrousseArchitecture
$repo = if ($env:TROUSSE_REPO) { $env:TROUSSE_REPO } else { 'ethan-br/trousse' }
if ($repo -notmatch '^[\w.-]+/[\w.-]+$') { throw "Invalid TROUSSE_REPO '$repo'. Expected owner/name." }
$version = ConvertTo-TrousseVersion $(if ($env:TROUSSE_VERSION) { $env:TROUSSE_VERSION } else { 'latest' })
if ($version -notmatch '^[\w.-]+$') { throw "Invalid TROUSSE_VERSION '$version'." }
$installDir = if ($env:TROUSSE_INSTALL_DIR) { $env:TROUSSE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Trousse\bin' }
if (-not $installDir) { throw 'Set TROUSSE_INSTALL_DIR. LOCALAPPDATA is not available.' }
$installDir = [System.IO.Path]::GetFullPath($installDir)
$token = if ($env:GITHUB_TOKEN) { $env:GITHUB_TOKEN } elseif ($env:GH_TOKEN) { $env:GH_TOKEN } else { '' }
$archiveName = 'trousse-windows-x64.zip'
$api = if ($version -eq 'latest') {
  "https://api.github.com/repos/$repo/releases/latest"
} else {
  "https://api.github.com/repos/$repo/releases/tags/$([uri]::EscapeDataString($version))"
}

$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("trousse-install-" + [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  $releasePath = Join-Path $temp 'release.json'
  Save-TrousseUrl -Uri $api -Destination $releasePath -Accept 'application/vnd.github+json' -Token $token
  $release = Get-Content -LiteralPath $releasePath -Raw | ConvertFrom-Json
  if (-not $release.tag_name) {
    $message = if ($release.PSObject.Properties.Name -contains 'message') { [string]$release.message } else { "no tag_name in $api" }
    throw "Could not resolve a Trousse release: $message"
  }
  $tag = [string]$release.tag_name
  if ($release.PSObject.Properties.Name -notcontains 'assets' -or -not $release.assets) { throw "Release $tag did not list any assets." }
  Write-Host "Downloading Trousse $tag for windows-$archName"
  $assets = @($release.assets)
  $archiveAsset = $assets | Where-Object { $_ -and $_.name -eq $archiveName } | Select-Object -First 1
  $sumsAsset = $assets | Where-Object { $_ -and $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
  if (-not $archiveAsset -or -not $sumsAsset) { throw "Release $tag does not contain $archiveName and SHA256SUMS.txt." }

  $archivePath = Join-Path $temp $archiveName
  $sumsPath = Join-Path $temp 'SHA256SUMS.txt'
  Save-TrousseUrl -Uri ([string]$archiveAsset.url) -Destination $archivePath -Accept 'application/octet-stream' -Token $token
  Save-TrousseUrl -Uri ([string]$sumsAsset.url) -Destination $sumsPath -Accept 'application/octet-stream' -Token $token

  $expected = $null
  foreach ($line in @(Get-Content -LiteralPath $sumsPath)) {
    $trimmed = $line.Trim()
    if ($trimmed -match '^(?<hash>[A-Fa-f0-9]{64})  (?<name>\S+)$' -and $Matches['name'] -eq $archiveName) {
      $expected = $Matches['hash'].ToLowerInvariant()
      break
    }
  }
  if (-not $expected) { throw "SHA256SUMS.txt has no entry for $archiveName." }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $archivePath).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "SHA-256 mismatch for $archiveName.`nexpected $expected`nactual   $actual" }

  $extractDir = Join-Path $temp 'extract'
  Expand-Archive -LiteralPath $archivePath -DestinationPath $extractDir -Force
  $exe = Join-Path $extractDir 'trousse.exe'
  if (-not (Test-Path -LiteralPath $exe)) { throw 'Archive did not contain trousse.exe.' }
  New-Item -ItemType Directory -Force -Path $installDir | Out-Null
  $destination = Join-Path $installDir 'trousse.exe'
  Copy-Item -LiteralPath $exe -Destination $destination -Force

  $pathInfo = Get-UserPathRaw
  $rawPath = if ($null -eq $pathInfo.Value) { '' } else { [string]$pathInfo.Value }
  if (-not (Test-PathEntryPresent -Raw $rawPath -InstallDir $installDir)) {
    $updated = if ([string]::IsNullOrWhiteSpace($rawPath)) { $installDir } else { $rawPath.TrimEnd(';') + ';' + $installDir }
    Set-UserPathRaw -Value $updated -Kind $pathInfo.Kind
    Send-EnvironmentSettingChange
    Write-Host "Added $installDir to your user Path."
  }
  $session = if ($null -eq $env:Path) { '' } else { [string]$env:Path }
  if (-not (Test-PathEntryPresent -Raw $session -InstallDir $installDir)) {
    $env:Path = if ([string]::IsNullOrEmpty($session)) { $installDir } else { $session.TrimEnd(';') + ';' + $installDir }
  }
  Write-Host "Installed Trousse $tag to $destination"
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
