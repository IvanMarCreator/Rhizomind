#requires -Version 7.4
# Только подготовка одноразовой VM до сетевого опыта. Контрольный запуск этот шаг пропускает.
param([switch]$LibraryOnly)

function Test-G6EvergreenContext($Context) {
    $required = @{
        GITHUB_ACTIONS = 'true'; RUNNER_ENVIRONMENT = 'github-hosted'; RUNNER_OS = 'Windows'; RUNNER_ARCH = 'X64'
        GITHUB_REPOSITORY = 'IvanMarCreator/Rhizomind'; GITHUB_EVENT_NAME = 'push'
        GITHUB_REF = 'refs/heads/codex/graph-04-webview-lab'
        RHIZOMIND_NET_EXPERIMENT = 'G6'
    }
    foreach ($key in $required.Keys) {
        if (!$required[$key].Equals($Context[$key])) { return $false }
    }
    $mode = $Context['RHIZOMIND_G6_PREPARE']
    return 'evergreen'.Equals($mode) -or 'pinned159'.Equals($mode)
}

# WinGet Microsoft.EdgeWebView2Runtime, x64, Scope: machine (строки 39–43).
# https://github.com/microsoft/winget-pkgs/blob/aca64548f948e1c5807cd4f8cca00c1e4b563711/manifests/m/Microsoft/EdgeWebView2Runtime/159.0.4402.55/Microsoft.EdgeWebView2Runtime.installer.yaml
# Длина взята из HTTPS HEAD того же EXE. Каталог обновлений содержит другой пакет.
function Get-G6EvergreenPin($Mode) {
    if ('evergreen'.Equals($Mode)) { return $null }
    if (!'pinned159'.Equals($Mode)) { throw 'mode' }
    return @{
        Version = [version]'159.0.4402.55'
        Url = 'https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/43207df9-e138-4c66-b6d4-73b5f82d6702/MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
        Length = 295406344L
        Sha256 = '00E9D4B9A1FC262393234092F4AA5EC565479CAED2801D2DF01634A7429674EB'
    }
}

function Test-G6EvergreenResponse($Response, $Pin) {
    try {
        $headers = $Response.Content.Headers
        $length = $headers.ContentLength
        if ([int]$Response.StatusCode -ne 200 -or $headers.ContentRange -or $headers.ContentEncoding.Count -or
            $length -lt 64MB -or $length -gt 512MB) { return $false }
        return $null -eq $Pin -or ($length -eq $Pin.Length -and
            $headers.ContentType.MediaType -ceq 'application/octet-stream')
    } catch { return $false }
}

function Get-G6EvergreenHash([IO.Stream]$Stream, $Pin) {
    if ($null -ne $Pin -and $Stream.Length -ne $Pin.Length) { throw 'length' }
    $Stream.Position = 0
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Stream))
    if ($null -ne $Pin -and $hash -cne $Pin.Sha256) { throw 'digest' }
    return $hash
}

function Test-G6EvergreenSourceVersion($Before, $Pin) {
    return $Before -is [version] -and (Test-G6EvergreenVersion $Before.ToString()) -and
        ($null -eq $Pin -or $Before -lt $Pin.Version)
}

function Test-G6EvergreenUpgrade($Before, $After, $Pin) {
    return (Test-G6EvergreenSourceVersion $Before $Pin) -and $After -is [version] -and
        (Test-G6EvergreenVersion $After.ToString()) -and $After -gt $Before -and
        ($null -eq $Pin -or $After -eq $Pin.Version)
}

function Test-G6EvergreenLocation($Location) {
    # Проверяем исходный Location до нормализации URI. Разрешён ровно один переход.
    $guid = '[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}'
    return $Location -is [string] -and $Location -cmatch (
        '\Ahttps://msedge\.sf\.dl\.delivery\.mp\.microsoft\.com/filestreamingservice/files/' +
        $guid + '/MicrosoftEdgeWebView2RuntimeInstallerX64\.exe\z')
}

