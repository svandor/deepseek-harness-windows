<#
.SYNOPSIS
  Windows DSH átállítás 0.2.2-re — egyetlen, felügyelt lépésben.

.DESCRIPTION
  A `windows\upgrade-0.2.2.ps1` csak akkor tud dolgozni, ha a tálca és a harness
  NEM fut (a sessions/storages/attachments könyvtárat junctionre cseréli, ehhez
  nem lehet nyitott leíró). Ez a szkript ezt a sorrendet vezérli, és bármi
  történik, a végén VISSZAINDÍTJA a tálcát:

    1) kapu: `state\runs.json` = [] (nincs futó job) — különben megáll;
    2) a folyamatok összegyűjtése ELLENŐRZÖTT PID-del, és a parancssor
       ellenőrzése (node + dsh / proxy.mjs / panel\server.mjs) — §1.6;
    3) leállítás sorrendben: tálca -> ablakok -> harness -> proxy -> robot;
    4) `windows\upgrade-0.2.2.ps1` futtatása;
    5) finally: `bin\DshTray.exe` újraindítása, majd a tálca maga indítja a
       harnesst (a boot-őr védi: rossz patch -> visszaállítás -> safe mode).

  FIGYELEM: a leállítás a FUTÓ DSH-munkameneteket is megszakítja (§1.5). Ezért
  csak akkor futtasd, ha nincs félbehagyott munka.

.EXAMPLE
  .\windows\apply-0.2.2.ps1 -DryRun     # csak kiírja, mit tenne
  .\windows\apply-0.2.2.ps1              # végrehajtás
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$KeepStopped
)

$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$State = Join-Path $Repo 'state'
$LogPath = Join-Path $State 'apply-0.2.2.log'
$Marker = Join-Path $State 'apply-0.2.2.json'
$TrayExe = Join-Path $Repo 'bin\DshTray.exe'
$Upgrade = Join-Path $Repo 'windows\upgrade-0.2.2.ps1'

function Log([string]$message) {
  $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
  Write-Host $line
  if (-not $DryRun) { Add-Content -LiteralPath $LogPath -Value $line -Encoding utf8 }
}

function Get-CmdLine([int]$id) {
  try {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    if ($p) { return [string]$p.CommandLine }
  } catch { }
  return ''
}

function Get-PortPid([int]$port) {
  try {
    $text = (& netstat.exe -ano -p tcp | Out-String)
  } catch { return 0 }
  foreach ($line in ($text -split "`r?`n")) {
    if ($line -match ":$port\s" -and $line -match 'LISTENING') {
      if ($line -match 'LISTENING\s+(\d+)\s*$') { return [int]$Matches[1] }
    }
  }
  return 0
}

# --- 1) kapu: futó job ------------------------------------------------
$runsPath = Join-Path $State 'runs.json'
$runs = '[]'
if (Test-Path -LiteralPath $runsPath) { $runs = (Get-Content -LiteralPath $runsPath -Raw).Trim() }
if ($runs -ne '' -and $runs -ne '[]') {
  Log "HIBA: futó job van (state\runs.json = $runs). Fejezd be vagy állítsd le, majd futtasd újra."
  exit 2
}
Log "kapu: nincs futó job (runs.json = [])"

# --- 2) folyamatok összegyűjtése (ellenőrzött PID) ---------------------
$targets = New-Object System.Collections.ArrayList
function Add-Target([int]$id, [string]$kind, [string]$expect) {
  if ($id -le 0) { return }
  $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $proc) { return }
  $cmd = Get-CmdLine $id
  $ok = $true
  $known = $true
  if ($expect) {
    if ($cmd) {
      $ok = ($cmd -match $expect)
    } else {
      # CIM nélkül (pl. sandbox) a parancssor nem olvasható: gyengébb, név-alapú
      # ellenőrzésre esünk vissza, és jelezzük — nem blokkolunk, mert a CIM
      # elérhetetlensége nem azt jelenti, hogy a folyamat idegen.
      $known = $false
      $ok = ($proc.ProcessName -eq 'node')
    }
  }
  [void]$targets.Add([pscustomobject]@{ Id = $id; Kind = $kind; Proc = $proc.ProcessName; CmdOk = $ok; CmdKnown = $known; Cmd = $cmd })
}

$harnessId = 0
$pidPath = Join-Path $State 'harness.pid'
if (Test-Path -LiteralPath $pidPath) {
  $raw = (Get-Content -LiteralPath $pidPath -Raw).Trim()
  if ($raw -match '^\d+$') { $harnessId = [int]$raw }
}
$proxyId = Get-PortPid -port 4123
$robotId = Get-PortPid -port 4180

foreach ($p in (Get-Process -Name 'DshTray' -ErrorAction SilentlyContinue)) { Add-Target $p.Id 'tálca' '' }
foreach ($p in (Get-Process -Name 'DshWindow' -ErrorAction SilentlyContinue)) { Add-Target $p.Id 'ablak' '' }
Add-Target $harnessId 'harness' 'dsh'
Add-Target $proxyId 'proxy' 'proxy\.mjs'
Add-Target $robotId 'robot' 'server\.mjs'

