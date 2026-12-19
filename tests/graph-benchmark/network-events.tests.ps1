# Только синтетические события, без чтения журнала безопасности.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
try { . (Join-Path $PSScriptRoot 'network-events.ps1') } catch { Write-Host 'FAIL summary unavailable'; exit 1 }
$epoch = [datetime]::new(2026,1,1,0,0,0,[DateTimeKind]::Utc)
$program = 'C:\synthetic\private-case.exe'
$engine = 'C:\synthetic\msedgewebview2.exe'
$other = 'C:\synthetic\another.exe'
function New-Row($Id, $Number, $At, $Process, $Image, $Parent = 0, $Protocol = '6', $Direction = '%%14593') {
  [pscustomobject]@{ Id=$Id; RecordId=[long]$Number; TimeUtc=$epoch.AddMilliseconds($At)
    Pid=[long]$Process; ParentPid=[long]$Parent; Image=$Image; DestAddress='private.address.example'; DestPort='8098'
    Protocol=$Protocol; Direction=$Direction }
}
function Measure-Sample($Rows, [switch] $Pending) {
  $close = $epoch.AddMilliseconds(800)
  $exit = $epoch.AddMilliseconds(950)
  if ($Pending) { $close = $exit = [datetime]::MaxValue }
  Get-NetworkSummary -Events $Rows -RootPid 10201 -RootPath $program -StartUtc $epoch -CloseUtc $close -ExitUtc $exit -EndUtc ($epoch.AddSeconds(1))
}
$script:failed = 0
function Check([string] $Case, [bool] $Ok) {
  if ($Ok) { Write-Host "OK $Case" }
  else { $script:failed++; Write-Host "FAIL $Case" }
}
$start = @(
  (New-Row 4688 1 10 10201 $program 40000)
  (New-Row 4688 2 20 10202 $engine 10201)
)
$stop = @(
  (New-Row 4689 80 900 10202 $engine)
  (New-Row 4689 90 950 10201 $program)
)
$clean = Measure-Sample ($start + $stop)
Check 'bounded observation' ($clean.Complete -and $clean.Verdict -eq 'observed-zero' -and $clean.Processes -eq 2 -and $clean.WebViews -eq 1 -and $clean.Activity.Count -eq 0)
$empty = Measure-Sample @()
Check 'missing records' (-not $empty.Complete -and $empty.Verdict -eq 'incomplete')
$hostOnly = Measure-Sample @($start[0],$stop[1])
Check 'missing browser' (-not $hostOnly.Complete -and $hostOnly.Issues -contains 'missing-browser')
$early = Measure-Sample ($start + (New-Row 4689 40 320 10202 $engine) + $stop[1])
Check 'premature exit' (-not $early.Complete -and $early.Issues -contains 'premature-exit')
$live = Measure-Sample ($start + (New-Row 5156 10 101 10202 $engine)) -Pending
Check 'live permission' ($live.Verdict -eq 'allowed' -and $live.Allowed -eq 1 -and -not $live.Complete -and $live.Issues -notcontains 'missing-exit')
$gap = Measure-Sample ($start + (New-Row 5157 10 101 10202 $engine) + $stop[1])
Check 'blocked despite missing exit' ($gap.Verdict -eq 'blocked' -and -not $gap.Complete -and $gap.Issues -contains 'missing-exit' -and $gap.Blocked -eq 1)
$terminal = New-Row 5156 74 870 10202 $engine
$mixed = Measure-Sample ($stop + $start + @(
  (New-Row 5157 12 106 10201 $program)
  (New-Row 5156 72 800 10202 $engine)
  $terminal
  $terminal
))
Check 'reordered, duplicate and both signals' ($mixed.Complete -and $mixed.Verdict -eq 'allowed' -and $mixed.Allowed -eq 2 -and $mixed.Blocked -eq 1)
$group = @($mixed.Activity | Where-Object Kind -eq 'allowed')
Check 'relative times and grouping' ($group.Count -eq 1 -and $group[0].Role -eq 'browser' -and $group[0].Phase -eq 'closing' -and $group[0].Count -eq 2 -and $group[0].FirstMs -eq 800 -and $group[0].LastMs -eq 870)
$late = Measure-Sample ($start + $stop + @(
  (New-Row 4688 75 899 10203 $engine 10202)
  (New-Row 4688 81 901 10202 $engine 40000)
  (New-Row 4688 84 903 10204 $engine 10202)
  (New-Row 5156 85 904 10202 $engine)
  (New-Row 5156 86 905 10204 $engine)
  (New-Row 5157 91 955 10203 $engine)
  (New-Row 4689 92 960 10203 $engine)
))
Check 'late descendant and reused browser PID' ($late.Complete -and $late.Processes -eq 3 -and $late.WebViews -eq 2 -and $late.Blocked -eq 1 -and $late.Allowed -eq 0 -and $late.Activity[0].Role -eq 'child' -and $late.Activity[0].Phase -eq 'after-exit')
$reused = Measure-Sample ($start + $stop + @(
  (New-Row 4688 10 150 10203 $other 40000)
  (New-Row 5156 11 150 10203 $other)
  (New-Row 4689 12 150 10203 $other)
  (New-Row 4688 13 150 10203 $engine 10202)
  (New-Row 5157 14 150 10203 $engine)
  (New-Row 4689 15 150 10203 $engine)
))
Check 'simultaneous records ordered by sequence' ($reused.Complete -and $reused.Allowed -eq 0 -and $reused.Blocked -eq 1)
$ambiguous = Measure-Sample ($start + $stop + (New-Row 5156 85 920 10202 $engine))
Check 'network after exit' (-not $ambiguous.Complete -and $ambiguous.Issues -contains 'ambiguous-network')
$wrong = Measure-Sample ($start + $stop + (New-Row 5156 20 300 10202 $other))
Check 'wrong image' (-not $wrong.Complete -and $wrong.Issues -contains 'ambiguous-network')
$lost = Measure-Sample ($start + $stop + (New-Row 4688 60 600 10202 $other 40000))
Check 'PID reused before recorded exit' (-not $lost.Complete -and $lost.Issues -contains 'missing-exit')
$anotherRun = Measure-Sample ($start + $stop + @(
  (New-Row 4688 91 955 10201 $program 50000)
  (New-Row 5156 92 970 10201 $program)
))
Check 'new host after confirmed exit' ($anotherRun.Complete -and $anotherRun.Processes -eq 2 -and $anotherRun.Allowed -eq 0)
$conflict = Measure-Sample ($start + $stop + @(
  (New-Row 5157 40 440 10202 $engine)
  (New-Row 5156 40 440 10202 $engine)
))
Check 'conflicting record preserves permission' ($conflict.Verdict -eq 'allowed' -and -not $conflict.Complete -and $conflict.Issues -contains 'record-conflict')
$damaged = Measure-Sample ($start + $stop + @(
  (New-Row 5157 40 440 10202 $engine)
  [pscustomobject]@{Id=5156; RecordId=41; Pid=10202; TimeUtc=$epoch.AddMilliseconds(450)}
))
Check 'truncated network record' ($damaged.Issues -contains 'ambiguous-network' -and -not $damaged.Complete -and $damaged.Blocked -eq 1)
$unmatched = Measure-Sample ($start + $stop + @(
  (New-Row 4688 81 903 10203 $engine 10202)
  (New-Row 5156 82 904 10203 $engine)
))
Check 'late birth after recorded parent exit' (-not $unmatched.Complete -and $unmatched.Issues -contains 'ambiguous-network')
$outOfRange = Measure-Sample ($start + $stop + @(
  (New-Row 5156 99 1001 10202 $engine)
  (New-Row 5157 13 -1 10202 $engine)
))
Check 'bounds exclude unrelated time ranges' ($outOfRange.Complete -and $outOfRange.Activity.Count -eq 0)
$tooLate = Measure-Sample ($stop + @(
  (New-Row 4688 50 830 10201 $program 40000)
  (New-Row 4688 51 850 10202 $engine 10201)
))
Check 'launch after close cannot prove coverage' (-not $tooLate.Complete)
foreach ($invalid in @(0,-1,4294967296)) {
  $invalidPid = Measure-Sample @($start[0], (New-Row 4688 10 30 $invalid $engine 10201), (New-Row 4689 80 910 $invalid $engine), $stop[1])
  Check 'invalid owned PID' (-not $invalidPid.Complete)
}
$category = Measure-Sample ($start + $stop + @(
  (New-Row 5156 10 100 10202 $engine)
  (New-Row 5156 11 101 10202 $engine -Direction '%%14592')
  (New-Row 5156 12 102 10202 $engine -Protocol '17')
  (New-Row 5157 13 103 10202 $engine -Protocol '17' -Direction '%%14592')
  (New-Row 5157 14 104 10202 $engine -Protocol 'private.protocol' -Direction 'private.direction')
))
Check 'separate protocol and direction groups' ($category.Activity.Count -eq 5 -and
  $category.Activity[0].Direction -eq 'outbound' -and $category.Activity[0].Protocol -eq 'TCP' -and
  $category.Activity[1].Direction -eq 'inbound' -and $category.Activity[2].Protocol -eq 'UDP' -and
  $category.Activity[3].Kind -eq 'blocked' -and $category.Activity[3].Direction -eq 'inbound' -and
  $category.Activity[4].Direction -eq 'unknown' -and $category.Activity[4].Protocol -eq 'other')
