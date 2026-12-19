#requires -Version 7.0
# Одноразовый опыт Г6. Вне задания CI доступны только чистые функции.
param([switch]$LibraryOnly, [string]$Mode)

function Test-G6Context($Context) {
    $required = @{
        GITHUB_ACTIONS = 'true'; RUNNER_ENVIRONMENT = 'github-hosted'; RUNNER_OS = 'Windows'
        GITHUB_REPOSITORY = 'IvanMarCreator/Rhizomind'; GITHUB_EVENT_NAME = 'push'
        GITHUB_REF = 'refs/heads/codex/graph-04-webview-lab'; RHIZOMIND_NET_EXPERIMENT = 'G6'
    }
    foreach ($name in $required.Keys) {
        if ($Context[$name] -cne $required[$name]) { return $false }
    }
    return $true
}

function Test-G6CurrentContext {
    return Test-G6Context @{
        GITHUB_ACTIONS = $env:GITHUB_ACTIONS; RUNNER_ENVIRONMENT = $env:RUNNER_ENVIRONMENT
        RUNNER_OS = $env:RUNNER_OS; GITHUB_REPOSITORY = $env:GITHUB_REPOSITORY
        GITHUB_EVENT_NAME = $env:GITHUB_EVENT_NAME; GITHUB_REF = $env:GITHUB_REF
        RHIZOMIND_NET_EXPERIMENT = $env:RHIZOMIND_NET_EXPERIMENT
    }
}