if ($targets.Count -eq 0) {
  Log "nincs futó DSH-folyamat — az upgrade önmagában is lefut"
} else {
  Log ("talált folyamatok: " + (($targets | ForEach-Object { "$($_.Kind)=$($_.Id)($($_.Proc))" }) -join ', '))
}
$unknown = @($targets | Where-Object { -not $_.CmdKnown })
if ($unknown.Count -gt 0) {
  foreach ($u in $unknown) { Log "FIGYELEM: a $($u.Id) PID ($($u.Proc), $($u.Kind)) parancssora nem olvasható (CIM) — név-alapú ellenőrzés: $($u.CmdOk)" }
}
$bad = @($targets | Where-Object { -not $_.CmdOk })
if ($bad.Count -gt 0) {
  foreach ($b in $bad) { Log "HIBA: a $($b.Id) PID ($($b.Proc), $($b.Kind)) parancssora nem egyezik — NEM állítom le." }
  Log "Állj meg: ellenőrizd kézzel (Get-CimInstance Win32_Process -Filter \"ProcessId=<pid>\")."
  exit 3
}

if ($DryRun) {
  Log 'DRY-RUN — a lépések:'
  $targets | ForEach-Object { Log ("  leállítanám: {0} = {1} ({2})" -f $_.Kind, $_.Id, $_.Proc) }
  Log ("  majd: {0}" -f $Upgrade)
  if (-not $KeepStopped) { Log ("  végül: {0} újraindítása" -f $TrayExe) }
  exit 0
}

$status = 'running'
$upgradeExit = -999
try {
  # --- 3) leállítás sorrendben --------------------------------------
  foreach ($kind in @('tálca', 'ablak', 'harness', 'proxy', 'robot')) {
    foreach ($t in @($targets | Where-Object { $_.Kind -eq $kind })) {
      if (-not (Get-Process -Id $t.Id -ErrorAction SilentlyContinue)) {
        Log "  már nem él: $($t.Kind) PID $($t.Id)"
        continue
      }
      Log "leállítás: $($t.Kind) -> PID $($t.Id) ($($t.Proc))"
      try { Stop-Process -Id $t.Id -Force -ErrorAction Stop }
      catch { Log "  (nem sikerült: $($_.Exception.Message))" }
      $deadline = (Get-Date).AddSeconds(10)
      while ((Get-Process -Id $t.Id -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 200
      }
      if (Get-Process -Id $t.Id -ErrorAction SilentlyContinue) { Log "  FIGYELEM: a PID $($t.Id) még él." }
    }
    Start-Sleep -Milliseconds 500
  }

  # --- 4) upgrade ----------------------------------------------------
  Log "upgrade indítása: $Upgrade"
  & powershell -NoProfile -ExecutionPolicy Bypass -File $Upgrade -Repo $Repo
  $upgradeExit = $LASTEXITCODE
  Log "upgrade exit: $upgradeExit"
  if ($upgradeExit -eq 0) { $status = 'ok' } else { $status = "upgrade-failed-$upgradeExit" }
} catch {
  $status = 'exception'
  Log "HIBA: $($_.Exception.Message)"
} finally {
  # --- 5) tálca vissza (bármi történt) ------------------------------
  if ($KeepStopped) {
    Log "-KeepStopped: a tálca nem indul újra. Indítás: $TrayExe"
  } elseif (Test-Path -LiteralPath $TrayExe) {
    Log "tálca újraindítása: $TrayExe"
    try {
      Start-Process -FilePath $TrayExe -WorkingDirectory $Repo
      Start-Sleep -Seconds 6
      $tray = Get-Process -Name 'DshTray' -ErrorAction SilentlyContinue
      if ($tray) { Log "tálca fut: PID $($tray[0].Id)" } else { Log "FIGYELEM: a tálca nem indult el — indítsd kézzel: $TrayExe" }
    } catch { Log "FIGYELEM: a tálca indítása nem sikerült: $($_.Exception.Message)" }
  } else {
    Log "FIGYELEM: nincs $TrayExe"
  }

  try {
    $payload = [ordered]@{
      when = (Get-Date).ToString('o')
      status = $status
      upgradeExit = $upgradeExit
      stoppedPids = @($targets | ForEach-Object { "$($_.Kind):$($_.Id)" })
      dryRun = [bool]$DryRun
    } | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($Marker, $payload, (New-Object System.Text.UTF8Encoding($false)))
    Log "állapotjelző: $Marker ($status)"
  } catch { }

  Log 'Visszaállítás, ha kell: npm i -g @deepseek-ai/dsh@0.1.5-rc.3, majd a junctionök törlése'
  Log '  és a ~\.dsh\backups\pre-0.2.2-<időbélyeg> tartalmának visszamásolása.'
  Log "napló: $LogPath"
}
