# Linux migration — what it takes to make this DSH fully usable on Linux

> Magyar változat: [`LINUX-ATTELEPITES.md`](LINUX-ATTELEPITES.md).

**Status:** plan + measurement (2026-12-07); the **custom Linux shell and the `dsh` profile were implemented and installed on 2026-12-08** (see section 14). The inventory was produced on this
Windows machine and is repeatable (`node tools\portability-scan.mjs`); the
execution happens on Linux, so every step has an **acceptance test** instead of
"done because it ran".

---

## 0. The answer in one paragraph

The DSH **engine does not need porting**: `@deepseek-ai/dsh` (here `0.1.5-rc.3`) is
platform-gated by itself — on Linux the `bash` tool and the `bash-sandbox` mount,
the `pwsh*` rows switch off automatically (`dsh-base\cordis.patch.yml:214–252`),
the sandbox starts with `bwrap` and falls back to `Landlock`
(`dsh-sandbox-local` README:71), and every native dependency ships a prebuilt
Linux binary. On Linux, therefore, **three things** are needed: (1) make the
project's own layer platform-neutral in about 10–15 files (`powershell.exe`, CIM,
`taskkill`, junctions, drive letters), (2) replace the **Windows desktop shell**
(tray + WPF/WebView2 window + launcher + VBS/scheduled tasks) with a systemd user
unit, a `chromium --app` window and a `.desktop` entry — this part is **not
portable** and must be rebuilt, (3) re-enable the capabilities deliberately
disabled under Windows (local Ollama, sandbox permission presets) and replace the
Windows-specific P0 rules in `AGENTS.md` with a Linux variant.

Measured order of magnitude (`tools\portability-scan.mjs`, excluding `state/`,
`node_modules/`, `dist/`):

| category | files | meaning |
|---|---|---|
| A — native Windows program | **8** | `bin\*.exe` + WebView2 DLLs (cannot run on Linux) |
| B — Windows-only script | **106** | `.ps1` / `.cmd` / `.vbs` (PowerShell, cmd, wscript) |
| C — JS that needs fixing | **82** | runs, but carries a Windows pattern (kill, CIM, paths, Edge) |
| D — JS that runs unchanged | **132** | nothing to do on Linux |
| E — configuration | **57** | `.json` / `.yml` / `.yaml` (with absolute Windows paths) |

---

## 1. Layer map — what makes each layer Windows-specific

