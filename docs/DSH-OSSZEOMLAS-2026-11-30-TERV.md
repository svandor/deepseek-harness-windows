# DSH-összeomlás 2026-11-30 — átvett felmérés és javítási terv

**Státusz: TERV — ehhez a dokumentumhoz nem tartozik kódmódosítás.** A felmérés a
Vector repó `state\2026-11-30-dsh-oom-es-restart-loop.md` dokumentumát veszi át,
az állításait a forrásnaplókon újraellenőrizve, és a DSH oldalán javítandó
pontokra fordítja le.

> **ÁLLAPOTFRISSÍTÉS (2026-12-01 05:40).** A H1 (kezeletlen spawn-`error` → a host
> halála) és a H3 egy része (elavult `credentials`-zár) megvalósult. A H2/H3
> *következményét* egy új réteg szünteti meg: **boot-őr** a tálcában
> (`src\HarnessBootGuard.cs`): visszalépés (15/30/60/120/300 s), az **utolsó jól
> induló patch automatikus visszaállítása** (`state\harness-patch.good.yml`),
> majd **biztonságos mód** (a patch félretétele — a felület az alap profillal
> elindul), 5 hiba után áramköri megszakító, és `state\harness-boot.jsonl` napló.
> Beragadt boot (port figyel, token nélkül) észlelése és leállítása is bekerült.
> Részletek: `AGENTS.md` 2026-12-01 (6); mérés: `tools\test-boot-guard.ps1`
> (**32/32 PASS**). A tálca-javítás a **következő tálca-indításnál** él
> (`bin\DshTray.exe.new`, `PendingUpdate.Apply`).

Minden állítás mellett a bizonyíték (fájl, sor, mért érték). Ahol a mérés nem
döntött, az a 4. pontban nyitott kérdésként szerepel.

---

## 0. A Vector-dokumentum átvétele — korrekció

A doksi 4 megállapítása közül **egy hibás és egy félrevezető**; a javaslatai közül
kettő jó irány, egy ellentmond a felhasználói döntésnek.

| a doksi állítása | mért tény | bizonyíték |
|---|---|---|
| „17:16-kor **V8 heap OOM** ölte meg a szervert” | **Nem.** A `harness.err.log`-ban álló OOM-blokk a **2026-11-23-i** esemény: `[26332:…] 165841193 ms` = 46,07 óra uptime, pontosan az AGENTS.md 11-23-i bejegyzésében rögzített számokkal (3 285,6 MB / 4 288 MB). A napló csak hozzáfűz, ezért a régi blokk a mai sorok **között** áll, nem a végén. | `state\harness.err.log:16-17`; ma **16** `unsettled top-level await` sor, ebből **2** a régi blokk ELŐTT, **14** az ENOENT-crash UTÁN |
| „a halál oka a memória” | A 17:16-kor elhalt folyamat **pid 38960**: 2026-11-29 09:55-kor indult, 31,3 órán át élt. Utolsó telemetria 17:15:09: **heap 1 530,3 MB / 4 288 MB plafon = 36 %**, rss 2 200 MB, `level: ok`. Napi csúcs ugyanennél a folyamatnál **1 659,9 MB (39 %)**. **OOM-közelség nincs.** | `state\harness-memory.jsonl`, pid 38960 (388 minta) |
| „a 8 GB-os flag nem biztos, hogy elért a folyamatig” | Helyes gyanú, és a **plafon árulkodik**: a 38960 plafonja **4 288 MB** = Node-alap. A tálca viszont **mindig** átadja a 8 GB-ot (a többi mai indítás plafonja 8 384 MB). Tehát ezt a példányt **nem a tálca** indította — a GUI ⚙-újraindítás (`restart-node.js`) **18:18-ig nem adta át a flaget**. | `state\harness-memory.jsonl` (`heapLimitMB`: 4288 vs 8384); `plugins\dsh-ui-extras\restart-node.js:43,130` (a flag ma 18:18-kor került be) |
| „18 újraindítás, mind 40 s alatt” | **21 sikertelen indítás**: **17 a tálcából fix 40 s-os ütemben** (17:16:26 → 17:23:06 között 12, majd 17:24:13/28, 17:25:07, 17:26:54, 17:27:33), plusz **4 azonosítatlan** indítás 17:31:47 / 17:33:40 / 17:38:33 / 17:40:17 (ekkor a tálca nem futott). | `state\native-tray.log`; `~\.dsh\process-ledger\_diag.jsonl` `boot` rekordok (22 db ma) |
| „a compaction a memóriacsúcs forrása” | Részben téves: a compaction **nem** vitte OOM-ba a folyamatot (36 %), de **valódi és külön hiba**: 06:23 és 18:43 között **109 hibás compaction-kísérlet**, lépésenként újrapróbálva, visszalépés nélkül. | `~\.dsh\compaction-diag.log` (2 025 mai sor, 109 `FAILED`) |
| „a panelek nem töltenek újra — javaslat: engedélyezni” | Igaz a tünet, de az **automata újratöltés szándékosan ki van kapcsolva** (a felhasználó kérésére, adatvesztés miatt). A javítás nem az automata reload. | `src\DshWindow.cs:1335-1351` |
| „a 17:25-ös reboot indítója ismeretlen” | Egyetértek: a tálca nem kezdeményezte, ütemezett feladat nem futott. **Nem DSH-hiba**, nem javítjuk. | `schtasks /query /v`: `DSH harness restart (one-shot)` utolsó futás **10-07**, `DSH-RestartHarness` **10-15** |

