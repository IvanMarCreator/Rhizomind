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

# CurrentProfileTypes — маска NET_FW_PROFILE_TYPE2. Сверяем её с категориями
# подключений. Повторение категории на разных интерфейсах допустимо.
function Resolve-G6ActiveProfiles($Mask, $Categories) {
    if ($Mask -isnot [int] -or $Mask -lt 1 -or $Mask -gt 7) { throw 'profile-mask' }
    $bits = [ordered]@{ DomainAuthenticated = 1; Private = 2; Public = 4 }
    $seen = 0
    foreach ($category in $Categories) {
        if ($category -isnot [string] -or $category -cnotin $bits.Keys) { throw 'category' }
        $seen = $seen -bor $bits[$category]
    }
    if ($seen -ne $Mask) { throw 'profile-mismatch' }
    if ($seen -band 1) { 'Domain' }
    if ($seen -band 2) { 'Private' }
    if ($seen -band 4) { 'Public' }
}

function Get-G6ActiveProfiles {
    if (!(Test-G6CurrentContext)) { throw 'context' }
    try {
        $policy = New-Object -ComObject HNetCfg.FwPolicy2 -ErrorAction Stop
        $mask = $policy.CurrentProfileTypes
        $categories = @(foreach ($item in Get-NetConnectionProfile -ErrorAction Stop) {
            [string]$item.NetworkCategory
        })
        if ($policy.CurrentProfileTypes -ne $mask) { throw 'changed' }
        Resolve-G6ActiveProfiles $mask $categories
    } catch { throw 'active-profiles' }
}

function Test-G6ActiveClaim($Claim, $Current) {
    if ($Claim -isnot [array] -or !$Claim.Count -or $Claim.Count -ne $Current.Count) { return $false }
    for ($i = 0; $i -lt $Current.Count; $i++) {
        if (!$Current[$i].Equals($Claim[$i])) { return $false }
    }
    return $true
}

# Для допускаемых пустых полей обычное чтение через точку небезопасно:
# PowerShell может вернуть $null и при ошибке доступа к свойству.
function Read-G6NullableProperty($Object, [string]$Name) {
    if ($Object -is [Collections.IDictionary]) {
        if (!$Object.Contains($Name)) { throw 'missing' }
        return ,$Object[$Name]
    }
    $member = $Object.PSObject.Properties[$Name]
    if ($null -eq $member) { throw 'missing' }
    return ,$member.GetType().GetProperty('Value').GetValue($member)
}

function Test-G6Profiles($Profiles, [ref]$Field) {
    $issues = [Collections.Generic.List[string]]::new()
    if ($Profiles.Count -ne 3) { $issues.Add('profile-count') }
    foreach ($name in 'Domain','Private','Public') {
        $match = @($Profiles | Where-Object Name -CEQ $name)
        if ($match.Count -ne 1) { $issues.Add('profile-name'); continue }
        try { $on = [string]$match[0].Enabled -ceq 'True' } catch { $on = $false }
        try { $local = [string]$match[0].AllowLocalFirewallRules -cin 'True','NotConfigured' } catch { $local = $false }
        if (!$on) { $issues.Add('profile-enabled') }
        if (!$local) { $issues.Add('profile-local-rules') }
        try {
            $excluded = Read-G6NullableProperty $match[0] 'DisabledInterfaceAliases'
            if ([string]$excluded -ceq 'NotConfigured') { $issues.Add('profile-disabled-interfaces-not-configured') }
            elseif ($null -ne $excluded -and @($excluded).Count) { $issues.Add('profile-disabled-interfaces-other') }
        } catch { $issues.Add('profile-disabled-interfaces-missing') }
    }
    if ($Field) { $Field.Value = $issues.ToArray() }
    return !$issues.Count
}

# MSFT_NetFirewallRule.EnforcementStatus — массив uint16, без соответствия
# позиций профилям. Особый случай Any — ровно одна пара Full и InactiveProfile.
function Get-G6EnforcementCode($Value, [switch]$Raw) {
    if ($Value -is [array]) {
        if (!$Value.Length) { return 'empty' }
        if ($Value.Rank -eq 1 -and $Value.Length -eq 2 -and
            $Value[0] -isnot [array] -and $Value[1] -isnot [array]) {
            $a = Get-G6EnforcementCode $Value[0] -Raw:$Raw
            $b = Get-G6EnforcementCode $Value[1] -Raw:$Raw
            if ("$a-$b" -cin '1-5','5-1') { return '1-5' }
        }
        if ($Value.Rank -ne 1 -or $Value.Length -ne 1) { return 'multiple' }
        $Value = $Value[0]
    }
    if ($null -eq $Value -or ($Value -is [string] -and !$Value.Length)) { return 'empty' }
    if (!$Raw -and $Value -is [string] -and $Value.Trim().Equals('Full')) { return '1' }
    if (!$Raw -and $Value -is [string] -and $Value.Trim().Equals('InactiveProfile')) { return '5' }
    if (!$Raw -and $Value -is [enum]) {
        if (($Value.ToString() -ceq 'Full') -ne ([long]$Value -eq 1)) { return 'unknown' }
        if (($Value.ToString() -ceq 'InactiveProfile') -ne ([long]$Value -eq 5)) { return 'unknown' }
        $Value = [long]$Value
    }
    if ($Value.GetType() -notin [byte],[int16],[uint16],[int],[uint32],[long],[uint64] -or
        $Value -lt 0 -or $Value -gt 23) { return 'unknown' }
    return [string][int]$Value
}