function Test-G6EvergreenSignature($Signature) {
    try {
        return [string]$Signature.Status -ceq 'Valid' -and [string]$Signature.SignatureType -ceq 'Authenticode' -and
            $Signature.SignerCertificate.Subject -cmatch '\ACN=Microsoft Corporation, O=Microsoft Corporation(?:, |\z)'
    } catch { return $false }
}

function Test-G6EvergreenPackage($Info, $Machine, $Length) {
    # Standalone x64 определяется точным путём Microsoft. Подписанная оболочка Edge
    # Update бывает 32-разрядной. Версию и архитектуру среды проверяем отдельно.
    try {
        return $Length -ge 64MB -and $Length -le 512MB -and $Machine -in 0x14c,0x8664 -and
            $Info.CompanyName -ceq 'Microsoft Corporation' -and $Info.ProductName -ceq 'Microsoft Edge Update' -and
            $Info.FileDescription -ceq 'Microsoft Edge Update Setup' -and
            $Info.OriginalFilename -ceq 'MicrosoftEdgeUpdateSetup.exe'
    } catch { return $false }
}

function Test-G6EvergreenVersion($Version) {
    return $Version -is [string] -and $Version -cmatch '\A[1-9][0-9]{0,4}(?:\.[0-9]{1,5}){3}\z' -and
        ([version]$Version).ToString() -ceq $Version -and !($Version.Split('.') | Where-Object { [int]$_ -gt 65535 })
}

function Test-G6EvergreenRuntime($Info, $Machine, $Version) {
    try {
        return (Test-G6EvergreenVersion $Version) -and $Machine -eq 0x8664 -and
            $Info.CompanyName -ceq 'Microsoft Corporation' -and $Info.ProductName -ceq 'Microsoft Edge WebView2' -and
            $Info.OriginalFilename -ceq 'msedgewebview2.exe' -and $Info.FileVersion -ceq $Version
    } catch { return $false }
}

# Только коды из закрытого списка. Вызывается после подтверждения подписи.
function Get-G6EvergreenFacts($Info, $Machine, $Version, [bool]$HardLink) {
    $fields = foreach ($key in 'CompanyName','ProductName','OriginalFilename','FileDescription') {
        $code = switch -CaseSensitive ($Info.$key) {
            'Microsoft Corporation' { 'microsoft' }
            'Microsoft Edge Update' { 'update' }
            'MicrosoftEdgeUpdateSetup.exe' { 'update' }
            'Microsoft Edge Update Setup' { 'setup' }
            'Microsoft Edge WebView2' { 'webview2' }
            'msedgewebview2.exe' { 'webview2' }
            'Microsoft Edge' { 'edge' }
            'msedge.exe' { 'edge' }
            default { 'other' }
        }
        "$key=$code"
    }
    $value = if (!(Test-G6EvergreenVersion $Info.FileVersion)) { 'invalid' }
        elseif (!$Version) { 'numeric' } elseif ($Info.FileVersion -ceq $Version) { 'match' } else { 'mismatch' }
    $pe = if ($Machine -eq 0x8664) { 'x64' } elseif ($Machine -eq 0x14c) { 'x86' } else { 'other' }
    $linked = if ($HardLink) { 'yes' } else { 'no' }
    return ($fields -join ' ') + " version=$value pe=$pe hardlink=$linked"
}

function Read-G6EvergreenMachine([IO.Stream]$Stream) {
    $reader = [IO.BinaryReader]::new($Stream, [Text.Encoding]::ASCII, $true)
    try {
        $Stream.Position = 0
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw 'dos' }
        $Stream.Position = 60
        $offset = $reader.ReadUInt32()
        if ($offset -lt 64 -or $offset -gt $Stream.Length - 26) { throw 'offset' }
        $Stream.Position = $offset
        if ($reader.ReadUInt32() -ne 0x4550) { throw 'pe' }
        $machine = $reader.ReadUInt16()
        $Stream.Position = $offset + 24
        $magic = $reader.ReadUInt16()
        if (($machine -eq 0x14c -and $magic -eq 0x10b) -or ($machine -eq 0x8664 -and $magic -eq 0x20b)) {
            return $machine
        }
        throw 'architecture'
    } finally { $reader.Dispose() }
}