**A docsi öt javaslata közül:** az 1. (időbélyeges stderr + kilépési kód) és a 2.
(grace + visszalépés) helyes és bekerül a tervbe; a 3. (automata panel-reload)
**elvetve** a felhasználói döntés miatt — helyette kézi újratöltés; a 4.
(compaction) helyes irány, de nem memória-, hanem idő/költség-ok, és **nem** a
ma esti halál oka; az 5. (üzemeltetési teendő) helyes.

---

## 1. Mi történt valójában

| idő (helyi) | esemény | forrás |
|---|---|---|
| 11-29 09:55 | harness **pid 38960** indul — **4 288 MB** plafonnal, azaz nem a tálcából (GUI ⚙-újraindítás) | `harness-memory.jsonl` |
| 11-30 06:23–17:16 | **109** hibás compaction (65× „summary is not smaller”, 22× „still above threshold”, 16× „truncated at the cap”), a `agent/pre-step` hookból lépésenként újra | `compaction-diag.log` |
| **17:16:1x** | **kezeletlen `spawn powershell.exe ENOENT`** → `node:events:486 throw er` → **a teljes host-folyamat meghal**. A hex-hez tartozó mailbox-kérés 16:16:15Z-kor keletkezett. | `harness.err.log:41-68`; `ui-extras-terminal-diag.log` (a kérés kora 673 s a 16:27:28Z-s bootnál → keletkezés 16:16:15Z) |
| 17:16:26–17:23:46 | tálca 12 indítás, **40 s-onként**, visszalépés nélkül (17:16:46 kihagyva: friss pid-fájl) | `native-tray.log` |
| mindegyik | a plugin-boot **3,0–4,6 s** alatt lefut (`boot` + `harnessPidWritten: true`), majd **token-URL nélkül, csendben kilép**; a stderrben csak `unsettled top-level await` | `_diag.jsonl` (`uptimeMs`), `harness.err.log` |
| 17:23:50 / 17:24:21 / 17:28:52 | tálca kilépés (minden háttérfolyamat leállítása) | `native-tray.log` |
| 17:25:28–17:26:06 | reboot (indító ismeretlen, nem a tálca) — **nem** hozta helyre | System log |
| 17:31:47 / 17:33:40 / 17:38:33 / 17:40:17 | 4 további indítás **tálca nélkül** (forrás ismeretlen) | `_diag.jsonl` |
| **17:41:15** | **kézi tálca-indítás** → 17:41:22 pid 7812 → 17:41:30 token → 17:41:31–36 panelek `http 200` | `native-tray.log`, `window.log` |