$redacted = ConvertTo-Json -InputObject @($late,$ambiguous,$wrong,$mixed,$lost,$damaged,$unmatched,$conflict,$category) -Compress -Depth 6
Check 'no raw event details' ($redacted -notmatch '1020[1-4]|40000|8098|2026-|synthetic|private|\.exe|\.example|RecordId|TimeUtc|DestPort|ParentPid|RootPath|Leak|%%1459')
try { . (Join-Path $PSScriptRoot 'observe-network.ps1') -LibraryOnly } catch { Write-Host 'FAIL audit library unavailable'; exit 1 }
$answer = '{"browserPid":10202,"browserExited":true,"dataDirRemoved":true,"inPrivate":true,"dataDir":"private"}'
$finished = [Threading.Tasks.Task]::FromResult($answer)
Check 'control confirmed' (@(Get-G6ControlIssues $finished $start 10201 $true).Count -eq 0)
Check 'required runtime missing from control' ((Get-G6ControlIssues $finished $start 10201 $true -Pinned) -ceq 'control-runtime')
foreach ($version in '159.0.4402.55','159.0.4402.72','private') {
  $pinnedTask = [Threading.Tasks.Task]::FromResult($answer.Replace('"dataDir"','"runtime"').Replace('private',$version))
  $reason = @(Get-G6ControlIssues $pinnedTask $start 10201 $true -Pinned) -join ','
  Check 'control runtime corroborates process' ($reason -eq $(if ($version -eq '159.0.4402.55') {''} else {'control-runtime'}))
}
Check 'control short' ((Get-G6ControlIssues $finished $start 10201 $false) -ceq 'control-duration')
$delayed = [pscustomobject]@{} | Add-Member ScriptMethod Wait { return $false } -PassThru
Check 'control output timeout' ((Get-G6ControlIssues $delayed $start 10201 $true) -ceq 'control-output-wait')
$faulted = [pscustomobject]@{} | Add-Member ScriptMethod Wait { throw 'private' } -PassThru
Check 'control output failure' ((Get-G6ControlIssues $faulted $start 10201 $true) -ceq 'control-output-wait')
foreach ($sample in @(
  @{ Text='private'; Reason='control-json' }, @{ Text='[]'; Reason='control-json' }
  @{ Text='{"error":"private"}'; Reason='control-error' }
  @{ Text=$answer.Replace('10202','10203'); Reason='control-pid' }
  @{ Text=$answer.Replace('10202','"10202"'); Reason='control-pid' }
  @{ Text=$answer.Replace('true','false'); Reason='control-browserExited,control-dataDirRemoved,control-inPrivate' }
)) {
  $reply = [Threading.Tasks.Task]::FromResult($sample.Text)
  Check 'control failure codes only' ((@(Get-G6ControlIssues $reply $start 10201 $true) -join ',') -ceq $sample.Reason)
}
$bounds = @{ StartUtc=$epoch; CloseUtc=$epoch.AddSeconds(30); ExitUtc=$epoch.AddSeconds(56)
             RootPath=$program; RootPid=10201 }