# Проверяем каждый компонент до чтения следующего. На машине может не быть
# установки в одном из трёх каталогов. Остальные ошибки не означают отсутствие.
function Test-G6RuntimeDirectory([string]$Base) {
    if (!(Test-G6CurrentContext)) { throw 'context' }
    try {
        $base = $Base.TrimEnd('\')
        if ($base -notmatch '\A[a-z]:\\[^:]+\z' -or [IO.Path]::GetFullPath($base) -ne $base) { throw 'base' }
        $dir = $base.Substring(0,3)
        $parts = ($base.Substring(3) + '\Microsoft\EdgeWebView\Application').Split('\')
        foreach ($part in @('') + $parts) {
            if ($part) { $dir = [IO.Path]::Combine($dir, $part) }
            $entry = Get-Item -LiteralPath $dir -Force -ErrorAction Stop
            if (!($entry.Attributes -band [IO.FileAttributes]::Directory) -or
                ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.LinkType) { throw 'redirect' }
        }
        return $dir
    } catch [System.Management.Automation.ItemNotFoundException] {
        return $null
    } catch { throw 'runtime-directory' }
}

# Evergreen и Edge одной версии могут делить файл через жёсткую ссылку NTFS.
# Для каталогов, точек повторной обработки и тестового EXE исключений нет.
function Test-G6RuntimeImage($Version, $File) {
    try {
        return $Version.Name -cmatch '\A[0-9]+(?:\.[0-9]+){3}\z' -and
            [IO.Path]::GetFileName($Version.FullName) -ceq $Version.Name -and
            ($Version.Attributes -band [IO.FileAttributes]::Directory) -and
            !($Version.Attributes -band [IO.FileAttributes]::ReparsePoint) -and !$Version.LinkType -and
            $File.Name -ieq 'msedgewebview2.exe' -and
            $File.FullName -ieq [IO.Path]::Combine($Version.FullName, 'msedgewebview2.exe') -and
            $null -ne $File.Attributes -and
            !($File.Attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)) -and
            [string]$File.LinkType -cin '', 'HardLink'
    } catch { return $false }
}

function Test-G6Programs($Programs, [string]$Executable, [string[]]$Runtimes) {
    if ($Programs -isnot [array] -or !$Runtimes.Count -or $Programs.Count -ne 1 + $Runtimes.Count -or
        $Programs[0] -ne $Executable) { return $false }
    foreach ($path in $Runtimes) {
        if (@($Programs -eq $path).Count -ne 1) { return $false }
    }
    return $true
}

function Test-G6Rule($Rule, $Filters, [int]$Index, [string]$Program, [ref]$Field) {
    $required = [ordered]@{
        Name = "rhizomind-g6-$Index"; Enabled = 'True'; Action = 'Block'; Direction = 'Outbound'
        Profile = 'Any'; PrimaryStatus = 'OK'; EnforcementStatus = 'Full'
    }
    foreach ($key in $required.Keys) {
        if ($Field) { $Field.Value = "rule-$key" }
        if ([string]$Rule.$key -ne $required[$key]) { return $false }
    }
    $expected = @{
        Application = @{ Program = $Program; Package = 'Any' }
        Port = @{ Protocol = 'Any'; LocalPort = 'Any'; RemotePort = 'Any' }
        Address = @{ LocalAddress = 'Any'; RemoteAddress = 'Any' }
        Interface = @{ InterfaceAlias = 'Any' }; InterfaceType = @{ InterfaceType = 'Any' }
        Service = @{ Service = 'Any' }
        Security = @{ LocalUser = 'Any'; RemoteUser = 'Any'; RemoteMachine = 'Any'
                      Authentication = 'NotRequired'; Encryption = 'NotRequired' }
    }
    foreach ($name in $expected.Keys) {
        foreach ($key in $expected[$name].Keys) {
            if ($Field) { $Field.Value = "filter-$name-$key" }
            if ([string]$Filters[$name].$key -ne $expected[$name][$key]) { return $false }
        }
    }
    return $true
}

# Селектор событий возвращает только нужные поля. ProcessId в 4688 относится к родителю.
function Convert-G6Event([int]$Id, [long]$RecordId, [datetime]$TimeUtc, $Values, $Devices) {
    $create = $Id -eq 4688
    $image = [string]$Values[1 + [int]$create]
    if ($null -eq $Values[0] -or !$image -or ($create -and $null -eq $Values[1])) { throw 'fields' }
    if ($image -match '^(\\Device\\HarddiskVolume\d+)(\\.*)$' -and $Devices.ContainsKey($Matches[1])) {
        $image = $Devices[$Matches[1]] + $Matches[2]
    }
    $event = @{
        Id = $Id; RecordId = $RecordId; TimeUtc = $TimeUtc; Pid = [long]$Values[0]
        ParentPid = if ($create) { [long]$Values[1] } else { 0L }
        Image = $image
    }
    if ($Id -in 5156,5157) {
        $event.Direction = [string]$Values[2]
        $event.Protocol = [string]$Values[3]
    }
    [pscustomobject]$event
}

function Test-G6Pulse($Events, $ChildId, $Creator, $Program, $Bookmark) {
    $rows = @($Events | Where-Object { $_.Pid -eq $ChildId -and $_.RecordId -gt $Bookmark -and $_.Id -in 4688,4689 })
    return $rows.Count -eq 2 -and $rows[0].Id -eq 4688 -and $rows[0].ParentPid -eq $Creator -and
        $rows[1].Id -eq 4689 -and $rows[0].RecordId -lt $rows[1].RecordId -and
        $rows[0].Image -eq $Program -and $rows[1].Image -eq $Program
}

# Контрольное окно возвращает 0 даже при ошибке. Его JSON наружу не передаём.
function Test-G6Control($OutputText, $Events, $RootPid) {
    try {
        $data = ConvertFrom-Json -InputObject $OutputText -AsHashtable -NoEnumerate -ErrorAction Stop
        if ($data -isnot [Collections.IDictionary] -or $data.Contains('error') -or $data['browserPid'] -isnot [long]) {
            return $false
        }
        foreach ($key in 'browserExited','dataDirRemoved','inPrivate') {
            if ($data[$key] -isnot [bool] -or !$data[$key]) { return $false }
        }
        return @($Events | Where-Object {
            $_.Id -eq 4688 -and $_.ParentPid -eq $RootPid -and $_.Pid -eq $data['browserPid'] -and
            $_.Image -like '*\msedgewebview2.exe'
        }).Count -eq 1
    } catch { return $false }
}

# В /get /r числовая колонка необязательна. ConvertFrom-Csv даёт $null
# для пустой последней ячейки, но сама колонка исключений обязательна.
function Test-G6AuditPolicy($Row, [string]$Guid, [bool]$NeedFailure) {
    if ($null -eq $Row -or $Guid -notmatch '\A\{0CCE922[BC6]-69AE-11D9-BED3-505054503030\}\z') { return $false }
    $fields = $Row.PSObject.Properties
    $target = $fields['Policy Target']
    $id = $fields['Subcategory GUID']
    $include = $fields['Inclusion Setting']
    $exclude = $fields['Exclusion Setting']
    $number = $fields['Setting Value']
    if (!$target -or !'System'.Equals($target.Value) -or
        !$id -or !$Guid.Equals($id.Value, [StringComparison]::OrdinalIgnoreCase) -or
        !$include -or !$exclude -or ![string]::IsNullOrEmpty($exclude.Value)) { return $false }
    if ($include.Value -ceq 'Success and Failure') { $expected = '3' }
    elseif ($include.Value -ceq 'Success' -and !$NeedFailure -and $Guid -notlike '{0CCE9226-*') { $expected = '1' }
    else { return $false }
    return !$number -or [string]::IsNullOrEmpty($number.Value) -or $expected.Equals([string]$number.Value)
}

if ($LibraryOnly) { return }
if ($Mode -cnotin 'graph','control' -or !(Test-G6CurrentContext)) {
    Write-Output 'G6: refused'
    exit 1
}

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$WarningPreference = $VerbosePreference = $ProgressPreference = 'SilentlyContinue'

function Assert-G6Block {
    $script:stage = 'runtimes'
    $runtimes = @(
        foreach ($base in @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $env:LOCALAPPDATA)) {
            $dir = Test-G6RuntimeDirectory $base
            if (!$dir) { continue }
            foreach ($item in Get-ChildItem -LiteralPath $dir -Directory -Force) {
                if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType) { throw 'directory' }
                $images = @(Get-ChildItem -LiteralPath $item.FullName -Filter 'msedgewebview2.exe' -Force)
                if ($images.Count -gt 1) { throw 'ambiguous' }
                if ($images.Count -eq 1) {
                    if (!(Test-G6RuntimeImage $item $images[0])) { throw 'runtime' }
                    $images[0].FullName
                }
            }
        }
    )
    $script:stage = 'programs'
    if (!(Test-G6Programs $programs $exe $runtimes)) { throw 'list' }
    $script:stage = 'profiles'
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
    if ($profiles.Count -ne 3) { throw 'profiles' }
    $script:stage = 'disabled'
    foreach ($profile in $profiles) {
        if ([string]$profile.Enabled -ne 'True' -or [string]$profile.AllowLocalFirewallRules -eq 'False') { throw 'disabled' }
    }
    for ($i = 0; $i -lt $programs.Count; $i++) {
        $script:stage = 'rule'
        $rule = Get-NetFirewallRule -PolicyStore ActiveStore -Name "rhizomind-g6-$i"
        if (@($rule).Count -ne 1) { throw 'rule' }
        $filters = @{}
        foreach ($name in 'Application','Port','Address','Interface','InterfaceType','Service','Security') {
            $script:stage = "filter-$name"
            $filters[$name] = $rule | & "Get-NetFirewall$($name)Filter"
            if (@($filters[$name]).Count -ne 1) { throw 'filter' }
        }
        if (!(Test-G6Rule $rule $filters $i $programs[$i] ([ref]$script:stage))) { throw 'filters' }
    }
}

