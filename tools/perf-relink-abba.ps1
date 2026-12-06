param(
    [Parameter(Mandatory=$true)][string]$BaselineExe,
    [Parameter(Mandatory=$true)][string]$CandidateExe,
    [Parameter(Mandatory=$true)][string]$BaselineSha,
    [Parameter(Mandatory=$true)][string]$CandidateSha,
    [Parameter(Mandatory=$true)][string]$Results
)
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $Results) { throw "Папка результатов уже существует: $Results" }
$dir = New-Item -ItemType Directory -Path $Results
$env:RHIZOMIND_PERF_50K = '0'
$env:RUST_BACKTRACE = '0'
$files = @{ A=(Get-Item -LiteralPath $BaselineExe); B=(Get-Item -LiteralPath $CandidateExe) }
$shas = @{ A=$BaselineSha; B=$CandidateSha }
$fingerprints = @{}
foreach ($arm in 'A','B') { $fingerprints[$arm] = (Get-FileHash -LiteralPath $files[$arm].FullName -Algorithm SHA256).Hash }
if ($fingerprints.A -eq $fingerprints.B) { throw 'Исполняемые файлы одинаковы' }
$test = 'commands::note_list_perf::perf_relink_rename_move_via_commands'
$labels = 'A','B','B','A'
$records = @()
for ($i=0; $i -lt $labels.Count; $i++) {
    $arm = $labels[$i]
    $prefix = '{0}-{1}' -f ($i+1),$arm
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $files[$arm].FullName
    $info.Arguments = "--exact $test --ignored --nocapture --test-threads=1"
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $proc = [Diagnostics.Process]::Start($info)
    $stdout = $proc.StandardOutput.ReadToEndAsync()
    $stderr = $proc.StandardError.ReadToEndAsync()
    Write-Host "Запущен блок $prefix"
    if (-not $proc.WaitForExit(900000)) {
        $proc.Kill($true)
        $proc.WaitForExit()
    }
    $text = $stdout.GetAwaiter().GetResult() + [Environment]::NewLine + $stderr.GetAwaiter().GetResult()
    $exitCode = $proc.ExitCode
    $proc.Dispose()
    [IO.File]::WriteAllText((Join-Path $dir "$prefix.log"),$text)
    $rows = @($text -split '\r?\n' | Where-Object {$_ -match 'ответ → links:updated: медиана' -and $_ -match '\[[\d.]+( [\d.]+){4}\]'})
    $hub = @($rows | Where-Object {$_ -match 'переименование «узла»' })[0]
    $folder = @($rows | Where-Object {$_ -match 'перенос папки' })[0]
    $validOutput = [bool]($hub -and $folder -and ($text -match 'test result: (ok\. 1 passed; 0 failed|FAILED\. 0 passed; 1 failed)'))
    $thresholdOnly = $text.Contains('цели С2-8.3 не выполнены')
    $validBlock = $validOutput -and ($exitCode -eq 0 -or ($arm -eq 'A' -and $thresholdOnly))
    $records += [ordered]@{ number=$i+1; arm=$arm; source=$shas[$arm]; exe=$fingerprints[$arm]; exit=$exitCode; valid=$validBlock; hub=$hub; folder=$folder }
    Write-Host "$prefix exit=$exitCode $hub | $folder"
    [IO.File]::WriteAllText((Join-Path $dir 'blocks.json'),(ConvertTo-Json -Depth 4 -InputObject @($records)))
}
if (@($records | Where-Object {-not $_.valid}).Count -or @($records | Where-Object {$_.arm -eq 'B' -and $_.exit -ne 0}).Count) {
    throw 'Сравнение не подтвердило результат кандидата либо неполна одна из контрольных серий'
}