$failedReport = Get-G6Observation $mixed $bounds 30 $true $false
Check 'late failure retains observation only' ($failedReport.ObservationOnly -and !$failedReport.ChecksComplete -and
  $failedReport.Summary.Blocked -eq 1 -and $failedReport.Summary.Allowed -eq 2 -and
  $failedReport.ExitMs -eq 56000 -and $failedReport.ApproximateClose -and
  (ConvertTo-Json $failedReport -Depth 6) -notmatch 'private|RootPath|10201|browserPid|2026-')
$cleanReport = Get-G6Observation $clean $bounds 30 $false $true
Check 'completed checks still separate from approval' ($cleanReport.ObservationOnly -and $cleanReport.ChecksComplete -and
  !$cleanReport.ApproximateClose -and $cleanReport.CloseMs -eq 30000)
$partial = Get-G6PartialObservation $gap
Check 'incomplete comparison exposes blocked count only' ($partial.ObservationOnly -and $partial.IncompleteInterval -and
  !$partial.CompareConfirmed -and !$partial.ChecksComplete -and $partial.Blocked -eq 1 -and $partial.Count -eq 5)

$auditHeader = 'Machine Name,Policy Target,Subcategory,Subcategory GUID,Inclusion Setting,Exclusion Setting'
$creation = '{0CCE922B-69AE-11D9-BED3-505054503030}'
$termination = '{0CCE922C-69AE-11D9-BED3-505054503030}'
$connection = '{0CCE9226-69AE-11D9-BED3-505054503030}'
$row = @($auditHeader, "synthetic,System,Process Creation,$creation,Success,") | ConvertFrom-Csv
Check 'audit trailing empty exclusion' (Test-G6AuditPolicy $row $creation $false)
Check 'audit wrong subcategory' (!(Test-G6AuditPolicy $row $termination $false))
Check 'audit explicit failure required' (!(Test-G6AuditPolicy $row $creation $true))
$row.'Policy Target' = 'User'
Check 'audit user policy' (!(Test-G6AuditPolicy $row $creation $false))
$row.PSObject.Properties.Remove('Policy Target')
Check 'audit missing policy target' (!(Test-G6AuditPolicy $row $creation $false))
$row = @($auditHeader, "synthetic,System,Connection,$connection,Success and Failure,") | ConvertFrom-Csv
Check 'audit connection without numeric setting' (Test-G6AuditPolicy $row $connection $true)
$row.'Inclusion Setting' = 'Success'
Check 'audit connection cannot omit failure' (!(Test-G6AuditPolicy $row $connection $false))
$row = @("$auditHeader,Setting Value", "synthetic,System,Process Termination,$termination,Success,,1") | ConvertFrom-Csv
Check 'audit numeric success' (Test-G6AuditPolicy $row $termination $false)
$row.'Inclusion Setting' = 'Success and Failure'
Check 'audit inconsistent numeric success' (!(Test-G6AuditPolicy $row $termination $false))
$row.'Setting Value' = '3'
Check 'audit both with numeric setting' (Test-G6AuditPolicy $row $termination $false)
$row.'Setting Value' = ''
Check 'audit optional empty number' (Test-G6AuditPolicy $row $termination $false)
foreach ($invalidSetting in 'Failure','No Auditing','Unknown','') {
  $row.'Inclusion Setting' = $invalidSetting
  Check 'audit missing or unknown inclusion' (!(Test-G6AuditPolicy $row $termination $false))
}
$row.'Inclusion Setting' = 'Success'
foreach ($invalidValue in '3','0','1x',' ') {
  $row.'Setting Value' = $invalidValue
  Check 'audit invalid numeric value' (!(Test-G6AuditPolicy $row $termination $false))
}
$row.'Setting Value' = '1'
foreach ($invalidGuid in '', '922B', '{0CCE922A-69AE-11D9-BED3-505054503030}') {
  $row.'Subcategory GUID' = $invalidGuid
  Check 'audit invalid or unrelated identifier' (!(Test-G6AuditPolicy $row $invalidGuid $false))
}
$row.'Subcategory GUID' = $termination
$row.'Exclusion Setting' = 'Success'
Check 'audit exclusion' (!(Test-G6AuditPolicy $row $termination $false))
$row.PSObject.Properties.Remove('Exclusion Setting')
Check 'audit missing exclusion column' (!(Test-G6AuditPolicy $row $termination $false))