Tanulság: **a halál és a restart-hurok két külön hiba**, és egyik sem memória.
A reboot sem segített, mert a hurok oka nem futásidejű állapot, hanem a boot
csendes elakadása.

---

## 2. A javítandó hibák

### H1 (P0) — Halálos `spawn` hiba: egy hiányzó shell megöli a hostot

**Tünet.** `Error: spawn powershell.exe ENOENT` → `throw er; // Unhandled 'error'
event` → a teljes harness meghal, minden futó munkamenettel.

**Gyökér-ok.** `plugins\dsh-ui-extras\lib\index.js:2457` `startRun()`:

```js
const shell = process.platform === "win32" ? "powershell.exe" : "/bin/sh";
const child = spawn(shell, [..., "-NoExit", "-Command", "-"], { cwd, ... });   // :2475
child.stdout?.on("data", …); child.stderr?.on("data", …); child.on("close", …);  // :2506-2520
```

`spawn()` hibaeseményére (`'error'`) **nincs kezelő** — a `close` viszont megvan.
Ha a spawn nem indul el (nem létező `cwd`, vagy PATH nélküli környezet — a
`spawn ENOENT`-et mindkettőre adja), a `ChildProcess` `'error'` eventje
kezeletlen marad, és a Node **az egész folyamatot leállítja**.

**Javítás.**
1. `child.on("error", …)` kötelező: a hibát a futás rekordjába írjuk
   (`ok:false`, `error: "a héj nem indítható: …"`), a `RUNS`-ból kikerül, a
   panel hibaüzenetet kap — a host **nem** hal meg.
2. A `cwd`-t a spawn **előtt** ellenőrizzük (`existsSync`); ha nincs, érthető
   hibaüzenet a futás rekordjában, spawn nélkül.
3. A hiba szövegébe kerüljön bele a **shell út, a cwd, és hogy a PATH tartalmaz-e
   WindowsPowerShell-t** — így a következő eset azonnal diagnosztizálható.
4. Ugyanezt a védelmet a `killRun`/`taskkill` ágakra is (`:2661` környéke), mert
   ott is `spawn`/`execFile` van.

