#Requires -Version 5.1
<#
.SYNOPSIS
  A Windows DSH 0.2.2-rc.5-re emelése és rákötése a Linuxszal közös
  .dsh-shared store-ra (a Linux oldalt a linux/share-history.py prepare készíti).

.DESCRIPTION
  A Windows sessionjei v3-asak, a Linuxé v4-esek; a 0.2.2 mindkettőt olvassa,
  a 0.1.5 viszont a v4-et nem. Ez a script:
    1) ellenőrzi a közös store-t és a futó natív DSH-t,
    2) menti a ~\.dsh fontos részeit,
    3) telepíti a @deepseek-ai/dsh@0.2.2-rc.5-öt,
    4) a sessions/storages/attachments könyvtárakat a közös store-ra cseréli,
    5) létrehozza a C:\mnt\fagylalt junctiont (a Linux /mnt/fagylalt/... utak),
    6) a web profilt a 0.2.2-es saját profilra állítja (host-insertek, preset,
       plugin-junctionök), és a home patch-et is átveszi,
    7) a régi beállításokat megtartja (az agent-presets szekciót a 0.2.2 nem
       olvassa, ezért csak figyelmeztet).

  A natív tálca/ablak (bin\DshTray.exe, DshWindow.exe) változatlan; az új
  engine a következő tálca-indításnál lép életbe. A Harness-t ez a script NEM
  állítja le (AGENTS.md 1.5): előbb a felhasználó zárja be a tálcáról.

.PARAMETER Repo
  A repó útja Windowson. Alap: D:\Szerver\Deepseek Harness

.PARAMETER DshHome
  A Windows DSH háza. Alap: $env:USERPROFILE\.dsh

.PARAMETER SkipBackup
  Nem készít teljes .dsh-mentést (csak a szükséges fájlokat).

.PARAMETER Force
  Akkor is továbbmegy, ha úgy tűnik, fut a DSH (a sessionök megszakadhatnak).
#>
[CmdletBinding()]
param(
  [string]$Repo = 'D:\Szerver\Deepseek Harness',
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [switch]$SkipBackup,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$engineVersion = '0.2.2-rc.5'
$shared = Join-Path $Repo '.dsh-shared'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $DshHome "backups\pre-0.2.2-$stamp"

function Write-Step([string]$text) { Write-Host "[windows-0.2.2] $text" -ForegroundColor Cyan }
function Fail([string]$text) { Write-Host "[windows-0.2.2] HIBA: $text" -ForegroundColor Red; exit 2 }

# --- 0) előfeltételek -----------------------------------------------------
Write-Step "előfeltételek ellenőrzése"
if (-not (Test-Path -LiteralPath $Repo)) { Fail "nincs ilyen repó: $Repo" }
if (-not (Test-Path -LiteralPath $DshHome)) { Fail "nincs ilyen DSH-ház: $DshHome" }
if (-not (Test-Path -LiteralPath (Join-Path $shared 'storages\workspace.json'))) {
  Fail "nincs kész közös store: $shared. Előbb Linuxon: python3 linux/share-history.py prepare"
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "nincs node a PATH-on" }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail "nincs npm a PATH-on" }

$running = @(Get-Process -Name 'DshTray','DshWindow' -ErrorAction SilentlyContinue)
if ($running.Count -gt 0 -and -not $Force) {
  Write-Host "Futó natív DSH-folyamat: $($running | ForEach-Object { $_.Id })" -ForegroundColor Yellow
  Fail "zárd be a tálcáról a DSH-t (Kilépés), majd futtasd újra; vagy -Force"
}

# --- 1) mentés ------------------------------------------------------------
if (-not $SkipBackup) {
  Write-Step "mentés: $backup"
  New-Item -ItemType Directory -Path $backup -Force | Out-Null
  foreach ($name in @('settings.yaml','.credentials.yaml','cordis.patch.yml','.agent-presets','profiles','storages')) {
    $src = Join-Path $DshHome $name
    if (Test-Path -LiteralPath $src) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $backup $name) -Recurse -Force
    }
  }
  Write-Host "  a mentés kész (a sessions/attachments a közös store-ban van)."
}

# --- 2) 0.2.2 telepítése --------------------------------------------------
Write-Step "engine telepítése: @deepseek-ai/dsh@$engineVersion"
& npm install -g "@deepseek-ai/dsh@$engineVersion"
if ($LASTEXITCODE -ne 0) { Fail "az npm install sikertelen (exit $LASTEXITCODE)" }
$version = (& dsh --version 2>&1 | Out-String).Trim()
Write-Host "  dsh --version: $version"
if ($version -notmatch '0\.2\.2') {
  Write-Host "  FIGYELEM: a dsh --version nem 0.2.2-t mutat; ellenőrizd a PATH-ot." -ForegroundColor Yellow
}