# ActiveStore представлен двумя независимо задаваемыми свойствами. Никаких
# обращений к брандмауэру, даже при недоступности одного представления.
$rule = [pscustomobject]@{
  Name = 'rhizomind-g6-0'; Enabled = 'True'; Action = 'Block'; Direction = 'Outbound'
  Profile = 'Any'; PrimaryStatus = 'OK'; EnforcementStatus = 'Full'
  CimInstanceProperties = @{ EnforcementStatus = @{ Value = [uint16[]]@(1) } }
}
$com = @{ Name = $rule.Name; ApplicationName = $program; Enabled = $true; Action = 0
          Direction = 2; Profiles = 0x7fffffff; Protocol = 256; LocalAppPackageId = $null }
$filters = @{
  ComRule = $com
  Application = @{ Program = $program; Package = 'Any'
                   CimInstanceProperties = @{ Package = [pscustomobject]@{ Value = $null } } }
  Port = @{ Protocol = 'Any'; LocalPort = 'Any'; RemotePort = 'Any' }
  Address = @{ LocalAddress = 'Any'; RemoteAddress = 'Any' }
  Interface = @{ InterfaceAlias = 'Any' }; InterfaceType = @{ InterfaceType = 'Any' }
  Service = @{ Service = 'Any' }
  Security = @{ LocalUser = 'Any'; RemoteUser = 'Any'; RemoteMachine = 'Any'
                Authentication = 'NotRequired'; Encryption = 'NotRequired' }
}
$codes = $null
Check 'rule full with original status' (Test-G6Rule $rule $filters 0 $program ([ref]$codes))
foreach ($key in $com.Keys) {
  $filters.ComRule = $com.Clone()
  $filters.ComRule.Remove($key)
  Check 'unreadable COM property' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
    $codes -contains "com-$key-unreadable")
  $filters.ComRule[$key] = 'private'
  Check 'wrong COM property' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
    ($codes -join ',') -notmatch 'private')
}
$filters.ComRule = $com.Clone()
$filters.ComRule.Profiles = 7
Check 'all current profiles is not Any' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  $codes -contains 'com-Profiles-current-only')
$filters.ComRule = $com
$filters.Application.Package = $null
Check 'no package restriction' (Test-G6Rule $rule $filters 0 $program ([ref]$codes))
$filters.Application.CimInstanceProperties.Package.Value = 'private'
Check 'raw package restricted' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  $codes -contains 'filter-Application-Package-restricted')
$filters.Application.CimInstanceProperties.Remove('Package')
Check 'raw package missing' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  $codes -contains 'filter-Application-Package-unreadable')
$filters.Application.CimInstanceProperties.Package = [pscustomobject]@{} |
  Add-Member -MemberType ScriptProperty -Name Value -Value { throw 'private' } -PassThru
Check 'package read failure is not an empty SID' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  $codes -contains 'filter-Application-Package-unreadable')
$filters.Application.CimInstanceProperties.Package = [pscustomobject]@{ Value = '' }
$com.LocalAppPackageId = ''
Check 'empty package strings' (Test-G6Rule $rule $filters 0 $program ([ref]$codes))
$savedApp = $filters.Application
$app = $savedApp.Clone()
$app.Remove('Package')
$filters.Application = [pscustomobject]$app |
  Add-Member -MemberType ScriptProperty -Name Package -Value { throw 'private' } -PassThru
Check 'package display read failure is not an empty SID' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  $codes -contains 'filter-Application-Package-display-unreadable')
$filters.Application = $app
Check 'missing display package is not empty' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  $codes -contains 'filter-Application-Package-display-unreadable')
$filters.Application = $savedApp
$filters.Application.Package = 'private'
Check 'package display contradicts raw' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)))
$filters.Application.Package = 'Any'
$rule.EnforcementStatus = 'Строка системного описания'
Check 'localized text with independent checks' (Test-G6Rule $rule $filters 0 $program ([ref]$codes))
$com.LocalAppPackageId = 'private'
Check 'localized text cannot hide COM restriction' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  $codes -contains 'com-LocalAppPackageId-restricted')
$com.LocalAppPackageId = $null
foreach ($contradiction in '','  ','NotApplicable','DisabledObject','OptimizedOut','InactiveProfile','0','19',
    'FW_ENFORCEMENT_STATE_DISABLED_OBJECT','FW_ENFORCEMENT_STATE_WF_OFF_IN_PROFILE','Not enforced',
    'InactiveProfile (5)','Rule is disabled') {
  $rule.EnforcementStatus = $contradiction
  Check 'known disagreement or missing display' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)))
}
$rule.EnforcementStatus = @('Первое описание','Второе описание')
Check 'localized count contradicts raw' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1))
$rule.CimInstanceProperties.EnforcementStatus.Value = [uint16[]]@(5,1)
Check 'localized text pair with independent checks' (Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1)
$rule.CimInstanceProperties.EnforcementStatus.Value = [uint16[]]@(5,19)
Check 'localized pair cannot hide incomplete enforcement' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1))
$rule.CimInstanceProperties.EnforcementStatus.Value = [uint16[]]@(1)
$rule.EnforcementStatus = [uint16[]]@(1)
Check 'rule numeric adapter' (Test-G6Rule $rule $filters 0 $program ([ref]$codes))
$rule.EnforcementStatus = @('InactiveProfile','Full')
$rule.CimInstanceProperties.EnforcementStatus.Value = [uint16[]]@(5,1)
Check 'any active and inactive combined' (Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1)
$rule.EnforcementStatus = @(' Full ', ' InactiveProfile ')
Check 'adapter padding needs matching raw pair' (Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1)
$rule.EnforcementStatus = @('FullyEnforced','private')
Check 'unverified adapter names stay blocked' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1) -and
  $codes -contains 'rule-EnforcementStatus-PS-type-array-text-fully-enforced-text-other')
