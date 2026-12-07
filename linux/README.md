# Linux-indító fájlok

Ez a mappa a Windows-os asztali héj **Linux-megfelelőjét** tartalmazza. A
Windows-on a tálca (`src\DshTray.cs`), a natív WebView2 ablak
(`src\DshWindow.cs`), a launcher és a VBS/`schtasks` ütemezés végzi ezt a munkát
— ezek Linuxon nem futnak, ezért itt systemd unitok, egy Chromium `--app`
ablakindító és egy `.desktop` belépő áll a helyükön.

| fájl | mi ez | Windows megfelelő |
|---|---|---|
| `../install.sh` | telepítés git-ből: plugin-symlinkek + profil-patch + preset | `install.ps1` + `install.cmd` |
| `profile/cordis.patch.example.yml` | a 10 host-oldali plugin sablonja | `~\.dsh\profiles\web\cordis.patch.yml` |
| `preset-inserts.yml` | a 4 agent-oldali plugin (terminál, böngésző, sentinel, settlement-guard) | `~\.dsh\.agent-presets\standard-free\agent.cordis.yml` vége |
| `install-systemd.sh` | a unitok + `.desktop` telepítése | tálca + `install.ps1 -AutoStart` |
| `systemd/dsh-harness.service.in` | háttér-GUI, `Restart=on-failure`, lavina-védelem | tálca felügyeleti ciklusa + boot-őr |
| `systemd/dsh-proxy.service.in` | delegálási proxy (4123) | `start-fallback-proxy.ps1` + watchdog |
| `systemd/dsh-robot.service.in` | robot panel (4180), `Restart=always` | `watchdog-hazi-robot.ps1` |
| `systemd/dsh-retune.service.in` + `.timer.in` | napi modell-újrahangoló | `DSH model retune` ütemezett feladat |
| `dsh-window.sh` | az ablak: Chromium `--app` a token URL-lel | `bin\DshWindow.exe` |
| `dsh.desktop.in` | asztali/menü belépő | asztali `.lnk` + `DshLauncher.exe` |

## Gyors indítás

```bash
git clone git@github.com:svandor/deepseek-harness-windows.git ~/dsh/repo
cd ~/dsh/repo
npm i -g @deepseek-ai/dsh          # vagy: npx @deepseek-ai/dsh@latest web --no-open
dsh web --no-open &                # létrehozza a ~/.dsh profilt; utána Ctrl-C
bash install.sh --systemd --dry-run    # előbb nézd meg, mit tenne
bash install.sh --systemd
systemctl --user start dsh-harness.service
bash linux/dsh-window.sh           # megnyílik az ablak
```

Nyomtatható egylapos útmutató (verzióválasztás, abszolút útvonalak, azonosítás,
előzmények helye): `docs/LINUX-INDITAS.txt`.

A token URL igazság-forrása: `~/.dsh/dsh-web/harness.log`
(`dsh web: http://127.0.0.1:3080/?token=…`); a `dsh-window.sh` innen olvassa.

## Ami még NEM Linux-kész (őszintén)

A motor, a felület, a pluginok, a proxy és a robot panel Linuxon fut; a
**Windows-specifikus belsejű** részek viszont még nem portoltak (a részletes
lista: `docs/LINUX-ATTELEPITES.md` 5. pont):

- `dsh-process-guard` — PID-identitás CIM-mel (Linuxon `/proc` kell),
- `dsh-ui-extras` terminál-panel — a folyamat-leállítás `taskkill /T`-re épül,
- `dsh-sandbox-sentinel` — a hibaosztályok Windows-osak (Linuxon `bwrap`/Landlock üzenetek),
- `dsh-browser` — `findBrowser()` Edge-útvonalakat ismer (Linuxon Chromium),
- `tools\*` — a 106 Windows-only szkriptből 9-nek van Linux-megfelelője (M3),
- a tálca/WebView2 ablak/panelek helyett itt `systemd` + `chromium --app` van (nincs 4–6 paneles felosztás).