function Get-G6Bookmark {
    $script:stage = 'bookmark'
    $query = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new('Security','LogName','*')
    $query.ReverseDirection = $true
    $reader = [System.Diagnostics.Eventing.Reader.EventLogReader]::new($query)
    try {
        $row = $reader.ReadEvent()
        try { return [long]$row.RecordId } finally { $row.Dispose() }
    } finally { $reader.Dispose() }
}

# Запрашиваем нужные значения по именам. Сообщения, XML, аргументы, адреса и порты не извлекаем.
function Read-G6Events([long]$From, [long]$Until) {
    $script:stage = 'log-bounds'
    if ($Until -lt $From) { throw 'reset' }
    if ($Until -eq $From) { return }
    $info = [System.Diagnostics.Eventing.Reader.EventLogSession]::GlobalSession.GetLogInformation('Security','LogName')
    if (!$info.OldestRecordNumber -or $info.OldestRecordNumber -gt $From + 1) { throw 'wrapped' }
    $ids = 'EventID=4688 or EventID=4689 or EventID=5156 or EventID=5157 or EventID=1100 or EventID=1101 or EventID=1102 or EventID=1104 or EventID=1108'
    $filter = "*[System[EventRecordID > $From and EventRecordID <= $Until and ($ids)]]"
    $script:stage = 'log-query'
    $query = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new('Security','LogName',$filter)
    $reader = [System.Diagnostics.Eventing.Reader.EventLogReader]::new($query)
    try {
        while ($null -ne ($row = $reader.ReadEvent())) {
            try {
                $script:stage = 'log-gap'
                if (!$selectors.ContainsKey($row.Id)) { throw 'loss' }
                $script:stage = 'log-fields'
                $values = $row.GetPropertyValues($selectors[$row.Id])
                Convert-G6Event $row.Id $row.RecordId $row.TimeCreated.ToUniversalTime() $values $devices
            } finally { $row.Dispose() }
        }
    } finally { $reader.Dispose() }
}