$rule.EnforcementStatus = @([pscustomobject]@{Value='private'},'Full')
Check 'adapter object value never disclosed or accepted' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1) -and
  $codes -contains 'rule-EnforcementStatus-PS-type-array-object-value-text-full' -and ($codes -join ',') -notmatch 'private')
$rule.EnforcementStatus = @('InactiveProfile','Full')
Check 'no inactive profile' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 3))
Check 'missing active evidence' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)))
$rule.EnforcementStatus = @('Full','InactiveProfile')
Check 'any equivalent set' (Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 2)
foreach ($badPair in @(@(1),@(5),@(1,5,5),@(1,19),@(1,1),@(5,5),@(1,'InactiveProfile'))) {
  $rule.CimInstanceProperties.EnforcementStatus.Value = $badPair
  Check 'any requires two matching sources' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) Any 1))
}
foreach ($scope in 'Domain','Private','Public') {
  $rule.Profile = $scope
  $rule.Name = "rhizomind-g6-0-$scope"
  $com.Name = $rule.Name
  $com.Profiles = @{ Domain = 1; Private = 2; Public = 4 }[$scope]
  $rule.EnforcementStatus = @('InactiveProfile','Full')
  $rule.CimInstanceProperties.EnforcementStatus.Value = [uint16[]]@(5,1)
  Check 'active scoped rule forbids inactive' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) $scope 1))
  $rule.EnforcementStatus = 'Full'
  $rule.CimInstanceProperties.EnforcementStatus.Value = [uint16[]]@(1)
  Check 'scoped extra block full' (Test-G6Rule $rule $filters 0 $program ([ref]$codes) $scope 1)
  $com.Profiles = 0x7fffffff
  Check 'COM scope cannot be substituted' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) $scope 1))
  $rule.Name = 'rhizomind-g6-0'
  Check 'scoped block wrong name' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes) $scope 1))
}
$rule.Profile = 'Any'
$com.Name = $rule.Name
foreach ($bad in @(
  @{ Value = $null; Code = 'empty' }, @{ Value = @(); Code = 'empty' }
  @{ Value = @(1,1); Code = 'multiple' }, @{ Value = @(1,19); Code = 'multiple' }
  @{ Value = 0; Code = '0' }, @{ Value = [uint16[]]@(19); Code = '19' }
  @{ Value = 23; Code = '23' }, @{ Value = 24; Code = 'unknown' }
  @{ Value = 'NotApplicable'; Code = 'unknown' }, @{ Value = '1'; Code = 'unknown' }
  @{ Value = $true; Code = 'unknown' }, @{ Value = 'DisabledObject'; Code = 'unknown' }
)) {
  $rule.EnforcementStatus = $bad.Value
  $rule.CimInstanceProperties.EnforcementStatus.Value = [uint16[]]@(1)
  Check 'rule adapter mismatch' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
    $codes -contains "rule-EnforcementStatus-PS-$($bad.Code)" -and $codes -contains 'rule-EnforcementStatus-CIM-1')
  $rule.EnforcementStatus = 'Full'
  $rule.CimInstanceProperties.EnforcementStatus.Value = $bad.Value
  Check 'rule original mismatch' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
    $codes -contains 'rule-EnforcementStatus-PS-1' -and $codes -contains "rule-EnforcementStatus-CIM-$($bad.Code)")
}
$rule.CimInstanceProperties.EnforcementStatus.Value = 'Full'
Check 'rule original must be numeric' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)))
$rule.CimInstanceProperties = @{}
Check 'rule missing original' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)))
$rule.CimInstanceProperties = @{ EnforcementStatus = @{ Value = [uint16[]]@(19) } }
$rule.EnforcementStatus = 'NotApplicable'
$rule.Action = 'Allow'
$filters.Application.Program = $other
$filters.Address.RemoteAddress = 'private'
$filters.Security.RemoteUser = 'private'
$filters.Port = @($filters.Port,$filters.Port)
$filters.Remove('Service')
$expectedCodes = @('rule-EnforcementStatus-PS-unknown','rule-EnforcementStatus-CIM-19','rule-Action',
  'rule-EnforcementStatus-PS-type-single-text-not-applicable',
  'filter-Application-Program','filter-Address-RemoteAddress','filter-Security-RemoteUser','filter-Port','filter-Service')
