# Linux-áttelepítés — mi kell ahhoz, hogy ez a DSH Linuxon is teljes értékű legyen

> English version: [`LINUX-ATTELEPITES.en.md`](LINUX-ATTELEPITES.en.md).

**Státusz:** terv + mérés (2026-12-07); a **saját Linux shell és a `dsh` profil 2026-12-08-án megvalósult és telepítésre került** (lásd 14. pont). A leltár ezen a Windows-gépen készült és
ismételhető (`node tools\portability-scan.mjs`); a végrehajtás Linuxon történik,
ezért minden lépéshez **elfogadási teszt** tartozik, nem „kész, mert lefutott".

---

## 0. A válasz egy bekezdésben

A DSH **motorja nem portolandó**: a `@deepseek-ai/dsh` (itt `0.1.5-rc.3`) maga is
platformonként kapcsol — Linuxon a `bash` tool és a `bash-sandbox` mountol, a
`pwsh*` sorok automatikusan kikapcsolnak (`dsh-base\cordis.patch.yml:214–252`), a
sandbox `bwrap`, majd `Landlock` háttérrel indul (`dsh-sandbox-local` README:71),
és a natív függőségek mindegyike hoz Linux-előre fordított binárist. Linuxon ezért
**három dolog** kell: (1) a projekt-saját réteg ~10–15 fájljának
platformfüggetlenítése (`powershell.exe`, CIM, `taskkill`, junction, meghajtóbetű),
(2) a **Windows asztali héj** (tálca + WPF/WebView2 ablak + launcher + VBS/ütemezett
feladatok) helyettesítése systemd user unittal, `chromium --app` ablakkal és
`.desktop` belépővel — ez **nem portolható**, újra kell építeni, (3) a Windows alatt
szándékosan tiltott képességek (helyi Ollama, sandbox permission presets)
visszakapcsolása, valamint az `AGENTS.md` Windows-specifikus P0 szabályainak
lecserélése Linux-változatra.

Mért nagyságrend (`tools\portability-scan.mjs`, a `state/`, `node_modules/`,
`dist/` kihagyásával):

| kategória | fájl | jelentés |
|---|---|---|
| A — natív Windows program | **8** | `bin\*.exe` + WebView2 DLL-ek (nem futtatható Linuxon) |
| B — Windows-only szkript | **106** | `.ps1` / `.cmd` / `.vbs` (PowerShell, cmd, wscript) |
| C — JS, ami javításra szorul | **82** | fut, de Windows-mintát hordoz (kill, CIM, elérési út, Edge) |
| D — JS, ami változatlanul fut | **132** | Linuxon nem kell hozzányúlni |
| E — konfiguráció | **57** | `.json` / `.yml` / `.yaml` (abszolút Windows-útvonalakkal) |

---

## 1. Rétegtérkép — melyik réteg mitől Windows-specifikus