| layer | where | on Windows today | on Linux |
|---|---|---|---|
| **1. engine** | `@deepseek-ai/dsh` (npx cache), `~/.dsh/profiles/web` | `pwsh` tool + `pwsh-sandbox` (ACL) | `bash` tool + `bash-sandbox` (bwrap/Landlock) — **ready** |
| **2. profile + plugins** | `~/.dsh/profiles/web/cordis.patch.yml` (10 inserts), `~/.dsh/.agent-presets/standard-free/agent.cordis.yml` (4 inserts), `plugins/` (15 plugins) | junction to the repo + YAML entry | `ln -s` + the same YAML — the fixes are **inside** the plugins |
| **3. LLM proxy** | `providers/proxy.mjs` (85 KB), `providers/config.json` | runs; `localOllamaGate()` blocks on win32 | runs; local Ollama **may be re-enabled** (§8) |
| **4. desktop shell** | `src\DshTray.cs` (134 KB), `src\DshWindow.cs` (179 KB), `src\DshLauncher.cs`, `src\Setup.cs`, `bin\*.exe`, `lib\WebView2*.dll` | WinForms tray + WPF/WebView2 window + AppUserModelID + EXE installer | **no 1:1 equivalent** → systemd + Chromium `--app` + `.desktop` (§6) |
| **5. operations** | `tools\` (94 files: 43 `.mjs`, 37 `.ps1`, 8 `.cmd`, 5 `.vbs`), `bot\`, `tray\dsh-tray.ps1` (73 KB) | PowerShell + VBS + `schtasks` | `mjs` + systemd timers; the `.ps1` files rewritten as `mjs` (or dropped) |
| **6. dev environment** | `tools\dev.ps1` (39 KB) → Caddy + `php-cgi` + hosts | `D:\Tools\caddy`, `D:\Tools\php\<ver>` | native `caddy` + `php-fpm`, `/etc/hosts` (root) — **simpler** |

---

## 2. Measurement — what carries Windows

Pattern totals across the repository (match counts; indicative only, some
`process.platform` branches are intentional):

| pattern | n | where |
|---|---|---|
| `WebView2` / `msedge` | 3216 | `src\DshWindow.cs`, `build.ps1`, `plugins\dsh-browser`, `state\webview2\*` (runtime) |
| `mklink` / junction | 554 | 15 × `plugins\*\install.ps1`, `tools\*` |
| drive-letter path (`D:\`, `C:\`) | 476 | `settings.yaml`, `providers\config.json`, `tools\*`, plugins |
| `pwsh` | 264 | `tray\dsh-tray.ps1`, `tools\*.ps1`, `plugins\dsh-*` |
| `wscript` | 171 | `bot\*.vbs`, `providers\*hidden.vbs`, `tools\*.vbs` |
| `%TEMP%` / `LOCALAPPDATA` | 154 | installers, `tools\*` |
| `powershell.exe` | 118 | `plugins\dsh-ui-extras\lib\index.js` (terminal panel), `tools\*` |
| `-WindowStyle Hidden` / `CREATE_NO_WINDOW` | 86 | VBS files, `.cmd` shims |
| `taskkill` | 77 | `plugins\dsh-process-guard`, `tools\restart*` |
| `schtasks` | 62 | `bot\register-hidden-task.ps1`, `providers\register-*.ps1` |
| `cmd /c` | 55 | `.cmd` wrappers |
| CIM / WMI | 55 | `tray\dsh-tray.ps1`, `plugins\dsh-process-guard\lib\identity.js` |
| `Stop-Process` | 43 | `tools\restart-*.ps1`, `plugins\dsh-rule-guard` |
| `'win32'` | 38 | `providers\proxy.mjs`, `providers\free-guard.mjs`, `chain-doctor.mjs` |
| `process.platform` | 35 | the same files + `tools\check-*.mjs` |
| `nvidia-smi` | 28 | `tools\display-*`, `plugins\dsh-heap-guard` |
| registry | 27 | `tools\install-native-startup.ps1`, `set-pinned-aumid.ps1` |
| `icacls` / ACL | 15 | `tools\patch-sandbox-no-window.ps1`, `plugins\dsh-ui-extras` |

By area (B + C files): `tools\` **83**, `providers\` **26**, `bot\` **13**,
`plugins\dsh-ui-extras` **10**, `dsh-ftp-deploy` 8, `dsh-koltseg` 7,
`dsh-process-guard` 6, `dsh-sandbox-sentinel` 5, `tray\` 5, `dsh-rule-guard` 4,
`dsh-browser` 3, `dsh-devadmin` 3, the rest 1–2.

> The number does **not** mean 106 scripts must be rewritten: the B list includes
> diagnostics, schedulers, installers, tests and obsolete files (`.bak`,
> `.retired-*`). Of the 83 `tools\` files only **9** are needed for Linux
> operation (§7, M3).

---

## 3. Requirements on Linux (what to install)

| # | requirement | why | check |
|---|---|---|---|
| 1 | **Node.js ≥ 22** (measured: 25.6.1) + npm | runtime of the engine and plugins | `node -v` |
| 2 | `git`, `openssh-client` | the repo's remote is SSH (`git@github.com:svandor/deepseek-harness-windows`) | `git -C <repo> fetch` |
| 3 | `bash` + coreutils | the Linux composition's `bash` tool (the `pwsh` tool does not mount) | `echo ok` |
| 4 | **`bubblewrap`** (recommended) or a **Landlock-capable** kernel (≥ 5.13) | `bash-sandbox` runs on these; without either: `SANDBOX_UNAVAILABLE` (fail-closed, it does not run unconfined) | `bwrap --version` / `tools/linux-preflight.mjs` |
| 5 | `ripgrep` — **not needed separately** | `dsh-tool-fs-search` uses the `@vscode/ripgrep` package, which ships the platform binary | — |
| 6 | **Chromium/Chrome** | the `browser` tool (today headless Edge) and the panes (today WebView2) | `chromium --version` |
| 7 | `systemd --user` | autostart + scheduled tasks + supervision (instead of the tray) | `systemctl --user status` |
| 8 | optional: `php` 8.x + `caddy` | `devadmin` / dev environment (the Linux counterpart of `tools\dev.ps1`) | `php -v`, `caddy version` |
| 9 | optional: `ollama` + NVIDIA driver | local model — **forbidden** under Windows, re-enableable on Linux (§8) | `ollama ps`, `nvidia-smi` |
| 10 | optional: `libnotify` (`notify-send`), `xdotool`/`wl-clipboard` | notifications, replacing `clip.exe` | — |
| 11 | **Not needed:** PowerShell, WebView2, `wscript`, Visual Studio Build Tools / `csc`, .NET SDK | layers 4–6 are not built on these on Linux | — |

So the existing requirement list (README: Windows 11 · Node ≥ 22 · `dsh` CLI ·
WebView2 · Roslyn `csc`) becomes **Node ≥ 22 + bwrap + Chromium** on Linux; the
rest drops away.

---

## 4. What demonstrably works already (no changes)

1. **Engine.** `@deepseek-ai/dsh@0.1.5-rc.3`, `dsh web` — the profile's
   `dsh.profile.bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]`;
   the base bundle gates per platform (`dsh-base/cordis.patch.yml:214–252`):
   `bash-sandbox` + `tool-bash` disabled on win32, `pwsh-sandbox` + `tool-pwsh`
   disabled on Linux.
2. **Native dependencies with prebuilt Linux binaries** (verified in the installed
   packages): `node-pty@1.2.0-beta.15` → `prebuilds/linux-x64`, `linux-arm64`;
   `koffi@3.3.1` → `@koromix/koffi-linux-x64`; `sharp@0.35.4` →
   `@img/sharp-linux-x64` (+ glibc/musl variants);
   `node-addon-require-builtin@0.1.6` → `node-addon-require-builtin-linux-x64-gnu`.
   Therefore `npm i -g @deepseek-ai/dsh` works on Linux **without a toolchain**.
3. **Most of the plugins** (D = 132 JS files): `dsh-model-pin`, `dsh-heap-guard`,
   `dsh-session-auto-continue`, `dsh-settlement-guard`, `dsh-koltseg`,
   `dsh-ftp-deploy` are logically platform-neutral — the Windows patterns in them
   are installers/paths, not algorithms.
4. **Proxy** (`providers/proxy.mjs`): `process.platform` is only used for the
   local-Ollama gate; on Linux that branch never triggers.
5. **Robot panel and bot jobs**: `bot/panel/server.mjs` (70 KB) is plain Node
   (port 4180), the jobs run on `bot/run-job.mjs`; PowerShell is only the wrapper.
6. **State and sessions**: JSON/JSONL under `state\` — only the absolute paths
   need replacing, not the format.

---

## 5. What needs fixing — category "C" (82 files), the load-bearing ones

Replacement table (pattern → Linux counterpart):

| Windows pattern | Linux counterpart |
|---|---|
| `powershell.exe -NoProfile …` | `/bin/bash -lc …` (or `sh -c`); in `dsh-ui-extras` `windowsShellPath()` becomes `shellPath()` with a `process.platform` branch |
| `Get-CimInstance Win32_Process` / `Get-NetTCPConnection` | `/proc/<pid>/` + `ps -o pid=,ppid=,pgid=,stat=,cmd=`; port: `ss -ltnp` |
| `taskkill /F /T /PID` | process group: `process.kill(-pgid, 'SIGTERM')`, then `SIGKILL` |
| `Stop-Process -Name` | stays forbidden (same intent) — on Linux the forbidden forms are `pkill -f` / `killall` |
| `mklink /J` (junction) | `ln -s` (`fs.symlink`) under `~/.dsh/profiles/node_modules` |
| `%TEMP%` / `%LOCALAPPDATA%` | `os.tmpdir()`, `$XDG_RUNTIME_DIR`, `~/.local/share/dsh` |
| `D:\Szerver\…`, `C:\Users\<felhasználó>\…` | project-relative path or `DSH_HOME`/`DSH_WORKSPACE` env |
| `msedge.exe` (headless) | `chromium` / `google-chrome` / `chromium-browser` (the existing CDP client works) |
| `clip.exe` | `wl-copy` / `xclip -selection clipboard` |
| `explorer.exe` | `xdg-open` |
| DPAPI / `icacls` | none (`~/.dsh/.credentials.yaml` file mode `chmod 600`) |
| `-WindowStyle Hidden`, VBS, `schtasks` | irrelevant; periodic work = systemd timer |

Largest items (in fixing order):

1. `plugins\dsh-ui-extras\lib\index.js` — 80 matches: **terminal panel**
   (`powershell.exe` spawn), git panel (portable), SSH panel, approvals,
   `/ui-extras/*` routes, `restart-node.js` (`taskkill`). This is the biggest job,
   because that plugin is the project's dashboard. **Refinement:** the panel's shell
   resolver is already platform-aware (`index.js:127`: `/bin/sh` on non-win32), so
   the skeleton is fine — the Windows-specific part is the *process lifecycle*:
   `taskkill /F /T` (2749–2794), the CIM-based command-line check (2709) and the
   PowerShell-based liveness list (2033).
2. `plugins\dsh-ui-extras\lib\client.js` — 34: dictionaries + panel strings (the
   word "powershell" is often only a label → not every match is a defect).
3. `plugins\dsh-sandbox-sentinel\lib\classify.js` — 22: the seven Windows error
   classes (pipe-capture, msys-sh, schannel, chromium, node-spawn, sandbox-write,
   access-denied-hu) must be replaced with Linux ones (§8).
4. `plugins\dsh-process-guard\lib\identity.js` — 16: PID identity via CIM; on
   Linux `/proc/<pid>/stat` starttime (same protection against PID reuse).
5. `plugins\dsh-devadmin\lib\index.js` — 15: calls `tools\dev.ps1`; on Linux
   `tools/dev.sh` or `dev.mjs` (caddy + php-fpm).
6. `plugins\dsh-browser\lib\edge.js` — 9: `findBrowser()` holds Edge paths; on
   Linux Chromium paths (CDP and profile handling unchanged).
7. `plugins\dsh-koltseg`, `plugins\dsh-ftp-deploy` — drive-letter defaults
   (`D:\Herd`, `D:\Szerver`), junction handling.
8. The 9 `tools\` files needed for Linux operation (§7, M3) plus
   `providers\start-fallback-proxy.ps1` (→ `start-fallback-proxy.sh`).

---

### 5.1 Per-plugin verdict (verified, 15 plugins)

An earlier survey report (`state\plugin-survey-report.md`, an untracked file) was
wrong in three places, so the table below is verified from the source files: it
attributed `dsh-devadmin`'s Windows code to `dsh-browser` (WINDIR, `cscript`,
`php.exe` — zero hits in the browser plugin); it claimed `install.ps1` was missing
for `dsh-hazi-robot` and `dsh-koltseg` (both **have** it); and it said
`dsh-ui-extras` has "no client on Linux" (the client is a web bundle, platform
independent).

| plugin | verdict | concrete work |
|---|---|---|
| `dsh-auto-status` | **portable** | no Windows pattern in `.js`; no `install.ps1` either → symlink only |
| `dsh-model-pin` | **portable** | pure Node; `pin.json` + settings section |
| `dsh-rule-guard` | **portable** | the engine is platform neutral; the Linux patterns in `policy.json` must be extended (§8) |
| `dsh-session-auto-continue` | **portable** | post-boot continuation, no platform branch |
| `dsh-settlement-guard` | **portable** | `agent/pre-step` filter, no platform branch |
| `dsh-terminal-tool` | **portable** | file mailbox (`state\terminal-*.json`); the panel side lives in `dsh-ui-extras` |
| `dsh-heap-guard` | **portable** | `nvidia-smi` exists on Linux too (optional) |
| `dsh-browser` | **small fix** | `lib\edge.js:18–21` Edge paths → Chromium candidates; CDP + profile handling unchanged |
| `dsh-koltseg` | **small fix** | `lib\engine\calc.js:22` `isWindows` branch; drive-letter defaults (`D:\Szerver`, `D:\Herd`) |
| `dsh-ftp-deploy` | **small fix** | `lib\engine\paths.js:4` `%APPDATA%\Felpuffanto`; `lib\engine\secrets.js:16–17` PowerShell call; junction assumption `profiles.js:54–57` |
| `dsh-hazi-robot` | **small fix** | BOT dir default (`C:\Szerver\…\bot`) → repo-relative (`HAZIROBOT_DIR` already overrides) |
| `dsh-process-guard` | **small fix** | `lib\identity.js:64,177` `Get-CimInstance Win32_Process` → `/proc/<pid>/stat` starttime; the kill path is already platform-gated (`identity.js:355`: `taskkill.exe` / `kill`) |
| `dsh-sandbox-sentinel` | **small fix** | the seven Windows classes (`pipe-capture`, `msys-sh`, `schannel`, `chromium`, `node-spawn`, `sandbox-write`, `access-denied-hu`) → Linux classes (§8) |
| `dsh-ui-extras` | **port (largest)** | `spawn powershell.exe` (terminal panel), `cmd.exe /c start` (~799), `taskkill /F /T` (2749–2794), CIM command line (2709), PowerShell liveness list (2033); `lib\index.js:127` already returns `/bin/sh` on non-win32; the **client bundle is platform independent**, no rewrite needed |
| `dsh-devadmin` | **rebuild / drop** | `tools\dev.ps1` (Caddy + `php-cgi` + hosts), `%APPDATA%` Startup, `cscript`/VBS, `php.exe` junction — on Linux `caddy` + `php-fpm` + `/etc/hosts` (root); the Windows admin part is not portable |

`install.ps1`: present in **13 of 15**; missing in `dsh-auto-status` and
`dsh-ui-extras` (symlink only there, the YAML entry is manual).

---

## 6. What cannot be ported — and what replaces it

| Windows component | size | what it does | Linux replacement |
|---|---|---|---|
| `src\DshTray.cs` | 134 KB | WinForms tray icon, menu, single-instance mutex, harness supervision, boot-guard call, `wscript`-launched background commands | **`systemd --user`** unit (`dsh-harness.service`, `Restart=on-failure` + `StartLimitBurst/IntervalSec`); `notify-send` for messages; CLI/`.desktop` instead of a menu |
| `src\DshWindow.cs` | 179 KB | WPF + WebView2, 1–6 panes, geometry memory, token watcher, theme injection | `chromium --app=<token-URL> --user-data-dir=…` for panes + `tools/linux-window.mjs` token watcher; the pane split cannot be reproduced 1:1 (decision: §9) |
| `src\DshLauncher.cs` | 9 KB | AppUserModelID, taskbar pinning, single instance | `.desktop` entry + `gtk-launch`; pinning is the desktop environment's job |
| `src\Setup.cs` + `tools\build-installer.ps1` | 17 KB | EXE installer (ZIP + `/dir`, `/silent`) | `install.sh` + `tar.gz` (optionally `.deb`) |
| `src\PendingUpdate.cs` + `bin\*.new` swap | 7.5 KB | updating next to a running exe (Windows file locking) | `git pull` + `systemctl --user restart` — the `.new` logic is pointless on Linux |
| `src\HarnessBootGuard.cs` | 21 KB | boot guard: patch rollback, safe mode, circuit breaker, `state\harness-boot.jsonl` | systemd `Restart=on-failure` + `StartLimit*`; the patch rollback can be ported into `tools/boot-guard.mjs` (the decision logic is ready) |
| `tray\dsh-tray.ps1` | 73 KB | the PowerShell side of the tray logic | **not needed** |
| `*.vbs` + `schtasks` (171 + 62 matches) | — | invisible launching, periodic tasks | systemd timers (the "console flash" problem does not exist on Linux) |
| `Make-icons.ps1` | 6 KB | generating icons from SVG | `rsvg-convert`/`inkscape` or pre-generated PNGs (optional) |

**What we gain on Linux:** the Windows-specific failure classes that cause pain
today (capturing a named pipe in the sandbox, `schannel` TLS errors, Chromium
failing to start inside the sandbox, silent `pwsh` timeouts, the truncated
`GIT_CONFIG_*` env pair, WebView2 retry avalanches) **disappear at the root** — no
plugin is needed for them.

---

## 7. Work packages (order, size, acceptance test)

| # | package | size | acceptance test |
|---|---|---|---|
| **M0** | engine + `dsh web` on Linux | 0.5 h | `npx @deepseek-ai/dsh@0.1.5-rc.3 web --no-open` → token appears, `curl -s http://127.0.0.1:3080` answers, session list loads |
| **M1** | profile + all 15 plugins installed via symlink | 2–4 h | `~/.dsh/profiles/node_modules/dsh-ui-extras → <repo>/plugins/dsh-ui-extras` (symlink), the 10 inserts + 4 preset rows in place, `dsh web` **boots** (all `- id: …` blocks load), `/ui-extras` answers |
| **M2** | plugin fixes (§5, items 1–8) | 2–3 days | `node tools/check-plugin.mjs` green; every plugin's own tests pass on Linux; the `browser` tool produces a `shot` with Chromium; the terminal panel opens `bash`; process-guard identifies from `/proc` |
| **M3** | Linux operations: the 9 `tools\` files as `mjs` | 1 day | `tools/linux-preflight.mjs` green; `state\harness.url` refreshed; restart goes through the systemd unit; `tools/restart-harness.sh` works |
| **M4** | robot panel + proxy + scheduling | 1 day | `bot/panel/server.mjs` on 4180, watchdog as a systemd timer; `providers/proxy.mjs` on 4123, `/healthz` `ok`; the retune timer runs (a log line appears) |
| **M5** | dev environment (php + caddy) | 1 day | the `devadmin` panel lists projects, `<project>.test` is served, `php -v` is the expected version |
| **M6** | re-enabling the Windows-disabled capabilities (§8) | 0.5 day | `/healthz` → `localOllama.allowed = true`; `nvidia-smi` shows the loaded model; `tools/check-model-pin.mjs` green |
| **M7** | textual layer: Linux `AGENTS.md` + session hint | 0.5 day | a Linux session receives **no** Windows P0 rules (VBS, WMI, focus) and receives the Linux set (systemd, `bwrap`, `ln -s`, `/proc`) |

**Why this order:** without M0–M1 there is nothing to fix; without M2 the UI is
unusable; M3–M4 deliver the "no terminal needed" experience; M6–M7 bring back the
capabilities disabled under Windows and stop the model from following the wrong
rule set.

---

## 8. What to re-enable on Linux (disabled under Windows)

1. **Local Ollama** — the reason for the ban was Windows-specific (memory /
   pagefile, AGENTS.md 2.1). Four places, details in the header of
   `providers\settings.ollama-local-disabled.yaml`:
   `~/.dsh/settings.yaml` → (1) `llm-pi-ai.providers.ollama-local`,
   (2) `subagent-worker.models.local-only`, (3) `subagent-model-selection.allowedModels`,
   (4) `providers/config.json` → `localOllama.enabled: true` **and** copy
   `archivedTargets` back to the end of the route chains (worker, free-quota,
   deepseek-chat, fast-chat, vision-worker, auto.rules.kep, local-only).
   Verification: `curl -s http://127.0.0.1:4123/healthz` → `localOllama.allowed: true`;
   `node providers/free-guard.mjs --no-probe` → no rule violation; after loading
   `nvidia-smi`. `DSH_ALLOW_LOCAL_OLLAMA=1` is not needed on Linux (the gate only
   blocks on win32).
2. **Sandbox permission presets** — the `permission` row is disabled on Windows
   because `pwsh-local` provides no `sandboxMode`. On Linux `bash-sandbox` does,
   so the presets **are usable**: the `read-only` / `workspace-write` /
   `danger-full-access` switch appears in the UI. The `pwsh-local` insert is **not**
   needed.
3. **`dsh-model-pin`** — works unchanged; only `pin.json` and the
   `~/.dsh/settings.yaml` section remain, junction → symlink.
4. **`dsh-sandbox-sentinel`** — instead of the seven Windows classes, Linux
   classes: `SANDBOX_UNAVAILABLE` (missing bwrap / `Operation not permitted`),
   `bwrap: … failed`, `OOM`/`Killed`, `ENOSPC`, `Permission denied` (`EACCES`),
   `command not found`. The plugin's structure (classify + note + log) is fine.
5. **`dsh-rule-guard`** — the `delete-needs-trash` rule must catch the **real**
   danger on Linux: `rm -rf`, `find -delete`, `rsync --delete`, `git clean -fdx`,
   `dd of=`, `shred`, `truncate -s 0`; the Linux forms of `no-name-kill`:
   `killall`, `pkill -f`, `kill $(pgrep …)` — same intent (AGENTS.md 1.6),
   different pattern. The `l12-*` rules stay unchanged.
6. **Linux `AGENTS.md`** — of the P0 rules the **focus/window** rule stays
   meaningful (no popup window, no automatic window opening), but the
   VBS/wscript pattern, `-WindowStyle Hidden`, WMI/CIM and the "Windows restarts
   the DSH" reasoning are **not** valid. The session-start hint (the
   `dsh-sandbox-sentinel` `session-start` text) must be filtered per platform too,
   otherwise the model will keep using the Windows sandbox tricks on Linux.

---

## 9. Risks and decisions

| # | question | recommendation |
|---|---|---|
| 1 | Is a **tray icon** needed on Linux? | No. systemd `--user` + `.desktop` + `notify-send` is enough. If it must exist: an AppIndicator (Python/GTK) helper — not a port of the C# tray. |
| 2 | Is the **4–6 pane split** needed? | The WPF split cannot be reproduced 1:1. Realistic: one Chromium `--app` window per workspace, or a browser tab. This is a **product** question, not technical. |
| 3 | Does the Windows branch stay alive in parallel? | Yes, as long as the user also uses Windows → every fix behind a `process.platform` branch, `tools/portability-scan.mjs` as the regression meter, and the `.ps1` files **kept** (just not called). |
| 4 | Absolute paths (476 matches) | Both ends belong in one place: `DSH_WORKSPACE` / `DSH_HOME` env + a `repoRoot()` helper in the plugins. The paths in `settings.yaml` and `providers/config.json` are a separate list. |
| 5 | `.credentials.yaml` (API keys) | On Windows it relies on file permissions; on Linux `chmod 600` + `~/.dsh` `700`. Verify it is not DPAPI-encrypted (the file looks like plain YAML → probably portable). |
| 6 | Truncated `GIT_CONFIG_COUNT` env pair | Windows-specific bug (AGENTS 2026-11-30/8). Must be re-tested on Linux; if it returns, the bug site is the `dsh-app-boot` env whitelist. |
| 7 | Migrating the old `state\` | JSON/JSONL can be migrated, but `panels/webview2`, `harness.url`, `*.pid`, `tray.*` **cannot** — they are platform- and process-specific. |
| 8 | The repo's identity | `deepseek-harness-windows` — for a Linux branch either a shared repo with platform branches or a new repo. This is **the user's decision**. |

---

## 10. Checklist on Linux (after the work)

```bash
node -v                                  # >= 22
node tools/linux-preflight.mjs           # every requirement green
npx @deepseek-ai/dsh@0.1.5-rc.3 --version
ls -l ~/.dsh/profiles/node_modules | grep dsh-    # the 15 plugin symlinks
systemctl --user status dsh-harness.service
curl -s http://127.0.0.1:3080/ | head -3          # the UI answers
curl -s http://127.0.0.1:4123/healthz | head -c 400
node tools/portability-scan.mjs --json | head -20 # the C bucket shrinks
node tools/check-plugin.mjs
node plugins/dsh-model-pin/test/pin.test.mjs
for p in plugins/*/test/*.test.mjs; do node --test "$p" || echo "FAIL: $p"; done
bwrap --version                          # the sandbox backend (or Landlock)
chromium --version                       # the browser tool
```

**Done when:** `dsh web` runs under systemd, the UI is reachable from the browser,
all 15 plugins load, the terminal panel opens `bash`, the `browser` tool produces a
screenshot with Chromium, the proxy and the robot panel run, the scheduled tasks
have moved to systemd timers, and local Ollama — if wanted — is switched back on.

---

## 11. Files this plan adds

- `tools/portability-scan.mjs` — the inventory above (repeatable, `--json`/`--csv`).
- `tools/linux-preflight.mjs` — checks the requirements in §3.
- `docs/LINUX-ATTELEPITES.md` — the same document in Hungarian.

---

## 12. Appendix — the concrete command sequence for M0–M1

> **WARNING:** this sequence has **not been run on Linux yet** (the plan was written
> on Windows). Execute it step by step and read the output — do not fire it blindly.

```bash
# ── M0: engine ──────────────────────────────────────────────────────────────
node -v                                        # must be >= 22
npm i -g @deepseek-ai/dsh@0.1.5-rc.3           # or a bare npx, see below
dsh --version
# first start: the engine creates ~/.dsh/profiles/web from the shipped `web` template
dsh web --no-open &                            # background; the token lands under ~/.dsh
sleep 5 && curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3080   # 401 = alive

# ── M1: profile + plugins ───────────────────────────────────────────────────
REPO=/srv/dsh/repo                             # clone location (instead of D:\Szerver\…)
DSHNM=~/.dsh/profiles/node_modules
mkdir -p "$DSHNM"
for dir in "$REPO"/plugins/*/; do              # 15 plugins, symlink instead of junction
  name=$(basename "$dir")
  ln -sfn "$REPO/plugins/$name" "$DSHNM/$name"
