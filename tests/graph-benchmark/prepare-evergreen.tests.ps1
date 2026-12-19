#requires -Version 7.4
# Только синтетика. До -LibraryOnly объявлены лишь функции проверки.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'prepare-evergreen.ps1') -LibraryOnly

function Assert-Preparation($Condition, [string]$Reason) {
    if ($Condition -isnot [bool] -or !$Condition) { throw $Reason }
    $script:checks++
}

function Assert-Refused([scriptblock]$Action, [string]$Reason) {
    $refused = $false
    try { $null = & $Action } catch { $refused = $true }
    Assert-Preparation $refused $Reason
}

$checks = 0
$context = @{
    GITHUB_ACTIONS = 'true'; RUNNER_ENVIRONMENT = 'github-hosted'; RUNNER_OS = 'Windows'; RUNNER_ARCH = 'X64'
    GITHUB_REPOSITORY = 'IvanMarCreator/Rhizomind'; GITHUB_EVENT_NAME = 'push'
    GITHUB_REF = 'refs/heads/codex/graph-04-webview-lab'
    RHIZOMIND_NET_EXPERIMENT = 'G6'; RHIZOMIND_G6_PREPARE = 'pinned159'
}
Assert-Preparation (Test-G6EvergreenContext $context) 'pinned159 refused'
foreach ($key in $context.Keys) {
    $bad = $context.Clone()
    $bad.Remove($key)
    Assert-Preparation (!(Test-G6EvergreenContext $bad)) 'missing guard accepted'
    $bad[$key] = 'different'
    Assert-Preparation (!(Test-G6EvergreenContext $bad)) 'wrong guard accepted'
}
foreach ($mode in '', 'pinned159 ', 'Pinned159', 'EVERGREEN', 'pinned159.0.4402.55') {
    $bad = $context.Clone()
    $bad.RHIZOMIND_G6_PREPARE = $mode
    Assert-Preparation (!(Test-G6EvergreenContext $bad)) 'ambiguous mode'
    Assert-Refused { Get-G6EvergreenPin $mode } 'mode fell back to latest'
}
$context.RHIZOMIND_G6_PREPARE = 'evergreen'
Assert-Preparation (Test-G6EvergreenContext $context) 'evergreen refused'
$latest = Get-G6EvergreenPin 'evergreen'
Assert-Preparation ($null -eq $latest) 'evergreen unexpectedly pinned'
$pin = Get-G6EvergreenPin 'pinned159'
Assert-Preparation ($pin.Version -eq [version]'159.0.4402.55') 'wrong version'
Assert-Preparation ($pin.Url -ceq 'https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/43207df9-e138-4c66-b6d4-73b5f82d6702/MicrosoftEdgeWebView2RuntimeInstallerX64.exe') 'wrong x64 URL'
Assert-Preparation ($pin.Length -eq 295406344) 'wrong x64 standalone size'
Assert-Preparation ($pin.Sha256 -ceq '00E9D4B9A1FC262393234092F4AA5EC565479CAED2801D2DF01634A7429674EB') 'wrong x64 digest'

$headers = @{ ContentType = @{ MediaType = 'application/octet-stream' }; ContentLength = 295406344L
    ContentRange = $null; ContentEncoding = @() }
$response = @{ StatusCode = 200; Content = @{ Headers = $headers } }
Assert-Preparation (Test-G6EvergreenResponse $response $pin) 'complete standalone refused'
foreach ($code in 206, 301, 302, 307, 308, 404) {
    $response.StatusCode = $code
    Assert-Preparation (!(Test-G6EvergreenResponse $response $pin)) 'non-200 accepted'
}
$response.StatusCode = 200
foreach ($size in 295406343, 295406345, 299374944, 0) {
    $headers.ContentLength = $size
    Assert-Preparation (!(Test-G6EvergreenResponse $response $pin)) 'wrong length accepted'
}
$headers.ContentLength = 295406344L
$headers.ContentType.MediaType = 'text/html'
Assert-Preparation (!(Test-G6EvergreenResponse $response $pin)) 'wrong media type accepted'
$headers.ContentType.MediaType = 'application/octet-stream'
$headers.ContentEncoding = @('gzip')
Assert-Preparation (!(Test-G6EvergreenResponse $response $pin)) 'compressed response accepted'
$headers.ContentEncoding = @()
$headers.ContentRange = 'bytes 0-123/456'
Assert-Preparation (!(Test-G6EvergreenResponse $response $pin)) 'range accepted'
$headers.ContentRange = $null
$headers.ContentLength = 200MB
Assert-Preparation (Test-G6EvergreenResponse $response $latest) 'latest size tied to pin'