| réteg | hol | Windows-on ma | Linuxon |
|---|---|---|---|
| **1. motor** | `@deepseek-ai/dsh` (npx cache), `~/.dsh/profiles/web` | `pwsh` tool + `pwsh-sandbox` (ACL) | `bash` tool + `bash-sandbox` (bwrap/Landlock) — **kész** |
| **2. profil + pluginok** | `~/.dsh/profiles/web/cordis.patch.yml` (10 insert), `~/.dsh/.agent-presets/standard-free/agent.cordis.yml` (4 insert), `plugins/` (15 plugin) | junction a repóra + YAML-bejegyzés | `ln -s` + ugyanaz a YAML — a pluginok **belül** javítandók |
| **3. LLM proxy** | `providers/proxy.mjs` (85 KB), `providers/config.json` | fut, `localOllamaGate()` win32 alatt tilt | fut; a helyi Ollama **újra engedhető** (§8) |
| **4. asztali héj** | `src\DshTray.cs` (134 KB), `src\DshWindow.cs` (179 KB), `src\DshLauncher.cs`, `src\Setup.cs`, `bin\*.exe`, `lib\WebView2*.dll` | WinForms tálca + WPF/WebView2 ablak + AppUserModelID + EXE-telepítő | **nincs 1:1 megfelelő** → systemd + Chromium `--app` + `.desktop` (§6) |
| **5. üzemeltetés** | `tools\` (94 fájl: 43 `.mjs`, 37 `.ps1`, 8 `.cmd`, 5 `.vbs`), `bot\`, `tray\dsh-tray.ps1` (73 KB) | PowerShell + VBS + `schtasks` | `mjs` + systemd timer; a `.ps1`-ek `mjs`-re írva (vagy eldobva) |
| **6. dev környezet** | `tools\dev.ps1` (39 KB) → Caddy + `php-cgi` + hosts | `D:\Tools\caddy`, `D:\Tools\php\<ver>` | natív `caddy` + `php-fpm`, `/etc/hosts` (root) — **egyszerűbb** |

---

## 2. Mérés — mi hordoz Windowst

Minta szerinti összesítés a repóban (találatszám; a számok jelzésértékűek, a
`process.platform` ágak szándékosak):

| minta | db | hol fáj |
|---|---|---|
| `WebView2` / `msedge` | 3216 | `src\DshWindow.cs`, `build.ps1`, `plugins\dsh-browser`, `state\webview2\*` (futásidejű) |
| `mklink` / junction | 554 | 15 × `plugins\*\install.ps1`, `tools\*` |
| meghajtóbetűs út (`D:\`, `C:\`) | 476 | `settings.yaml`, `providers\config.json`, `tools\*`, pluginok |
| `pwsh` | 264 | `tray\dsh-tray.ps1`, `tools\*.ps1`, `plugins\dsh-*` |
| `wscript` | 171 | `bot\*.vbs`, `providers\*hidden.vbs`, `tools\*.vbs` |
| `%TEMP%` / `LOCALAPPDATA` | 154 | installerek, `tools\*` |
| `powershell.exe` | 118 | `plugins\dsh-ui-extras\lib\index.js` (terminál panel), `tools\*` |
| `-WindowStyle Hidden` / `CREATE_NO_WINDOW` | 86 | VBS-ek, `.cmd` shimek |
| `taskkill` | 77 | `plugins\dsh-process-guard`, `tools\restart*` |
| `schtasks` | 62 | `bot\register-hidden-task.ps1`, `providers\register-*.ps1` |
| `cmd /c` | 55 | `.cmd` wrapperek |
| CIM / WMI | 55 | `tray\dsh-tray.ps1`, `plugins\dsh-process-guard\lib\identity.js` |
| `Stop-Process` | 43 | `tools\restart-*.ps1`, `plugins\dsh-rule-guard` |
| `'win32'` | 38 | `providers\proxy.mjs`, `providers\free-guard.mjs`, `chain-doctor.mjs` |
| `process.platform` | 35 | ugyanazok + `tools\check-*.mjs` |
| `nvidia-smi` | 28 | `tools\display-*`, `plugins\dsh-heap-guard` |
| registry | 27 | `tools\install-native-startup.ps1`, `set-pinned-aumid.ps1` |
| `icacls` / ACL | 15 | `tools\patch-sandbox-no-window.ps1`, `plugins\dsh-ui-extras` |

Terület szerinti bontás (B + C): `tools\` **83**, `providers\` **26**, `bot\` **13**,
`plugins\dsh-ui-extras` **10**, `dsh-ftp-deploy` 8, `dsh-koltseg` 7,
`dsh-process-guard` 6, `dsh-sandbox-sentinel` 5, `tray\` 5, `dsh-rule-guard` 4,
`dsh-browser` 3, `dsh-devadmin` 3, többi 1–2.

> A szám **nem** azt jelenti, hogy 106 szkriptet át kell írni: a B-listán
> diagnosztika, ütemező, telepítő, teszt és régi (`.bak`, `.retired-*`) fájl is van.
> A 83 `tools\`-fájlból a Linux-üzemhez **9** kell (lásd §7, M3).

---

## 3. Követelmények Linuxon (telepítendő)

| # | követelmény | miért | ellenőrzés |
|---|---|---|---|
| 1 | **Node.js ≥ 22** (mért: 25.6.1) + npm | a motor és a pluginok futtatója | `node -v` |
| 2 | `git`, `openssh-client` | a repó SSH-remote-on van (`git@github.com:svandor/deepseek-harness-windows`) | `git -C <repo> fetch` |
| 3 | `bash` + coreutils | a Linux-kompozíció `bash` toolja (a `pwsh` tool nem mountol) | `echo ok` |
| 4 | **`bubblewrap`** (ajánlott) vagy **Landlock**-képes kernel (≥ 5.13) | a `bash-sandbox` ezeken fut; ha egyik sincs: `SANDBOX_UNAVAILABLE` (fail-closed, nem fut sandbox nélkül) | `bwrap --version` / `tools/linux-preflight.mjs` |
| 5 | `ripgrep` — **nem kell külön** | a `dsh-tool-fs-search` a `@vscode/ripgrep` csomagot használja, ami a platform binárist hozza | — |
| 6 | **Chromium/Chrome** | a `browser` tool (ma headless Edge) és a panelek (ma WebView2) | `chromium --version` |
| 7 | `systemd --user` | autostart + ütemezett feladatok + felügyelet (a tálca helyett) | `systemctl --user status` |
| 8 | opcionális: `php` 8.x + `caddy` | a `devadmin` / dev környezet (`tools\dev.ps1` Linux-megfelelője) | `php -v`, `caddy version` |
| 9 | opcionális: `ollama` + NVIDIA driver | helyi modell — Windows alatt **tilos**, Linuxon újra engedhető (§8) | `ollama ps`, `nvidia-smi` |
| 10 | opcionális: `libnotify` (`notify-send`), `xdotool`/`wl-clipboard` | értesítés, `clip.exe` pótlása | — |
| 11 | **NEM kell:** PowerShell, WebView2, `wscript`, Visual Studio Build Tools / `csc`, .NET SDK | a 4–6. réteg Linuxon nem ezeken fut | — |

A meglévő követelmény (README: Windows 11 · Node ≥ 22 · `dsh` CLI · WebView2 ·
Roslyn `csc`) Linuxon tehát **Node ≥ 22 + bwrap + Chromium** marad, a többi elmarad.

---

## 4. Ami bizonyítottan megy (nem kell hozzányúlni)

1. **Motor.** `@deepseek-ai/dsh@0.1.5-rc.3`, `dsh web` — a profil `dsh.profile.bundles:
   ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]`, a base bundle
   platformonként kapcsol (`dsh-base/cordis.patch.yml:214–252`):
   `bash-sandbox` + `tool-bash` win32 alatt tiltva, `pwsh-sandbox` + `tool-pwsh` Linuxon tiltva.
2. **Natív függőségek Linux-előre fordítással** (ellenőrizve a telepített csomagokban):
   `node-pty@1.2.0-beta.15` → `prebuilds/linux-x64`, `linux-arm64`;
   `koffi@3.3.1` → `@koromix/koffi-linux-x64`;
   `sharp@0.35.4` → `@img/sharp-linux-x64` (+ glibc/musl változat);
   `node-addon-require-builtin@0.1.6` → `node-addon-require-builtin-linux-x64-gnu`.
   Ezért `npm i -g @deepseek-ai/dsh` Linuxon **fordítóeszköz nélkül** működik.
3. **A pluginok nagy része** (D = 132 JS fájl): a `dsh-model-pin`,
   `dsh-heap-guard`, `dsh-session-auto-continue`, `dsh-settlement-guard`,
   `dsh-koltseg`, `dsh-ftp-deploy` logikája platformfüggetlen — a Windows-minta
   bennük telepítő/útvonal, nem algoritmus.
4. **Proxy** (`providers/proxy.mjs`): a `process.platform` csak a helyi Ollama
   tiltásához kell; Linuxon ez az ág természetes módon nem lép be.
5. **Robot panel és bot jobok**: `bot/panel/server.mjs` (70 KB) tiszta Node
   (4180), a jobok `bot/run-job.mjs`-en futnak; a PowerShell csak a burkoló.
6. **Állapot és sessionök**: JSON/JSONL a `state\` alatt — csak az abszolút
   útvonalak cserélendők, a formátum nem.

---

## 5. Javítandó — a „C" kategória (82 fájl), kiemelve a terhelő részeket

Cseretáblázat (a minta → a Linux megfelelő):

| Windows-minta | Linux megfelelő |
|---|---|
| `powershell.exe -NoProfile …` | `/bin/bash -lc …` (vagy `sh -c`); a `dsh-ui-extras` `windowsShellPath()` helyére `shellPath()` `process.platform` ággal |
| `Get-CimInstance Win32_Process` / `Get-NetTCPConnection` | `/proc/<pid>/` + `ps -o pid=,ppid=,pgid=,stat=,cmd=`; port: `ss -ltnp` |
| `taskkill /F /T /PID` | folyamatcsoport: `process.kill(-pgid, 'SIGTERM')`, majd `SIGKILL` |
| `Stop-Process -Name` | tilos marad (a szabály értelme ugyanaz) — Linuxon `pkill -f` / `killall` a tiltandó alak |
| `mklink /J` (junction) | `ln -s` (`fs.symlink`), a `~/.dsh/profiles/node_modules` alá |
| `%TEMP%` / `%LOCALAPPDATA%` | `os.tmpdir()`, `$XDG_RUNTIME_DIR`, `~/.local/share/dsh` |
| `D:\Szerver\…`, `C:\Users\<felhasználó>\…` | projekt-relatív út vagy `DSH_HOME`/`DSH_WORKSPACE` env |
| `msedge.exe` (headless) | `chromium` / `google-chrome` / `chromium-browser` (meglévő CDP-kliens jó) |
| `clip.exe` | `wl-copy` / `xclip -selection clipboard` |
| `explorer.exe` | `xdg-open` |
| DPAPI / `icacls` | nincs (a `~/.dsh/.credentials.yaml` fájljogosultság `chmod 600`) |
| `-WindowStyle Hidden`, VBS, `schtasks` | tárgytalan; rendszeres feladat = systemd timer |

Legnagyobb tételek (javítandó sorrendben):

1. `plugins\dsh-ui-extras\lib\index.js` — 80 találat: **terminál panel**
   (`powershell.exe` spawn), git panel (portable), SSH panel, approvals,
   `/ui-extras/*` route-ok, `restart-node.js` (`taskkill`). Ez a legnagyobb munka,
   mert a felület egyben a projekt „műszerfala". **Pontosítás:** a panel héjfeloldója
   már ma is platformfüggő (`index.js:127`: nem-win32 alatt `/bin/sh`), tehát a
   csontváz jó — a Windows-specifikus rész a *folyamat-életciklus*: a `taskkill /F /T`
   (2749–2794), a CIM-alapú parancssor-ellenőrzés (2709) és a PowerShell-alapú
   életjel-lista (2033).
2. `plugins\dsh-ui-extras\lib\client.js` — 34: szótárak + a panel-szövegek
   (a `powershell` szó itt többnyire csak felirat → nem minden találat hiba).
3. `plugins\dsh-sandbox-sentinel\lib\classify.js` — 22: a hét Windows-hibaosztály
   (pipe-capture, msys-sh, schannel, chromium, node-spawn, sandbox-write,
   access-denied-hu) Linuxon **más** osztályokra cserélendő (§8).
4. `plugins\dsh-process-guard\lib\identity.js` — 16: PID-identitás CIM-mel; Linuxon
   `/proc/<pid>/stat` starttime (a PID-újrahasznosítás elleni védelem ugyanaz).
5. `plugins\dsh-devadmin\lib\index.js` — 15: `tools\dev.ps1`-t hív; Linuxon
   `tools/dev.sh`/`dev.mjs` (caddy + php-fpm).
6. `plugins\dsh-browser\lib\edge.js` — 9: `findBrowser()` Edge-útvonalak; Linuxon
   Chromium-útvonalak (a CDP és a profilkezelés változatlan).
7. `plugins\dsh-koltseg`, `plugins\dsh-ftp-deploy` — meghajtóbetűs alapértékek
   (`D:\Herd`, `D:\Szerver`), junction-kezelés.
8. `tools\` Linux-üzemhez kellő 9 fájl (lásd M3) + `providers\start-fallback-proxy.ps1`
   (→ `start-fallback-proxy.sh`).

---

### 5.1 Pluginonkénti verdikt (ellenőrzött, 15 plugin)

Egy korábbi felderítő jelentés (`state\plugin-survey-report.md`, nem követett
fájl) három ponton tévedett, ezért a tábla a forrásfájlokból ellenőrzött állapot:
a `dsh-browser`-re írta a `dsh-devadmin` Windows-kódját (WINDIR, `cscript`,
`php.exe` — a browserben 0 találat); a `dsh-hazi-robot`-nál és a `dsh-koltseg`-nél
hiányzó `install.ps1`-t állított (mindkettőben **van**); a `dsh-ui-extras`-ra
pedig „nincs kliens Linuxon"-t (a kliens web-bundle, platformfüggetlen).

| plugin | verdikt | konkrét teendő |
|---|---|---|
| `dsh-auto-status` | **portable** | nincs `.js` Windows-minta; `install.ps1` sincs → csak symlink |
| `dsh-model-pin` | **portable** | tiszta Node; `pin.json` + settings-szekció |
| `dsh-rule-guard` | **portable** | a motor platformfüggetlen; a `policy.json` Linux-mintái bővítendők (5. pont) |
| `dsh-session-auto-continue` | **portable** | boot-utáni folytatás, nincs platformág |
| `dsh-settlement-guard` | **portable** | `agent/pre-step` szűrő, nincs platformág |
| `dsh-terminal-tool` | **portable** | fájl-postafió (`state\terminal-*.json`); a panel oldala a `dsh-ui-extras` |
| `dsh-heap-guard` | **portable** | `nvidia-smi` Linuxon is van (opcionális) |
| `dsh-browser` | **kis javítás** | `lib\edge.js:18–21` Edge-útvonalak → Chromium-jelöltek; a CDP + profilkezelés változatlan |
| `dsh-koltseg` | **kis javítás** | `lib\engine\calc.js:22` `isWindows`-ág; meghajtóbetűs alapértékek (`D:\Szerver`, `D:\Herd`) |
| `dsh-ftp-deploy` | **kis javítás** | `lib\engine\paths.js:4` `%APPDATA%\Felpuffanto`; `lib\engine\secrets.js:16–17` PowerShell-hívás; junction-feltételezés `profiles.js:54–57` |
| `dsh-hazi-robot` | **kis javítás** | a BOT-mappa alapértéke (`C:\Szerver\…\bot`) → a repóhoz relatív (`HAZIROBOT_DIR` már felülírja) |
| `dsh-process-guard` | **kis javítás** | `lib\identity.js:64,177` `Get-CimInstance Win32_Process` → `/proc/<pid>/stat` starttime; a leállítás már platformfüggő (`identity.js:355`: `taskkill.exe` / `kill`) |
| `dsh-sandbox-sentinel` | **kis javítás** | a hét Windows-osztály (`pipe-capture`, `msys-sh`, `schannel`, `chromium`, `node-spawn`, `sandbox-write`, `access-denied-hu`) → Linux-osztályok (8. pont) |
| `dsh-ui-extras` | **portolás (legnagyobb)** | `spawn powershell.exe` (terminál-panel), `cmd.exe /c start` (~799), `taskkill /F /T` (2749–2794), CIM-parancssor (2709), PowerShell életjel-lista (2033), `lib\index.js:127` már ad `/bin/sh`-t; a **kliens bundle platformfüggetlen**, nem kell újraírni |
| `dsh-devadmin` | **újraépítés / eldobás** | `tools\dev.ps1` (Caddy + `php-cgi` + hosts), `%APPDATA%` Startup, `cscript`/VBS, `php.exe` junction — Linuxon `caddy` + `php-fpm` + `/etc/hosts` (root) a helyettesítő; a Windows-os admin-rész nem portolható |

`install.ps1`: **13/15**-ben van; hiányzik a `dsh-auto-status`-ból és a
`dsh-ui-extras`-ból (ezeknél csak symlink kell, a YAML-bejegyzés kézzel megy).

---

## 6. Ami nem portolható — helyette más

| Windows komponens | méret | mit tesz | Linux megfelelő |
|---|---|---|---|
| `src\DshTray.cs` | 134 KB | WinForms tálcaikon, menü, egy-példányos mutex, harness-felügyelet, boot-őr hívása, `wscript`-tel indított háttérparancsok | **`systemd --user`** unit (`dsh-harness.service`, `Restart=on-failure` + `StartLimitBurst/IntervalSec`); értesítés `notify-send`; menü helyett CLI/`.desktop` |
| `src\DshWindow.cs` | 179 KB | WPF + WebView2, 1–6 panel, geometria-memória, token-figyelő, témainjektálás | `chromium --app=<token-URL> --user-data-dir=…` paneleknél + `tools/linux-window.mjs` token-figyelő; a panel-felosztás nem reprodukálható 1:1 (döntés: §9) |
| `src\DshLauncher.cs` | 9 KB | AppUserModelID, tálcára tűzés, egy példány | `.desktop` belépő + `gtk-launch`; pinning a desktop környezet dolga |
| `src\Setup.cs` + `tools\build-installer.ps1` | 17 KB | EXE-telepítő (ZIP + `/dir`, `/silent`) | `install.sh` + `tar.gz` (opcionális `.deb`) |
| `src\PendingUpdate.cs` + `bin\*.new` csere | 7,5 KB | futó exe melletti frissítés (Windows fájlzárolás miatt) | `git pull` + `systemctl --user restart` — a `.new` logika Linuxon felesleges |
| `src\HarnessBootGuard.cs` | 21 KB | boot-őr: patch-visszaállítás, safe mode, áramkör, `state\harness-boot.jsonl` | systemd `Restart=on-failure` + `StartLimit*`; a patch-visszaállítás `tools/boot-guard.mjs`-be portolható (a döntési logika kész) |
| `tray\dsh-tray.ps1` | 73 KB | a tálca PowerShell-oldali logikája (ma a C# tálca mellett) | **nem kell** |
| `*.vbs` + `schtasks` (171 + 62 találat) | — | láthatatlan indítás, ismétlődő feladatok | systemd timer (a „konzolvillanás" probléma Linuxon nem létezik) |
| `Make-icons.ps1` | 6 KB | ikonok generálása SVG-ből | `rsvg-convert`/`inkscape` vagy előre generált PNG (opcionális) |

**Amit Linuxon nyerünk:** a ma gondot okozó Windows-specifikus hibaosztályok
(névtelen cső elkapása a sandboxban, `schannel` TLS-hiba, Chromium-indítás a
sandboxban, néma `pwsh` timeout, `GIT_CONFIG_*` csonka env-pár, WebView2
újrapróbálkozás-lavinák) **gyökerüknél szűnnek meg** — nem kell rájuk plugin.

---

## 7. Munkacsomagok (sorrend, méret, elfogadási teszt)

| # | csomag | méret | elfogadási teszt |
|---|---|---|---|
| **M0** | motor + `dsh web` Linuxon | 0,5 óra | `npx @deepseek-ai/dsh@0.1.5-rc.3 web --no-open` → token a `~/.dsh`-ban, `curl -s http://127.0.0.1:3080` válaszol; a session-lista betölt |
| **M1** | profil + 15 plugin telepítése symlinkkel | 2–4 óra | `~/.dsh/profiles/node_modules/dsh-ui-extras → <repo>/plugins/dsh-ui-extras` (symlink), a 10 insert + 4 preset-sor beírva, `dsh web` **elindul** (a `- id: …` blokkok hibátlanul töltődnek), `/ui-extras` route válaszol |
| **M2** | plugin-javítások (§5, 1–8. pont) | 2–3 nap | `node tools/check-plugin.mjs` zöld; minden plugin saját tesztje fut Linuxon; a `browser` tool Chromiummal `shot`-ot ad; a terminál panel `bash`-t nyit; a process-guard `/proc`-ból azonosít |
| **M3** | Linux-üzem: 9 `tools\`-fájl `mjs`-ben | 1 nap | `tools/linux-preflight.mjs` zöld; `state\harness.url` frissül; restart a systemd uniton át megy; `tools\restart-harness.sh` működik |
| **M4** | robot panel + proxy + ütemezés | 1 nap | `bot/panel/server.mjs` a 4180-on, a watchdog systemd timerrel; `providers/proxy.mjs` a 4123-on, `/healthz` `ok`; a retune timer fut (napló sora megjelenik) |
| **M5** | dev környezet (php + caddy) | 1 nap | a `devadmin` panel listázza a projekteket, `<projekt>.test` kiszolgál, `php -v` a várt verzió |
| **M6** | Windows-tiltások visszakapcsolása (§8) | 0,5 nap | `/healthz` → `localOllama.allowed = true`; `nvidia-smi` mutatja a betöltött modellt; `tools/check-model-pin.mjs` zöld |
| **M7** | szöveges réteg: `AGENTS.md` Linux-változat + session-hint | 0,5 nap | a Linux-session **nem** kap Windows-P0 szabályt (VBS, WMI, fókusz), és kap Linux-oszt (systemd, `bwrap`, `ln -s`, `/proc`) |

**Sorrend miért ez:** M0–M1 nélkül nincs mit javítani; M2 nélkül a felület
használhatatlan; M3–M4 adják a „nem kell terminál" élményt; M6–M7 a Windows alatt
tiltott képességeket hozzák vissza, és megakadályozzák, hogy a modell rossz
szabályrendszert kövessen.

---

## 8. Amit Linuxon újra be kell kapcsolni (Windows alatt tiltott)

1. **Helyi Ollama** — a tiltás oka Windows-specifikus volt (memória/lapozófájl,
   AGENTS.md 2.1). Négy hely, a részletek a
   `providers\settings.ollama-local-disabled.yaml` fejlécében:
   `~/.dsh/settings.yaml` → 1. `llm-pi-ai.providers.ollama-local`,
   2. `subagent-worker.models.local-only`, 3. `subagent-model-selection.allowedModels`,
   4. `providers/config.json` → `localOllama.enabled: true` **és** az
   `archivedTargets` visszamásolása a route-láncok végére (worker, free-quota,
   deepseek-chat, fast-chat, vision-worker, auto.rules.kep, local-only).
   Ellenőrzés: `curl -s http://127.0.0.1:4123/healthz` → `localOllama.allowed: true`;
   `node providers/free-guard.mjs --no-probe` → nincs SZABÁLYSÉRTÉS; betöltés után
   `nvidia-smi`. A `DSH_ALLOW_LOCAL_OLLAMA=1` Linuxon nem kell (a kapu csak win32
   alatt tilt).
2. **Sandbox permission presets** — a `permission` sor Windows-on azért van
   letiltva, mert a `pwsh-local` nem ad `sandboxMode`-ot. Linuxon a `bash-sandbox`
   ad, ezért a presets **használható**: `read-only` / `workspace-write` /
   `danger-full-access` váltó a felületen. A `pwsh-local` beszúrás **nem** kell.
3. **`dsh-model-pin`** — változatlanul megy; csak a `pin.json` és a
   `~/.dsh/settings.yaml` szekció marad, a junction → symlink.
4. **`dsh-sandbox-sentinel`** — a hét Windows-osztály helyett Linux-osztályok:
   `SANDBOX_UNAVAILABLE` (bwrap hiányzik / `Operation not permitted`),
   `bwrap: … failed`, `OOM`/`Killed`, `ENOSPC`, `Permission denied` (`EACCES`),
   `command not found`. A plugin szerkezete (classify + jegyzet + napló) jó.
5. **`dsh-rule-guard`** — a `delete-needs-trash` minta Linuxon a **valódi**
   veszélyt kell fogja: `rm -rf`, `find -delete`, `rsync --delete`,
   `git clean -fdx`, `dd of=`, `shred`, `truncate -s 0`; a `no-name-kill`
   Linux-alakjai: `killall`, `pkill -f`, `kill $(pgrep …)` — a szándék ugyanaz
   (AGENTS.md 1.6), a minta más. A `l12-*` szabályok változatlanok.
6. **`AGENTS.md` Linux-változat** — a P0-k közül a **fókusz/ablak** szabály
   értelmezhető marad (nincs felugró ablak, nincs automatikus ablaknyitás), de a
   VBS/wscript minta, a `-WindowStyle Hidden`, a WMI/CIM és a „Windows
   újraindítja a DSH-t" indoklás **nem** érvényes. A session-indító súgó (a
   `dsh-sandbox-sentinel` `session-start` szövege) ugyanígy platform szerint
   szűrendő, különben a modell Linuxon is a Windows-sandbox trükkjeit fogja
   használni.

---

## 9. Kockázatok és döntések

| # | kérdés | ajánlás |
|---|---|---|
| 1 | Kell-e **tálcaikon** Linuxon? | Nem. systemd `--user` + `.desktop` + `notify-send` elég. Ha mégis: AppIndicator (Python/GTK) külön kis program — nem a C# tálca portja. |
| 2 | Kell-e a **4–6 paneles felosztás**? | A WPF-es felosztás nem reprodukálható 1:1. Reális: 1 Chromium `--app` ablak munkaterületenként, vagy böngészőfül. Ez **termékkérdés**, nem technikai. |
| 3 | Marad-e a Windows-ág párhuzamosan? | Igen, amíg a felhasználó Windows-t is használ → minden javítás `process.platform` ággal, a `tools/portability-scan.mjs` a regressziómérő, és a `.ps1`-ek **nem törlendők**, csak nem hívódnak. |
| 4 | Abszolút útvonalak (476 találat) | Egy helyen kell lennie: `DSH_WORKSPACE` / `DSH_HOME` env + a pluginok `repoRoot()` segédfüggvénye. A `settings.yaml` és a `providers/config.json` útvonalai külön lista. |
| 5 | `.credentials.yaml` (API-kulcsok) | Windows-on fájljogosultság-alapú; Linuxon `chmod 600` + `~/.dsh` `700`. Ellenőrizni kell, hogy nem DPAPI-val titkosított-e (a fájl YAML-nak látszik → valószínűleg portable). |
| 6 | `GIT_CONFIG_COUNT` csonka env-pár | Windows-specifikus hiba (AGENTS 2026-11-30/8). Linuxon ellenőrizni kell, hogy nem jön-e vissza; ha igen, a `dsh-app-boot` env-whitelist a hibahely. |
| 7 | Régi `state\` átvitele | A JSON/JSONL átvihető, de a `panels/webview2`, `harness.url`, `*.pid`, `tray.*` **nem** — ezek platform- és folyamat-specifikusak. |
| 8 | A repó neve/identitása | `deepseek-harness-windows` — Linux-ág esetén vagy közös repó platform-ágakkal, vagy új repó. Ez **a felhasználó döntése**. |

---

## 10. Ellenőrző lista Linuxon (a végrehajtás után)

```bash
node -v                                  # ≥ 22
node tools/linux-preflight.mjs           # minden követelmény zöld
npx @deepseek-ai/dsh@0.1.5-rc.3 --version
ls -l ~/.dsh/profiles/node_modules | grep dsh-    # a 15 plugin symlinkje
systemctl --user status dsh-harness.service
curl -s http://127.0.0.1:3080/ | head -3          # a felület válaszol
curl -s http://127.0.0.1:4123/healthz | head -c 400
node tools/portability-scan.mjs --json | head -20 # a C-bucket csökken
node tools/check-plugin.mjs
node plugins/dsh-model-pin/test/pin.test.mjs
for p in plugins/*/test/*.test.mjs; do node --test "$p" || echo "FAIL: $p"; done
bwrap --version                          # a sandbox háttér (vagy Landlock)
chromium --version                       # a browser tool
```

**Kész akkor, ha:** a `dsh web` systemd alatt fut, a felület a böngészőből
elérhető, a 15 plugin betölt, a terminál panel `bash`-t nyit, a `browser` tool
Chromiummal képernyőképet ad, a proxy és a robot panel fut, az ütemezett feladatok
systemd timerekre kerültek, és a helyi Ollama — ha kell — vissza van kapcsolva.

---

## 11. Fájlok, amiket ez a terv hozzáad

- `tools/portability-scan.mjs` — a fenti leltár (ismételhető, `--json`/`--csv`).
- `tools/linux-preflight.mjs` — a 3. pont követelményeit ellenőrzi.
- `docs/LINUX-ATTELEPITES.en.md` — ugyanez angolul.

---

## 12. Függelék — az M0–M1 konkrét parancssora

> **FIGYELEM:** ez a sorrend **még nem futott Linuxon** (a terv Windowson készült).
> Ezért lépésenként kell hajtani, és a kimenetet nézni — nem „vakon" lefuttatni.

```bash
# ── M0: motor ───────────────────────────────────────────────────────────────
node -v                                        # >= 22 kell
npm i -g @deepseek-ai/dsh@0.1.5-rc.3           # vagy csupasz npx, lásd lentebb
dsh --version
# első indítás: a motor a beépített `web` sablonból létrehozza a ~/.dsh/profiles/web-öt
dsh web --no-open &                            # háttérben; a token a ~/.dsh alá kerül
sleep 5 && curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080   # 401 = él

# ── M1: profil + pluginok ───────────────────────────────────────────────────
REPO=/srv/dsh/repo                             # a klón helye (a Windows-os D:\Szerver\… helyett)
DSHNM=~/.dsh/profiles/node_modules
mkdir -p "$DSHNM"
for dir in "$REPO"/plugins/*/; do              # 15 plugin, junction helyett symlink
  name=$(basename "$dir")
  ln -sfn "$REPO/plugins/$name" "$DSHNM/$name"