**Ellenőrzés.** Új teszt a `plugins\dsh-ui-extras\test\` alá: hamis `spawn`
(ENOENT-et dobó) mellett `startRun()` **nem** dob a hívó felé, a `RUNS`
rekordja hibás állapotú, a `terminal` tool `isError: true`-t ad. Kézi próba:
nem létező munkaterületre indított terminál → hibaüzenet a panelen, a harness él.

---

### H2 (P0) — Csendes boot-halál: a `loader.await()` soha nem tér vissza

Ez a restart-hurok **igazi** oka, és egyben az, amitől 21 indítás „semmit nem
mondott”.

**Tünet.** A folyamat a plugin-boot után (3–4,6 s) **token-URL nélkül** kilép;
a stderrben csak `Warning: Detected unsettled top-level await at …dsh/lib/bin.js:168`.
Nincs `fatal load failure`, nincs plugin-név, nincs semmi.

**Gyökér-ok (kódolvasás).**
- `node_modules\@deepseek-ai\dsh\lib\profile-boot-Dk-7KqJc.js:1525-1547` `boot()`:
  ```js
  await mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl);   // :1534
  await ctx.get("loader")?.await();                                             // :1535
  if (ctx.get("loader") === void 0) return ctx;
  await assertEntriesActivated(ctx, binName);                                   // :1537
  ```
  A **diagnosztikát adó audit** (`assertEntriesActivated`, `dsh-app-boot\lib\index.js:1465-1494`:
  „`entry: pending (waiting for service: X)` / `did not activate`”) **a várakozás
  UTÁN** fut. Ha a `loader.await()` nem tér vissza, az audit **soha nem fut le**,
  és a folyamat hang nélkül kihullik. A mért kilépési mód ehhez illik: a Node
  „unsettled top-level await” figyelmeztetésével áll le, azaz a top-level await
  még várt, amikor az eseményhurok kiürült — amihez az kell, hogy a boot közben
  minden figyelt (ref-elt) handle felszabaduljon; a `dsh-ui-extras`
  mailbox-időzítője pl. `unref`-elt (`index.js:5456`), tehát nem tartja életben
  a folyamatot.
- `node_modules\@deepseek-ai\dsh-web-app\lib\index.js:194-217`: a token-URL
  kihirdetése **ugyanehhez** a promise-hoz van kötve, és a promise elutasítását
  **lenyeli**:
  ```js
  const settled = connectionCtx.get("loader")?.await();
  if (settled === void 0) announceReady();
  else settled.then(() => { if (get("webServer") && get("connection")) announceReady(); }, () => {});   // :214-216
  ```
  `() => {}` → boot-hiba esetén **nulla diagnosztika**, csak a hiányzó URL.

Tehát: *egy plugin aktivációja nem fejeződik be → a boot örökre vár → az audit
nem fut → nincs token-URL → a tálca halottnak látja → újraindít*. Ismétlődik,
mert a hurok minden köre ugyanabba fut.

**Javítás (ez a legnagyobb érték / legkisebb kockázat).**
1. **Boot-deadline** a `boot()`-ban a `:1535` várakozásra (pl. 30 s): időtúllépés
   esetén **hívjuk meg az `assertEntriesActivated(ctx, binName)`-et**, hogy a
   meglévő, jó minőségű hibaüzenet megnevezze a **beragadt plugint és a hiányzó
   szolgáltatásait**; majd dobjunk `boot settle timeout` hibát. Egyetlen sorral a
   21 néma halálból **egy olvasható diagnózis** lesz.
2. A `dsh-web-app` `:216` üres elutasítás-kezelője **ne nyelje el**: írjon
   `stderr`-re és lépjen ki nem nulla kóddal.
3. A `dsh-ui-extras` mailbox-időzítője ne `unref`-elt legyen a boot **alatt**
   (vagy a boot kapjon saját ref-elt őrt), különben a folyamat a boot közben
   „kifut" az eseményhurokból.
4. A `boot()` **ne** a token-URL kihirdetésére várjon: a host induljon el, a
   token-URL pedig akkor is íródjon ki, ha a `connection` szolgáltatás késik —
   de a boot-hiba legyen hangos.

**Megvalósítás helye (döntés kell):** a `dsh-app-boot`, `dsh` és `dsh-web-app`
csomagok az **npx-cache** alatt élnek, nem a repóban. Két út:
- **(a) helyi patch** a cache-ben, a meglévő gyakorlat szerint (ugyanabban a
  mappában már van `index.js.threshold-bak` és `index.js.diag-bak`), `.bak`
  mentéssel + `docs\`-ban rögzítve, hogy npx-frissítésnél újra kell alkalmazni;
- **(b) upstream beadvány** (`docs\PWSH-SANDBOX-UPSTREAM.md` mintájára), és addig
  a tálca-oldali védelem (H3) fogja meg a tünetet.

Javaslat: **(a) + (b) együtt** — a helyi patch adja a diagnózist, az upstream a
végleges javítást.

---

### H3 (P0) — A felügyelet visszalépés nélkül indít (a §1.7 megsértése)

**Mért tény.** `src\DshTray.cs:811-822` `Supervise()` 20 s-onként fut, és
`EnsureHarness()`-t hív. `EnsureHarness()` (`:875-956`) egyetlen feltételt ismer:
„a 3080 nem figyel” (`:845-858`, `Listening()` = **nyers TCP-connect**), plusz
két kaput: névvel ellátott mutex (`:890`) és **25 s-nél fiatalabb pid-fájl**
(`:911`). **Nincs kísérletszámláló, nincs növekvő várakozás, nincs áramköri
megszakító** — ez pontosan a §1.7-ben tiltott lavina. A mért ütem innen jön:
2 × 20 s = 40 s.

**Javítás.**
1. **Kísérleti napló**: `state\harness-boot.jsonl` — soronként
   `{at, attempt, pid, startCmdline, tokenSeen, exitCode, uptimeMs, cause}`.
   Ez adja meg a H1/H2 utáni diagnózist, és ez hiányzott ma a legjobban.
2. **Kilépés-naplózás**: `StartNode()` (`:1190-1238`) most **nem** iratkozik fel
   `proc.Exited`-re, és a kimenetet **időbélyeg nélkül** fűzi a naplóhoz
   (`:1217`, `:1224`). Kell: `EnableRaisingEvents = true`, `Exited` → kilépési
   kód + uptime + „volt-e token” egy sorba (tálca-napló **és** boot-napló), és az
   `err.log` sorai elé időbélyeg (a `harness.log`-ot **ne** írjuk át, mert a
   `CaptureTokenUrl` (`:962-981`) és külső eszközök is elemzik — a token-keresés
   `IndexOf`-alapú, de a formátum maradjon).
3. **Visszalépés + plafon**: 1., 2., 3. kísérlet után 20 s → 40 s → 80 s → 160 s
   (plafon 5 perc); **6 sikertelen indítás / 15 perc** után **globális áramköri
   megszakító**: ne indítson többet, írjon `state\harness-boot-failed.json`-t,
   és a tálca jelezze (ikon + üzenet), a panel pedig **mondja ki**, hogy a
   szerver nem indult el, ne holt képet mutasson.
4. **Életjel HTTP-vel, nem TCP-vel**: a nyers `Listening()` nem tudja
   megkülönböztetni a „figyel, de bootol” és a „kész” állapotot. Kell egy
   `GET /` (vagy `/healthz`) próba rövid timeouttal; a „figyel, de token nélkül
   > 120 s” **külön hibaosztály** („beragadt boot”), nem néma újraindítás.
5. **Egy felügyelő**: ma a tálca és a `DshWindow --restart-if-stale`
   (`src\DshWindow.cs:196-198, 3204`) is indíthat; a 17:31–17:40-es, tálca nélküli
   4 indítás forrása ismeretlen. Minden indítás menjen át **ugyanazon** a
   mutexen **és** írjon a boot-naplóba, hogy a forrás azonosítható legyen.

**Ellenőrzés.** Szimulált beragadás (a harness helyére egy „figyel, de nem
válaszol” tesztfolyamat) mellett: a tálca **legfeljebb** a visszalépési
ütemterv szerint indít, 15 perc után leáll, és a `harness-boot.jsonl` minden
kísérletet tartalmaz kilépési kóddal.

---

### H4 (P1) — Compaction-vihar: lépésenként újrapróbált, mindig elbukó tömörítés

**Mért tény.** `~\.dsh\compaction-diag.log`: 109 hiba ma. A mechanizmus
`node_modules\@deepseek-ai\dsh-compaction-basic\lib\index.js`:

```js
ctx.on("agent/pre-step", async ({ agent, signal }, next) => {      // :811
  const result = await this.compactIfNeeded(agent, "pressure", signal);   // :813
  …
  } catch (error) { __diag(`pressure FAILED: …`);                   // :821
    ctx.logger.warn("step compaction failed: …; continuing the turn"); }  // :822
  return next(); });