Check 'rule all mismatches without values' (!(Test-G6Rule $rule $filters 0 $program ([ref]$codes)) -and
  (@($codes | Sort-Object) -join ',') -ceq (@($expectedCodes | Sort-Object) -join ','))

Check 'domain mapping' ((@(Resolve-G6ActiveProfiles 1 @('DomainAuthenticated')) -join ',') -ceq 'Domain')
Check 'combined active profiles' ((@(Resolve-G6ActiveProfiles 6 @('Public','Private','Public')) -join ',') -ceq 'Private,Public')
Check 'all active profiles' ((@(Resolve-G6ActiveProfiles 7 @('Private','DomainAuthenticated','Public')) -join ',') -ceq 'Domain,Private,Public')
foreach ($pair in @(
  @{ Mask=0; Categories=@() }, @{ Mask=8; Categories=@('Public') }, @{ Mask=1; Categories=@('Public') }
  @{ Mask=4; Categories=@('Private','Public') }, @{ Mask=4; Categories=@('Public','unknown') }
  @{ Mask=4; Categories=@() }, @{ Mask=7; Categories=@('DomainAuthenticated','Private') }
)) {
  $rejected = $false
  try { $null = Resolve-G6ActiveProfiles $pair.Mask $pair.Categories } catch { $rejected = $true }
  Check 'unconfirmed active profiles' $rejected
}
$observed = @('Public')
Check 'one profile as JSON array' (Test-G6ActiveClaim (ConvertFrom-Json '["Public"]' -NoEnumerate) $observed)
foreach ($claim in 'Public',@('Domain'),@('Public','Public'),@(),@('Any'),@('unknown')) {
  Check 'unconfirmed profile list' (!(Test-G6ActiveClaim $claim $observed))
}
$profiles = @(foreach ($name in 'Domain','Private','Public') {
  [pscustomobject]@{ Name=$name; Enabled='True'; AllowLocalFirewallRules='NotConfigured'; DisabledInterfaceAliases=@() }
})
Check 'three enabled profiles' (Test-G6Profiles $profiles)
$unreadable = [pscustomobject]@{ Name='Domain'; Enabled='True'; AllowLocalFirewallRules='True' } |
  Add-Member -MemberType ScriptProperty -Name DisabledInterfaceAliases -Value { throw 'private' } -PassThru
Check 'unreadable exclusions are not an empty list' (!(Test-G6Profiles @($unreadable,$profiles[1],$profiles[2]) ([ref]$codes)) -and
  $codes -contains 'profile-disabled-interfaces-missing')
$profiles[2].DisabledInterfaceAliases = @('private')
Check 'excluded interface' (!(Test-G6Profiles $profiles ([ref]$codes)) -and
  ($codes -join ',') -ceq 'profile-disabled-interfaces-other')
$profiles[2].DisabledInterfaceAliases = @('NotConfigured')
$profiles[0].Enabled = 'False'
Check 'all profile issues' (!(Test-G6Profiles $profiles ([ref]$codes)) -and
  $codes -contains 'profile-disabled-interfaces-not-configured' -and $codes -contains 'profile-enabled')
$profiles[0].Enabled = 'True'
$profiles[2].DisabledInterfaceAliases = @()
$profiles[1].AllowLocalFirewallRules = 'False'
Check 'local merge prohibited' (!(Test-G6Profiles $profiles ([ref]$codes)) -and
  ($codes -join ',') -ceq 'profile-local-rules')
$profiles[1].AllowLocalFirewallRules = 'True'
$profiles[0].Name = 'Private'
Check 'duplicate profile' (!(Test-G6Profiles $profiles))
Check 'graph idle plan' ((@(Get-G6RunPlan graph '') -join ',') -ceq '30,300,600')
Check 'control idle plan' ((@(Get-G6RunPlan control $null) -join ',') -ceq '30,300')
Check 'compare once' ((@(Get-G6RunPlan graph compare) -join ',') -ceq '255')
foreach ($mode in 'graph','control') {
  Check 'matched once' ((@(Get-G6RunPlan $mode matched) -join ',') -ceq '255')
}
foreach ($invalid in @(@('control','compare'),@('graph','other'),@('graph','COMPARE'))) {
  $rejected = $false
  try { $null = Get-G6RunPlan $invalid[0] $invalid[1] } catch { $rejected = $true }
  Check 'unknown workload refused' $rejected
}
$browser = 'C:\synthetic\12.34.56.78\msedgewebview2.exe'
$old = 'C:\synthetic\1.2.3.4\msedgewebview2.exe'
$paths = @($program,$browser,$old)
$runtime = New-G6Runtime
Update-G6Runtime $runtime $start[0] $bounds $paths
Update-G6Runtime $runtime (New-Row 4688 2 11 10202 $browser 10201) $bounds $paths
Update-G6Runtime $runtime (New-Row 4688 3 12 10203 $browser 10202) $bounds $paths
Check 'observed version and owned live children' ($runtime.Direct -and $runtime.Version -ceq '12.34.56.78' -and $runtime.Live.Count -eq 3)
Update-G6Runtime $runtime (New-Row 4689 4 15 10203 $browser) $bounds $paths
Update-G6Runtime $runtime (New-Row 4688 5 16 10203 $other 40000) $bounds $paths
Check 'expired child cannot automate' ($runtime.Live.Count -eq 2 -and !$runtime.Live.ContainsKey(10203L))
foreach ($invalid in @($old,$engine,'C:\synthetic\1.2.3\msedgewebview2.exe','C:\synthetic\1.2.3.4x\msedgewebview2.exe')) {
  $rejected = $false
  try { Update-G6Runtime $runtime (New-Row 4688 6 17 10204 $invalid 10202) $bounds ($paths + $invalid) }
  catch { $rejected = $true }
  Check 'ambiguous or invalid runtime rejected' $rejected
}
$outside = New-G6Runtime
Update-G6Runtime $outside (New-Row 4688 8 19 10208 $browser 40000) $bounds $paths
Check 'foreign browser does not confirm version' (!$outside.Direct -and !$outside.Live.Count)

