# Только нормализованные события одного ограниченного интервала Security.
# Имена, абсолютные времена и номера процессов не покидают функцию.
function Get-NetworkSummary {
  param(
    [object[]] $Events, [long] $RootPid, [string] $RootPath,
    [datetime] $StartUtc, [datetime] $CloseUtc, [datetime] $ExitUtc, [datetime] $EndUtc
  )
  $ErrorActionPreference = 'Stop'
  $issues = [Collections.Generic.HashSet[string]]::new()
  $groups = @{}
  $processes = $webViews = $allowed = $blocked = 0
  $foundRoot = $foundBrowser = $false
  $final = $CloseUtc -ne [datetime]::MaxValue -and $ExitUtc -ne [datetime]::MaxValue
  try {
    if ($RootPid -le 0 -or $RootPid -gt [uint32]::MaxValue -or $RootPath -notmatch '^[a-z]:\\' -or $StartUtc -gt $EndUtc -or
        ($final -and ($CloseUtc -lt $StartUtc -or $ExitUtc -lt $CloseUtc -or $ExitUtc -gt $EndUtc))) {
      [void]$issues.Add('invalid-bounds')
    }
    $records = @{}
    $ordered = foreach ($e in $Events) {
      $networkRecord = $false
      try {
        if ($e.Id -notin 4688,4689,5156,5157) { continue }
        $networkRecord = $e.Id -in 5156,5157
        if ($e.TimeUtc -isnot [datetime] -or $e.RecordId -le 0) { throw 'invalid' }
        if ($e.TimeUtc -lt $StartUtc -or $e.TimeUtc -gt $EndUtc) { continue }
        $record = [long]$e.RecordId
        $parent = if ($e.Id -eq 4688) { [long]$e.ParentPid } else { 0 }
        $protocol = 'other'
        $direction = 'unknown'
        if ($networkRecord) {
          if ($e.PSObject.Properties['Protocol']) {
            switch ([string]$e.Protocol) { '6' { $protocol = 'TCP' } '17' { $protocol = 'UDP' } }
          }
          if ($e.PSObject.Properties['Direction']) {
            switch ([string]$e.Direction) { '%%14592' { $direction = 'inbound' } '%%14593' { $direction = 'outbound' } }
          }
        }
        $row = [pscustomobject]@{
          Id = [int]$e.Id; RecordId = $record; TimeUtc = $e.TimeUtc
          Pid = [long]$e.Pid; ParentPid = $parent; Image = ([string]$e.Image).Replace('/','\')
          Protocol = $protocol; Direction = $direction
        }
        # Повтор диапазона журнала не должен умножать число событий.
        $prior = $records[$record]
        if ($prior) {
          if ($prior.Id -eq $row.Id -and $prior.Pid -eq $row.Pid -and $prior.TimeUtc -eq $row.TimeUtc -and
              $prior.ParentPid -eq $row.ParentPid -and $prior.Image -eq $row.Image -and
              $prior.Protocol -eq $protocol -and $prior.Direction -eq $direction) { continue }
          [void]$issues.Add('record-conflict')
        }
        $records[$record] = $row
        $row
      } catch {
        [void]$issues.Add('invalid-event')
        if ($networkRecord) { [void]$issues.Add('ambiguous-network') }
      }
    }

    # При одинаковом времени решает порядок записей. Новое создание PID
    # меняет только его собственное поколение, а не принадлежность потомков.
    $current = @{}
    $owned = @{}
    foreach ($row in ($ordered | Sort-Object TimeUtc, RecordId)) {
      $key = $row.Pid
      $generation = $current[$key]
      $isBrowser = $row.Image -match '\\msedgewebview2\.exe$'
      $knownImage = $row.Image -match '^[a-z]:\\'
      if ($row.Id -eq 4688) {
        if ($generation -and $generation.Own -and -not $generation.Done) { [void]$issues.Add('missing-exit') }
        $creator = $current[$row.ParentPid]
        $role = ''
        if ($key -eq $RootPid -and $row.Image -eq $RootPath -and -not $foundRoot) {
          if ($row.TimeUtc -gt $CloseUtc) { [void]$issues.Add('late-start') }
          $foundRoot = $true
          $role = 'host'
        } elseif ($creator -and $creator.Own -and -not $creator.Done) {
          $role = 'child'
          if ($creator.Role -eq 'host' -and $isBrowser) {
            if (-not $foundBrowser -and $row.TimeUtc -gt $CloseUtc) { [void]$issues.Add('late-start') }
            $foundBrowser = $true
            $role = 'browser'
          }
        } elseif (($creator -and ($creator.Own -or $creator.Role -eq 'uncertain')) -or
            ($row.ParentPid -eq $RootPid -and -not $foundRoot) -or ($key -eq $RootPid -and -not $foundRoot)) {
          [void]$issues.Add('ambiguous-parent')
          $role = 'uncertain'
        }
        $own = $role -in 'host','browser','child'
        if ($own -and ($key -le 0 -or $key -gt [uint32]::MaxValue)) {
          [void]$issues.Add('invalid-pid')
          $role = 'uncertain'
          $own = $false
        }
        $current[$key] = @{ Own=$own; Done=$false; Role=$role; Image=$row.Image }
        if ($own) {
          $owned[$key] = $true
          $processes++
          if ($isBrowser) { $webViews++ }
          if (-not $knownImage) { [void]$issues.Add('unknown-image') }
        }
        continue
      }
      if ($row.Id -eq 4689) {
        if ($generation -and $generation.Own -and ($generation.Done -or $generation.Image -ne $row.Image)) {
          [void]$issues.Add('ambiguous-exit')
        } elseif ($generation -and $generation.Image -eq $row.Image) {
          $generation.Done = $true
          if ($generation.Role -in 'host','browser' -and $row.TimeUtc -lt $CloseUtc) {
            [void]$issues.Add('premature-exit')
          }
        }
        continue
      }

      # Не выбрасываем сомнительный сетевой сигнал при пропуске границы
      # жизни или несовпадении пути. У чужого подтверждённого поколения
      # того же PID события к прежнему процессу не относятся.
      if (-not $generation -or $generation.Done -or $generation.Image -ne $row.Image -or
          -not $knownImage -or $generation.Role -eq 'uncertain') {
        if ($owned[$key] -or $key -eq $RootPid -or $row.Image -eq $RootPath -or
            $isBrowser -or ($generation -and $generation.Role -eq 'uncertain')) { [void]$issues.Add('ambiguous-network') }
        continue
      }
      if (-not $generation.Own) { continue }
      if ($row.Id -eq 5156) { $allowed++; $kind = 'allowed' }
      else { $blocked++; $kind = 'blocked' }
      $phase = if ($row.TimeUtc -lt $CloseUtc) { 'open' } elseif ($row.TimeUtc -lt $ExitUtc) { 'closing' } else { 'after-exit' }
      $ms = [long][Math]::Floor(($row.TimeUtc - $StartUtc).TotalMilliseconds)
      $group = "$kind/$($generation.Role)/$phase/$($row.Protocol)/$($row.Direction)"
      if (-not $groups.ContainsKey($group)) {
        $groups[$group] = [pscustomobject]@{ Kind=$kind; Role=$generation.Role; Phase=$phase
          Protocol=$row.Protocol; Direction=$row.Direction; Count=0; FirstMs=$ms; LastMs=$ms }
      }
      $groups[$group].Count++
      $groups[$group].LastMs = $ms
    }
    if ($final) {
      if (-not $foundRoot) { [void]$issues.Add('missing-root') }
      if (-not $foundBrowser) { [void]$issues.Add('missing-browser') }
      foreach ($generation in $current.Values) {
        if ($generation.Own -and -not $generation.Done) { [void]$issues.Add('missing-exit') }
      }
    }
  } catch {
    [void]$issues.Add('invalid-events')
  }
  $complete = $final -and $issues.Count -eq 0
  # Даже observed-zero относится только к этому интервалу и не даёт допуска.
  $verdict = if ($allowed) { 'allowed' } elseif ($blocked) { 'blocked' } elseif (-not $complete) { 'incomplete' } else { 'observed-zero' }
  [pscustomobject]@{
    Verdict=$verdict; Complete=$complete; Blocked=$blocked; Allowed=$allowed
    Processes=$processes; WebViews=$webViews; Issues=@($issues | Sort-Object)
    Activity=@($groups.Values | Sort-Object FirstMs, Kind, Role, Phase, Protocol, Direction)
  }
}