if ($LibraryOnly) { return }

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$context = @{
    GITHUB_ACTIONS = $env:GITHUB_ACTIONS; RUNNER_ENVIRONMENT = $env:RUNNER_ENVIRONMENT
    RUNNER_OS = $env:RUNNER_OS; RUNNER_ARCH = $env:RUNNER_ARCH
    GITHUB_REPOSITORY = $env:GITHUB_REPOSITORY; GITHUB_EVENT_NAME = $env:GITHUB_EVENT_NAME
    GITHUB_REF = $env:GITHUB_REF; RHIZOMIND_NET_EXPERIMENT = $env:RHIZOMIND_NET_EXPERIMENT
    RHIZOMIND_G6_PREPARE = $env:RHIZOMIND_G6_PREPARE
}
if (!(Test-G6EvergreenContext $context) -or !$IsWindows -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    Write-Output 'G6 evergreen: refused'
    exit 1
}

function Assert-G6EvergreenDirectory([string]$Path) {
    if ($Path -cnotmatch '\A[A-Za-z]:\\[^:]+\z' -or [IO.Path]::GetFullPath($Path) -cne $Path) { throw 'local' }
    $dir = $Path.Substring(0,3)
    foreach ($part in @('') + $Path.Substring(3).Split('\')) {
        if ($part) { $dir = [IO.Path]::Combine($dir, $part) }
        $entry = Get-Item -LiteralPath $dir -Force
        if (!$entry.PSIsContainer -or $entry.LinkType -or
            ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'redirect' }
    }
}

function Get-G6EvergreenVersion([ValidateSet('before','preinstall','after')][string]$Phase) {
    $script:stage = "$Phase-version"
    # Системная регистрация Evergreen в 32-разрядном представлении HKLM, только чтение.
    $key = 'HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $version = [Microsoft.Win32.Registry]::GetValue($key, 'pv', $null)
    if (!(Test-G6EvergreenVersion $version)) { throw 'version' }
    $script:stage = "$Phase-runtime-directory"
    $base = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
    $dir = [IO.Path]::Combine($base, 'Microsoft\EdgeWebView\Application', $version)
    Assert-G6EvergreenDirectory $dir
    $script:stage = "$Phase-runtime-path"
    $path = [IO.Path]::Combine($dir, 'msedgewebview2.exe')
    $file = Get-Item -LiteralPath $path -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [string]$file.LinkType -cnotin '','HardLink') { throw 'runtime-path' }
    $lock = [IO.File]::OpenRead($path)
    try {
        $script:stage = "$Phase-runtime-signature"
        if (!(Test-G6EvergreenSignature (Get-AuthenticodeSignature -LiteralPath $path))) { throw 'runtime-signature' }
        $script:stage = "$Phase-runtime-info"
        $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
        $script:stage = "$Phase-runtime-image"
        try { $machine = Read-G6EvergreenMachine $lock } catch { $machine = 0 }
        if (!(Test-G6EvergreenRuntime $info $machine $version)) {
            $script:facts = Get-G6EvergreenFacts $info $machine $version ($file.LinkType -ceq 'HardLink')
            throw 'runtime-image'
        }
    } finally { $lock.Dispose() }
    return [version]$version
}