$required = '159.0.4402.55'
$base = 'C:\system-x86'
$image = "$base\Microsoft\EdgeWebView\Application\$required\msedgewebview2.exe"
$previous = $image.Replace($required,'158.0.4370.61')
$wrongPlace = $image.Replace($base,'C:\other')
$installed = @($program,$previous,$image)
Check 'all versions blocked, required system image present' ((Get-G6RequiredImage $required $base $installed) -ceq $image)
Check 'unrestricted version experiment preserved' ((Get-G6RequiredImage '' $null @()) -ceq '')
$rejected = $false
try { $null = Get-G6RequiredImage '' $base $installed -Matched } catch { $rejected = $true }
Check 'matched requires pinned version' $rejected
foreach ($candidate in @($previous,$wrongPlace,$image.Replace($required,'159.0.4402.550'))) {
  $rejected = $false
  try { $null = Get-G6RequiredImage $required $base @($program,$candidate) } catch { $rejected = $true }
  Check 'wrong system image' $rejected
}
foreach ($version in '159.0.4402.72','159.0.4402.55 ','158.0.4370.61','*') {
  $rejected = $false
  try { $null = Get-G6RequiredImage $version $base $installed } catch { $rejected = $true }
  Check 'only target lab version' $rejected
}
Check 'registry and file agree' (Test-G6VersionStamp $required $required)
foreach ($version in '158.0.4370.61','159.0.4402.55 ','',$null) {
  Check 'wrong registry or file stamp' (!(Test-G6VersionStamp $version $required) -and !(Test-G6VersionStamp $required $version))
}
foreach ($candidate in $previous,$wrongPlace) {
  $pinned = New-G6Runtime $image
  Update-G6Runtime $pinned $start[0] $bounds $installed
  $rejected = $false
  try { Update-G6Runtime $pinned (New-Row 4688 22 12 10202 $candidate 10201) $bounds ($installed + $wrongPlace) }
  catch { $rejected = $true }
  Check '4688 must confirm required image' ($rejected -and !$pinned.Direct)
}
$pinned = New-G6Runtime $image
Update-G6Runtime $pinned $start[0] $bounds $installed
Update-G6Runtime $pinned (New-Row 4688 22 12 10202 $image 10201) $bounds $installed
Update-G6Runtime $pinned (New-Row 4688 23 13 10203 $image 10202) $bounds $installed
Check 'confirmed actual runtime version' ($pinned.Direct -and $pinned.Version -ceq $required)
Update-G6Runtime $pinned (New-Row 4689 24 80 10201 $program) $bounds $installed
Update-G6Runtime $pinned (New-Row 4689 25 90 10202 $image) $bounds $installed
Check 'remaining child delays tail' (!(Test-G6Tail $pinned 1 13))
Update-G6Runtime $pinned (New-Row 4689 26 95 10203 $image) $bounds $installed
Check 'tail starts only after final confirmed exit' (!(Test-G6Tail $pinned 1 14) -and
  !(Test-G6Tail $pinned 1 23.99) -and (Test-G6Tail $pinned 1 24))
# Родитель уже снят с учёта, хотя при создании потомка ещё был жив.
Update-G6Runtime $pinned (New-Row 4688 27 91 10204 $image 10203) $bounds $installed
Check 'late descendant restarts tail' (!(Test-G6Tail $pinned 1 25))
Update-G6Runtime $pinned (New-Row 4689 28 109 10204 $image) $bounds $installed
Check 'late exit after parent is gone restarts tail' (!(Test-G6Tail $pinned 1 33) -and
  !(Test-G6Tail $pinned 1 42.99) -and (Test-G6Tail $pinned 1 43))
Check 'missing child evidence prevents completion' (!(Test-G6Tail $outside 1 40) -and !(Test-G6Tail $outside 1 51))

$title = 'Rhizomind — Сравнение графа — RHIZOMIND_GRAPH_BENCHMARK'
$app = [pscustomobject]@{ Id=10201; HasExited=$false; MainModule=@{FileName=$program}
                          MainWindowHandle=[IntPtr]1; MainWindowTitle='private' }
