# Linux-indító fájlok (Nobara 44 / KDE Plasma 6)

Ez a mappa a Windows-os asztali héj **Linux-megfelelőjét** tartalmazza. A
Windows-on a tálca (`src\DshTray.cs`) + a natív WebView2 ablak
(`src\DshWindow.cs`) adja a 2×3 paneles felületet; Linuxon ezt a
**`shell/dsh_shell.py`** (PySide6 + QtWebEngine) adja, KDE
StatusNotifierItem-tálcával.

## Architektúra

| fájl | mi ez |
|---|---|
| `../install.sh` | telepítés git-ből: plugin-symlinkek, **saját `dsh` profil**, home patch, Windows settings/credentials átemelés, shell + KDE autostart, systemd |
| `shell/dsh_shell.py` | 2 munkaasztal × 3 panel (panelenként saját `QWebEngineProfile`), tálca, `dsh --profile dsh` felügyelet, token a stdoutból |
| `profile/dsh.patch.yml` | a `dsh` profil host-pluginjai (ui-extras, robot, process-guard, ftp, koltseg, rule-guard, model-pin, heap-guard; a devadmin Linuxon letiltva) |
| `profile/preset-standard-free.patch.yml` | a `standard-free` agent-preset **0.2.2-es bundle-deklarációja** (a Windows-os 370 soros preset portja) |
| `profile/home.patch.yml` | ugyanaz home-szinten (`~/.dsh/cordis.patch.yml`), hogy minden profil lássa |
| `profile/package.json`, `profile/pnpm-workspace.yaml` | a `dsh` profil bundle-listája |
| `systemd/*.in` | proxy (4123), robot (4180), retune timer; a harness unit **nincs** engedélyezve (a tálcáé) |
| `install-systemd.sh` | unitok + `systemctl --user enable` (proxy/robot/retune) |
| `dsh-window.sh` | egyszerű böngészős fallback (Helium/Chromium `--app`) a token URL-lel |
| `dsh.desktop.in` | böngészős fallback menübelépő |

## A két profil

- **`dsh`** — a saját DSH: 15 projekt-plugin, `standard-free` preset,
  `DSH_STATE_DIR=~/.local/state/dsh-linux`.
- **`web`** — **érintetlen** plain fallback: `dsh web` (vagy a menüből a
  „plain fallback” belépő). A `standard-free` deklarációt a home patch miatt
  látja, de a default a gyári `standard`.

A `settings.yaml` közös; a 0.2.2 az első booton importálja
(`settings.yaml.imported`), onnantól a settings-store az igazság. A
`.credentials.yaml` a Linux account rekordokat megtartva kapja a Windows
`refs:` blokkját (a proxy ebből olvassa a kulcsokat).

## Gyors indítás

```bash
cd "/mnt/fagylalt/Szerver/Deepseek Harness"
bash install.sh --dry-run          # előbb nézd meg, mit tenne
bash install.sh --systemd          # telepítés (a meglévőt .bak-<időbélyeg>-re menti)
~/.local/bin/dsh-shell             # 2×3 + tálca (vagy a menüből)
dsh web --port 0                   # plain fallback
node tools/linux-preflight.mjs     # ellenőrzés
```

A tálca a 3080-at használja; ha az foglalt, a következő szabad portra indul
(ezt a `shell.log` és a `harness.url` mondja). A **futó** Harness-t a telepítő
nem indítja újra; a tiszta indulás a következő login (autostart) vagy a
menüből indított shell.

## Ami még nem teljes (őszintén)

- a `deepseek-account` kliens a custom harnessben `network` hibát logol a
  balance/profile kérésre (a model listing és a bejelentkezés megy);
- a `dsh-devadmin` Linuxon le van tiltva (caddy/php-fpm nélkül);
- a `dsh-sandbox-sentinel` Linux-osztályai és a `dsh-ftp-deploy` titoktára
  Linuxon még nem teljes;
- a Windows-os „4. felület: robot panel” még nincs külön panelként a shellben
  (a robot panel a 4180-on fut);
- a `preset-inserts.yml` a 0.1.5-ös legacy forma; 0.2.2-n a
  `preset-standard-free.patch.yml` a mérvadó.