# --- 2b) engine-feloldás a NATÍV TÁLCÁHOZ --------------------------------
# MÉRT CSAPDA (2026-12-08): a tálca NEM a globális npm-telepítést indítja, hanem
# a `FindDshBin()`-nel egy npx-cache bin.js-t (src\DshTray.cs:642–661), illetve a
# `state\tray-config.json` `dshBin` mezőjét. A fenti `npm install -g` önmagában
# tehát NEM lépne életbe: a tálca továbbra is a régi engine-t indítaná — csendben.
#
# MÉRT HIBA (2026-12-08 13:06, első futtatás): az `npx --yes pkg@ver --version`
# „melegítés” NEM hozott létre új npx-cache bejegyzést (a globális telepítést
# futtatta), ezért a legfrissebb-mtime szerinti feloldás a régi 0.1.5-öt adta, és
# a szkript helyesen megállt. Ezért a feloldás most VERZIÓ-TUDATOS:
#   (a) jelöltek: globális npm root + az összes npx-cache bejegyzés,
#   (b) választás: a célverziót adó jelölt (a legfrissebb mtime-mal) — ha ilyen
#       nincs, Fail (nem esünk vissza csendben régi engine-re),
#   (c) a győztest beírjuk a tray-config.json `dshBin` mezőjébe (BOM nélkül).
Write-Step "engine-feloldás a tálcához (verzió-tudatos: globális + npx-cache)"

$candidates = New-Object System.Collections.ArrayList
function Add-Candidate([string]$binPath, [string]$origin) {
  if (-not $binPath) { return }
  if (-not (Test-Path -LiteralPath $binPath)) { return }
  $pkgDir = Split-Path (Split-Path $binPath -Parent) -Parent
  $pkgJson = Join-Path $pkgDir 'package.json'
  $ver = '?'
  if (Test-Path -LiteralPath $pkgJson) {
    try { $ver = (Get-Content -LiteralPath $pkgJson -Raw | ConvertFrom-Json).version } catch { $ver = '?' }
  }
  [void]$candidates.Add([pscustomobject]@{
      Path = $binPath
      Version = $ver
      Origin = $origin
      Stamp = (Get-Item -LiteralPath $binPath).LastWriteTimeUtc
    })
}

$globalRoot = ''
try { $globalRoot = ((& npm root -g 2>$null | Out-String).Trim()) } catch { }
if ($globalRoot) { Add-Candidate (Join-Path $globalRoot '@deepseek-ai\dsh\lib\bin.js') 'globális' }

$npxCache = Join-Path $env:LOCALAPPDATA 'npm-cache\_npx'
if (Test-Path -LiteralPath $npxCache) {
  foreach ($dir in Get-ChildItem -LiteralPath $npxCache -Directory) {
    Add-Candidate (Join-Path $dir.FullName 'node_modules\@deepseek-ai\dsh\lib\bin.js') ('npx-cache/' + $dir.Name)
  }
}
if ($candidates.Count -eq 0) { Fail 'nem található dsh bin.js (sem npx-cache, sem globális npm)' }

Write-Host '  jelöltek:'
foreach ($c in $candidates) {
  Write-Host ('    {0,-12} {1,-22} {2}  {3}' -f $c.Version, $c.Origin, $c.Stamp.ToString('yyyy-MM-dd HH:mm'), $c.Path)
}

$matching = @($candidates | Where-Object { $_.Version -match '^0\.2\.2' } | Sort-Object Stamp -Descending)
if ($matching.Count -gt 0) {
  $best = $matching[0].Path
  $resolvedVersion = $matching[0].Version
  $origin = $matching[0].Origin
} else {
  $newest = @($candidates | Sort-Object Stamp -Descending)[0]
  Fail ("egyik jelölt sem $engineVersion (legfrissebb: $($newest.Version) — $($newest.Origin)). " +
    "A tálca ezt indítaná, ezért megállok. Telepítés: npm install -g @deepseek-ai/dsh@$engineVersion")
}
Write-Host "  feloldott engine: $resolvedVersion ($origin)"
Write-Host "  feloldott bin.js: $best"

