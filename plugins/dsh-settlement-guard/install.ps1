<#
.SYNOPSIS
  A dsh-settlement-guard telepítése (junction + agent-preset bejegyzés).

.DESCRIPTION
  A plugin azt akadályozza meg, hogy a háttér-ágens LEZÁRÁSI KÖZLÉSE a kör
  válasza legyen. Mért eset (2026-11-30 05:30Z, L12 „Chatbot működése és
  biztonsága”, session-527f92d1): a szülő a 42. lépésben elkészítette a teljes
  választ, majd a SAJÁT `interrupt_agent` hívásaival leállította a gyerekeit; a
  lezárási közlések user-üzenetként a következő lépésbe kerültek, a 43. lépés
  assistant-üzenete pedig ez lett: „A leállítás megtörtént, a háttér-ágens nem
  végzett további munkát. …” — a felhasználó ezt látta válaszként, és azt írta:
  „nem kaptam választ”.

  A telepítés ugyanaz a bizonyított út, mint a dsh-rule-guard / dsh-browser /
  dsh-sandbox-sentinel esetében:
    1) junction:  ~\.dsh\profiles\node_modules\dsh-settlement-guard -> ez a mappa
    2) preset:    `- id: settlement-guard` bejegyzés a
                  ~\.dsh\.agent-presets\standard-free\agent.cordis.yml végére
    3) ellenőrzés: node tools\check-settlement-guard.mjs

  FONTOS: a preset BOOT-időben töltődik, ezért a plugin a KÖVETKEZŐ
  Harness-indításnál lép életbe. A futó Harness-t tilos újraindítani
  (AGENTS.md 1.5) — a felhasználó indítja újra a tálcáról, amikor nem fut munka.

  A ~\.dsh a DSH sandboxján kívül van, ezért NORMÁL PowerShell-ablakból futtasd.

.EXAMPLE
  .\install.ps1            # telepítés (nem indít újra semmit)
  .\install.ps1 -Check     # száraz ellenőrzés
  .\install.ps1 -Remove    # eltávolítás
#>
[CmdletBinding()]
param(
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$Preset = 'standard-free',
  [switch]$Remove,
  [switch]$Check
)

$ErrorActionPreference = 'Stop'
$pluginDir = $PSScriptRoot
$pluginName = 'dsh-settlement-guard'
$modulesDir = Join-Path $DshHome 'profiles\node_modules'
$junction = Join-Path $modulesDir $pluginName
$presetFile = Join-Path $DshHome ".agent-presets\$Preset\agent.cordis.yml"
$checker = Join-Path (Split-Path (Split-Path $pluginDir -Parent) -Parent) 'tools\check-settlement-guard.mjs'
$logFile = Join-Path $DshHome 'settlement-guard.log'

$encoding = if ($PSVersionTable.PSVersion.Major -ge 6) { 'utf8NoBOM' } else { 'UTF8' }

function Step($text) { Write-Host "==> $text" -ForegroundColor Cyan }

# --- száraz ellenőrzés --------------------------------------------------------
if ($Check) {
  Step 'Ellenőrzés (nem ír semmit)'
  Write-Host ("  plugin mappa:      {0} [{1}]" -f $pluginDir, (Test-Path $pluginDir))
  Write-Host ("  lib/index.js:      {0}" -f (Test-Path (Join-Path $pluginDir 'lib\index.js')))
  Write-Host ("  junction:          {0} [{1}]" -f $junction, (Test-Path $junction))
  Write-Host ("  preset fájl:       {0} [{1}]" -f $presetFile, (Test-Path $presetFile))
  if (Test-Path $presetFile) {
    $has = (Get-Content $presetFile -Raw) -match [regex]::Escape($pluginName)
    Write-Host ("  preset-bejegyzés:  {0}" -f $has)
  }
  if (Test-Path $logFile) {
    $lines = (Get-Content $logFile -ErrorAction SilentlyContinue | Measure-Object -Line).Lines
    Write-Host ("  napló:             {0} sor" -f $lines)
  }
  if (Test-Path $checker) {
    & node $checker --verbose
    Write-Host ("  check-verdict:     exit {0}" -f $LASTEXITCODE)
  }
  return
}

if (-not (Test-Path $presetFile)) { throw "Nem találom a preset fájlt: $presetFile" }

