# Közös Windows/Linux DSH előzmény (workspace + session)

A két OS ugyanazt a session-formátumot használja a DSH **0.2.2-rc.5**-tel
(Windows: v3 sessionök, amelyeket a 0.2.2 olvas/migrál; Linux: v4). A 0.1.5
Windows nem olvassa a v4-et, ezért a teljes kétirányú előzményhez a Windows
engine-t 0.2.2-re kell emelni.

## Mi hol van

| elem | hely |
|---|---|
| közös store | `<repo>/.dsh-shared/` (gitignore-olt, ~2,8 GB) |
| Linux sessionök | `~/.dsh/sessions` → symlink a store-ra (aktiválás után) |
| Linux storages/attachments | `~/.dsh/storages`, `~/.dsh/attachments` → symlink |
| Windows sessionök | `%USERPROFILE%\.dsh\sessions` → junction a store-ra |
| Windows storages/attachments | ugyanígy junction |
| Windows → Linux utak | `C:\mnt\fagylalt` junction → `D:\` |
| Linux → Windows utak | `~/.local/state/dsh-linux/aliases/D:\…` symlinkek → `/mnt/fagylalt/…` |

A közös `workspace.json` a Windows 13 workspace-ét tartalmazza (a Linux repo
sessionjei a Windows `D:\Szerver\Deepseek Harness` workspace-be olvadnak), plusz
a Linux default workspace „Linux default (Linux-only)” néven. A Windows D-repo
slugba átkerülnek a Linux repo sessionjei is.

## Linux oldal

```bash
python3 linux/share-history.py prepare     # másol/összefésül (idempotens)
python3 linux/share-history.py status
```

Aktiválás **csak akkor**, ha a Linux DSH-k (a plain `dsh web` és a shell) be
vannak zárva:

```bash
python3 linux/share-history.py activate
```

Ez menti a jelenlegi `~/.dsh/sessions|storages|attachments` könyvtárakat a
`~/.local/state/dsh-linux/shared-history-backups/` alá, a legfrissebb
sessionöket beolvasztja a store-ba, majd symlinkre cseréli őket. A
`storages/workspace.json`-t **nem** írja felül a régi Linux regiszterrel.
Visszaállítás: `activate --rollback <mentés-könyvtár>`.

A shell a DSH-t a `~/.local/state/dsh-linux/aliases` könyvtárból indítja
(`DSH_WORKSPACE=D:\Szerver\Deepseek Harness`), ezért a Windows-os `D:\…` utak
session-cwd-jei Linuxon is feloldhatók. A `share-history.py prepare` a
symlinkeket is létrehozza; ha sandboxból futott és nem sikerült, a shell
induláskor pótolja.

## Windows oldal

Előbb a Linux `prepare` fusson le (a store és a workspace.json nélkül a script
megáll). Ezután **normál PowerShell**-ból, a natív tálca/ablak bezárása után:

```powershell
cd "D:\Szerver\Deepseek Harness"
.\windows\upgrade-0.2.2.ps1
```

A script menti a `~\.dsh` fontos részeit, telepíti a `@deepseek-ai/dsh@0.2.2-rc.5`-öt,
a sessions/storages/attachments könyvtárakat a közös store-ra cseréli,
létrehozza a `C:\mnt\fagylalt` junctiont, a `web` profilt a Linux-os 0.2.2-es
profilra állítja (host-insertek, `standard-free` home patch, plugin-junctionök),
és figyelmeztet az `agent-presets` szekcióra. A natív tálca a következő
indításnál már a 0.2.2-t használja.

Visszaállítás: `npm i -g @deepseek-ai/dsh@0.1.5-rc.3`, a junctionök törlése,
majd a mentett könyvtárak visszamásolása.

## Panelek 1–6

A Linux shell hat panelje egyetlen `QWebEngineProfile`-t használ (közös
süti/localStorage → közös workspace-/session-lista). A kiválasztott sessiont a
shell a session-sor `data-row-key="session:…"` DOM-ján keresztül szinkronizálja,
és a legutóbbit a `~/.local/share/dsh-shell/shell.json` `last_session` mezőjében
megjegyzi; induláskor minden panelben megnyitja. A session-választás a 0.2.2
kliens memóriájában él, ezért ez DOM-alapú; ha egy panel session-listája
összecsukott csoport miatt nem rendereli a sort, a shell kinyitja a csoportokat
és újrapróbálja.

## Ismert hiányosság

- `dsh-devadmin` Linuxon továbbra is le van tiltva (a caddy+php-fpm-es
  `tools/dev.mjs` port nem készült el; a `php`/`php-fpm`/`caddy` csomagok ezen a
  gépen nincsenek telepítve, a `podman` viszont elérhető).
- A `deepseek-account` kliens a custom harnessben `network` hibát logol (a
  bejelentkezés és a modell-lista megy).
