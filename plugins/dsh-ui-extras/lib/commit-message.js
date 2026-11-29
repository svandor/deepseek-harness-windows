/**
 * commit-message.js — az AUTOMATIKUS commit-üzenet (subject) előállítása.
 *
 * MIÉRT KÜLÖN MODUL: a felhasználó jelezte, hogy a „Frissítés: alkalmazáslogika,
 * dokumentáció, tesztek (2026-11-27)” alakú címkék nem informatívak — két
 * különböző munka ugyanazt a szöveget kapja. A generálás korábban a HOST
 * handlerbe volt égetve és teszt nélkül futott; itt tiszta függvényekben él, így
 * git nélkül, valós útvonalakon tesztelhető (test/commit-message.test.mjs).
 *
 * SORREND (a legjobb forrástól a tartalék felé):
 *   1. CHANGELOG.md legfrissebb „## …” fejléce — ebben a projektben ez mindig
 *      emberi, funkciót leíró cím (a régi, JÓ commitok is ezt használták).
 *   2. Egy VÁLTOZOTT dokumentum (docs/*.md, beágyazott README.md) első „# …”
 *      címe — a projekt szokása szerint minden funkcióhoz készül dokumentum,
 *      ezért a legtöbb commitnál van ilyen.
 *   3. A változott PROGRAMFÁJLOK neve (osztály/komponens név, a generikus
 *      utótag nélkül) — kevés fájlnál még mindig beszédes.
 *   4. Terület-címkék darabszámmal (a régi viselkedés, de számokkal).
 *
 * A címből származó üzenet MAGA a cím (ahogy a jó időkben), a tartalék ág viszont
 * „Frissítés: … — N fájl (dátum)” alakú, hogy ránézésre megkülönböztethető legyen.
 */

/** Olyan útvonal-előtagok, amelyekből nem érdemes nevet képezni (generált/zaj). */
const NOISE_PREFIXES = [
  "public/build/",
  "vendor/",
  "node_modules/",
  "dist/",
  "build/",
  "coverage/",
  ".tmp/",
  "storage/framework/",
  "storage/logs/",
  "bootstrap/cache/",
];

/** Olyan fájlok, amelyek tartalma/zárja nem ad nevet (lock, metaadat). */
const NOISE_FILES = new Set([
  ".ds_store",
  "thumbs.db",
  "package-lock.json",
  "composer.lock",
  "yarn.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "cargo.lock",
]);

/** Programfájl-kiterjesztések, amelyekből osztály/komponens nevet képzünk. */
const CODE_EXTENSIONS = new Set([
  "php", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "ps1", "psm1", "cs", "java",
  "kt", "kts", "go", "rs", "rb", "vue", "svelte", "sql", "sh", "scss", "css", "html", "xaml",
]);

/** Generikus fájlnevek: nem funkciót neveznek meg, ezért nem lehetnek címek. */
const GENERIC_STEMS = new Set([
  "index", "main", "app", "config", "composer", "package", "phpunit", "readme",
  "license", "licence", "changelog", "agents", "dockerfile", "makefile", "vite",
  "webpack", "tsconfig", "jsconfig", "env", "gitignore", "editorconfig", "test",
  "tests", "spec", "setup", "build", "bootstrap", "routes", "web", "console",
]);

/** Osztálynév-utótagok: a név magja érdekes, a szerep nem. */
const STEM_SUFFIXES = [
  "ViewModel", "Service", "Controller", "Command", "Component", "Repository",
  "Collection", "Notification", "Middleware", "Presenter", "Provider", "Store",
  "Parser", "Client", "Manager", "Helper", "Handler", "Listener", "Receiver",
  "Activity", "Adapter", "Builder", "Exception", "Interface", "Trait", "Enum",
  "Policy", "Request", "Resource", "Seeder", "Factory", "Migration", "Job",
  "Model", "View", "Test", "Tests", "Rule", "Dto", "Api",
];

/** Terület-címkék a fájlútvonalakból (a régi `areaLabel*` logika, egy helyen). */
const AREA_MAP = {
  app: "alkalmazáslogika",
  resources: "felület",
  routes: "útvonalak",
  config: "beállítások",
  tests: "tesztek",
  database: "adatbázis",
  tools: "eszközök",
  packages: "csomagok",
  public: "nyilvános fájlok",
  lang: "nyelvi fájlok",
  src: "forráskód",
  lib: "könyvtár",
  scripts: "szkriptek",
  ops: "üzemeltetés",
  server_files: "szerverfájlok",
  portal: "portál",
  "portal-munka": "portál",
};