# A tálca a saját állapotkönyvtárába írja a tray-config.json-t (Windows-on a repó state\ mappája).
$trayCfg = Join-Path (Join-Path $Repo 'state') 'tray-config.json'
if (Test-Path -LiteralPath $trayCfg) {
  Copy-Item -LiteralPath $trayCfg -Destination "$trayCfg.bak-$stamp" -Force
  $cfg = Get-Content -LiteralPath $trayCfg -Raw | ConvertFrom-Json
  $cfg.dshBin = $best
  $out = $cfg | ConvertTo-Json -Depth 5
  # BOM nélkül: a tálca TinyJson olvasója nem vár BOM-ot.
  [System.IO.File]::WriteAllText($trayCfg, $out, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "  tray-config.json dshBin <- $best"
} else {
  Write-Host "  FIGYELEM: nincs $trayCfg — az npx-cache sorrend dönt (a tálca a legfrissebbet indítja)." -ForegroundColor Yellow
}

# --- 2c) a helyi attachments/storages pótlása a store-ba -------------------
# A junction csere után a `~\.dsh\attachments` és `storages` MÁR a store-t mutatja,
# ezért ami a `prepare` óta helyben keletkezett (pl. új csatolmány-kép), az csak
# akkor marad látható, ha előbb átmásoljuk. MÉRT ESET (2026-12-08): 2 új
# csatolmány-fájl hiányzott a store-ból a beszúrás előtt. A robocopy csak
# MÁSOL (nincs /MIR, nincs törlés), ezért ismételhető és veszteségmentes.
Write-Step "helyi attachments/storages pótlása a közös store-ba (csak másolás)"
foreach ($name in @('attachments', 'storages')) {
  $src = Join-Path $DshHome $name
  $dst = Join-Path $shared $name
  if (-not (Test-Path -LiteralPath $src)) { continue }
  if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
  if ((Get-Item -LiteralPath $src -Force).LinkType -eq 'Junction') {
    Write-Host "  ${name}: már junction a store-ra — nincs mit pótolni"
    continue
  }
  robocopy $src $dst /E /XC /XN /XO /NFL /NDL /NJH /NJS /NP | Out-Null
  $code = $LASTEXITCODE
  if ($code -ge 8) { Fail "a robocopy hibás ($name, exit $code)" }
  $count = (Get-ChildItem -LiteralPath $dst -Recurse -File -ErrorAction SilentlyContinue | Measure-Object).Count
  Write-Host "  ${name}: egyesítve a store-ba (most $count fájl a store-ban)"
}

# --- 3) junctionök a közös store-ra --------------------------------------
Write-Step "sessions/storages/attachments -> közös store"
foreach ($name in @('sessions','storages','attachments')) {
  $local = Join-Path $DshHome $name
  $target = Join-Path $shared $name
  if (-not (Test-Path -LiteralPath $target)) { New-Item -ItemType Directory -Path $target -Force | Out-Null }
  $item = Get-Item -LiteralPath $local -Force -ErrorAction SilentlyContinue
  if ($item -and $item.LinkType -eq 'Junction') {
    if ($item.Target -ne $target) { Fail "$local már más helyre mutató junction: $($item.Target)" }
    Write-Host "  ${name}: már junction"
    continue
  }
  if (Test-Path -LiteralPath $local) {
    $saved = Join-Path $backup $name
    if (-not (Test-Path -LiteralPath $saved)) {
      New-Item -ItemType Directory -Path (Split-Path $saved) -Force | Out-Null
      Move-Item -LiteralPath $local -Destination $saved
    } else {
      # A mentés már létezik (pl. kétszer futtattad): NEM töröljük a helyi
      # könyvtárat, hanem félretesszük — a projekt lomtár-szabálya szerint
      # (visszaállítható marad).
      $aside = "$local.old-$stamp"
      Move-Item -LiteralPath $local -Destination $aside
      Write-Host "  FIGYELEM: $name félretéve (a mentés már létezett): $aside" -ForegroundColor Yellow
    }
  }
  New-Item -ItemType Junction -Path $local -Target $target | Out-Null
  Write-Host "  $name -> $target"
}

# --- 4) C:\mnt\fagylalt junction (Linux /mnt/fagylalt utak) --------------
Write-Step "C:\mnt\fagylalt junction (Linux /mnt/fagylalt/... utakhoz)"
$mnt = 'C:\mnt'
$fagylalt = Join-Path $mnt 'fagylalt'
New-Item -ItemType Directory -Path $mnt -Force | Out-Null
$existing = Get-Item -LiteralPath $fagylalt -Force -ErrorAction SilentlyContinue
if ($existing -and $existing.LinkType -eq 'Junction') {
  Write-Host "  már junction: $($existing.Target)"
} elseif ($existing) {
  Write-Host "  FIGYELEM: a $fagylalt létezik, de nem junction; hagyd ki vagy nevezd át." -ForegroundColor Yellow
} else {
  New-Item -ItemType Junction -Path $fagylalt -Target 'D:\' | Out-Null
  Write-Host "  $fagylalt -> D:\"
}

# --- 5) web profil a 0.2.2-es saját profilra -----------------------------
Write-Step "web profil 0.2.2-es összeállítása"
$profileDir = Join-Path $DshHome 'profiles\web'
$profileBackup = Join-Path $backup 'profiles-web'
if (Test-Path -LiteralPath $profileDir) {
  New-Item -ItemType Directory -Path (Split-Path $profileBackup) -Force | Out-Null
  Copy-Item -LiteralPath $profileDir -Destination $profileBackup -Recurse -Force
}
New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
foreach ($pair in @(
  @('cordis.patch.yml', (Join-Path $Repo 'linux\profile\dsh.patch.yml')),
  @('package.json', (Join-Path $Repo 'linux\profile\package.json')),
  @('pnpm-workspace.yaml', (Join-Path $Repo 'linux\profile\pnpm-workspace.yaml'))
)) {
  $dest = Join-Path $profileDir $pair[0]
  if (-not (Test-Path -LiteralPath $pair[1])) { Fail "hiányzó forrás: $($pair[1])" }
  Copy-Item -LiteralPath $pair[1] -Destination $dest -Force
  Write-Host "  $($pair[0]) <- $($pair[1])"
}
if (Test-Path -LiteralPath (Join-Path $profileDir 'cordis.yml')) {
  Remove-Item -LiteralPath (Join-Path $profileDir 'cordis.yml') -Force
}

# A saját pluginok junctionjei a profiles\node_modules alá (a Linux-os
# symlinkek nem használhatók Windowson).
$modules = Join-Path $DshHome 'profiles\node_modules'
New-Item -ItemType Directory -Path $modules -Force | Out-Null
Get-ChildItem -LiteralPath (Join-Path $Repo 'plugins') -Directory | ForEach-Object {
  $plugin = $_.FullName
  $package = Join-Path $plugin 'package.json'
  if (-not (Test-Path -LiteralPath $package)) { return }
  $name = (Get-Content -LiteralPath $package -Raw | ConvertFrom-Json).name
  if (-not $name) { $name = $_.Name }
  $link = Join-Path $modules $name
  $item = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
  if ($item) {
    if ($item.LinkType -eq 'Junction' -and $item.Target -eq $plugin) { return }
    if ($item.LinkType -eq 'Junction') { Remove-Item -LiteralPath $link -Force }
    else { return }  # valódi npm-csomagot nem írunk felül
  }
  New-Item -ItemType Junction -Path $link -Target $plugin | Out-Null
  Write-Host "  plugin: $name -> $plugin"
}

# --- 6) home patch (standard-free preset) --------------------------------
Write-Step "home patch (standard-free preset)"
$homeSource = Join-Path $Repo 'linux\profile\home.patch.yml'
$homeDest = Join-Path $DshHome 'cordis.patch.yml'
if (Test-Path -LiteralPath $homeDest) {
  Copy-Item -LiteralPath $homeDest -Destination (Join-Path $backup 'cordis.patch.yml.homepre') -Force
}
if (Test-Path -LiteralPath $homeSource) {
  Copy-Item -LiteralPath $homeSource -Destination $homeDest -Force
  Write-Host "  $homeDest <- $homeSource"
} else {
  Write-Host "  FIGYELEM: nincs $homeSource; a preset-deklaráció kézzel kell." -ForegroundColor Yellow
}

# --- 7) settings: agent-presets figyelmeztetés ---------------------------
$settings = Join-Path $DshHome 'settings.yaml'
if (Test-Path -LiteralPath $settings) {
  $matches = Select-String -LiteralPath $settings -Pattern '^agent-presets:' -ErrorAction SilentlyContinue
  if ($matches) {
    Write-Host "  FIGYELEM: a settings.yaml tartalmaz agent-presets szekciót (sor: $($matches[0].LineNumber))." -ForegroundColor Yellow
    Write-Host "  A 0.2.2 ezt már nem olvassa; a standard-free a home patch-ből jön. Nem módosítottam." -ForegroundColor Yellow
  }
}

# --- 8) ellenőrzés -------------------------------------------------------
Write-Step "ellenőrzés"
Write-Host "  shared workspace.json: $(Test-Path -LiteralPath (Join-Path $shared 'storages\workspace.json'))"
Write-Host "  sessions junction: $((Get-Item -LiteralPath (Join-Path $DshHome 'sessions') -Force).LinkType)"
Write-Host "  C:\mnt\fagylalt: $(Test-Path -LiteralPath $fagylalt)"
Write-Host "  dsh engine: $version"
Write-Host ""
Write-Host "KÉSZ. A natív tálcát indítsd újra (a 0.2.2 a következő tálca-indításnál él)." -ForegroundColor Green
Write-Host "Ha valami elromlik, a mentés: $backup"
Write-Host "Visszaállítás: npm i -g @deepseek-ai/dsh@0.1.5-rc.3; majd a junctionök törlése és a mentett sessions/storages/attachments visszamásolása."
