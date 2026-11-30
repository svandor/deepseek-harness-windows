# dsh-settlement-guard — a lezárási közlés ne legyen a kör válasza

**Probléma (mért eset).** 2026-11-30 05:30Z, L12 „Chatbot működése és
biztonsága” (`session-527f92d1`, a felhasználó képe a beszélgetésről). A szülő
ágens a **1/42. lépésben elkészítette a teljes választ**, majd a **saját**
`interrupt_agent` hívásaival leállította a két háttér-ágensét. A **1/43.
lépésben** már csak a második gyerek lezárási közlése érkezett, a modell pedig
erre „válaszolt”:

> „A leállítás megtörtént, a háttér-ágens nem végzett további munkát. Ez a
> válaszon nem változtat: …”

Mivel a felület a kör **utolsó** assistant-üzenetét mutatja, a valódi (hosszú)
válasz helyett ez jelent meg. A felhasználó azt írta: „nem kaptam választ” — a
2. körben az ágens újra kiadta a választ.

**Mi a hiba pontosan.** A DSH két viselkedése ütközik:

1. a háttér-alügynök lezárulási közlése `user` szerepű üzenet, amelyet a futó
   kör **következő lépésébe** helyez (`dsh-subagent` `notifySettlement()` →
   `sendWaking(parent, message, 'steer')`);
2. a kör „válasza” a modell **utolsó** szöveges üzenete, ezért a közlésre adott
   rövid nyugtázás **felülírja** a már megírt választ.

A közlés tartalma a szülő számára redundáns: a leállítást **ő kérte**, a
`interrupt_agent` tool eredménye („interrupt requested for agent …”) már az övé,
a lezárt gyerek pedig a definíció szerint nem végez több munkát.

## A döntés (miért nem elég a „van közlés” feltétel)

A mért napló megmutatta a **csapdát**: a lezárási közlés a **1/42. lépésben is**
ott volt — abban a lépésben, amelyikben a **valódi válasz** megszületett. Egy
„közlés → nyeld el” szabály tehát a *valódi választ* tüntette volna el, ami
rosszabb, mint az eredeti hiba.

Ezért a plugin **csak akkor** nyeli el a lépést, ha mind teljesül:

| feltétel | miért |
|---|---|
| a lépés belépő üzenetei között van `source.kind: 'subagent-settled'` közlés | ez a DSH lezárási közlése |
| nincs valódi felhasználói/ágens-input (a DSH rendszer-kontextusa és a plugin-üzenetek nem számítanak) | nincs információvesztés |
| minden közlés olyan gyerekről szól, amelyet **ez a szülő** a saját `interrupt_agent` hívásával állított le | a szülő a kérést már ismeri |
| a kör **már befejezte a munkáját**: az utolsó assistant-üzenet ebben a körben **szöveg volt, tool-hívás nélkül** | csak a *befejező* lépés válik meta-válasszá |

Ha bármelyik nem teljesül, a döntés **változatlanul** megy tovább (`next()`).

| eset | viselkedés |
|---|---|
| a gyerek magától végzett („finished…”) | a jelentés **változatlanul** a szülő következő lépésébe kerül (ez a delegálás lényege) |
| a gyerek hibázott / elfogyott a kerete | változatlanul továbbmegy |
| a közlés abba a lépésbe esik, amelyik még dolgozik (mért 1/42.) | **változatlan** — a valódi válasz nem veszik el |
| valódi felhasználói/ágens-üzenet is van a lépésben | a közlés **nem** esik el |
| a leállítást nem a szülő kérte | változatlan |
| a közlésből nem olvasható ki a gyerek-azonosító | változatlan (biztonságos irány) |
| nincs assistant-rekord (a plugin később lépett be) | változatlan |
| hiba bármelyik hookban | a döntés változatlanul továbbmegy, a boot nem áll meg |

**Honnan tudja, ki kérte a leállítást, és hol tart a kör?** Két valódi adatforrásból:

- `session/event` → `tool/call`, ahol `data.name === 'interrupt_agent'` (az
  `agent_id` argumentumból), illetve `assistant/message` (a kör állapota:
  `hasText` / `hasToolCalls`);
- tartalékul `tools/post-execute` (`exec.name === 'interrupt_agent'`).