/** A HU címkék angol megfelelői (a panel EN commit-nyelvéhez). */
const AREA_MAP_EN = {
  alkalmazáslogika: "application logic",
  felület: "ui",
  útvonalak: "routes",
  beállítások: "settings",
  tesztek: "tests",
  adatbázis: "database",
  eszközök: "tools",
  csomagok: "packages",
  "nyilvános fájlok": "public assets",
  "nyelvi fájlok": "translations",
  dokumentáció: "documentation",
  szabályok: "guidelines",
  forráskód: "source",
  könyvtár: "library",
  szkriptek: "scripts",
  üzemeltetés: "operations",
  szerverfájlok: "server files",
  projekt: "project",
  portál: "portal",
  egyéb: "other",
};

/** A sablon alakú címek, amelyek nem mondanak semmit (nem lehet commit-tárgy). */
const USELESS_TITLES = /^(readme|changelog|licen[cs]e|docs?|documentation|dokument[aá]ci[oó]|notes?|jegyzetek?|todo|wip)$/iu;

/** A dokumentum/CHANGELOG címéből képzett tárgy felső hossza (git-konvenció). */
const TITLE_MAX_LENGTH = 72;

/** Egy változott bejegyzés normalizálása `{ path, status }` alakra. */
export function normalizeEntry(entry) {
  if (typeof entry === "string") return { path: entry, status: "modified" };
  if (entry === null || typeof entry !== "object") return { path: "", status: "modified" };
  return {
    path: String(entry.path ?? ""),
    status: String(entry.status ?? "modified"),
  };
}