$gate = New-G6Window
Check 'startup form ignored' ((Get-G6WindowStatus $gate $app $bounds $runtime 0) -ceq 'ui-window-title')
$app.MainWindowTitle = $title
$null = Get-G6WindowStatus $gate $app $bounds $runtime 1
$app.MainWindowHandle = [IntPtr]::Zero
Check 'no handle resets stability' ((Get-G6WindowStatus $gate $app $bounds $runtime 2) -ceq 'ui-window-missing')
$app.MainWindowHandle = [IntPtr]2
$null = Get-G6WindowStatus $gate $app $bounds $runtime 3
$app.MainWindowHandle = [IntPtr]3
$null = Get-G6WindowStatus $gate $app $bounds $runtime 4
$null = Get-G6WindowStatus $gate $app $bounds $runtime 4.5
Check 'three fast ticks not stable' ((Get-G6WindowStatus $gate $app $bounds $runtime 5) -ceq 'ui-window-stability')
Check 'stable exact graph window' ((Get-G6WindowStatus $gate $app $bounds $runtime 6) -ceq 'ready' -and
  $gate.Locked -and $gate.Handle -eq [IntPtr]3)
foreach ($case in @(
  @('MainWindowHandle',[IntPtr]4,'ui-window-changed'), @('MainWindowHandle',[IntPtr]::Zero,'ui-window-lost'),
  @('MainWindowTitle',"$title extra",'ui-window-title'), @('MainWindowTitle','private','ui-window-title'),
  @('Id',10202,'ui-window-owner'), @('MainModule',@{FileName=$other},'ui-window-owner'),
  @('HasExited',$true,'ui-window-exit')
)) {
  $locked = $gate.Clone()
  $replacement = $app.PSObject.Copy()
  $replacement.($case[0]) = $case[1]
  Check 'revoked handle cannot resume or close another form' (
    (Get-G6WindowStatus $locked $replacement $bounds $runtime 7) -ceq $case[2] -and
    (Get-G6WindowStatus $locked $app $bounds $runtime 8) -ceq 'ui-window-revoked')
}
Check 'closed process generation rejected' ((Get-G6WindowStatus $gate $app $bounds $outside 8) -ceq 'ui-window-owner')

# Только заменённый источник событий UI. Пауза здесь лишь меняет состояние модели.
Check 'prefer invoke for aria pressed' ((Get-G6Action 'Б · WebGL 2' $true $true 'Off') -ceq 'invoke')
Check 'toggle only from off' ((Get-G6Action 'Вложение' $false $true 'Off') -ceq 'toggle')
Check 'plain button requires invoke' ((Get-G6Action 'Сравнить' $true $false '') -ceq 'invoke')
foreach ($case in @(
  @('А · Canvas 2D',$false,$true,'On'), @('Вложение',$false,$true,'Indeterminate'),
  @('Пусто',$false,$false,'Off'), @('Весь граф',$false,$true,''),
  @('Продолжить на 50 000',$true,$true,'Off'), @('Светлая тема',$false,$true,'Off'),
  @('Сравнить',$false,$true,'Off'), @('Вложение!',$true,$true,'Off')
)) {
  $rejected = $false
  try { $null = Get-G6Action $case[0] $case[1] $case[2] $case[3] } catch { $rejected = $true }
  Check 'unconfirmed UIA action refused' $rejected
}
foreach ($failure in 'none','disabled','wrong-count','lost','no-action','timeout') {
  $state = @{ Stage=''; Done=$false; Cancel=$false }
  $model = @{ Clicks=@(); Running=$false; Dark=$false; Count='10 000 узлов · 39 001 связь'
              Variant='А · Canvas 2D'; Filter='Весь граф' }
  $simulate = {
    param($op,$label)
    if ($op -eq 'pause') { $model.Running = $failure -eq 'timeout'; return }
    if ($op -eq 'invoke') {
      $model.Clicks += $label
      if ($failure -eq 'no-action') { return $false }
      switch ($label) {
        'Сравнить' { $model.Running = $true }
        'Б · WebGL 2' { $model.Variant = $label }
        'А · Canvas 2D' { $model.Variant = $label }
        'Тёмная тема' { $model.Dark = $true }
        'Светлая тема' { $model.Dark = $false }
        'Вложение' { $model.Filter=$label; $model.Count='1 000 узлов · 1 051 связь' }
        'Пусто' { $model.Filter=$label; $model.Count='0 узлов · 0 связей' }
        'Весь граф' { $model.Filter=$label; $model.Count='10 000 узлов · 39 001 связь' }
        default { throw 'unexpected button' }
      }
      return $true
    }
    if ($label -eq 'Остановить') { return $model.Running }
    if ($label -eq 'Продолжить на 50 000') { return !$model.Running }
    if ($label -eq 'Тёмная тема') { return !$model.Dark }
    if ($label -eq 'Светлая тема') { return $model.Dark }
    if ($label -eq 'Б · WebGL 2' -and $failure -eq 'disabled') { return $false }
    if ($op -eq 'pressed') { return $label -in $model.Variant,$model.Filter -and $failure -ne 'lost' }
    if ($op -eq 'text') { return $label -ceq $model.Count -and $failure -ne 'wrong-count' }
    return $true
  }
  try { Invoke-G6CompareSteps $state $simulate } catch { }
  Check 'comparison rejects an unconfirmed transition' ($state.Done -eq ($failure -eq 'none'))
  if ($failure -eq 'no-action') { Check 'failed click never repeated' ($model.Clicks.Count -eq 1) }
  if ($failure -eq 'none') {
    Check 'only ten thousand and exact sequence' (($model.Clicks -join '/') -ceq
      'Сравнить/Б · WebGL 2/Тёмная тема/Вложение/Пусто/Весь граф/А · Canvas 2D/Светлая тема')
  }
}
if ($script:failed) { exit 1 }
