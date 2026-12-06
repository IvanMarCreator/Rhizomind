# Standalone watcher for the Windows release audit. Only file and directory names matter.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = $env:RHIZOMIND_TRACE_WATCH_ROOT
$marker = $env:RHIZOMIND_TRACE_WATCH_MARKER
$ready = "$marker-ready"
$stop = "$marker-stop"
$seen = [Collections.Generic.HashSet[string]]::new()
$appeared = [Collections.Generic.HashSet[string]]::new()
$watcher = [IO.FileSystemWatcher]::new($root)
$watcher.IncludeSubdirectories = $true
$watcher.NotifyFilter = [IO.NotifyFilters]::FileName -bor [IO.NotifyFilters]::DirectoryName
$watcher.InternalBufferSize = 65536
try {
  foreach ($kind in 'Created', 'Renamed', 'Deleted', 'Error') {
    Register-ObjectEvent $watcher $kind -SourceIdentifier $kind
  }
  $watcher.EnableRaisingEvents = $true
  [IO.File]::WriteAllBytes([IO.Path]::Combine($root, $ready), [byte[]]@())
  while ($true) {
    $record = Wait-Event
    Remove-Event -EventIdentifier $record.EventIdentifier
    $change = $record.SourceEventArgs
    $kind = $record.SourceIdentifier
    if ($kind -eq 'Error') { throw $change.GetException() }
    if (-not $change.Name) { throw 'Filesystem event without a name' }
    if ($kind -eq 'Renamed' -and -not $change.OldName) { throw 'Rename event without its old name' }
    if ($change.Name -ceq $ready) {
      if ($kind -eq 'Created') {
        [IO.File]::Delete([IO.Path]::Combine($root, $ready))
        [Console]::WriteLine('ready')
      }
      continue
    }
    if ($kind -eq 'Created' -and $change.Name -ceq $stop) { break }
    [void]$seen.Add($change.Name)
    if ($kind -eq 'Created' -or $kind -eq 'Renamed') { [void]$appeared.Add($change.Name) }
    if ($kind -eq 'Renamed') { [void]$seen.Add($change.OldName) }
  }
  [Console]::WriteLine((ConvertTo-Json -Compress -InputObject @{ seen = @($seen); appeared = @($appeared) }))
} finally {
  $watcher.Dispose()
}