/** Zaj-e az útvonal (generált build, függőség, lock)? */
export function isNoisePath(path) {
  const lower = String(path).replaceAll("\\", "/").toLowerCase();
  if (NOISE_FILES.has(lower.split("/").pop() ?? "")) return true;
  return NOISE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** Névadásra használható-e az útvonal? */
export function isNamingPath(path) {
  const value = String(path).trim();
  if (value.length === 0) return false;
  if (isNoisePath(value)) return false;
  return true;
}

/** Markdown-jelölés nélküli, egysoros szöveg. */
export function stripMarkdown(value) {
  return String(value ?? "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/[`*_>#]/gu, "")
    .replace(/!\[[^\]]*\]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Fejléc → commit-tárgy.
 * Levágja a Markdown-jelet, a vezető dátumot („2026-11-20 — ”, „2026.11.20 – ”)
 * és a záró írásjelet. A hosszat a `truncateTitle` kezeli.
 */
export function headingToTitle(heading) {
  let title = stripMarkdown(heading);
  title = title.replace(/^\d{4}[-.]\d{1,2}[-.]\d{1,2}\.?\s*[—–-]\s*/u, "");
  title = title.replace(/^[-—–:;,\s]+/u, "").replace(/[.;:,\s]+$/u, "").trim();
  if (USELESS_TITLES.test(title)) return "";
  if (title.length < 8) return "";
  return title;
}

/**
 * A cím csonkítása a lehető legtermészetesebb helyen: előbb erős elválasztónál
 * (— – : ;) — a folytatás ott általában csak magyarázat —, majd szóhatárnál.
 */
export function truncateTitle(title, maxLength = 72) {
  const value = String(title ?? "").trim();
  if (value.length <= maxLength || maxLength < 8) return value;

  for (const separator of [" — ", " – ", ": ", "; "]) {
    const cut = value.lastIndexOf(separator, maxLength);
    if (cut >= 12) {
      const head = value.slice(0, cut).trim().replace(/[.;:,]+$/u, "");
      if (head.length >= 12) return head;
    }
  }

  const space = value.lastIndexOf(" ", maxLength - 1);
  if (space >= 12) return `${value.slice(0, space).trimEnd()}…`;
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

/** Dokumentum-e az útvonal (docs/, vagy beágyazott README)? */
export function isDocPath(path) {
  const value = String(path).replaceAll("\\", "/");
  const lower = value.toLowerCase();
  if (lower === "changelog.md" || /(^|\/)agents\.md$/u.test(lower)) return false;
  if (/^(docs|documentation|doc)\//u.test(lower) && lower.endsWith(".md")) return true;
  // A munkaterület GYÖKERÉN lévő README-hez nem nyúlunk (általában projekt-bevezető),
  // a beágyazott (eszköz-) README viszont az adott funkciót írja le.
  return value.includes("/") && /(^|\/)readme(\.(hu|en))?\.md$/iu.test(lower);
}

/** Bővítmény nélküli fájlnév (a dupla kiterjesztést is kezeli). */
export function pathStem(path) {
  const filename = String(path).replaceAll("\\", "/").split("/").pop() ?? "";
  const withoutDouble = filename
    .replace(/\.(blade|test|spec)\.(php|mjs|cjs|js|ts)$/iu, "")
    .replace(/\.(hu|en)\.md$/iu, "");
  const dot = withoutDouble.lastIndexOf(".");
  return (dot > 0 ? withoutDouble.slice(0, dot) : withoutDouble).trim();
}

/** A fájlnév kiterjesztése (kisbetűvel). */
export function pathExtension(path) {
  const filename = String(path).replaceAll("\\", "/").split("/").pop() ?? "";
  const dot = filename.lastIndexOf(".");
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
}

/**
 * Osztálynév-szerű névből a szerep-utótag levágása („…Service” → „…”).
 * Ha a levágás után generikus rövid név maradna (pl. `MainActivity` → `Main`),
 * az EREDETI nevet tartjuk meg: az beszédesebb, mint egy „Main”.
 */
export function humanizeStem(stem) {
  const original = String(stem ?? "").trim();
  if (original.length === 0) return "";
  for (const suffix of STEM_SUFFIXES) {
    if (original.length - suffix.length >= 3 && original.toLowerCase().endsWith(suffix.toLowerCase())) {
      const candidate = original.slice(0, original.length - suffix.length).replace(/[-_]+/gu, "").trim();
      if (candidate.length >= 4 && !GENERIC_STEMS.has(candidate.toLowerCase())) return candidate;
      break;
    }
  }
  return original.replace(/[-_]+/gu, "");
}

/** Terület-címke egy útvonalból (üres, ha nem beszédes). */
export function areaLabel(path, lang = "hu") {
  const value = String(path).replaceAll("\\", "/");
  const rootFile = !value.includes("/");
  let label = "";

  if (value.toLowerCase().startsWith("docs/")) label = "dokumentáció";
  else if (/^\.(cursor|github|kilo|vscode)\//u.test(value)) label = "szabályok";
  else if (rootFile) {
    if (/^(readme|license|licence|agents|changelog)/iu.test(value)) label = "dokumentáció";
    else if (/(lock\.json|\.lock)$/iu.test(value)) label = "";
    else label = "projekt";
  } else {
    const first = value.split("/")[0];
    label = AREA_MAP[first] ?? first;
  }

  if (lang === "en") return AREA_MAP_EN[label] ?? label;
  return label;
}

/** Területek darabszámmal, fontossági sorrendben (max `limit`). */
export function areaLabelsWithCounts(entries, lang = "hu", limit = 3) {
  const counts = new Map();
  for (const entry of entries) {
    const label = areaLabel(entry.path, lang);
    if (label === "") continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([label, count]) => `${label} (${count})`);
}

/** Dokumentum-súly: hány változott fájl kapcsolódik a dokumentum nevéhez. */
function docRelatedness(docPath, entries) {
  const stem = pathStem(docPath).toLowerCase();
  const tokens = stem.split(/[-_.\s]+/u).filter((token) => token.length >= 3 && !/^\d+$/u.test(token));
  if (tokens.length === 0) return 0;

  let related = 0;
  for (const entry of entries) {
    if (entry.path === docPath) continue;
    const lower = entry.path.toLowerCase();
    if (tokens.some((token) => lower.includes(token))) related += 1;
  }
  return related;
}

/** Nyelvi preferencia: HU módban a .hu.md/plain, EN módban az .en.md a jobb. */
function docLanguageScore(path, lang) {
  const lower = String(path).toLowerCase();
  if (lang === "en") return lower.endsWith(".en.md") ? 2 : lower.endsWith(".hu.md") ? 0 : 1;
  return lower.endsWith(".hu.md") ? 2 : lower.endsWith(".en.md") ? 0 : 1;
}

/**
 * A legjobb dokumentum-cím kiválasztása.
 * `docTitles`: `[{ path, title }]` — a host a változott dokumentumok ELSŐ fejlécét adja.
 * A sorrend: nyelven illő → ÚJ (A) dokumentum → több kapcsolódó fájl → abc.
 */
export function pickDocTitle(entries, docTitles, lang = "hu") {
  const titles = Array.isArray(docTitles) ? docTitles : [];
  const candidates = [];
  for (const item of titles) {
    const path = String(item?.path ?? "");
    if (!isDocPath(path)) continue;
    const title = headingToTitle(item?.title ?? "");
    if (title === "") continue;
    const entry = entries.find((row) => row.path === path);
    candidates.push({
      path,
      title,
      language: docLanguageScore(path, lang),
      added: entry?.status === "added" ? 1 : 0,
      related: docRelatedness(path, entries),
    });
  }
  if (candidates.length === 0) return "";

  candidates.sort((a, b) =>
    (b.language - a.language)
    || (b.added - a.added)
    || (b.related - a.related)
    || a.path.localeCompare(b.path));

  return candidates[0].title;
}

/**
 * Programfájlokból képzett nevek („AccountingDocumentIngest”, „OpsQueryCatalog”).
 * Csak beszédes, nem-generikus nevek; az ismétlődést kiszűrjük.
 */
export function codeFeatureNames(entries, limit = 2) {
  const names = [];
  const seen = new Set();
  for (const entry of entries) {
    if (isDocPath(entry.path)) continue;
    if (!CODE_EXTENSIONS.has(pathExtension(entry.path))) continue;
    const stem = pathStem(entry.path);
    if (stem === "" || GENERIC_STEMS.has(stem.toLowerCase())) continue;
    const name = humanizeStem(stem);
    if (name.length < 4 || GENERIC_STEMS.has(name.toLowerCase())) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
    if (names.length >= limit) break;
  }
  return names;
}

/**
 * Az automatikus commit-tárgy.
 *
 * @param {object} input
 * @param {Array<string|{path:string,status?:string}>} input.paths változott útvonalak
 * @param {"hu"|"en"} [input.lang] a panel commit-nyelv kapcsolója
 * @param {string} [input.changelogTitle] a CHANGELOG legfrissebb fejléce (ha változott)
 * @param {Array<{path:string,title:string}>} [input.docTitles] változott dokumentumok első címe
 * @param {string} [input.date] „YYYY-MM-DD” (a tartalék ágban jelenik meg)
 * @param {string} [input.previousSubject] a legutóbbi commit tárgya (HEAD) — ismétlés ellen
 * @param {number} [input.maxLength] a végső tárgy felső hossza
 * @returns {string}
 */
export function buildCommitSubject({
  paths = [],
  lang = "hu",
  changelogTitle = "",
  docTitles = [],
  date = "",
  previousSubject = "",
  maxLength = 100,
} = {}) {
  const language = lang === "en" ? "en" : "hu";
  const prefix = language === "en" ? "Update" : "Frissítés";
  const fileWord = language === "en" ? "file" : "fájl";

  const entries = (Array.isArray(paths) ? paths : []).map(normalizeEntry).filter((entry) => entry.path !== "");
  const naming = entries.filter((entry) => isNamingPath(entry.path));

  // 1) CHANGELOG-fejléc: a projekt ember írta funkciócíme.
  let title = headingToTitle(changelogTitle);
  let fallbackStyle = false;

  // 2) Változott dokumentum címe.
  if (title === "") title = pickDocTitle(entries, docTitles, language);

  // 3) Osztály/komponens nevek (kevés fájlnál még beszédesek).
  if (title === "") {
    const names = codeFeatureNames(naming, 2);
    if (names.length > 0 && naming.length <= 8) {
      title = names.join(", ");
      fallbackStyle = true;
    }
  }

  // 4) Területek darabszámmal — a régi viselkedés, de számokkal.
  if (title === "") {
    const areas = areaLabelsWithCounts(naming, language, 3);
    title = areas.length > 0
      ? areas.join(", ")
      : (language === "en" ? "minor changes" : "kisebb módosítások");
    fallbackStyle = true;
  }

  const counts = entries.length;
  const files = `${counts} ${fileWord}${language === "en" && counts !== 1 ? "s" : ""}`;

  let subject;
  if (fallbackStyle) {
    const detail = `${files}${date !== "" ? ` (${date})` : ""}`;
    const room = Math.max(24, maxLength - detail.length - prefix.length - 6);
    subject = `${prefix}: ${truncateTitle(title, room)} — ${detail}`;
  } else {
    // A dokumentum/CHANGELOG cím MAGA a tárgy (ahogy a jó időkben), dátum és
    // „Frissítés:” előtag nélkül — így nem néz ki címkének. A git-konvenció
    // miatt a tárgy legfeljebb ~72 karakter.
    subject = truncateTitle(title, Math.min(maxLength, TITLE_MAX_LENGTH));
  }

  // ISMÉTLŐDŐ TÁRGY: ha ugyanaz a dokumentum-cím jönne ki, mint a legutóbbi
  // commitnál (pl. három commit ugyanabból a doksiból), a tárgyak
  // megkülönböztethetetlenek lennének — ilyenkor a változás területeit és
  // méretét fűzzük hozzá.
  const previous = String(previousSubject ?? "").trim();
  if (!fallbackStyle && previous !== "" && subject.toLowerCase() === previous.toLowerCase()) {
    const extras = areaLabelsWithCounts(naming, language, 2);
    const detail = [extras.join(", "), files, date].filter((part) => part !== "").join(" · ");
    const room = Math.max(24, maxLength - detail.length - 3);
    subject = `${truncateTitle(title, room)} — ${detail}`;
  }

  return subject.length > maxLength ? truncateTitle(subject, maxLength) : subject;
}