done
ls -l "$DSHNM" | grep dsh-                      # ellenőrzés: mind a 15 látszik

# a Windows-os profil-patch és preset átemelése (a tartalom VÁLTOZATLAN,
# csak a hivatkozott útvonalak lesznek $REPO-ra):
#   ~/.dsh/profiles/web/cordis.patch.yml          (10 insert + tool-subagent felülírás
#                                                  + compaction-basic thresholdRatio)
#   ~/.dsh/.agent-presets/standard-free/agent.cordis.yml   (4 insert: terminal-tool,
#                                                  browser, sandbox-sentinel, settlement-guard)
#   ~/.dsh/settings.yaml                          (a Windows-os fájl, az abszolút
#                                                  útvonalak cseréjével)

# ── ellenőrzés ─────────────────────────────────────────────────────────────
node "$REPO/tools/linux-preflight.mjs"
dsh web --no-open                               # boot; a `- id: …` blokkok hibátlanul töltődnek
```

**Ha a boot elhal egy plugin-bejegyzésen:** a `cordis.patch.yml`-ból soronként
ki kell venni a `- insert:` blokkokat (a sorrend a boot-sorrend), és a hibaüzenet
(`failed to apply loader entry`) megmondja, melyik a hibás — pontosan ezt a
viselkedést fedi le Windows-on a `tools\recover-harness.ps1` és a boot-őr.

---

## 13. Telepítés Linuxon git-ből (ami ma tényleg létezik)

A repó gyökerében van egy **`install.sh`**, a `linux/` mappában pedig a Windows-os
asztali héj Linux-megfelelője (systemd unitok, ablakindító, `.desktop`). Ez a
Windows-os `install.ps1` + tálca + `DshWindow.exe` párja.

```bash
git clone git@github.com:svandor/deepseek-harness-windows.git ~/dsh/repo
cd ~/dsh/repo
npm i -g @deepseek-ai/dsh          # vagy: npx @deepseek-ai/dsh@latest web --no-open
dsh web --no-open &                # első indítás: létrehozza a ~/.dsh profilt
bash install.sh --dry-run          # megmutatja, mit tenne (nem módosít)
bash install.sh --systemd          # plugin-symlinkek + profil + systemd + .desktop
systemctl --user start dsh-harness.service
bash linux/dsh-window.sh           # az ablak (Chromium --app) a token URL-lel
```

Mit tesz az `install.sh`:

| lépés | mit | Windows megfelelő |
|---|---|---|
| 1 | a 15 plugin **symlinkje** a `~/.dsh/profiles/node_modules` alá (a meglévőt nem törli: `.bak-<időbélyeg>`) | `install.ps1` + junction |
| 2 | a profil-patch (`linux/profile/cordis.patch.example.yml`) és a 4 preset-insert (`linux/preset-inserts.yml`) betétele | kézi patch-szerkesztés |
| 3 | systemd unitok + `.desktop` (`--systemd`) | tálca + `install.ps1 -AutoStart` |
| 4 | `node tools/linux-preflight.mjs` | — |

**Nyomtatható egylapos útmutató** (verzióválasztás, abszolút útvonalak, bejelentkezés/azonosítás, előzmények helye, saját verzió felépítése): `LINUX-INDITAS.txt` — a fájl saját útja a fejlécében is szerepel.

A token URL igazság-forrása Linuxon is a motor saját naplója:
`~/.dsh/dsh-web/harness.log` → `dsh web: http://127.0.0.1:3080/?token=…`
(a `linux/dsh-window.sh` innen olvassa, ezért nem kell kézzel keresgélni).