function Start-G6Child([string]$Path, [string[]]$Arguments, [switch]$ReadResult) {
    $info = [Diagnostics.ProcessStartInfo]::new($Path)
    $info.WorkingDirectory = [IO.Path]::GetDirectoryName($Path)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $child = [Diagnostics.Process]::Start($info)
    $null = $child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    $result = if ($ReadResult) { $child.StandardOutput.ReadToEndAsync() }
              else { $child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null) }
    return @{ Process = $child; Result = $result }
}

function Assert-G6Audit {
    $bookmark = Get-G6Bookmark
    $script:stage = 'audit-pulse'
    $path = Join-Path ([Environment]::SystemDirectory) 'whoami.exe'
    $child = (Start-G6Child $path @()).Process
    try {
        if (!$child.WaitForExit(5000) -or $child.ExitCode -ne 0) { throw 'pulse' }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 500
            $records = @(Read-G6Events $bookmark (Get-G6Bookmark))
            if (Test-G6Pulse $records $child.Id $PID $path $bookmark) { return }
        } while ($timer.Elapsed.TotalSeconds -lt 10)
        $script:stage = 'audit-no-lifecycle'
        throw 'audit'
    } finally { $child.Dispose() }
}

function Invoke-G6Sample([int]$Seconds) {
    $script:stage = 'block'
    Assert-G6Block
    $control = $Mode -eq 'control'
    $arguments = if ($control) { 'webview','rhizomind-flags+lang',[string]$Seconds }
    $events = [Collections.Generic.List[object]]::new()
    $cursor = Get-G6Bookmark
    $start = [datetime]::UtcNow
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $script:stage = 'launch'
    $child = Start-G6Child $exe $arguments -ReadResult:$control
    $app = $child.Process
    $requested = $false
    try {
        $known = [Collections.Generic.HashSet[long]]::new()
        [void]$known.Add($app.Id)
        # У контрольного окна таймер начинается после подготовки WebView2.
        # Начало + длительность — только нижняя оценка времени закрытия.
        $bounds = @{
            RootPid = $app.Id; RootPath = $exe; StartUtc = $start; ExitUtc = [datetime]::MaxValue
            CloseUtc = if ($control) { $start.AddSeconds($Seconds) } else { [datetime]::MaxValue }
        }
        $ready = $ended = $null
        $summary = $null
        while ($true) {
            $script:stage = 'events'
            Start-Sleep -Milliseconds 500
            $next = Get-G6Bookmark
            $check = $false
            foreach ($e in Read-G6Events $cursor $next) {
                if ($e.Id -eq 4688 -and $e.Image -like '*\msedgewebview2.exe' -and $e.Image -notin $programs) {
                    $script:stage = 'unprotected-runtime'
                    throw 'runtime'
                }
                # Не сохраняем сетевые события посторонних процессов.
                # Любой новый образ в нашем дереве вне правил сам по себе прерывает опыт.
                if ($e.Id -eq 4688 -and ($known.Contains($e.ParentPid) -or $e.Image -in $programs)) {
                    [void]$known.Add($e.Pid)
                }
                if ($e.Id -in 5156,5157 -and $e.Image -notin $programs -and
                    $e.Image -notlike '*\msedgewebview2.exe' -and !$known.Contains($e.Pid)) { continue }
                $events.Add($e)
                if ($events.Count -gt 50000) { throw 'capacity' }
                if ($e.Id -ne 4689 -or $e.Image -in $programs) { $check = $true }
            }
            $cursor = $next
            $app.Refresh()
            $elapsed = $clock.Elapsed.TotalSeconds
            if ($app.HasExited -and $null -eq $ended) {
                $ended = $elapsed
            }
            $final = $null -ne $ended -and $elapsed -ge $ended + 10
            # Ждём отложенные 4689. До конца хвоста отсутствие выхода ещё не ошибка.
            if ($final) { $bounds.ExitUtc = $app.ExitTime.ToUniversalTime() }
            if ($check -or $final) {
                $script:stage = 'correlation'
                $summary = Get-NetworkSummary -Events $events.ToArray() -EndUtc ([datetime]::UtcNow) @bounds
                if ($summary.Allowed -or $summary.Issues.Count -or $summary.Processes -gt $summary.WebViews + 1) {
                    $script:stage = 'unverified-isolation'
                    Write-Host (ConvertTo-Json -InputObject $summary -Compress -Depth 5)
                    throw 'isolation'
                }
            }
            if ($final) { break }
            $script:stage = 'timeout'
            if ($elapsed -gt $Seconds + 110) { throw 'deadline' }
            if ($null -ne $ended) { continue }
            if ($null -eq $ready) {
                if ($elapsed -gt 30) { throw 'startup' }
                if ($summary -and $summary.WebViews -ge 2 -and $app.MainWindowHandle -ne [IntPtr]::Zero) {
                    $ready = $elapsed
                }
            } elseif (!$control -and !$requested -and $elapsed -ge $ready + $Seconds) {
                $script:stage = 'close'
                if ($app.MainModule.FileName -ne $exe) { throw 'identity' }
                $bounds.CloseUtc = [datetime]::UtcNow
                $requested = $app.CloseMainWindow()
                if (!$requested) { throw 'close' }
            }
        }
        $script:stage = 'incomplete'
        if (!$summary.Complete -or $null -eq $ready -or (!$control -and !$requested) -or $app.ExitCode -ne 0) { throw 'exit' }
        if ($control) {
            $script:stage = 'control-result'
            if ($bounds.ExitUtc -lt $start.AddSeconds($Seconds) -or !$child.Result.Wait(5000) -or
                !(Test-G6Control $child.Result.Result $events $app.Id)) { throw 'probe' }
        }
        $script:stage = 'block'
        Assert-G6Block
        Write-Host (ConvertTo-Json -Compress -Depth 6 -InputObject @{
            Duration = $Seconds; ApproximateClose = $control
            CloseMs = [long]($bounds.CloseUtc - $start).TotalMilliseconds
            ExitMs = [long]($bounds.ExitUtc - $start).TotalMilliseconds
            Summary = $summary
        })
        return $summary.Blocked
    } finally {
        # Только своё окно. При отказе защиты отменяем остальные запуски.
        if (!$requested -and !$app.HasExited -and $app.MainModule.FileName -eq $exe) {
            [void]$app.CloseMainWindow()
            [void]$app.WaitForExit(5000)
        }
        $app.Dispose()
    }
}

