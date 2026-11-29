/**
 * A commit-üzenet generátor (lib/commit-message.js) egységes tesztje.
 *
 * A bemenetek VALÓS esetek a `D:\Herd\termeszetgyogyaszoktatas-L12` repóból
 * (a felhasználó jelezte, hogy a „Frissítés: alkalmazáslogika, dokumentáció,
 * tesztek” alakú címkék nem informatívak). A tesztek a döntési sorrendet
 * rögzítik: CHANGELOG-fejléc → dokumentum-cím → programfájl-nevek → területek.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCommitSubject,
  headingToTitle,
  truncateTitle,
  pathStem,
  isDocPath,
  isNoisePath,
  codeFeatureNames,
  pickDocTitle,
  areaLabelsWithCounts,
} from "../lib/commit-message.js";

const date = "2026-11-27";

test("commit-message: a CHANGELOG-fejléc a legjobb forrás (a régi jó üzenetek)", () => {
  const subject = buildCommitSubject({
    paths: ["CHANGELOG.md", "app/Services/Editor/TrainingCompletionService.php"],
    lang: "hu",
    changelogTitle: "2026-11-20 — Saját képzésem: a közvetítésen töltött jelenlét felvételenként számít",
    date,
  });
  assert.equal(subject, "Saját képzésem: a közvetítésen töltött jelenlét felvételenként számít");
});

test("commit-message: a változott dokumentum címe (nem mappa-címkék)", () => {
  // Mért eset: e3540cc8 (2026-11-29) — a régi üzenet „Frissítés: projekt,
  // dokumentáció, eszközök” volt; a dokumentum címe viszont beszédes.
  const subject = buildCommitSubject({
    paths: [
      { path: ".gitignore", status: "modified" },
      { path: "docs/BBB_FELVETEL_VAGAS.hu.md", status: "modified" },
      { path: "tools/video-server/bbb-trim.py", status: "modified" },
    ],
    lang: "hu",
    docTitles: [{
      path: "docs/BBB_FELVETEL_VAGAS.hu.md",
      title: "# BBB felvétel vágása (trim) — lehetséges, mért biztonsági másolattal",
    }],
    date,
  });
  // 69 karakter: belefér a 72-es tárgy-határba, ezért teljes egészében marad.
  assert.equal(subject, "BBB felvétel vágása (trim) — lehetséges, mért biztonsági másolattal");
});

test("commit-message: több dokumentumnál a kapcsolódó fájlok döntenek", () => {
  // Mért eset: 5590c45f — két doksi változott, a kód a BinX-hez tartozik.
  const subject = buildCommitSubject({
    paths: [
      "app/Http/Controllers/Admin/Billing/BinxIncomingController.php",
      "app/Http/Controllers/Webhooks/BinxIngestController.php",
      "app/Services/Connections/BankingConnectionService.php",
      "docs/BINX_INTEGRACIO.hu.md",
      "docs/PUSH_TOVABBITAS_UTMUTATO.hu.md",
      "resources/views/admin/billing/binx_incoming/index.blade.php",
      "routes/web.php",
      "tests/Feature/BinxIncomingImportTest.php",
    ],
    lang: "hu",
    docTitles: [
      { path: "docs/BINX_INTEGRACIO.hu.md", title: "# BinX számla bekötése az admin felületbe" },
      { path: "docs/PUSH_TOVABBITAS_UTMUTATO.hu.md", title: "# Push továbbítás útmutató" },
    ],
    date,
  });
  assert.equal(subject, "BinX számla bekötése az admin felületbe");
});

test("commit-message: dokumentum nélkül a programfájl-nevekből képzett, jelölt üzenet", () => {
  // Mért eset: 1461a350 — nincs doksi, a régi üzenet „Frissítés: alkalmazáslogika, tesztek”.
  const subject = buildCommitSubject({
    paths: [
      "app/Services/Accounting/AccountingDocumentIngestService.php",
      "app/Services/Tools/OpsQueryCatalog.php",
      "tests/Feature/DocumentReclassifyTest.php",
    ],
    lang: "hu",
    date,
  });
  assert.equal(subject, "Frissítés: AccountingDocumentIngest, OpsQueryCatalog — 3 fájl (2026-11-27)");
});

test("commit-message: sok fájl és nincs dokumentum → területek DARABSZÁMMAL", () => {
  const paths = [];
  for (let i = 0; i < 9; i++) paths.push(`app/Services/Billing/Service${i}.php`);
  for (let i = 0; i < 2; i++) paths.push(`tests/Feature/Feature${i}Test.php`);
  const subject = buildCommitSubject({ paths, lang: "hu", date });
  assert.match(subject, /^Frissítés: alkalmazáslogika \(9\), tesztek \(2\) — 11 fájl \(2026-11-27\)$/u);
});

test("commit-message: ha ugyanaz a cím jönne ki, mint a legutóbbi commitnál, részletekkel egészül ki", () => {
  // Mért eset (2026-11-29, L12): három egymás utáni commit ugyanabból a
  // dokumentumból — azonos tárgy helyett terület + fájlszám.
  const input = {
    paths: [
      "docs/BBB_FELVETEL_VAGAS.hu.md",
      "tools/video-server/bbb-trim.py",
      "tools/video-server/README.md",
    ],
    lang: "hu",
    docTitles: [{ path: "docs/BBB_FELVETEL_VAGAS.hu.md", title: "# BBB felvétel vágása" }],
    date,
  };
  const first = buildCommitSubject(input);
  assert.equal(first, "BBB felvétel vágása");
  const second = buildCommitSubject({ ...input, previousSubject: first });
  assert.match(second, /^BBB felvétel vágása — .+ · 3 fájl · 2026-11-27$/u);
  assert.notEqual(second, first, "a két tárgy megkülönböztethető");
  // Ha a legutóbbi commit MÁS tárgyú, nincs toldás.
  assert.equal(buildCommitSubject({ ...input, previousSubject: "más téma" }), "BBB felvétel vágása");
});

test("commit-message: angol mód (nyilvános repó) angol szöveget és fájlszámot ad", () => {
  const subject = buildCommitSubject({
    paths: ["plugins/dsh-heap-guard/lib/memory.js", "tools/harness-memory.mjs"],
    lang: "en",
    date: "2026-11-23",
  });
  assert.match(subject, /^Update: /u);
  assert.match(subject, /2 files/u);
  assert.match(subject, /\(2026-11-23\)$/u);
});

test("commit-message: a .en.md dokumentum címe nyer angol módban", () => {
  const subject = buildCommitSubject({
    paths: ["docs/SANDBOX-KAPACITAS-TERV.en.md", "docs/SANDBOX-KAPACITAS-TERV.md", "plugins/dsh-browser/lib/edge.js"],
    lang: "en",
    docTitles: [
      { path: "docs/SANDBOX-KAPACITAS-TERV.md", title: "# Sandbox kapacitás-terv" },
      { path: "docs/SANDBOX-KAPACITAS-TERV.en.md", title: "# Sandbox capacity plan" },
    ],
    date: "2026-11-26",
  });
  assert.equal(subject, "Sandbox capacity plan");
});

test("commit-message: csúnya/generikus dokumentum-fejléc nem lesz commit-tárgy", () => {
  const subject = buildCommitSubject({
    paths: ["docs/README.md", "tools/binx-push-app/src/hu/Complementer/MainActivity.java"],
    lang: "hu",
    docTitles: [{ path: "docs/README.md", title: "# README" }],
    date,
  });
  // A README-cím eldobva → a programfájl neve marad, „Frissítés:” jelöléssel.
  // (A `MainActivity` nem válik „Main”-ná: a szerep-utótag levágása nem adhat
  // generikus nevet — ezt a 2026-11-29-i eset rögzíti.)
  assert.equal(subject, "Frissítés: MainActivity — 2 fájl (2026-11-27)");
});

test("commit-message: a hosszú címet természetes helyen csonkítja", () => {
  // Erős elválasztó („ — ”): a magyarázó folytatás lemarad.
  assert.equal(
    truncateTitle("BBB felvétel vágása (trim) — lehetséges, mért biztonsági másolattal, jelenléti ívvel", 50),
    "BBB felvétel vágása (trim)",
  );
  // Nincs korai elválasztó: szóhatárnál vágunk, „…”-tal.
  const safari = truncateTitle(
    "Safari QA: a /jelentkezes/2 üzenet nélkül visszapattan a /jelentkezes/1-re",
    72,
  );
  assert.ok(safari.length <= 73, `a tárgy rövid marad: ${safari.length}`);
  assert.ok(safari.startsWith("Safari QA: a /jelentkezes/2"), safari);
  assert.ok(safari.endsWith("…"), safari);
});

test("commit-message: a segédfüggvények a mért útvonalakat helyesen bontják", () => {
  assert.equal(pathStem("app/Services/Billing/Binx/BinxIncomingImportService.php"), "BinxIncomingImportService");
  assert.equal(pathStem("resources/views/admin/billing/binx_incoming/index.blade.php"), "index");
  assert.equal(pathStem("tests/Feature/BinxIncomingImportTest.php"), "BinxIncomingImportTest");
  assert.equal(pathStem("docs/BINX_INTEGRACIO.hu.md"), "BINX_INTEGRACIO");
  assert.equal(isDocPath("docs/BINX_INTEGRACIO.hu.md"), true);
  assert.equal(isDocPath("CHANGELOG.md"), false);
  assert.equal(isDocPath("tools/binx-push-app/README.md"), true);
  assert.equal(isNoisePath("public/build/assets/app-abc.css"), true);
  assert.equal(isNoisePath(".gitignore"), false);
  assert.equal(headingToTitle("## 2026-11-20 — Saját képzésem 16%"), "Saját képzésem 16%");
  assert.equal(headingToTitle("# `docs/DEPLOY.md` frissítése"), "docs/DEPLOY.md frissítése");
});

test("commit-message: a programfájl-nevek generikus utótag és zaj nélkül jönnek", () => {
  const names = codeFeatureNames([
    { path: "app/Services/Tools/OpsQueryCatalog.php", status: "modified" },
    { path: "resources/views/index.blade.php", status: "modified" },
    { path: "package-lock.json", status: "modified" },
    { path: "docs/BINX_INTEGRACIO.hu.md", status: "modified" },
    { path: "tests/Feature/DocumentReclassifyTest.php", status: "modified" },
  ], 3);
  assert.deepEqual(names, ["OpsQueryCatalog", "DocumentReclassify"]);
});

test("commit-message: dokumentum nélkül, csak meta-fájllal sem üres az üzenet", () => {
  const subject = buildCommitSubject({
    paths: [".gitignore", "AGENTS.md", ".cursor/rules/deploy-gate.mdc"],
    lang: "hu",
    date,
  });
  assert.match(subject, /^Frissítés: .+ — 3 fájl \(2026-11-27\)$/u);
});

test("commit-message: üres bemenet sem ad üres tárgyat", () => {
  const subject = buildCommitSubject({ paths: [], lang: "hu", date });
  assert.equal(subject, "Frissítés: kisebb módosítások — 0 fájl (2026-11-27)");
});

test("commit-message: a dokumentum-választó a több kapcsolódó fájlt részesíti előnyben", () => {
  const picked = pickDocTitle(
    [
      { path: "docs/BINX_INTEGRACIO.hu.md", status: "modified" },
      { path: "docs/PUSH_TOVABBITAS_UTMUTATO.hu.md", status: "modified" },
      { path: "app/Services/Billing/Binx/BinxIncomingImportService.php", status: "modified" },
    ],
    [
      { path: "docs/BINX_INTEGRACIO.hu.md", title: "# BinX számla bekötése" },
      { path: "docs/PUSH_TOVABBITAS_UTMUTATO.hu.md", title: "# Push továbbítás" },
    ],
    "hu",
  );
  assert.equal(picked, "BinX számla bekötése");
});

test("commit-message: a terület-címkék darabszámmal, fontossági sorrendben jönnek", () => {
  const labels = areaLabelsWithCounts(
    [
      { path: "app/A.php" }, { path: "app/B.php" }, { path: "app/C.php" },
      { path: "tests/A.php" }, { path: "docs/A.md" },
    ],
    "hu",
    3,
  );
  assert.deepEqual(labels, ["alkalmazáslogika (3)", "dokumentáció (1)", "tesztek (1)"]);
});