> **ŐSZINTE STÁTUSZ (2026-12-07):** ez a négy szkript **még nem futott Linuxon**,
> és ezen a gépen nem is futhatott (a sandbox MSYS-shellje nem indítható:
> `couldn't create signal pipe`; a WSL szolgáltatás `E_ACCESSDENIED`). Ezért az
> `install.sh --dry-run` az első kötelező lépés a Linux-gépen. Ami **Windows-on
> verifikált**: a két `tools\*.mjs` (futásra és `--json`-ra), a YAML-sablonok
> szerkezete, és a bennük lévő útvonalak/hivatkozások.
>
> **Ami a kiadásban MÉG NEM Linux-kész:** a `dsh-process-guard` `/proc`-os
> identitása, a `dsh-ui-extras` folyamat-leállítása (`taskkill /T`), a
> `dsh-sandbox-sentinel` Linux-hibaosztályai, a `dsh-browser` Chromium-keresése és
> a `tools\` 9 Linux-üzemi szkriptje (M2–M3). Ezek nélkül a felület **elindul és
> használható**, de a fenti részek Linuxon hibára futhatnak.

---

## 14. Megvalósult Linux shell (2026-12-08)

A 13. pontban leírt, akkor még nem tesztelt kiadás helyett a saját DSH Linuxon
**külön `dsh` profilt** kapott; a `web` profil érintetlen maradt, ezért a plain
`dsh web` fallback továbbra is működik.

### 14.1 Mi épült meg

| komponens | fájl / hely | mit tesz |
|---|---|---|
| shell | `linux/shell/dsh_shell.py` | 2 app-szintű munkaasztal × 3 panel (PySide6 + QtWebEngine), panelenként saját perzisztens profil; QSystemTrayIcon menü (1/2. asztal, 1–6 panel, újratöltés, harness-újraindítás, naplók, kilépés) |
| felügyelet | ugyanott | `dsh --profile dsh` indítás, token a **stdoutból** (0.2.2-n nincs `~/.dsh/dsh-web/harness.log`), `DSH_STATE_DIR/harness.url`, backoff 2/4/8/16/30 s, max 5 próba, egy példány (QLockFile + QLocalServer) |
| profil | `~/.dsh/profiles/dsh` | a 15 plugin symlinkje + `linux/profile/dsh.patch.yml`; a `web` profil érintetlen |
| preset | `~/.dsh/cordis.patch.yml` + `linux/profile/preset-standard-free.patch.yml` | a `standard-free` agent-preset **0.2.2-es bundle-deklarációja** (a régi `.agent-presets/` könyvtárat a 0.2.2 már nem olvassa) |
| állapot | `~/.local/state/dsh-linux` (`DSH_STATE_DIR`) | per-OS állapot; a Windows 3,5 GB-os `state/`-je nem keveredik a Linuxéval |
| telepítő | `install.sh` | pluginok, profil, home patch, Windows settings/credentials, shell, KDE autostart, systemd; dry-run, backup, semmit nem töröl |
| systemd | `linux/systemd/*.in` | proxy (4123), robot (4180), retune timer; a harness unit telepítve, de **nincs** engedélyezve (a tálcáé) |

### 14.2 Ellenőrzött állapot

- `dsh --profile dsh --dump-config`: a `standard-free` deklaráció és a 4 projekt
  agent-tool (terminal, browser, sandbox-sentinel, settlement-guard) a presetben.
- izolált boot: 0 import-hiba, HTTP 401, token; a shell offscreen füsttesztje
  6/6 panel betöltés, `SMOKE_OK`.
- látható Wayland indítás: shell + `dsh --profile dsh` a 3081-en (a 3080-at a régi
  példány foglalta), 3+3 panel, tálca StatusNotifier item, a képernyőképen a
  „Standard (ingyenes delegálás)” preset és a költségprofil látszik.
- `dsh-proxy` `/healthz`: `{"ok":true,"usable":true,"workerUsable":true,"missingKeys":{}}`;
  a robot panel 4180-on HTTP 200; a proxy a `.credentials.yaml` `refs:` blokkjából
  kapja a kulcsokat (`DSH_HOME` a unitban).
- `node tools/linux-preflight.mjs`: minden kötelező követelmény zöld (Helium,
  PySide6/QtWebEngine, telepítés, engine 0.2.2-rc.5).

### 14.3 Ismert korlátok

- a `deepseek-account` kliens `network` hibát logol a balance/profile kérésre
  (a model listing és a bejelentkezés megy);
- a `dsh-devadmin` Linuxon letiltva (caddy/php-fpm nélkül);
- a `dsh-sandbox-sentinel` Linux-osztályai és a `dsh-ftp-deploy` titoktára
  Linuxon még nem teljes;
- a Windows-os „4. felület: robot panel” még nincs külön panelként a shellben;
- a `state/` Windows-os WebView2/browser-profiljai (2,8 GB + 563 MB) továbbra is
  a közös NTFS-en vannak; Linuxon nem használódnak.

### 14.4 Használat

```bash
bash install.sh --systemd --dry-run
bash install.sh --systemd
~/.local/bin/dsh-shell          # 2×3 + tálca
dsh web --port 0                # plain fallback (a web profil érintetlen)
```