A nyilvántartó **session-önként** izolált (a DSH egy host-processzben futtat
minden munkamenetet), korlátos méretű (max. 500 bejáratás / 256 session) és
lejáró (alapból 15 perc).

## A mechanizmus

A DSH hivatalos bővítési pontja a `agent/pre-step` **vízesés**: „Reject a
proposed step or replace the messages that enter it.” A plugin itt `{kind:'enter',
messages: []}` döntést ad, mire a hurok lezárja a kört modell-hívás nélkül — a
kör utolsó assistant-üzenete így a valódi válasz marad.

## Fájlok

| fájl | szerep |
|---|---|
| `lib/guard.js` | tiszta logika (harness nélkül tesztelhető): a közlés felismerése, a gyerek-azonosító, az `interrupt_agent` kiolvasása, az assistant-állapot, a döntés |
| `lib/index.js` | a három hook (`session/event`, `tools/post-execute`, `agent/pre-step`) + naplózás |
| `test/guard.test.mjs` | 21 teszt a logikára (a mért szövegekkel, a mért 1/42. vs 1/43. esettel) |
| `test/plugin.test.mjs` | 12 teszt hamis `ctx`-szel (a mért eset újrajátszása, minden mellékág, session-izoláció) |
| `install.ps1` | junction + preset bejegyzés (+ `-Check`, `-Remove`) |
| `tools/check-settlement-guard.mjs` | telepítés + repó ellenőrzése (kilépés 0/1/2) |
| `tools/settlement-replay.mjs` | **valódi session-naplón** újrajátsza a viselkedést (bizonyíték) |

## Telepítés

A `~\.dsh` a sandboxon kívül van, ezért **normál PowerShell-ablakból**:

```powershell
.\plugins\dsh-settlement-guard\install.ps1
node tools\check-settlement-guard.mjs --verbose
```

Érvénybe lépés: a **következő Harness-indításnál** (a preset boot-időben
töltődik; AGENTS.md 1.5 — a futó Harness-t nem indítjuk újra).

## Bizonyíték (újrajátszás a valódi naplón)

```powershell
node tools\settlement-replay.mjs "C:\Users\info\.dsh\sessions\--D-Herd-termeszetgyogyaszoktatas-L12--\session-527f92d1-2539-494a-a0aa-547db918427e\session.v3.jsonl.zstd"
```

Mért kimenet:

```
STEP 1/42: notice-only (54157422…) → PASSED-THROUGH     ← itt született a VALÓDI válasz
STEP 1/43: notice-only (4894b917…) → SUPPRESSED         ← ez adta a meta-választ
CONTROL_PASSTHROUGH=true
SUPPRESSIONS=1
VERDICT=OK
```

## Tesztek

```powershell
node plugins\dsh-settlement-guard\test\guard.test.mjs    # 21/21
node plugins\dsh-settlement-guard\test\plugin.test.mjs   # 12/12
node tools\check-settlement-guard.mjs
node tools\settlement-replay.mjs <session>
```

## Napló

`~\.dsh\settlement-guard.log` (JSONL):

```json
{"at":"…","kind":"suppress","session":"527f92d1…","turn":1,"step":43,"children":["4894b917…"],"notices":[{"child":"4894b917…","text":"Background subagent 4894b917… was stopped before it finished. Its closing message: …"}]}
```

`kind: 'interrupt-recorded'` sor jelzi, amikor a szülő leállítási kérését
rögzítette a plugin. A napló 512 KB-nál újraindul.

## Kikapcsolás

A preset bejegyzés `config: { enabled: false }` mezője vagy
`.\plugins\dsh-settlement-guard\install.ps1 -Remove`.

## Ismert korlát

Ha a lezárási közlés akkor érkezik, amikor a szülő **éppen nem fut** (a kör már
lezárt), a DSH a közléstől új kört nyit; az új körben nincs „előző assistant-
üzenet”, ezért a plugin nem nyeli el (nincs assistant-rekord az adott körre) —
a modell ott röviden nyugtázza a közlést. Ez szándékos: ilyenkor a közlés
**valóban új információ** lehet a szülőnek (pl. egy háttérben végzett gyerek
jelentése), és nincs „felülírt válasz” sem.
