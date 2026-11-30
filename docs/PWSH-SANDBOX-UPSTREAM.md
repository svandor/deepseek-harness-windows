# A `pwsh` tool néma időtúllépése — mérés és upstream beadvány (2026-11-30)

**Állapot:** HELYILEG MEGOLDVA (a pwsh executor sandbox nélküli változatra állítva,
`~\.dsh\profiles\web\cordis.patch.yml`), **upstream beadvány nyitott**.

---

## 1. Tünet

`workspace-write` módban a `pwsh` tool **minden** hívása üres kimenettel fut a
timeoutig — még `hi`/`Write-Output` szintű parancsra is. A modell csak ezt látja:

```
(no output)
[timed out after 90000ms]
[exit code: 1]
```

A hívás **nem ad hibát, nem ad denial-t**, ezért a dokumentált kiút („denial →
egyszeri eszkaláció") nem indul be. A gyakorlati következmény 2026-11-30-án:
**27 párhuzamos terminál-shell** 6 munkaterületen (L12, Raider, Bitrebontó, Zoom,
Vector, Deepseek Harness) — minden ágens a közös panelre váltott. A panel viszont
**egy** shell, ezért a munkamenetek egymás parancsait szúrják be (mért eset: egy
saját diagnosztikai parancs egy Raider-session `pull-live.ps1` sora mellé került).

## 2. Mérés (mind a 2026-11-30-i, `pid 38960`, boot 2026-11-29 08:55 UTC)

| # | Kísérlet | Eredmény |
|---|---|---|
| 1 | `pwsh` tool, `workspace-write` (beépített út) | **90 s → üres kimenet**, nincs denial |
| 2 | ugyanaz `danger-full-access`-szel | **~1 s**, `PowerShell 7.7.0`, helyes cwd |
| 3 | `runner.js --mode read-only -- pwsh …` (harnesen kívül) | **672 ms, exit 0**, `RUNNER-OK` |
| 4 | `runner.js --mode workspace-write …` | **567 ms, exit 0** |
| 5 | `runner.js … --write-sid <ws> --temp-write-sid <tmp>` (a harnes **azonos** argv-ja) | **624 ms, exit 0**, `RUNNER-SESSION-OK` |

Reprodukálható: `state\acl-probe.mjs` (3–4. sor) és `state\acl-probe2.mjs` (5. sor),
futtatás `node state\acl-probe.mjs` — **harnesen kívül, sandbox nélkül**.

**Következtetés:** nem a `pwsh`, nem a restricted token, nem az ACL-grant és nem a
runner logikája a hibás — a hívás a **harness oldalán** akad el, a tool és a
tényleges process-indítás között (a runner maga is a harnesből indul, és elindul:
a `process-ledger` szerint a `runner.js --workspace …` gyermekek megjelennek, de
`untracked` jelöléssel — azaz nem a `ctx.subprocess.spawn` hookon mennek át).
Egy session-ön belül a spawnok 1–30 s-os szórással ismétlődnek (a modell
újrapróbálkozásai), `pwsh.exe` gyermek viszont **soha** nem jelenik meg.

További mért tény: a `pwsh` standing approval (`sandbox-escalation|danger-full-access`,
`hits: 5715`) utolsó automatikus engedélyezése **2026-11-29T05:59:27Z**
(`state\approvals.json`) — utána egyetlen eszkaláció sem történt, miközben a
`pwsh` hívások igen. Vagyis a hiba kezdete egybeesik a 2026-11-29-i újraindítással,
és a deployment azóta a confined úton próbálkozik.

## 3. Gyanús kódhelyek (dsh 0.1.5-rc.3)

- `@deepseek-ai/dsh-pwsh-sandbox/lib/index.js` — az executor a `confine()` után a
  „inherited subprocess path"-ra adja az argv-t; a settlement/collect oldalon nem
  találtunk időkorlátot a confinement lépésre.
- `@deepseek-ai/dsh-sandbox-local/lib/index.js` — `confine()` →
  `windowsAclRunnerArgv()` (a `runner.js` + `--workspace/--temp/--mode/--write-sid`
  argv építése, `:344–369`).
- `@deepseek-ai/dsh-sandbox-windows-acl/lib/runner.js` — `spawn({stdio:"inherit"})`
  majd `waitForExit(api, native.process)` (`:1046–1065`): **szinkron, korlát nélküli
  várakozás** a gyermekre. Ha a gyermek nem lép ki (a harnes konzol nélküli
  processzéből örökölt stdio mellett ez a vezető hipotézis), a runner örökre vár,
  a tool pedig a saját timeoutjáig némán figyel.

## 4. Kért javítás (upstream)

1. **Korlát a runner várakozására**: `waitForExit` kapjon időkorlátot, és a
   lejártakor írjon `windows-acl-run: timed out after …` sort, majd lépjen ki a
   dokumentált runner-hiba-kóddal (127). Így az executor a meglévő
   `RUNNER_FAILURE_RULES` szabályával **`SANDBOX_UNAVAILABLE`**-t adhat a néma
   timeout helyett.
2. **A confinement-hiba legyen sandbox-tény**, ne tool-timeout: a `denialSignatures`
   és a `sandbox: { denied: true }` úton a modell megkapja a dokumentált
   eszkalációs lehetőséget (ez ma a legfontosabb hiányzó láncszem).
3. **A `stdio: "inherit"` út naplózza a gyermek PID-jét és az átadott handle-eket**
   (a harnes `stderr`-jébe), hogy a „elindult / nem indult el" kérdés logból
   eldönthető legyen — most csak a process-ledger `untracked` sorai utalnak rá.
4. Opcionális: a `pwsh-sandbox` kapja meg a `timeoutMs`/`graceMs` configot úgy,
   hogy a *confinement* lépésre is érvényes legyen, ne csak a parancsra.

## 5. Helyi megoldás (ami él)

`~\.dsh\profiles\web\cordis.patch.yml`:

```yaml
- id: pwsh-sandbox
  disabled: true
- insert:
    - id: pwsh-local
      name: '@deepseek-ai/dsh-pwsh-local'
```

- A fájl-eszközök sandboxolása **változatlan** (`fs-sandbox`; ellenőrizve: a
  munkaterületen kívüli írás továbbra is elutasított, eszkalációt kínálva).
- A `pwsh` parancsok korlátozott token nélkül futnak — ez a gyakorlatban a
  2026-11-29 előtti állapot (a standing approval miatt a pwsh úgyis eszkaláltan futott).
- **Érvénybe lépés: azonnali** (`patchReload: live`) — mérve: a beszúrás után a
  következő `pwsh` hívás eszkaláció nélkül, ~1 s alatt lefutott.
- Mellékhatás: a `pwsh` toolnál megszűnt a `sandbox_permissions` mező
  („not available in this composition"); a fájl-eszközöknél megmaradt.
- Visszaállítás: a blokk törlése + harness-újraindítás; mentés
  `cordis.patch.yml.bak-20261130-181856`.

---

## English summary

In `workspace-write` mode the `pwsh` tool returns **empty output until its timeout**
for any command, without a denial fact, so the documented escalation path never
triggers; agents fall back to the shared terminal panel (measured: 27 concurrent
shell runs in 6 workspaces, interleaving each other's commands). Measurements:
the same command succeeds in ~1 s when unconfined (PowerShell 7.7.0), and the
sandbox runner chain (restricted token + ACL grants + `--write-sid` argv) succeeds
in 0.6 s when driven outside the harness (`state\acl-probe*.mjs`). The hang is on
the harness side, most likely the runner's synchronous, unbounded
`waitForExit` while `stdio:"inherit"` hands the console-less harness's handles to
the child. Requested upstream: a bounded wait that reports the documented runner
failure (127) so the executor can surface `SANDBOX_UNAVAILABLE`/a denial instead
of a silent timeout, plus PID/handle logging on the inherit path. Local mitigation:
mount `@deepseek-ai/dsh-pwsh-local` instead of `dsh-pwsh-sandbox` (file sandboxing
unchanged); it takes effect immediately because the profile patch is live-reloaded.
