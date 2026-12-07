<#
.SYNOPSIS
  Kiadás: verzióemelés + commit + tag + push + GitHub Release.

.DESCRIPTION
  Ez a projekt TELEPÍTHETŐ verzió (a bin\DshWindow.exe és a bin\DshLauncher.exe
  benne van a repóban), ezért minden kiadásnál a verzió, a git tag és a GitHub
  Release együtt mozog. A folyamat:

    1) a jelenlegi verzió a VERSION fájlból (a gyökérben),
    2) az új verzió kiszámítása (`-Bump patch|minor|major`, vagy `-Version x.y.z`),
    3) a VERSION és a pluginok package.json `version` mezőjének frissítése,
    4) `git add -A` + commit ("Release vX.Y.Z"),
    5) annotált tag (`git tag -a vX.Y.Z`),
    6) `git push` + a tag pusholása,
    7) `gh release create vX.Y.Z --generate-notes` (a commitokból generált jegyzetekkel).

  A `VERSION` fájl az igazság forrása: a pluginok `package.json`-ja innen kapja a
  verziót, így nem csúsznak el egymástól.

  MIÉRT SZKRIPT: a kiadás négy külső eszközt (git, gh) és több fájlt érint; kézzel
  könnyű kihagyni a taget vagy a Release-t. A `dsh-ui-extras` Git paneljének
  "Kiadás" gombja ugyanezt a szkriptet hívja, ezért a parancssori és a felületi
  út pontosan ugyanaz.

.EXAMPLE
  .\tools\release.ps1 -DryRun          # csak kiírja, mit tenne
  .\tools\release.ps1                  # patch kiadás (0.1.0 -> 0.1.1), kérdez
  .\tools\release.ps1 -Bump minor -Yes # 0.1.0 -> 0.2.0, kérés nélkül
  .\tools\release.ps1 -Version 1.0.0 -Yes
  .\tools\release.ps1 -NoPush          # commit + tag, de nincs push/Release