done
ls -l "$DSHNM" | grep dsh-                      # check: all 15 are visible

# carry over the Windows profile patch and preset (CONTENT UNCHANGED, only the
# referenced paths become $REPO):
#   ~/.dsh/profiles/web/cordis.patch.yml          (10 inserts + the tool-subagent
#                                                  override + compaction-basic thresholdRatio)
#   ~/.dsh/.agent-presets/standard-free/agent.cordis.yml   (4 inserts: terminal-tool,
#                                                  browser, sandbox-sentinel, settlement-guard)
#   ~/.dsh/settings.yaml                          (the Windows file, with the absolute
#                                                  paths replaced)

# ── verification ───────────────────────────────────────────────────────────
node "$REPO/tools/linux-preflight.mjs"
dsh web --no-open                               # boot; every `- id: …` block loads
```

**If the boot dies on a plugin entry:** remove the `- insert:` blocks from
`cordis.patch.yml` one by one (they apply in order) and the error message
(`failed to apply loader entry`) names the faulty one — exactly the behaviour that
`tools\recover-harness.ps1` and the boot guard cover on Windows.

---

## 13. Installing on Linux from git (what actually exists today)

The repository root has an **`install.sh`**, and `linux/` holds the Linux
counterpart of the Windows desktop shell (systemd units, window launcher,
`.desktop`). It is the pair of `install.ps1` + tray + `DshWindow.exe`.

```bash
git clone git@github.com:svandor/deepseek-harness-windows.git ~/dsh/repo
cd ~/dsh/repo
npm i -g @deepseek-ai/dsh          # or: npx @deepseek-ai/dsh@latest web --no-open
dsh web --no-open &                # first start: creates the ~/.dsh profile
bash install.sh --dry-run          # shows what it would do (changes nothing)
bash install.sh --systemd          # plugin symlinks + profile + systemd + .desktop
systemctl --user start dsh-harness.service
bash linux/dsh-window.sh           # the window (Chromium --app) on the token URL
```

What `install.sh` does:

| step | what | Windows counterpart |
|---|---|---|
| 1 | **symlinks** for the 15 plugins into `~/.dsh/profiles/node_modules` (never deletes: renames to `.bak-<timestamp>`) | `install.ps1` + junctions |
| 2 | installs the profile patch (`linux/profile/cordis.patch.example.yml`) and the 4 preset inserts (`linux/preset-inserts.yml`) | manual patch editing |
| 3 | systemd units + `.desktop` (`--systemd`) | tray + `install.ps1 -AutoStart` |
| 4 | `node tools/linux-preflight.mjs` | — |

The token URL's source of truth on Linux is the engine's own log:
`~/.dsh/dsh-web/harness.log` → `dsh web: http://127.0.0.1:3080/?token=…`
(`linux/dsh-window.sh` reads it, so nothing has to be copy-pasted by hand).