# Проверяем одни и те же байты при получении и повторном чтении под блокировкой.
$fixture = @{ Length = 3; Sha256 = 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD' }
$original = [IO.MemoryStream]::new([byte[]](97,98,99))
$changed = [IO.MemoryStream]::new([byte[]](97,98,100))
try {
    Assert-Preparation ((Get-G6EvergreenHash $original $fixture) -ceq $fixture.Sha256) 'digest mismatch'
    Assert-Refused { Get-G6EvergreenHash $changed $fixture } 'same-length substitution'
    $fixture.Length = 4
    Assert-Refused { Get-G6EvergreenHash $original $fixture } 'truncation'
    Assert-Preparation ((Get-G6EvergreenHash $original $latest) -cne (Get-G6EvergreenHash $changed $latest)) 'latest substitution'
} finally { $original.Dispose(); $changed.Dispose() }

$previous = [version]'158.0.4370.33'
$expected = [version]'159.0.4402.55'
$newer = [version]'159.0.4402.70'
Assert-Preparation (Test-G6EvergreenSourceVersion $previous $pin) 'older source refused'
Assert-Preparation (!(Test-G6EvergreenSourceVersion $newer $pin)) 'downgrade accepted'
Assert-Preparation (!(Test-G6EvergreenSourceVersion $expected $pin)) 'no-op accepted'
Assert-Preparation (Test-G6EvergreenUpgrade $previous $expected $pin) 'exact upgrade refused'
foreach ($wrong in $previous, ([version]'159.0.4402.54'), $newer, ([version]'160.0.1.2')) {
    Assert-Preparation (!(Test-G6EvergreenUpgrade $previous $wrong $pin)) 'different patch accepted'
}
Assert-Preparation (!(Test-G6EvergreenUpgrade $newer $expected $pin)) 'downgrade after install'
Assert-Preparation (!(Test-G6EvergreenUpgrade $null $expected $pin)) 'missing source'
Assert-Preparation (!(Test-G6EvergreenSourceVersion ([version]'0.0.0.0') $pin)) 'empty source'
Assert-Preparation (!(Test-G6EvergreenSourceVersion ([version]'158.0') $pin)) 'partial source'
Assert-Preparation (!(Test-G6EvergreenUpgrade $previous $null $pin)) 'missing target'
Assert-Preparation (Test-G6EvergreenUpgrade $expected $newer $latest) 'latest upgrade refused'
Assert-Preparation (!(Test-G6EvergreenUpgrade $expected $expected $latest)) 'unchanged latest accepted'

$cert = @{ Subject = 'CN=Microsoft Corporation, O=Microsoft Corporation, C=US' }
$signature = @{ Status = 'Valid'; SignatureType = 'Authenticode'; SignerCertificate = $cert }
Assert-Preparation (Test-G6EvergreenSignature $signature) 'valid signature refused'
$signature.Status = 'HashMismatch'
Assert-Preparation (!(Test-G6EvergreenSignature $signature)) 'invalid signature accepted'
$signature.Status = 'Valid'
$cert.Subject = 'CN=Microsoft Corporation, O=Other'
Assert-Preparation (!(Test-G6EvergreenSignature $signature)) 'wrong publisher accepted'
"PASS evergreen preparation ($checks synthetic checks)"