# --- eltávolítás ---------------------------------------------------------------
if ($Remove) {
  Step 'Eltávolítás'
  if (Test-Path $junction) {
    # junction: a célmappát NEM törli, csak a linket
    [System.IO.Directory]::Delete($junction, $false)
    Write-Host "  junction törölve: $junction"
  }
  $backup = "$presetFile.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item $presetFile $backup -Force
  $kept = New-Object System.Collections.Generic.List[string]
  $skip = $false
  foreach ($line in (Get-Content $presetFile)) {
    if ($line -match 'HÁTTÉR-ÁGENS LEZÁRÁSI KÖZLÉS ŐR') { $skip = $true; continue }
    if ($skip) {
      if ($line -match '^\s*#' -or $line -match '^\s*$') { continue }
      if ($line -match '^\s*-\s+id:\s*settlement-guard') { continue }
      if ($line -match '^\s+name:\s*dsh-settlement-guard') { $skip = $false; continue }
    }
    $kept.Add($line)
  }
  Set-Content -Path $presetFile -Value $kept -Encoding $encoding
  Write-Host "  preset frissítve (mentés: $backup)"
  exit 0
}

# --- 1) junction --------------------------------------------------------------
Step "Junction: $junction"
if (-not (Test-Path $modulesDir)) { New-Item -ItemType Directory -Force -Path $modulesDir | Out-Null }
if (Test-Path $junction) {
  Write-Host '  már létezik'
} else {
  New-Item -ItemType Junction -Path $junction -Target $pluginDir | Out-Null
  Write-Host '  létrehozva'
}

# --- 2) preset bejegyzés -------------------------------------------------------
Step 'Agent-preset bejegyzés'
$current = Get-Content $presetFile -Raw
if ($current -match [regex]::Escape($pluginName)) {
  Write-Host '  a bejegyzés már benne van'
} else {
  $backup = "$presetFile.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item $presetFile $backup -Force
  Write-Host "  mentés: $backup"
  $entry = @'

# ── HÁTTÉR-ÁGENS LEZÁRÁSI KÖZLÉS ŐR (2026-11-30) ───────────────────────────
# A szülő SAJÁT `interrupt_agent` kérése miatti lezárási közlés eddig a kör
# KÖVETKEZŐ lépésébe került user-üzenetként, a modell „válaszolt” rá, és ez
# lett a látható válasz a valódi válasz helyett (mért: 2026-11-30 05:30Z,
# L12 session-527f92d1 — „nem kaptam választ”). A plugin a `agent/pre-step`
# vízesésben üresen indítja az ilyen lépést, így a kör a valódi válasszal zárul.
# Elnyelés naplója: ~\.dsh\settlement-guard.log
# Ellenőrzés: node tools\check-settlement-guard.mjs
- id: settlement-guard
  name: dsh-settlement-guard
'@
  Add-Content -Path $presetFile -Value $entry -Encoding $encoding
  Write-Host '  bejegyzés hozzáfűzve'
}

# --- 3) ellenőrzés -------------------------------------------------------------
Step 'Ellenőrzés'
$ok = $true
if (-not (Test-Path $junction)) { Write-Host '  HIBA: nincs junction' -ForegroundColor Red; $ok = $false }
if (-not (Test-Path (Join-Path $junction 'lib\index.js'))) { Write-Host '  HIBA: a junction nem a plugint látja' -ForegroundColor Red; $ok = $false }
if (-not ((Get-Content $presetFile -Raw) -match [regex]::Escape($pluginName))) { Write-Host '  HIBA: nincs preset-bejegyzés' -ForegroundColor Red; $ok = $false }
if (Test-Path $checker) {
  & node $checker
  if ($LASTEXITCODE -ne 0) { Write-Host '  HIBA: a check-settlement-guard nem zöld' -ForegroundColor Red; $ok = $false }
} else {
  Write-Host '  (az ellenőrző nem futatható: hiányzó node vagy tools\check-settlement-guard.mjs)'
}

# --- 4) aktiválás --------------------------------------------------------------
Write-Host ''
if ($ok) {
  Write-Host 'Kész. A plugin a KÖVETKEZŐ Harness-indításnál lép életbe.' -ForegroundColor Green
} else {
  Write-Host 'A telepítés hiányos — javítsd a fenti hibákat.' -ForegroundColor Red
}
Write-Host 'Aktiválás (a felhasználó kattintása, AGENTS.md 1.5): tálca -> Kilépés -> ikon.'
Write-Host ("Napló: {0}" -f $logFile)