> **HONEST STATUS (2026-12-07):** these four scripts have **not been run on Linux
> yet**, and could not be run on this machine (the sandbox MSYS shell cannot start:
> `couldn't create signal pipe`; the WSL service returns `E_ACCESSDENIED`).
> `install.sh --dry-run` is therefore the mandatory first step on the Linux host.
> **Verified on Windows**: the two `tools\*.mjs` (run and `--json`), the structure
> of the YAML templates, and the paths/references inside them.
>
> **Not yet Linux-ready in this release:** `dsh-process-guard`'s `/proc` identity,
> `dsh-ui-extras` process termination (`taskkill /T`), `dsh-sandbox-sentinel`'s
> Linux error classes, `dsh-browser`'s Chromium lookup, and the 9 Linux-operation
> `tools\` scripts (M2–M3). Without them the UI **starts and is usable**, but the
> parts above may fail on Linux.

---

## 14. Implemented Linux shell (2026-12-08)

The previously untested release was replaced on Linux by a **separate `dsh`
profile**; the `web` profile stays untouched, so the plain `dsh web` fallback
keeps working.

### 14.1 What was built

| component | file / location | what it does |
|---|---|---|
| shell | `linux/shell/dsh_shell.py` | 2 app-level workspaces × 3 panes (PySide6 + QtWebEngine), a persistent profile per pane; QSystemTrayIcon menu (workspace 1/2, 1–6 panes, reload, restart harness, logs, quit) |
| supervision | same file | starts `dsh --profile dsh`, reads the token from **stdout** (0.2.2 has no `~/.dsh/dsh-web/harness.log`), writes `DSH_STATE_DIR/harness.url`; backoff 2/4/8/16/30 s, max 5 attempts; single instance (QLockFile + QLocalServer) |
| profile | `~/.dsh/profiles/dsh` | the 15 plugin symlinks + `linux/profile/dsh.patch.yml`; the `web` profile is untouched |
| preset | `~/.dsh/cordis.patch.yml` + `linux/profile/preset-standard-free.patch.yml` | the `standard-free` agent preset as a **0.2.2 bundle declaration** (0.2.2 no longer reads the legacy `.agent-presets/` directory) |
| state | `~/.local/state/dsh-linux` (`DSH_STATE_DIR`) | per-OS state; the 3.5 GB Windows `state/` (WebView2 + browser profiles) is not mixed in |
| installer | `install.sh` | plugins, profile, home patch, Windows settings/credentials import, shell, KDE autostart, systemd; dry-run, backups, never deletes |
| systemd | `linux/systemd/*.in` | proxy (4123), robot (4180), retune timer; the harness unit is installed but **not enabled** (the tray owns it) |

### 14.2 Verified state

- `dsh --profile dsh --dump-config`: the `standard-free` declaration and the 4
  project agent tools (terminal, browser, sandbox-sentinel, settlement-guard).
- isolated boot: 0 import failures, HTTP 401, token; offscreen shell smoke:
  6/6 panes loaded, `SMOKE_OK`.
- visible Wayland launch: shell + `dsh --profile dsh` on 3081 (3080 was held by
  the old instance), 3+3 panes, tray StatusNotifierItem, the screenshot shows the
  “Standard (ingyenes delegálás)” preset and the cost panel.
- `dsh-proxy` `/healthz`: `{"ok":true,"usable":true,"workerUsable":true,"missingKeys":{}}`;
  the robot panel returns HTTP 200 on 4180; the proxy reads the keys from the
  `.credentials.yaml` `refs:` block (`DSH_HOME` in the unit).
- `node tools/linux-preflight.mjs`: every required check is green (Helium,
  PySide6/QtWebEngine, installation, engine 0.2.2-rc.5).

### 14.3 Known limitations

- the `deepseek-account` client logs a `network` error for the balance/profile
  request (model listing and sign-in work);
- `dsh-devadmin` is disabled on Linux (no caddy/php-fpm);
- `dsh-sandbox-sentinel`'s Linux classes and `dsh-ftp-deploy`'s secret store are
  not complete on Linux yet;
- the Windows “4th surface: robot panel” is not yet a separate pane in the shell;
- the Windows WebView2/browser-profile caches (2.8 GB + 563 MB) still live in the
  shared NTFS `state/`; Linux does not use them.

### 14.4 Usage

```bash
bash install.sh --systemd --dry-run
bash install.sh --systemd
~/.local/bin/dsh-shell          # 2×3 + tray
dsh web --port 0                # plain fallback (web profile untouched)
```
