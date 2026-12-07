# A HarnessBootGuard determinisztikus tesztje.
#
# Fordítja a boot-őrt és a tesztet a Roslyn csc-vel (mint a build.ps1), lefuttatja
# egy eldobható exe-vel, és a naplót a state\boot-guard-test.log-ba írja.
#
# Használat:  .\tools\test-boot-guard.ps1
# Kilépés:   0 = minden teszt zöld, 1 = hiba (a részletek a naplóban)
[CmdletBinding()]
param(
  [switch]$Keep
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$src = Join-Path $root 'src'
$guard = Join-Path $src 'HarnessBootGuard.cs'
$test = Join-Path $src 'HarnessBootGuard.test.cs'
$log = Join-Path $root 'state\boot-guard-test.log'

foreach ($f in @($guard, $test)) {
  if (-not (Test-Path $f)) { throw "Hiányzó forrás: $f" }
}

$cscCandidates = @(
  'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\Roslyn\csc.exe',
  'C:\Program Files\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\Roslyn\csc.exe',
  'C:\Program Files (x86)\Microsoft Visual Studio\2022\Community\MSBuild\Current\Bin\Roslyn\csc.exe',
  'C:\Program Files\Microsoft Visual Studio\2022\Community\MSBuild\Current\Bin\Roslyn\csc.exe',
  'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
)
$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) { throw 'Nem található C# fordító (Roslyn csc.exe).' }

# A munkaterület útjában szóköz van, ezért a shell-quotingot egy ideiglenes
# .cmd fájlba tesszük (a %TEMP% útja szóköz nélküli), és a natív kimenetet
# fájlba irányítjuk — PowerShellben nem csípjük el (sandbox: pipe-hozzáférés).
$exe = Join-Path $env:TEMP 'dsh-boot-guard-test.exe'
$compileLog = Join-Path $env:TEMP 'dsh-boot-guard-test-build.log'
$runLog = Join-Path $env:TEMP 'dsh-boot-guard-test-run.log'
$bat = Join-Path $env:TEMP 'dsh-boot-guard-test-build.cmd'

$compileCommand = '"' + $csc + '"'
$compileCommand += ' -nologo -noconfig -target:exe -platform:anycpu -langversion:7.3 -optimize+ -utf8output'
$compileCommand += ' -out:"' + $exe + '"'
$compileCommand += ' "' + $guard + '" "' + $test + '"'
$compileCommand += ' > "' + $compileLog + '" 2>&1'

try {
  Set-Content -Path $bat -Value @('@echo off', $compileCommand) -Encoding ASCII
  cmd /c $bat
  $compileExit = $LASTEXITCODE
  if (Test-Path $compileLog) { Get-Content $compileLog | Write-Host }
  if ($compileExit -ne 0 -or -not (Test-Path $exe)) {
    throw "A boot-őr teszt fordítása sikertelen (exit $compileExit)."
  }

  cmd /c "`"$exe`" > `"$runLog`" 2>&1"
  $runExit = $LASTEXITCODE
  Get-Content $runLog | Write-Host

  # A futtatási naplót a repóban is megőrizzük (a mért eredmény bizonyítéka).
  New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
  Copy-Item $runLog $log -Force
}
finally {
  if (-not $Keep) {
    Remove-Item $exe, $compileLog, $runLog, $bat -Force -ErrorAction SilentlyContinue
  }
}

if ($runExit -ne 0) { throw "A boot-őr tesztjei buktak (exit $runExit). Napló: $log" }
Write-Host 'boot-őr teszt: MINDEN ZÖLD' -ForegroundColor Green
exit 0