# Только фиксированные категории. Значения вложенных свойств не извлекаем.
function Get-G6AdapterShape($Value) {
    $shape = 'single'
    if ($Value -is [array]) {
        if ($Value.Rank -ne 1 -or $Value.Length -notin 1,2) { return 'array-other' }
        $shape = 'array'
    }
    foreach ($part in @($Value)) {
        if ($null -eq $part) { $shape += '-empty' }
        elseif ($part -is [string]) {
            $shape += switch -CaseSensitive ($part.Trim()) {
                'Full' { '-text-full' }
                'InactiveProfile' { '-text-inactive' }
                'FullyEnforced' { '-text-fully-enforced' }
                'NotApplicable' { '-text-not-applicable' }
                default { '-text-other' }
            }
        } elseif ($part -is [enum]) { $shape += '-enum' }
        elseif ($part -is [array]) { $shape += '-array' }
        elseif ($part.GetType() -in [byte],[int16],[uint16],[int],[uint32],[long],[uint64]) { $shape += '-number' }
        elseif ($part.PSObject.Properties['Value']) { $shape += '-object-value' }
        else { $shape += '-object' }
    }
    return $shape
}

# Описание из адаптера PowerShell не доказывает применение. Допускаем
# только непустые неизвестные подписи при полном подтверждении CIM и COM.
function Test-G6Description($Value, [string]$Original) {
    if ($Value -isnot [string] -and ($Value -isnot [array] -or $Value.Rank -ne 1)) { return $false }
    $items = @($Value)
    if ($items.Count -ne 1 + [int]($Original -eq '1-5')) { return $false }
    $statuses = 'Invalid','Full','InactiveProfile','NotApplicable','FullyEnforced','Unknown','Disabled',
        'NotEnforced','NotApplied','NotFull','WFOffInProfile','MismatchedPlatform',
        'FirewallOffInProfile','CategoryOff','DisabledObject','LocalAddressResolutionEmpty',
        'RemoteAddressResolutionEmpty','LocalPortResolutionEmpty','RemotePortResolutionEmpty',
        'InterfaceResolutionEmpty','ApplicationResolutionEmpty','RemoteMachineEmpty','RemoteUserEmpty',
        'LocalGlobalOpenPortsDisallowed','LocalAuthorizedApplicationsDisallowed','LocalFirewallRulesDisallowed',
        'LocalConsecRulesDisallowed','NotTargetPlatform','OptimizedOut','LocalUserEmpty','TransportMachinesEmpty',
        'TunnelMachinesEmpty','TupleResolutionEmpty','Duplicate'
    foreach ($item in $items) {
        if ($item -isnot [string] -or $item -notmatch '\p{L}' -or $item -match '^\s*[-+]?[0-9]' -or
            $item -match '\b(?:disabled|not\s+(?:enforced|applied|applicable)|optimized\s*out)\b') { return $false }
        $key = $item -replace '[\s_-]','' -replace '^FWENFORCEMENTSTATE','' -replace '\([0-9]+\)$',''
        if ($key -in $statuses) { return $false }
    }
    return $items.Count -eq 1 -or $items[0].Trim() -ne $items[1].Trim()
}

# Диспетчер COM может скрыть ошибку чтения свойства за пустым значением.
# При ошибке InvokeMember ключ не попадёт в снимок, что запрещает запуск.
function Read-G6ComRule($Item) {
    $snapshot = @{}
    foreach ($key in 'Name','ApplicationName','Enabled','Action','Direction','Profiles','Protocol','LocalAppPackageId') {
        try {
            $value = $Item.GetType().InvokeMember($key, [Reflection.BindingFlags]::GetProperty, $null, $Item, $null)
            $snapshot[$key] = $value
        } catch { continue }
    }
    return $snapshot
}