$stage = 'preflight'
$selectors = @{}
try {
    . (Join-Path $PSScriptRoot 'network-events.ps1')
    $base = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
    $relative = if ($Mode -eq 'graph') { 'src-tauri\target-graph\release\rhizomind.exe' }
                else { 'scratchpad\graph04-net-probe\t06probe.exe' }
    $exe = Join-Path $base $relative
    if ((Get-Item -LiteralPath $exe).LinkType) { throw 'host' }
    $programs = ConvertFrom-Json -InputObject $env:RHIZOMIND_BLOCKED_PROGRAMS -NoEnumerate
    Assert-G6Block
    # WFP указывает устройство, а 4688 — букву тома. Сопоставляем только проверенные диски.
    $stage = 'volume'
    Add-Type -Namespace G6 -Name Volume -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern uint QueryDosDevice(string drive, System.Text.StringBuilder target, int capacity);
'@
    $devices = @{}
    foreach ($program in $programs) {
        $drive = $program.Substring(0,2)
        $buffer = [Text.StringBuilder]::new(1024)
        if (![G6.Volume]::QueryDosDevice($drive, $buffer, $buffer.Capacity)) { throw 'volume' }
        $devices[$buffer.ToString()] = $drive
    }
    $stage = 'event-selector'
    $fields = @{
        4688 = 'NewProcessId','ProcessId','NewProcessName'
        4689 = 'ProcessId','ProcessName'
        5156 = 'ProcessID','Application','Direction','Protocol'
        5157 = 'ProcessID','Application','Direction','Protocol'
    }
    foreach ($id in $fields.Keys) {
        [string[]]$paths = foreach ($name in $fields[$id]) { "Event/EventData/Data[@Name='$name']" }
        $selectors[$id] = [System.Diagnostics.Eventing.Reader.EventLogPropertySelector]::new($paths)
    }
    $stage = 'audit'
    Assert-G6Audit
    $durations = if ($Mode -eq 'graph') { 30,300,600 } else { 30,300 }
    $total = 0
    foreach ($seconds in $durations) { $total += Invoke-G6Sample $seconds }
    if ($total) { exit 1 }
    exit 0
} catch {
    Write-Host "G6: not-proven ($stage)"
    exit 1
} finally {
    foreach ($selector in $selectors.Values) { $selector.Dispose() }
}