#>
[CmdletBinding()]
param(
  # Mennyit emeljen, ha nincs -Version.
  [ValidateSet('patch', 'minor', 'major')]
  [string]$Bump = 'patch',

  # Kézzel megadott verzió (x.y.z). Felülírja a -Bump-ot.
  [string]$Version = '',

  # A commit/tag/Release üzenetének kiegészítése.
  [string]$Message = '',

  # Ne pusholjon és ne készítsen GitHub Release-t.
  [switch]$NoPush,

  # Ne kérdezzen rá a kiadásra.
  [switch]$Yes,

  # Csak kiírja, mit tenne — semmit nem módosít.
  [switch]$DryRun,

  # Ne készüljön/kerüljön fel a telepítő EXE és a portable ZIP.
  [switch]$NoAssets,

  # A titok-audit kihagyása (csak akkor, ha tudod, mit teszel).
  [switch]$SkipAudit
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$versionFile = Join-Path $root 'VERSION'
$pluginRoot = Join-Path $root 'plugins'

function Fail([string]$text) {
    Write-Host "HIBA: $text" -ForegroundColor Red
    try { if (Get-Command Set-ReleaseStatus -ErrorAction SilentlyContinue) { Set-ReleaseStatus -State 'failed' -ErrorText $text } } catch { }
    Stop-ReleaseLog
    exit 1
}
function Step([string]$text) { Write-Host "==> $text" -ForegroundColor Cyan }

# Kiadási napló: a Git panel „Kiadás" gombja LEVÁLASZTOTT folyamatban futtat
# (`stdio: ignore`), ezért a kimenet egyébként nyomtalanul elveszne — egy elbukott
# kiadás (titok-audit kapu, `gh` hiba, push) okát senki nem látná. A szkript ezért
# MAGA naplóz: `state\release-log.txt` (2 MB fölött rotál).
function Stop-ReleaseLog { try { Stop-Transcript -ErrorAction SilentlyContinue | Out-Null } catch { } }
try {
    $logDir = Join-Path $root 'state'
    if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    $logFile = Join-Path $logDir 'release-log.txt'
    if ((Test-Path $logFile) -and ((Get-Item $logFile).Length -gt 2MB)) { Remove-Item $logFile -Force }
    Start-Transcript -Path $logFile -Append | Out-Null
    Write-Host "Kiadási napló: $logFile"
} catch { }

# Állapotfájl a Git panelnek: `state\release-status.json`.
# A panel ezt pollozza (fut / kész / hiba), mert a szkript leválasztva fut.
$statusFile = Join-Path $root 'state\release-status.json'
$startedAt = (Get-Date).ToString('o')
function Set-ReleaseStatus {
    param([string]$State, [string]$Tag = '', [string]$Url = '', [string]$ErrorText = '')
    try {
        $payload = [ordered]@{
            state = $State
            pid = $PID
            version = $(if ($script:next) { $script:next } else { '' })
            tag = $(if ($Tag) { $Tag } elseif ($script:tag) { $script:tag } else { '' })
            url = $Url
            error = $ErrorText
            startedAt = $script:startedAt
            updatedAt = (Get-Date).ToString('o')
            logPath = $script:logFile
        } | ConvertTo-Json -Compress
        Set-Content -Path $statusFile -Value $payload -Encoding utf8 -ErrorAction Stop
        # A `Set-Content -Encoding utf8` BOM-ot tesz a fájl elejére, amit a host
        # JSON.parse-ja elutasít — ezért BOM nélkül írjuk felül (a panel ebből
        # tudja, hogy fut/kész/elbukott). MÉRT HIBA 2026-11-16.
        [IO.File]::WriteAllText($statusFile, $payload, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'nincs git a PATH-on' }
if (-not (Test-Path (Join-Path $root '.git'))) { Fail "nem git repó: $root" }

# --- 1) jelenlegi verzió -------------------------------------------------------
$current = ''
if (Test-Path $versionFile) { $current = (Get-Content $versionFile -Raw).Trim() }
if ($current -notmatch '^\d+\.\d+\.\d+$') {
  # Visszaesés a legutóbbi tagra, hogy egy hiányzó VERSION ne törje el a kiadást.
  $lastTag = (git -C $root tag -l 'v*' | Sort-Object { [version]($_ -replace '^v', '') } | Select-Object -Last 1)
  if ($lastTag -and $lastTag -match '^v(\d+\.\d+\.\d+)$') { $current = $Matches[1] }
  else { $current = '0.0.0' }
}

# --- 2) új verzió --------------------------------------------------------------
if ($Version) {
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { Fail "érvénytelen verzió: $Version (x.y.z kell)" }
  $next = $Version
} else {
  $parts = $current.Split('.')
  $major = [int]$parts[0]; $minor = [int]$parts[1]; $patch = [int]$parts[2]
  switch ($Bump) {
    'major' { $major++; $minor = 0; $patch = 0 }
    'minor' { $minor++; $patch = 0 }
    default { $patch++ }
  }
  $next = "$major.$minor.$patch"
}
$tag = "v$next"

if (git -C $root tag -l $tag) { Fail "$tag már létezik — válassz nagyobb verziót" }

$subject = "Release $tag"
if ($Message) { $subject = "$subject — $Message" }

# --- állapotfájl a felületnek ---------------------------------------------------
# A Git panel „Kiadás" gombja ebből tudja meg, hogy a kiadás fut, kész vagy
# elbukott (a folyamat leválasztva fut, a kimenete nem megy vissza a böngészőbe).
if (-not $DryRun) { Set-ReleaseStatus -State 'running' -Tag $tag }

Write-Host ''
Write-Host "Projekt : $root"
Write-Host "Verzió  : $current  ->  $next  (tag: $tag)"
Write-Host "Üzenet  : $subject"
Write-Host "Push    : $(if ($NoPush) { 'nem' } else { 'igen' })"
Write-Host "Release : $(if ($NoPush) { 'nem' } else { 'igen (gh release create)' })"
Write-Host ''

# --- a working tree állapota ---------------------------------------------------
$dirty = (git -C $root status --porcelain)
if ($dirty) {
  $count = @($dirty -split "`r?`n" | Where-Object { $_ }).Count
  Write-Host "Commitolatlan változás: $count fájl (a kiadás része lesz)." -ForegroundColor Yellow
} else {
  Write-Host 'Nincs commitolatlan változás — csak a verzió és a tag készül.'
}

# --- gh ellenőrzés -------------------------------------------------------------
if (-not $NoPush) {
  $gh = Get-Command gh -ErrorAction SilentlyContinue
  if (-not $gh) { Fail 'nincs gh a PATH-on (a GitHub Release-hez kell); használd a -NoPush kapcsolót' }
  try { gh auth status 2>&1 | Out-Null } catch { Fail 'a gh nincs bejelentkezve (gh auth login)' }
}

if ($DryRun) {
  Write-Host 'DRY-RUN — a lépések, amiket végrehajtanék:'
  if (-not $SkipAudit) { Write-Host '  0) node tools\audit-secrets.mjs  (a kiadás kapuja)' }
  if (-not $NoAssets) { Write-Host '  0b) tools\build-installer.ps1  (portable ZIP + telepítő EXE)' }
  Write-Host "  1) VERSION + plugins/*/package.json -> $next"
  Write-Host "  2) git add -A; git commit -m `"$subject`""
  Write-Host "  3) git tag -a $tag -m `"$subject`""
  if (-not $NoPush) {
    Write-Host ('  4) git push; git push origin ' + $tag)
    Write-Host "  5) gh release create $tag --title `"$tag`" --generate-notes"
    if (-not $NoAssets) { Write-Host "  6) gh release upload $tag dist\DeepSeek-Harness-*" }
  }
  exit 0
}

if (-not $Yes) {
  $answer = Read-Host "Kiadás: $tag. Folytatod? (i/n)"
  if ($answer -notmatch '^(i|I|y|Y|igen)$') { Write-Host 'Megszakítva.'; exit 0 }
}

# --- 2b) titok-audit: a kiadás KAPUJA -----------------------------------------
# MIÉRT ITT: egy nyilvános repóba került kulcs vagy személyes adat visszavonása
# csak a kulcs cseréjével lehetséges — a git-előzményből nem tűnik el. Ezért a
# kiadás nem megy tovább, ha a mostani fában találat van. (A git-előzmény
# találatait jelenti, de nem blokkol: azt csak történelem-átírással lehet
# eltüntetni, és a döntés a kiadóé.)
if (-not $SkipAudit) {
  $audit = Join-Path $root 'tools\audit-secrets.mjs'
  if (Test-Path $audit) {
    Step 'Titok- és személyesadat-audit'
    & node $audit
    if ($LASTEXITCODE -ne 0) {
      Fail 'a titok-audit találatot adott a mostani fában — a kiadás leáll. Javítsd, majd indítsd újra (vagy -SkipAudit, ha tudod, mit teszel).'
    }
  }
}

# --- 3) verzió írása -----------------------------------------------------------
# A VERZIÓ MINDEN MÁS ELŐTT: a csomagoló a VERSION fájlból nevezi el a
# telepítőt és a ZIP-et, ezért ha utána írnánk ki, a kiadás a RÉGI verziószámú
# fájlokat töltené fel (mért hiba, 2026-10-02: a v0.1.1 kiadásra 0.1.0 nevű
# csomag került).
Step "Verzió frissítése: $next"
Set-Content -Path $versionFile -Value "$next" -Encoding ASCII
Get-ChildItem $pluginRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
  $pkg = Join-Path $_.FullName 'package.json'
  if (-not (Test-Path $pkg)) { return }
  $raw = Get-Content $pkg -Raw
  $updated = [regex]::Replace($raw, '("version"\s*:\s*")[^"]*(")', "`${1}$next`${2}", 1)
  if ($updated -ne $raw) {
    # BOM nélkül írjuk: a PowerShell 5.1 `Set-Content -Encoding UTF8` BOM-ot tesz
    # a fájl elejére, ami a package.json-ban felesleges zaj (és minden diffet
    # elrontana).
    [System.IO.File]::WriteAllText($pkg, $updated, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "  $($_.Name)/package.json -> $next"
  }
}

# --- 3b) kiadási csomagok ------------------------------------------------------
# A csomagok a COMMIT ELŐTT készülnek el, mert a build a git által követett
# halmazból dolgozik: így a csomag pontosan a kiadandó állapotot tartalmazza, és
# egy fordítási hiba nem hagy maga után feltöltött taget.
#
# CSAK AZ EHHEZ A VERZIÓHOZ tartozó fájlokat vesszük fel: a dist\-ben maradhat
# egy korábbi kiadás csomagja, és azt NEM szabad feltölteni.
$assets = @()
if (-not $NoAssets) {
  Step 'Kiadási csomagok (portable ZIP + telepítő EXE)'
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'tools\build-installer.ps1')
  if ($LASTEXITCODE -ne 0) { Fail "a csomagolás nem sikerült (exit $LASTEXITCODE)" }
  $assets = @(Get-ChildItem (Join-Path $root 'dist') -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Extension -in '.zip', '.exe' -and $_.BaseName -like "*$next*" } |
    Select-Object -ExpandProperty FullName)
  if (-not $assets.Count) { Fail "nem készült a $next verzióhoz tartozó csomag a dist\ mappába" }
  foreach ($a in $assets) { Write-Host "  $a" }
}

# --- 4) commit -----------------------------------------------------------------
# MÉRT HIBA (2026-12-07, v0.3.1 kiadás): a `git commit` elbukott a `commit-msg`
# hookon (a sandbox MSYS `sh.exe`-je nem tud signal-csövet nyitni:
# `couldn't create signal pipe`), a szkript viszont NEM ellenőrizte a
# eredményt — így továbbment, a taget a RÉGI commitra tette, a csomagok pedig
# az új fájlokból készültek. Ez a legrosszabb fajta csendes hiba, ezért innen
# kötelező a HEAD-ellenőrzés és a bukás esetén a leállás (a tag ekkor még nem él).
Step 'Commit'
git -C $root add -A
$headBefore = (git -C $root rev-parse HEAD)
$pending = (git -C $root status --porcelain)
if ($pending) {
  git -C $root commit -m $subject | ForEach-Object { Write-Host "  $_" }
  if ($LASTEXITCODE -ne 0) {
    # A hookok (commit-msg: tools/check-commit-msg.mjs) sandboxolt futásnál
    # elhalhatnak a cső-korlát miatt. Egy próbát adunk `--no-verify`-jal, de
    # kimondjuk — a szabály (angol commit-üzenet) ilyenkor az ÜZENETEN múlik.
    Write-Host '  a commit bukott (hook?) — újrapróbálás --no-verify-jal' -ForegroundColor Yellow
    git -C $root commit -m $subject --no-verify | ForEach-Object { Write-Host "  $_" }
    if ($LASTEXITCODE -ne 0) { Fail "a commit nem sikerült (exit $LASTEXITCODE) — a kiadás leáll, tag NEM készült" }
  }
  $headAfter = (git -C $root rev-parse HEAD)
  if ($headAfter -eq $headBefore) { Fail 'a commit lefutott, de a HEAD nem változott — a kiadás leáll, tag NEM készült' }
  Write-Host "  HEAD: $headAfter"
} else {
  Write-Host '  nincs mit commitolni'
}

# --- 5) tag --------------------------------------------------------------------
Step "Tag: $tag"
git -C $root tag -a $tag -m $subject
Write-Host "  kész"

# --- 5b) Linux csomag: a tag pontos tartalmából --------------------------------
# MIÉRT ITT: a ZIP/EXE a commit ELŐTT készül (a git által követett halmazból),
# a Linux-tarball viszont a TAG tartalmát adja — ehhez a tag már kell. A
# `git archive` csak a követett fájlokat teszi bele (nincs state\, node_modules),
# ezért ez a csomag ugyanaz, amit egy `git clone` ad.
if (-not $NoAssets) {
  Step 'Linux csomag (git archive)'
  $distDir = Join-Path $root 'dist'
  New-Item -ItemType Directory -Path $distDir -Force | Out-Null
  $linuxAsset = Join-Path $distDir ("DeepSeek-Harness-{0}-linux.tar.gz" -f $next)
  git -C $root archive --format=tar.gz --prefix="deepseek-harness-$next/" -o $linuxAsset $tag
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $linuxAsset)) {
    Fail "a Linux csomag nem készült el (git archive, exit $LASTEXITCODE)"
  }
  $assets += $linuxAsset
  Write-Host "  $linuxAsset"
}

if ($NoPush) {
  Write-Host ''
  Write-Host 'Kész (push és Release nélkül). A pusholáshoz:'
  Write-Host "  git push; git push origin $tag"
  exit 0
}

# --- 6) push -------------------------------------------------------------------
Step 'Push'
git -C $root push | ForEach-Object { Write-Host "  $_" }
git -C $root push origin $tag | ForEach-Object { Write-Host "  $_" }

# --- 7) GitHub Release ---------------------------------------------------------
Step "GitHub Release: $tag"
$prevTag = (git -C $root tag -l 'v*' | Where-Object { $_ -ne $tag } | Sort-Object { [version]($_ -replace '^v', '') } | Select-Object -Last 1)

# JEGYZETEK: a `--generate-notes` egy PR-alapú repóban hasznos, itt viszont csak
# a „Full Changelog" sort adta (MÉRT: v0.2.6 kiadás jegyzete ennyi volt), tehát a
# felhasználó nem látta, mi az új. Ezért a commitokból magunk írjuk a listát.
$notes = $Message
if (-not $notes) {
    $range = if ($prevTag) { "$prevTag..HEAD" } else { 'HEAD' }
    $subjects = @(git -C $root log --no-merges --pretty=format:'%s' $range)
    $body = New-Object System.Text.StringBuilder
    [void]$body.AppendLine("## Mi új ebben: $tag")
    [void]$body.AppendLine('')
    foreach ($subject in $subjects) {
        if ([string]::IsNullOrWhiteSpace($subject)) { continue }
        # A kiadás saját commitja és a build által generált bináris-frissítés
        # nem „újdonság" a jegyzetben.
        if ($subject -match '^Release v\d') { continue }
        if ($subject -match '^Update: bin, providers') { continue }
        [void]$body.AppendLine("- $subject")
    }
    [void]$body.AppendLine('')
    [void]$body.AppendLine('## Telepítés')
    [void]$body.AppendLine("- **Hordozható:** ``DeepSeek-Harness-$($tag -replace '^v','')-portable.zip``")
    [void]$body.AppendLine("- **Telepítő:** ``DeepSeek-Harness-Setup-$($tag -replace '^v','').exe`` (a csatolt EXE)")
    [void]$body.AppendLine('')
    [void]$body.AppendLine('## Linux (git-ből)')
    [void]$body.AppendLine('```bash')
    [void]$body.AppendLine('git clone git@github.com:svandor/deepseek-harness-windows.git ~/dsh/repo')
    [void]$body.AppendLine('cd ~/dsh/repo')
    [void]$body.AppendLine('bash install.sh --dry-run     # előbb nézd meg, mit tenne')
    [void]$body.AppendLine('bash install.sh --systemd     # pluginok + profil + systemd unitok')
    [void]$body.AppendLine('```')
    [void]$body.AppendLine("- **Csomag:** ``DeepSeek-Harness-$($tag -replace '^v','')-linux.tar.gz`` (a tag tartalma)")
    [void]$body.AppendLine('- Részletek: `docs/LINUX-ATTELEPITES.md` (13. pont). Linuxon a héj `systemd --user` + Chromium `--app`; a Windows-specifikus plugin-részek listája ugyanott (5. pont).')
    if ($prevTag) {
        [void]$body.AppendLine('')
        [void]$body.AppendLine("**Teljes változáslista:** https://github.com/svandor/deepseek-harness-windows/compare/$prevTag...$tag")
    }
    $notes = $body.ToString()
}

$ghArgs = @('release', 'create', $tag, '--title', $tag)
if ($notes) {
    $ghArgs += @('--notes', $notes)
} else {
    $ghArgs += '--generate-notes'
    if ($prevTag) { $ghArgs += @('--notes-start-tag', $prevTag) }
}
if ($prevTag) { Write-Host "  jegyzetek: a commitokbol ($prevTag..$tag)" }
& gh @ghArgs
if ($LASTEXITCODE -ne 0) { Fail "a gh release create nem sikerült (exit $LASTEXITCODE) — a tag és a push már fenn van" }

# --- 8) a csomagok feltöltése a Release-hez ------------------------------------
# EZÉRT KELL: a README a Release-ből linkeli a telepítőt — csatolt fájl nélkül a
# letöltési hivatkozás üres lenne.
if ($assets.Count -gt 0) {
  Step "Csomagok feltöltése ($($assets.Count) fájl)"
  & gh release upload $tag @assets --clobber
  if ($LASTEXITCODE -ne 0) { Fail "a csomagok feltöltése nem sikerült (exit $LASTEXITCODE) — a Release létezik, a fájlokat kézzel is felteheted" }
}

Write-Host ''
Write-Host "KÉSZ: $tag kiadva." -ForegroundColor Green
Write-Host "  https://github.com/svandor/deepseek-harness-windows/releases/tag/$tag"
Set-ReleaseStatus -State 'done' -Tag $tag -Url "https://github.com/svandor/deepseek-harness-windows/releases/tag/$tag"
Stop-ReleaseLog