function Test-G6Rule($Rule, $Filters, [int]$Index, [string]$Program, [ref]$Field,
                     [string]$Scope = 'Any', [int]$ActiveCount = 0) {
    $issues = [Collections.Generic.List[string]]::new()
    $ruleName = "rhizomind-g6-$Index"
    if ($Scope -cne 'Any') { $ruleName += "-$Scope" }
    $required = [ordered]@{
        Name = $ruleName; Enabled = 'True'; Action = 'Block'; Direction = 'Outbound'
        Profile = $Scope; PrimaryStatus = 'OK'
    }
    foreach ($key in $required.Keys) {
        try { $ok = [string]$Rule.$key -eq $required[$key] } catch { $ok = $false }
        if (!$ok) { $issues.Add("rule-$key") }
    }
    try { $value = $Rule.EnforcementStatus; $adapter = Get-G6EnforcementCode $value }
    catch { $value = $null; $adapter = 'unknown' }
    try { $original = Get-G6EnforcementCode $Rule.CimInstanceProperties['EnforcementStatus'].Value -Raw }
    catch { $original = 'unknown' }
    $mixed = $Scope -ceq 'Any' -and $ActiveCount -in 1,2 -and $original -eq '1-5'
    if (($original -ne '1' -and !$mixed) -or ($adapter -ne $original -and !(Test-G6Description $value $original))) {
        $issues.Add("rule-EnforcementStatus-PS-$adapter")
        $issues.Add("rule-EnforcementStatus-CIM-$original")
        $issues.Add("rule-EnforcementStatus-PS-type-$(Get-G6AdapterShape $value)")
    }
    $com = $Filters['ComRule']
    $mask = @{ Any=0x7fffffff; Domain=1; Private=2; Public=4 }[$Scope]
    $requiredCom = @{ Name=$ruleName; ApplicationName=$Program; Enabled=$true; Action=0
                      Direction=2; Profiles=$mask; Protocol=256; LocalAppPackageId=$null }
    foreach ($key in $requiredCom.Keys) {
        if ($com -isnot [Collections.IDictionary] -or !$com.Contains($key)) {
            $issues.Add("com-$key-unreadable")
        } elseif ($key -eq 'LocalAppPackageId') {
            if ($null -ne $com[$key] -and !''.Equals($com[$key])) { $issues.Add('com-LocalAppPackageId-restricted') }
        } elseif ($key -eq 'Profiles' -and $Scope -eq 'Any' -and (7).Equals($com[$key])) {
            $issues.Add('com-Profiles-current-only')
        } elseif (!$requiredCom[$key].Equals($com[$key])) { $issues.Add("com-$key") }
    }
    $expected = @{
        Application = @{ Program = $Program }
        Port = @{ Protocol = 'Any'; LocalPort = 'Any'; RemotePort = 'Any' }
        Address = @{ LocalAddress = 'Any'; RemoteAddress = 'Any' }
        Interface = @{ InterfaceAlias = 'Any' }; InterfaceType = @{ InterfaceType = 'Any' }
        Service = @{ Service = 'Any' }
        Security = @{ LocalUser = 'Any'; RemoteUser = 'Any'; RemoteMachine = 'Any'
                      Authentication = 'NotRequired'; Encryption = 'NotRequired' }
    }
    foreach ($name in $expected.Keys) {
        if ($null -eq $Filters[$name] -or @($Filters[$name]).Count -ne 1) {
            $issues.Add("filter-$name")
            continue
        }
        if ($name -eq 'Application') {
            try {
                $package = $Filters[$name].CimInstanceProperties['Package']
                $sid = Read-G6NullableProperty $package 'Value'
                if ($null -ne $sid -and !''.Equals($sid)) { $issues.Add('filter-Application-Package-restricted') }
            } catch { $issues.Add('filter-Application-Package-unreadable') }
            try {
                $display = Read-G6NullableProperty $Filters[$name] 'Package'
                if ($null -ne $display -and !''.Equals($display) -and !'Any'.Equals($display)) {
                    $issues.Add('filter-Application-Package-display')
                }
            } catch { $issues.Add('filter-Application-Package-display-unreadable') }
        }
        foreach ($key in $expected[$name].Keys) {
            try { $ok = [string]$Filters[$name].$key -eq $expected[$name][$key] } catch { $ok = $false }
            if (!$ok) { $issues.Add("filter-$name-$key") }
        }
    }
    if ($Field) { $Field.Value = $issues.ToArray() }
    return !$issues.Count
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
function Get-G6ControlIssues($Task, $Events, $RootPid, [bool]$DurationReached, [switch]$Pinned) {
    if (!$DurationReached) { 'control-duration'; return }
    try {
        if (!$Task.Wait(5000)) { 'control-output-wait'; return }
        $text = $Task.Result
    } catch { 'control-output-wait'; return }
    try {
        $data = ConvertFrom-Json -InputObject $text -AsHashtable -NoEnumerate -ErrorAction Stop
    } catch { 'control-json'; return }
    if ($data -isnot [Collections.IDictionary]) { 'control-json'; return }
    if ($data.Contains('error')) { 'control-error'; return }
    if ($Pinned -and !'159.0.4402.55'.Equals($data['runtime'])) { 'control-runtime' }
    foreach ($key in 'browserExited','dataDirRemoved','inPrivate') {
        if ($data[$key] -isnot [bool] -or !$data[$key]) { "control-$key" }
    }
    if ($data['browserPid'] -isnot [long] -or $data['browserPid'] -le 0 -or $data['browserPid'] -gt 4294967295 -or
        @($Events | Where-Object {
            $_.Id -eq 4688 -and $_.ParentPid -eq $RootPid -and $_.Pid -eq $data['browserPid'] -and
            $_.Image -like '*\msedgewebview2.exe'
        }).Count -ne 1) { 'control-pid' }
}

# Отчёт о наблюдении не является решением о допуске. Даже если проверки
# завершились успешно, зарегистрированная попытка связи означает отказ.
function Get-G6Observation($Summary, $Bounds, [int]$Seconds, [bool]$Control, [bool]$ChecksComplete) {
    return @{
        ObservationOnly = $true; ChecksComplete = $ChecksComplete
        Duration = $Seconds; ApproximateClose = $Control
        CloseMs = if ($Bounds.CloseUtc -ne [datetime]::MaxValue) {
            [long]($Bounds.CloseUtc - $Bounds.StartUtc).TotalMilliseconds
        }
        ExitMs = [long]($Bounds.ExitUtc - $Bounds.StartUtc).TotalMilliseconds
        Summary = $Summary
    }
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

function Get-G6PartialObservation($Summary) {
    return @{ ObservationOnly=$true; ChecksComplete=$false; IncompleteInterval=$true
              CompareConfirmed=$false; Blocked=[int]$Summary.Blocked }
}

function Get-G6RunPlan([string]$Mode, [string]$Scenario) {
    if ($Mode -cin 'graph','control' -and $Scenario -ceq 'matched') { return 255 }
    if ($Mode -ceq 'graph' -and $Scenario -ceq 'compare') { return 255 }
    if ($Scenario) { throw 'scenario' }
    if ($Mode -ceq 'graph') { return 30,300,600 }
    if ($Mode -ceq 'control') { return 30,300 }
    throw 'mode'
}

function Get-G6RequiredImage([string]$Requested, [string]$Base, $Programs, [switch]$Matched) {
    if (!$Requested -and !$Matched) { return '' }
    if (!'159.0.4402.55'.Equals($Requested) -or $Base -notmatch '\A[a-z]:\\[^:]+\z') { throw 'version' }
    $image = "$Base\Microsoft\EdgeWebView\Application\$Requested\msedgewebview2.exe"
    if ($Programs -isnot [array] -or @($Programs | Where-Object {
        $image.Equals($_, [StringComparison]::OrdinalIgnoreCase)
    }).Count -ne 1) { throw 'image' }
    return $image
}

function Test-G6VersionStamp($Registration, $FileVersion) {
    return '159.0.4402.55'.Equals($Registration) -and '159.0.4402.55'.Equals($FileVersion)
}

function New-G6Runtime([string]$RequiredImage = '') {
    return @{ Live=@{}; RootSeen=$false; Direct=$false; Version=''; Image=''
              RequiredImage=$RequiredImage; TailStart=$null }
}

# Десять секунд после получения последнего 4689 и завершения EXE.
# Поздно доставленный выход не сокращает это время.
function Test-G6Tail($Runtime, $Ended, [double]$Elapsed) {
    if ($null -eq $Ended -or !$Runtime.RootSeen -or !$Runtime.Direct -or $Runtime.Live.Count) {
        $Runtime.TailStart = $null
        return $false
    }
    if ($null -eq $Runtime.TailStart) { $Runtime.TailStart = $Elapsed }
    return $Elapsed - $Runtime.TailStart -ge 10
}

# Только поколения, увиденные в текущем опыте, начиная с запуска самого EXE.
function Update-G6Runtime($Runtime, $Event, $Bounds, $Programs) {
    if ($Event.Id -notin 4688,4689 -or $Event.TimeUtc -lt $Bounds.StartUtc) { return }
    # При поздней доставке родитель уже может отсутствовать в Live. Принадлежность
    # по времени уточнит Get-NetworkSummary, а хвост отсчитываем консервативно.
    if ($Event.Image -in $Programs) { $Runtime.TailStart = $null }
    $key = [long]$Event.Pid
    if ($Event.Id -eq 4689) {
        if ($Runtime.Live[$key] -eq $Event.Image) {
            $Runtime.Live.Remove($key)
        }
        return
    }
    if ($Runtime.Live.ContainsKey($key)) { throw 'generation' }
    if (!$Runtime.RootSeen -and $key -eq $Bounds.RootPid -and $Event.Image -eq $Bounds.RootPath) {
        $Runtime.RootSeen = $true
        $Runtime.Live[$key] = $Event.Image
        return
    }
    if ($Event.Image -notlike '*\msedgewebview2.exe') { return }
    if ($Event.Image -notin $Programs -or
        ($Runtime.RequiredImage -and !$Runtime.RequiredImage.Equals($Event.Image, [StringComparison]::OrdinalIgnoreCase)) -or
        $Event.Image -notmatch '\A[a-z]:\\.+\\([0-9]+(?:\.[0-9]+){3})\\msedgewebview2\.exe\z' -or
        ($Runtime.Image -and $Runtime.Image -ne $Event.Image)) { throw 'runtime' }
    $Runtime.Image = $Event.Image
    $Runtime.Version = $Matches[1]
    if ($Runtime.Live.ContainsKey([long]$Event.ParentPid)) {
        $Runtime.Live[$key] = $Event.Image
        if ($Event.ParentPid -eq $Bounds.RootPid) { $Runtime.Direct = $true }
    }
}

function New-G6Window {
    return @{ Handle=[IntPtr]::Zero; Since=0; Samples=0; Locked=$false; Revoked=$false }
}

# Tauri показывает окно после проверки движка. До этого MainWindowHandle
# может относиться к другой форме того же процесса. После привязки смена
# или потеря окна запрещает и дальнейшие действия, и аварийное закрытие.
function Get-G6WindowStatus($Gate, $App, $Bounds, $Runtime, [double]$Elapsed) {
    if ($Gate.Revoked) { return 'ui-window-revoked' }
    try {
        if ($App.HasExited) { $reason = 'ui-window-exit' }
        elseif ($App.Id -ne $Bounds.RootPid -or $Runtime.Live[[long]$App.Id] -ne $Bounds.RootPath -or
                $App.MainModule.FileName -ne $Bounds.RootPath) { $reason = 'ui-window-owner' }
        else {
            $handle = $App.MainWindowHandle
            if ($handle -isnot [IntPtr] -or $handle -eq [IntPtr]::Zero) {
                $reason = if ($Gate.Locked) { 'ui-window-lost' } else { 'ui-window-missing' }
            } elseif ($Gate.Locked -and $handle -ne $Gate.Handle) { $reason = 'ui-window-changed' }
            elseif (!'Rhizomind — Сравнение графа — RHIZOMIND_GRAPH_BENCHMARK'.Equals($App.MainWindowTitle)) {
                $reason = 'ui-window-title'
            } else {
                if ($Gate.Locked) { return 'ready' }
                if ($handle -ne $Gate.Handle) {
                    $Gate.Handle = $handle
                    $Gate.Since = $Elapsed
                    $Gate.Samples = 0
                }
                $Gate.Samples++
                if ($Gate.Samples -lt 3 -or $Elapsed - $Gate.Since -lt 2) { return 'ui-window-stability' }
                $Gate.Locked = $true
                return 'ready'
            }
        }
    } catch { $reason = 'ui-window-read' }
    if ($Gate.Locked) { $Gate.Revoked = $true }
    else { $Gate.Handle = [IntPtr]::Zero }
    return $reason
}

function Get-G6Action([string]$Label, [bool]$CanInvoke, [bool]$CanToggle, [string]$Pressed) {
    if ($Label -cin 'Сравнить','Тёмная тема','Светлая тема') {
        if ($CanInvoke) { return 'invoke' }
    } elseif ($Label -cin 'А · Canvas 2D','Б · WebGL 2','Вложение','Пусто','Весь граф') {
        if ($CanToggle -and $Pressed -ceq 'Off') {
            if ($CanInvoke) { return 'invoke' }
            return 'toggle'
        }
    }
    throw 'action'
}

function Invoke-G6CompareSteps($State, [scriptblock]$Ui) {
    function Wait-G6Element($Phase, $Label, $Op='button', $Limit=30) {
        $State.Stage = $Phase
        for ($n = 0; $n -lt $Limit -and !$State.Cancel; $n++) {
            if (& $Ui $Op $Label) { return }
            & $Ui 'pause'
        }
        throw 'unconfirmed'
    }
    function Invoke-G6Button($Phase, $Label) {
        Wait-G6Element $Phase $Label
        if ($State.Cancel -or !(& $Ui 'invoke' $Label)) { throw 'invoke' }
    }
    $a = 'А · Canvas 2D'
    $b = 'Б · WebGL 2'
    $all = '10 000 узлов · 39 001 связь'
    Wait-G6Element 'ui-start' 'Сравнить'
    if (& $Ui 'button' 'Светлая тема') { Invoke-G6Button 'ui-initial-light' 'Светлая тема' }
    Wait-G6Element 'ui-initial-light' 'Тёмная тема'
    Invoke-G6Button 'ui-compare' 'Сравнить'
    Wait-G6Element 'ui-running' 'Остановить'
    # Эта кнопка лишь подтверждает состояние complete на 10 000.
    Wait-G6Element 'ui-complete' 'Продолжить на 50 000' 'button' 1100
    Wait-G6Element 'ui-first-a' $a 'pressed'
    Wait-G6Element 'ui-first-count' $all 'text'
    Invoke-G6Button 'ui-b' $b
    Wait-G6Element 'ui-b-check' $b 'pressed'
    Invoke-G6Button 'ui-dark' 'Тёмная тема'
    Wait-G6Element 'ui-dark-check' 'Светлая тема'
    foreach ($step in @(
        @('ui-attachment','Вложение','1 000 узлов · 1 051 связь'),
        @('ui-empty','Пусто','0 узлов · 0 связей'),
        @('ui-all','Весь граф',$all)
    )) {
        Invoke-G6Button $step[0] $step[1]
        Wait-G6Element ($step[0] + '-pressed') $step[1] 'pressed'
        Wait-G6Element ($step[0] + '-count') $step[2] 'text'
    }
    Wait-G6Element 'ui-b-final' $b 'pressed'
    Invoke-G6Button 'ui-a' $a
    Wait-G6Element 'ui-a-check' $a 'pressed'
    Invoke-G6Button 'ui-light' 'Светлая тема'
    Wait-G6Element 'ui-light-check' 'Тёмная тема'
    Wait-G6Element 'ui-final-count' $all 'text'
    Wait-G6Element 'ui-final-complete' 'Продолжить на 50 000'
    $State.Done = $true
}

if ($LibraryOnly) { return }
if ($Mode -cnotin 'graph','control' -or !(Test-G6CurrentContext)) {
    Write-Output 'G6: refused'
    exit 1
}

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$WarningPreference = $VerbosePreference = $ProgressPreference = 'SilentlyContinue'

function Assert-G6Block([switch]$Retry, [string]$RequiredImage = '') {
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
    if ($RequiredImage) {
        # Сверяем весь список выше и сохраняем блокировки прежних версий.
        $script:stage = 'runtime-required'
        if ($RequiredImage -notin $runtimes) { throw 'image' }
        $key = 'HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
        $script:stage = 'runtime-registration'
        $registered = [Microsoft.Win32.Registry]::GetValue($key, 'pv', $null)
        $script:stage = 'runtime-stamp'
        $fileVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($RequiredImage).FileVersion
        if (!(Test-G6VersionStamp $registered $fileVersion)) { throw 'version' }
    }
    $script:stage = 'active-profiles'
    $active = @(Get-G6ActiveProfiles)
    if (!(Test-G6ActiveClaim $claimedProfiles $active)) { throw 'active' }
    $script:stage = 'profiles'
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
    $reasons = [Collections.Generic.List[string]]::new()
    $profileFields = $null
    $profilesOk = Test-G6Profiles $profiles ([ref]$profileFields)
    if (!$profilesOk) { $reasons.AddRange($profileFields) }
    $script:stage = 'com-policy'
    $policy = New-Object -ComObject HNetCfg.FwPolicy2 -ErrorAction Stop
    for ($i = 0; $i -lt $programs.Count; $i++) {
        # Any остаётся даже при смене профиля. На каждом действующем
        # профиле требуем также своё правило с единственным статусом Full.
        foreach ($scope in @('Any') + $active) {
            $script:stage = 'rule'
            $kind = if ($scope -ceq 'Any') { 'any' } else { 'active' }
            $ruleName = "rhizomind-g6-$i"
            if ($scope -cne 'Any') { $ruleName += "-$scope" }
            try { $rule = Get-NetFirewallRule -PolicyStore ActiveStore -Name $ruleName }
            catch { $rule = $null }
            if ($null -eq $rule -or @($rule).Count -ne 1) {
                $reasons.Add("$kind-rule")
                continue
            }
            $filters = @{}
            $script:stage = 'com-rule'
            try { $filters.ComRule = Read-G6ComRule ($policy.Rules.Item($ruleName)) }
            catch { $filters.ComRule = $null }
            foreach ($name in 'Application','Port','Address','Interface','InterfaceType','Service','Security') {
                $script:stage = "filter-$name"
                try { $filters[$name] = $rule | & "Get-NetFirewall$($name)Filter" }
                catch { $filters[$name] = $null }
            }
            $script:stage = 'filters'
            $fields = $null
            if (!(Test-G6Rule $rule $filters $i $programs[$i] ([ref]$fields) $scope $active.Count)) {
                foreach ($code in $fields) { $reasons.Add("$kind-$code") }
            }
        }
    }
    $script:stage = 'active-recheck'
    if (!(Test-G6ActiveClaim $claimedProfiles @(Get-G6ActiveProfiles))) { throw 'changed' }
    if ($reasons.Count) {
        $script:stage = 'rules'
        Write-Host ('G6: ' + (($reasons | Sort-Object -Unique) -join ','))
        if (!$Retry -or !$profilesOk) { throw 'rules' }
        # Только при начальной установке допускаем задержку применения.
        # Повторная проверка заново читает все профили, правила и фильтры.
        Start-Sleep -Seconds 2
        Assert-G6Block -RequiredImage $RequiredImage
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

# UIA работает в отдельном потоке этого же pwsh. Поиск начинается только
# с HWND стенда. В список допустимых PID входят живые поколения его дерева.
function Invoke-G6Automation($State, $Steps, $Choose) {
    $ErrorActionPreference = 'Stop'
    Set-StrictMode -Version Latest
    $State.Stage = 'ui-load-base'
    Add-Type -AssemblyName WindowsBase
    $State.Stage = 'ui-load-types'
    Add-Type -AssemblyName UIAutomationTypes
    $State.Stage = 'ui-load-client'
    Add-Type -AssemblyName UIAutomationClient
    $State.Stage = 'ui-scope'
    $treeScope = [System.Windows.Automation.TreeScope]::Descendants
    $chooseAction = [scriptblock]::Create($Choose)
    $sequence = [scriptblock]::Create($Steps)
    $State.Stage = 'ui-root'
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($State.Handle)
    function Assert-G6Owner {
        $current = $window.Current
        if ($State.Cancel -or $current.ProcessId -ne $State.Owner -or $State.Owner -notin $State.Live -or
            $current.NativeWindowHandle -ne $State.Handle.ToInt64() -or $current.IsOffscreen -or
            !$current.IsEnabled -or $current.BoundingRectangle.Width -le 0 -or
            $current.BoundingRectangle.Height -le 0) { throw 'window' }
    }
    $State.Stage = 'ui-root-owner'
    Assert-G6Owner
    $ui = {
        param($Op, $Label)
        if ($Op -eq 'pause') { [Threading.Thread]::Sleep(500); return }
        Assert-G6Owner
        $type = if ($Op -eq 'text') { [System.Windows.Automation.ControlType]::Text }
                else { [System.Windows.Automation.ControlType]::Button }
        $nameCheck = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, $Label)
        $roleCheck = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
        $match = [System.Windows.Automation.AndCondition]::new(
            [System.Windows.Automation.Condition[]]@($nameCheck,$roleCheck))
        $found = $window.FindAll($treeScope,$match)
        if (!$found.Count) { return $false }
        if ($found.Count -ne 1) { throw 'ambiguous' }
        $element = $found[0]
        $current = $element.Current
        if ($current.ProcessId -notin $State.Live -or $current.ControlType -ne $type -or
            !$Label.Equals($current.Name)) { throw 'owner' }
        if (!$current.IsEnabled -or $current.IsOffscreen -or $current.BoundingRectangle.Width -le 0 -or
            $current.BoundingRectangle.Height -le 0 -or
            !$window.Current.BoundingRectangle.IntersectsWith($current.BoundingRectangle)) { return $false }
        if ($Op -eq 'pressed') {
            $toggle = $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
            return $toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On
        }
        if ($Op -eq 'invoke') {
            $invoke = $toggle = $null
            $canInvoke = $element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)
            $canToggle = $element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$toggle)
            $pressed = if ($canToggle) { [string]$toggle.Current.ToggleState }
            $action = & $chooseAction $Label $canInvoke $canToggle $pressed
            Assert-G6Owner
            $now = $element.Current
            if ($now.ProcessId -ne $current.ProcessId -or $now.ProcessId -notin $State.Live -or
                $now.ControlType -ne $type -or !$Label.Equals($now.Name) -or !$now.IsEnabled -or
                $now.IsOffscreen -or $now.BoundingRectangle.Width -le 0 -or $now.BoundingRectangle.Height -le 0 -or
                !$window.Current.BoundingRectangle.IntersectsWith($now.BoundingRectangle) -or $State.Cancel) {
                throw 'expired'
            }
            # Не дублируем вызов, даже если подтверждение состояния задержалось.
            if ($action -ceq 'invoke') { $invoke.Invoke() }
            elseif ($action -ceq 'toggle' -and [string]$toggle.Current.ToggleState -ceq 'Off') { $toggle.Toggle() }
            else { throw 'action' }
        }
        return $true
    }
    $State.Stage = 'ui-sequence'
    & $sequence $State $ui
}

function New-G6CompareWorker($State) {
    $space = [RunspaceFactory]::CreateRunspace()
    $space.ApartmentState = 'MTA'
    $space.ThreadOptions = 'ReuseThread'
    $space.Open()
    $shell = [powershell]::Create()
    $shell.Runspace = $space
    $null = $shell.AddScript(${function:Invoke-G6Automation}.ToString()).AddArgument($State).AddArgument(
        ${function:Invoke-G6CompareSteps}.ToString()).AddArgument(${function:Get-G6Action}.ToString())
    return @{ Space=$space; Shell=$shell; Pending=$null }
}

function Invoke-G6Sample([int]$Seconds, [switch]$Compare, [switch]$Matched, [string]$RequiredImage = '') {
    $script:stage = 'block'
    if ($Matched -and ($Compare -or !$RequiredImage -or $Seconds -ne 255)) { throw 'scenario' }
    Assert-G6Block -RequiredImage $RequiredImage
    $control = $Mode -eq 'control'
    $runtime = New-G6Runtime $RequiredImage
    $confirmed = $false
    if ($Compare) {
        $script:stage = 'ui-prepare'
        if ($control -or $Seconds -ne 255) { throw 'scenario' }
        $gate = New-G6Window
        $windowStatus = 'ui-window-startup'
        $uiState = [hashtable]::Synchronized(@{ Stage='ui-worker'; Cancel=$false; Done=$false })
        $worker = New-G6CompareWorker $uiState
    }
    $arguments = if ($control) { 'webview','rhizomind-flags+lang+pump',[string]$Seconds }
    $events = [Collections.Generic.List[object]]::new()
    $cursor = Get-G6Bookmark
    $start = [datetime]::UtcNow
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $script:stage = 'launch'
    $child = Start-G6Child $exe $arguments -ReadResult:$control
    $app = $child.Process
    $requested = $false
    $reported = $false
    $summary = $null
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
        while ($true) {
            $script:stage = 'events'
            Start-Sleep -Milliseconds 500
            $next = Get-G6Bookmark
            $check = $false
            foreach ($e in Read-G6Events $cursor $next) {
                $script:stage = 'runtime-identity'
                Update-G6Runtime $runtime $e $bounds $programs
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
            if ($Compare) { $uiState.Live = [long[]]@($runtime.Live.Keys) }
            $app.Refresh()
            $elapsed = $clock.Elapsed.TotalSeconds
            if ($app.HasExited -and $null -eq $ended) {
                $ended = $elapsed
            }
            $final = Test-G6Tail $runtime $ended $elapsed
            # Ждём отложенные 4689. До конца хвоста отсутствие выхода ещё не ошибка.
            if ($final) { $bounds.ExitUtc = $app.ExitTime.ToUniversalTime() }
            if ($check -or $final) {
                $script:stage = 'correlation'
                $summary = Get-NetworkSummary -Events $events.ToArray() -EndUtc ([datetime]::UtcNow) @bounds
                if ($summary.Allowed -or $summary.Issues.Count -or $summary.Processes -gt $summary.WebViews + 1) {
                    if ($Compare) { $uiState.Cancel = $true }
                    $script:stage = 'unverified-isolation'
                    $report = $summary
                    # Ранний выход может быть виден по 4689 ещё до конца хвоста.
                    if ($control -and $app.HasExited -and $app.ExitTime.ToUniversalTime() -lt $bounds.CloseUtc) {
                        $bounds.ExitUtc = $app.ExitTime.ToUniversalTime()
                        $report = Get-G6Observation $summary $bounds $Seconds $true $false
                        if (!$summary.Allowed -and $summary.Processes -le $summary.WebViews + 1 -and
                            $summary.Issues.Count -eq 1 -and $summary.Issues -contains 'premature-exit') {
                            $script:stage = 'control-duration'
                        }
                    }
                    $reported = $true
                    Write-Host (ConvertTo-Json -InputObject $report -Compress -Depth 6)
                    throw 'isolation'
                }
            }
            if ($final) { break }
            $script:stage = 'timeout'
            if ($null -ne $ended) { $script:stage = 'tail-incomplete' }
            if ($Compare) {
                if ($elapsed -gt 575) { throw 'deadline' }
                if ($worker.Pending -and !$requested) {
                    $windowStatus = Get-G6WindowStatus $gate $app $bounds $runtime $elapsed
                    if ($windowStatus -cne 'ready') {
                        $script:stage = $windowStatus
                        throw 'window'
                    }
                }
                if ($worker.Pending -and !$confirmed) {
                    $script:stage = $uiState.Stage
                    if ($elapsed -gt 550 -or $app.HasExited) { throw 'ui' }
                    if ($worker.Pending.IsCompleted) {
                        $null = $worker.Shell.EndInvoke($worker.Pending)
                        if ($worker.Shell.HadErrors -or !$uiState.Done) { throw 'ui' }
                        $confirmed = $true
                    }
                }
            } elseif ($elapsed -gt $Seconds + 110) { throw 'deadline' }
            if ($null -ne $ended) { continue }
            if ($null -eq $ready) {
                if ($elapsed -gt 30) {
                    if ($Compare) { $script:stage = $windowStatus }
                    throw 'startup'
                }
                if ($summary -and $summary.WebViews -ge 2 -and $runtime.Direct -and
                    ($Compare -or $app.MainWindowHandle -ne [IntPtr]::Zero)) {
                    if ($Compare) {
                        $windowStatus = Get-G6WindowStatus $gate $app $bounds $runtime $elapsed
                        if ($windowStatus -cne 'ready') { continue }
                        $script:stage = 'ui-begin'
                        $uiState.Handle = $gate.Handle
                        $uiState.Owner = $app.Id
                        $worker.Pending = $worker.Shell.BeginInvoke()
                    }
                    $ready = $elapsed
                }
            } elseif (!$control -and !$requested -and
                      (($Compare -and $confirmed -and $elapsed -ge $Seconds) -or
                       ($Matched -and $elapsed -ge $Seconds) -or
                       (!$Matched -and !$Compare -and $elapsed -ge $ready + $Seconds))) {
                $script:stage = 'close'
                if ($app.MainModule.FileName -ne $exe) { throw 'identity' }
                if ($Compare) {
                    $app.Refresh()
                    $windowStatus = Get-G6WindowStatus $gate $app $bounds $runtime $elapsed
                    if ($windowStatus -cne 'ready') { $script:stage = $windowStatus; throw 'window' }
                }
                $bounds.CloseUtc = [datetime]::UtcNow
                $requested = $app.CloseMainWindow()
                if (!$requested) { throw 'close' }
            }
        }
        $checked = $false
        try {
            $script:stage = 'incomplete'
            if (!$summary.Complete -or $null -eq $ready -or (!$control -and !$requested) -or
                ($Compare -and !$confirmed) -or $app.ExitCode -ne 0) { throw 'exit' }
            $script:stage = 'runtime-version'
            if (!$runtime.Direct -or !$runtime.Version -or
                ($RequiredImage -and !$RequiredImage.Equals($runtime.Image, [StringComparison]::OrdinalIgnoreCase))) {
                throw 'version'
            }
            if ($control) {
                $script:stage = 'control-result'
                $issues = @(Get-G6ControlIssues $child.Result $events $app.Id ($bounds.ExitUtc -ge $bounds.CloseUtc) -Pinned:([bool]$RequiredImage))
                if ($issues.Count) {
                    $script:stage = $issues -join ','
                    throw 'probe'
                }
            }
            $script:stage = 'block'
            Assert-G6Block -RequiredImage $RequiredImage
            $checked = $true
        } finally {
            $report = Get-G6Observation $summary $bounds $Seconds $control $checked
            $report.CompareConfirmed = $confirmed
            if ($checked) { $report.RuntimeVersion = $runtime.Version }
            $reported = $true
            Write-Host (ConvertTo-Json -Compress -Depth 6 -InputObject $report)
        }
        return $summary.Blocked
    } catch {
        if (!$reported -and $summary -and ($script:stage -in 'runtime-identity','tail-incomplete','timeout' -or
            ($Compare -and $script:stage -like 'ui-*'))) {
            if ($Compare) { $uiState.Cancel = $true }
            Write-Host (ConvertTo-Json -Compress -InputObject (Get-G6PartialObservation $summary))
        }
        throw
    } finally {
        # Только своё окно. При отказе защиты отменяем остальные запуски.
        if ($Compare) {
            $uiState.Cancel = $true
            if ($worker.Pending -and !$worker.Pending.IsCompleted) {
                $null = $worker.Shell.BeginStop($null,$null)
            } else {
                $worker.Shell.Dispose()
                $worker.Space.Dispose()
            }
        }
        $canClose = !$Compare
        if ($Compare -and !$requested -and $gate.Locked -and !$gate.Revoked) {
            $app.Refresh()
            $canClose = (Get-G6WindowStatus $gate $app $bounds $runtime $clock.Elapsed.TotalSeconds) -ceq 'ready'
        }
        if ($canClose -and !$requested -and !$app.HasExited -and $app.MainModule.FileName -eq $exe) {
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
    $stage = 'host-path'
    $relative = if ($Mode -eq 'graph') { 'scratchpad\graph04-net-host\rhizomind-graph-benchmark.exe' }
                else { 'scratchpad\graph04-net-probe\t06probe.exe' }
    $exe = Join-Path $base $relative
    $stage = 'host-read'
    $file = Get-Item -LiteralPath $exe -Force
    $stage = 'host-link'
    if ($file.LinkType -or ($file.Attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint))) {
        throw 'host'
    }
    $stage = 'program-list'
    $programs = ConvertFrom-Json -InputObject $env:RHIZOMIND_BLOCKED_PROGRAMS -NoEnumerate
    $stage = 'profile-list'
    $claimedProfiles = ConvertFrom-Json -InputObject $env:RHIZOMIND_ACTIVE_PROFILES -NoEnumerate
    $stage = 'scenario'
    $scenario = $env:RHIZOMIND_G6_SCENARIO
    $durations = @(Get-G6RunPlan $Mode $scenario)
    $matched = $scenario -ceq 'matched'
    $stage = 'required-version'
    $baseX86 = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
    $requiredImage = Get-G6RequiredImage $env:RHIZOMIND_G6_REQUIRED_VERSION $baseX86 $programs -Matched:$matched
    Assert-G6Block -Retry -RequiredImage $requiredImage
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
    $total = 0
    foreach ($seconds in $durations) {
        $total += Invoke-G6Sample $seconds -Compare:($scenario -ceq 'compare') -Matched:$matched -RequiredImage $requiredImage
    }
    if ($total) { exit 1 }
    exit 0
} catch {
    Write-Host "G6: not-proven ($stage)"
    exit 1
} finally {
    foreach ($selector in $selectors.Values) { $selector.Dispose() }
}