function Receive-G6Evergreen($Pin) {
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    $handler.CheckCertificateRevocationList = $true
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromMinutes(3)
    $client.MaxResponseContentBufferSize = if ($null -ne $Pin) { $Pin.Length } else { 512MB }
    try {
        if ($null -ne $Pin) {
            # Для закреплённой сборки переходы и откат к текущей версии запрещены.
            $url = $Pin.Url
        } else {
            $start = 'https://go.microsoft.com/fwlink/?linkid=2124701'
            $first = $client.GetAsync($start, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
            try {
                if ([int]$first.StatusCode -notin 301,302,303,307,308) { throw 'source' }
                $redirect = @($first.Headers.GetValues('Location'))
                if ($redirect.Count -ne 1 -or !(Test-G6EvergreenLocation $redirect[0])) { throw 'location' }
                $url = $redirect[0]
            } finally { $first.Dispose() }
        }
        $response = $client.GetAsync($url).GetAwaiter().GetResult()
        try {
            if (!(Test-G6EvergreenResponse $response $Pin)) { throw 'response' }
            $bytes = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
            if ($bytes.Length -ne $response.Content.Headers.ContentLength) { throw 'length' }
            return ,$bytes
        } finally { $response.Dispose() }
    } finally { $client.Dispose() }
}

function Install-G6Evergreen([string]$Path) {
    $start = [Diagnostics.ProcessStartInfo]::new($Path, '/silent /install')
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($Path)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $child = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $stderr = $child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        if (!$child.WaitForExit(300000) -or $child.ExitCode -ne 0 -or
            !$stdout.Wait(5000) -or !$stderr.Wait(5000)) { throw 'install' }
    } finally { $child.Dispose() }
}

$stage = 'before'
$facts = ''
try {
    $pin = Get-G6EvergreenPin $context.RHIZOMIND_G6_PREPARE
    $before = Get-G6EvergreenVersion before
    $stage = 'source-version'
    if (!(Test-G6EvergreenSourceVersion $before $pin)) { throw 'version' }
    $stage = 'directory'
    $base = $env:RUNNER_TEMP
    if ($base -notmatch '\A[a-z]:\\a\\_temp\z') { throw 'temp' }
    Assert-G6EvergreenDirectory $base
    $dir = [IO.Path]::Combine($base, 'g6-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $dir
    try {
        Assert-G6EvergreenDirectory $dir
        $path = [IO.Path]::Combine($dir, 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe')
        $stage = 'download'
        $bytes = Receive-G6Evergreen $pin
        $stage = 'digest'
        $source = [IO.MemoryStream]::new($bytes, $false)
        try { $hash = Get-G6EvergreenHash $source $pin } finally { $source.Dispose() }
        $stage = 'write'
        $output = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try {
            try { $output.Write($bytes, 0, $bytes.Length) } finally { $output.Dispose() }
            $bytes = $null
            # Запрещаем запись и удаление до выхода установщика. Сверяем с
            # байтами HTTPS-ответа после перехода от записи к блокировке чтения.
            $stage = 'integrity'
            Assert-G6EvergreenDirectory $dir
            $item = Get-Item -LiteralPath $path -Force
            if ($item.LinkType -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'link' }
            $lock = [IO.File]::OpenRead($path)
            try {
                if ((Get-G6EvergreenHash $lock $pin) -cne $hash) { throw 'hash' }
                $stage = 'signature'
                if (!(Test-G6EvergreenSignature (Get-AuthenticodeSignature -LiteralPath $path))) { throw 'publisher' }
                $stage = 'package-info'
                $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
                $stage = 'package'
                try { $machine = Read-G6EvergreenMachine $lock } catch { $machine = 0 }
                if (!(Test-G6EvergreenPackage $info $machine $lock.Length)) {
                    $facts = Get-G6EvergreenFacts $info $machine $null $false
                    throw 'package'
                }
                if ($null -ne $pin) {
                    # Evergreen мог обновиться самостоятельно за время загрузки.
                    $current = Get-G6EvergreenVersion preinstall
                    $stage = 'source-changed'
                    if ($current -ne $before -or !(Test-G6EvergreenSourceVersion $current $pin)) { throw 'changed' }
                }
                $stage = 'install'
                Install-G6Evergreen $path
            } finally { $lock.Dispose() }
        } finally { [IO.File]::Delete($path) }
    } finally { [IO.Directory]::Delete($dir, $false) }

    $stage = 'after'
    $after = Get-G6EvergreenVersion after
    $stage = 'no-upgrade'
    if (!(Test-G6EvergreenUpgrade $before $after $pin)) { throw 'version' }
    Write-Output "G6 evergreen: $before -> $after"
} catch {
    Write-Output "G6 evergreen: failed ($stage)"
    if ($facts) { Write-Output $facts }
    exit 1
}