```

- **Minden lépésben** újrapróbálja (`:925` `for attempt <= spec.compactionRetries`,
  azaz 2 kísérlet), akkor is, ha az előző lépésben ugyanez elbukott, és a
  felület (surface) nem változott.
- Bukás esetén a kérés **a küszöb feletti** kontextussal megy tovább (`:824`),
  tehát a következő lépés megint ugyanazt próbálja — 90 percen át.
- A „summary is not smaller than the shadowed content” (`:585`) akkor áll elő,
  ha a kiválasztott tartomány kisebb, mint a kötelező summary-keret; ekkor a
  kiválasztás (`selectCompactableRange`, `:926`) **nem** nő automatikusan.

**Javítás.**
1. **Kísérleti költségvetés + visszalépés**: azonos felület-generáción
   (`surface.replaceGeneration`) elbukott compaction után ne próbálja újra
   minden lépésben; növekvő várakozás vagy „a felület következő változásáig
   függesztve”, plafonnal. A mai `2 kísérlet/lépés × 90 perc` minta megszűnik.
2. **A „summary nem kisebb” ág javítása**: ha a keret >= a shadowed tartalom,
   a kiválasztást **nagyobb tartományra** kell emelni (vagy a `maxTokens`
   keretet növelni), ahelyett hogy ugyanazzal a paraméterrel újrapróbálná.
3. **Konfiguráció (ma is él, kódmódosítás nélkül elérhető):** a
   `dsh-compaction-basic` `modelPolicies` alatt állítható `thresholdRatio`,
   `retainRatio`, `retainTokens`, `maxTokens`, **`compactionRetries`**,
   `maxOverflowRetries`. A vihar ellen azonnali enyhítés:
   `compactionRetries: 0` a nagy ablakú route-ra, és/vagy korábbi (alacsonyabb)
   `thresholdRatio`, hogy a tömörítés a küszöb átlépése **előtt** megtörténjen.
4. A subagent-sáv ma **131 072-es ablakon 45 875-ös küszöbbel (35 %)** fut —
   ezért a „truncated at the token cap” 16×; a summarization `maxTokens`
   emelése itt külön enyhítés.

**Fontos:** a compaction **nem** a ma esti halál okozója (36 % heap), ezért a
H1–H3 után, P1 prioritással javasolt.

---

### H5 (P2) — Kisebb, de mért hibák

1. **Mailbox 4 Hz-es pörgés.** `ui-extras\lib\index.js:5430-5433`: az elavult
   kérés eldobása **nem** kerül be a `handledMailboxIds` halmazba (`:5434` csak
   utána fut), ezért a 250 ms-os időzítő **örökre** újra eldobja ugyanazt, és
   naplóz (mért: `16:27:28Z`–`16:34:12Z` között több ezer sor, egy kérésre).
   Javítás: az elavult id is kerüljön a halmazba, és **egyszer** naplózzunk.
2. **Panel-életjel.** Az automata újratöltés **marad** kikapcsolva
   (`DshWindow.cs:1348`), de kell **kézi** „Újratöltés” a panelen, és a
   szerver-halál ténye legyen látható (a holt kép helyett „a szerver nem
   válaszol” állapot) — ez a felhasználói döntést nem sérti.
3. **Heap-flag leltár.** A 4 288 MB-os példány bizonyítja, hogy van olyan
   indítási út, amely nem adja át a 8 GB-ot. Ma: a tálca (`DshTray.cs:1174`)
   és a `restart-node.js:43,130` átadja; **ellenőrizni kell** a többit:
   `providers\restart-harness.cmd`, `tools\restart-harness.ps1`, `bot\*`,
   a `npm run dev` jellegű jobok, és a kézi `dsh web`. Egységes megoldás:
   a flag egyetlen helyről (`DSH_NODE_FLAGS` környezeti változó vagy wrapper),
   és a boot-napló rögzítse a plafont — így a 4 288 azonnal látszik.

---

## 3. Végrehajtási sorrend

| # | lépés | miért ebben a sorrendben | kockázat |
|---|---|---|---|
| 1 | **H2/1+2** (boot-deadline + hangos bootstrap-hiba) | ez fordítja a néma halált olvasható hibává; enélkül a többi javítás hatása nem mérhető | alacsony (új hibaág, a sikeres boot útja változatlan) |
| 2 | **H1** (spawn `'error'`) | a mai halál közvetlen oka; 10 soros, önálló javítás | alacsony |
| 3 | **H3/1,2** (boot-napló + kilépési kód + időbélyeg) | a következő eset diagnózisa; a H3/3 visszalépéshez is kell az adat | alacsony |
| 4 | **H3/3,4,5** (visszalépés, HTTP-életjel, egy felügyelő) | megszünteti a lavinát (§1.7) | közepes (a tálca indítási logikája) |
| 5 | **H4** (compaction: költségvetés + kiválasztás + konfiguráció) | a 90 perces vihar és a mai 109 hiba | közepes |
| 6 | **H5** (mailbox, panel, flag-leltár) | kozmetika + jövőbeli diagnózis | alacsony |

Az 1–3. lépés **együtt** abból a 21 néma halálból egyértelmű naplót csinál,
ezért ezt érdemes egy körben megcsinálni.

**Érvénybe lépés.** A tálca- (`src\DshTray.cs` → `bin\DshTray.exe.new`) és
plugin-oldali javítások a **következő** tálca-, illetve harness-indításnál élnek
(§1.5: a futó Harness-t nem indítjuk újra; a `.new` cserét a `PendingUpdate.Apply`
végzi a következő természetes indításkor). A kliens-oldali rész panel-újratöltéssel.

---

## 4. Amihez még mérés kell (a terv nem dönt helyettük)

1. **Melyik plugin akasztotta meg a bootot.** A H2/1 deadline beépítése után a
   válasz **egy sorban** megjelenik (`pending (waiting for service: …)`). Addig
   nem érdemes tippelni — a 22 `boot` rekord szerint a plugin-boot lefutott, tehát
   a beragadás az aktiváció **utáni** szakaszban van (loader-await / connection).
2. **Az ENOENT oka.** A `state\terminal-request.json` már nincs meg (felülíródott),
   ezért a kérés munkaterülete nem visszakereshető. A H1/3 diagnosztika ezt a
   következő esetben megadja. Két jelölt: nem létező `cwd`, illetve PATH nélküli
   környezet — a `spawn ENOENT`-et mindkettőre adja.
3. **Ki indította a 17:31–17:40-es 4 példányt** (tálca nélkül). A H3/5 egységes
   mutex + boot-napló ezt is megválaszolja. (Ütemezett feladat kizárva: a két
   restart-task utolsó futása 10-07, illetve 10-15.)
4. **Heap-növekedés a hosszú futásban** (nyitott a 11-23-i bejegyzés óta):
   31,3 óra alatt 1 660 MB csúcs. Nem vészhelyzet, de a trendet a
   `state\harness-memory.jsonl` méri; heap-snapshotot csak külön, nyugodt
   munkamenetben érdemes venni.

---

## 5. Amit NE tegyünk

- **Ne** emeljük tovább a heap-plafont: a mai halál nem memória volt (36 %), és a
  8 GB plafon már él (mért `heapLimitMB: 8384`).
- **Ne** kapcsoljuk vissza a panelek automatikus újratöltését (felhasználói
  döntés, adatvesztés).
- **Ne** a compaction `threshold`-ját csökkentsük „memória miatt” — a compaction
  nem memóriacsúcs-forrás; a vihar oka az újrapróbálás.
- **Ne** indítsuk újra a futó Harness-t a javítások kedvéért (§1.5) — a `.new`
  csere a következő természetes indításnál történik.
- **Ne** javítsuk „némán” a tálcát úgy, hogy a hibát elnyeli: a cél a **hangos**
  hiba, nem a csend.

---

## 6. Elfogadási kritérium (mikor mondjuk késznek)

1. Nem létező munkaterületre indított terminál → a host **él**, a panelen
   olvasható hiba (H1).
2. Szándékosan beragasztott plugin-aktiváció → a boot **30 s után** kilép
   **egy** érthető sorral, amely megnevezi a plugint és a hiányzó szolgáltatást
   (H2).
3. A tálca `state\harness-boot.jsonl`-jában minden indítás ott van
   **kilépési kóddal és uptime-mal**, és 6 sikertelen kísérlet / 15 perc után
   **nem** indít tovább (H3).
4. Egy mesterségesen elrontott compaction mellett a napló **nem** nő
   2 kísérlet/lépés ütemben 90 percen át (H4).
5. A mailbox napló egy elavult kérésre **egy** sort ír, nem ezret (H5/1).
