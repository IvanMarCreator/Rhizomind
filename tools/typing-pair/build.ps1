$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = (Get-Location).Path
$out = New-Item -ItemType Directory -Force -Path 'test-results/typing-pair'
$bin = New-Item -ItemType Directory -Force -Path 'test-results/typing-bin'
$records = @()
$runtimeKey = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$runtime = (Get-ItemProperty -LiteralPath $runtimeKey).pv
$driverDir = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP 'typing-msedgedriver')
$driverZip = Join-Path $driverDir 'driver.zip'
try {
  Invoke-WebRequest -Uri "https://msedgedriver.microsoft.com/$runtime/edgedriver_win64.zip" -OutFile $driverZip
  Expand-Archive -LiteralPath $driverZip -DestinationPath $driverDir
  $driver = Join-Path $driverDir 'msedgedriver.exe'
} catch {
  $driver = Join-Path $env:EDGEWEBDRIVER 'msedgedriver.exe'
}
$driverVersion = & $driver --version
if ($driverVersion -notmatch [regex]::Escape((($runtime -split '\.')[0..2] -join '.') + '.')) { throw "Несовместимые версии WebDriver и WebView2: $driverVersion / $runtime" }
"MSEDGEDRIVER=$driver" >> $env:GITHUB_ENV
cargo install --locked tauri-driver@2.1.0
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$visualStudio = & $vswhere -latest -products '*' -property installationVersion
npm.cmd ci
node node_modules/vitest/vitest.mjs run tools/typing-pair/plan.test.ts
foreach ($condition in @('reference', 'candidate')) {
  $app = Join-Path $root "pair-$condition"
  $commit = git -C $app rev-parse HEAD
  $wanted = if ($condition -eq 'reference') { $env:PAIR_REFERENCE } else { $env:PAIR_CANDIDATE }
  if ($commit -ne $wanted) { throw "Неверный коммит $condition $commit" }
  # Только тестовая точка постановки курсора. src/, src-tauri/ и оба lock
  # сохраняются из выбранной версии, включая библиотеку редактора.
  foreach ($file in @('tools/build-e2e/cli.ts','tools/build-e2e/vite.config.ts','tools/build-e2e/editor.ts','tests/perf/middle-caret.ts')) {
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $app $file) -Force
  }
  Push-Location $app
  try {
    $cargoLock = (Get-FileHash Cargo.lock).Hash
    $npmLock = (Get-FileHash package-lock.json).Hash
    npm.cmd ci
    npm.cmd run build:e2e
    $target = Join-Path $app 'src-tauri/target-e2e'
    $exe = Join-Path $target 'release/rhizomind.exe'
    Copy-Item -LiteralPath $exe -Destination (Join-Path $bin "$condition.exe")
    if ($condition -eq 'candidate') {
      cargo build --locked --release --target-dir $target -p gen-vault
      $generator = Join-Path $bin 'gen-vault.exe'
      Copy-Item -LiteralPath (Join-Path $target 'release/gen-vault.exe') -Destination $generator
      "RHIZOMIND_PERF_GEN_VAULT=$generator" >> $env:GITHUB_ENV
    }
    if ($cargoLock -ne (Get-FileHash Cargo.lock).Hash -or $npmLock -ne (Get-FileHash package-lock.json).Hash) { throw "Изменился lock $condition" }
    if ((git -C $app diff --name-only -- src src-tauri)) { throw "Обнаружены изменения исходников приложения: $condition" }
    $records += [ordered]@{ condition=$condition; commit=$commit; exe=(Get-FileHash $exe).Hash; cargoLock=$cargoLock; npmLock=$npmLock;
      rustc=(rustc --version --verbose); cargo=(cargo --version); node=(node --version); webdriver='2.1.0';
      driverHash=(Get-FileHash (Get-Command tauri-driver).Source).Hash; visualStudio=$visualStudio;
      image=$env:ImageVersion; runtime=$runtime; msedgedriver=$driverVersion; date=(Get-Date -Format o) }
    $records | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $out 'builds.json')
  } finally { Pop-Location }
  # Результаты сборки различны, в памяти раннера для замера остаются только
  # два сохранённых EXE и один генератор. Освобождаем только свою папку Cargo.
  $expectedTarget = [IO.Path]::GetFullPath((Join-Path $app 'src-tauri/target-e2e'))
  if ((Resolve-Path -LiteralPath $target).Path -ne $expectedTarget -or -not $expectedTarget.StartsWith($root + '\')) { throw 'Непредвиденный путь к временному target' }
  Remove-Item -LiteralPath $expectedTarget -Recurse -Force
}
