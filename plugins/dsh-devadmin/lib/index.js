/**
 * Host half of the DSH dev-admin plugin.
 *
 * This is the "admin felulet" backend: everything the local dev environment
 * (Caddy + php-cgi, PHP versions, ports, hosts, autostart, logs) can be read
 * and driven from the browser, without the user remembering PowerShell.
 *
 * Routes (server-side, so the browser needs no credential of its own):
 *
 *   GET /devadmin/state
 *     One JSON document: the dev server state (`state\dev\state.json`), the
 *     projects recognised under the sites root, PHP versions and the current
 *     selection, who owns the interesting ports, and the autostart entries.
 *
 *   GET /devadmin/action?action=start | stop | restart
 *     Starts or stops the dev server through `tools\dev-hidden.vbs` (wscript,
 *     no console window, returns immediately - AGENTS.md 1.2).
 *
 *   GET /devadmin/action?action=php-use&version=8.4
 *     Switches `D:\Tools\php\current` to the given version
 *     (`tools\php-version.ps1 -Use`), then reports the new target.
 *
 *   GET /devadmin/action?action=check-hosts
 *     Compares the sites with the hosts file and says which names are missing.
 *
 *   GET /devadmin/logs?site=<domain>&tail=<n>
 *     Tail of the Caddy log, the site's php-cgi log and its access log.
 *
 * Decision (deliberate): this plugin does NOT reimplement the dev server. It
 * calls the same `tools\dev.ps1` a human uses, so there is exactly one code
 * path and the measured, working behaviour cannot drift between CLI and UI.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, appendFileSync, writeFileSync, mkdirSync } from "node:fs";
import { connect } from "node:net";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as linux from "./linux.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** A workspace repo gyokere (`plugins/dsh-devadmin` ket szinttel feljebb). */
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");
const TOOLS_DIR = join(REPO_ROOT, "tools");
const STATE_DIR = join(REPO_ROOT, "state", "dev");
const STATE_FILE = join(STATE_DIR, "state.json");
const LOG_DIR = join(STATE_DIR, "logs");
const DEV_PS1 = join(TOOLS_DIR, "dev.ps1");
const DEV_HIDDEN_VBS = join(TOOLS_DIR, "dev-hidden.vbs");
const PHP_VERSION_PS1 = join(TOOLS_DIR, "php-version.ps1");
const PHP_ROOT = "D:\\Tools\\php";
const SITES_ROOT = "D:\\Herd";
const HOSTS_FILE = join(process.env.WINDIR ?? "C:\\Windows", "System32", "drivers", "etc", "hosts");
const INTERESTING_PORTS = [80, 443, 8080, 8443, 3306, 5173, 2019];

const inject = ["webServer"];

// ----------------------------------------------------------------- helpers ---

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function readTextFile(path, fallback = "") {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return fallback;
  }
}

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A folyamat el-e? `EPERM` = letezik, csak nem a mienk. */
function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function runFile(file, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({ ok: error === null, stdout: stdout ?? "", stderr: stderr ?? "", error: error?.message ?? "" });
    });
  });
}

/** Kivulrol inditott (nem a mi gyerekfolyamatunk) dev muvelet. */
function launchHidden(action) {
  return new Promise((resolve) => {
    const child = spawn("cscript", ["//nologo", DEV_HIDDEN_VBS, action], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (error) => resolve({ ok: false, error: error.message }));
    child.on("spawn", () => {
      child.unref();
      resolve({ ok: true, action });
    });
  });
}

function tailFile(path, lines) {
  const text = readTextFile(path);
  if (!text) return "";
  const all = text.split(/\r?\n/u).filter((line) => line !== "");
  return all.slice(-Math.max(1, Math.min(500, lines))).join("\n");
}

/**
 * EGYETLEN szolgaltatas muvelete (start/stop/restart) a rejtett inditon at.
 *
 * Miert igy: a `php-cgi` munkasok hosszu eletuek, ezert egy szinkron hivas
 * (execFile) a kimeneti csovek miatt a hivo lezarasaig (idotullepesig) varna —
 * MERVE: 180 s. A `wscript` + `WshShell.Run(cmd, 0, False)` azonnal visszater,
 * a muvelet a hatterben fut, az eredmenyt a felulet a kovetkezo
 * allapotlekerdezessel latja (a `dev.ps1` a `state.json`-ba irja az uj pidet).
 * @param serviceId - `caddy` | `php:<domain>` | `all`.
 * @param verb - `start` | `stop` | `restart`.
 */
function launchService(serviceId, verb) {
  if (process.platform === "linux") return Promise.resolve(linux.launchService(serviceId, verb));
  return new Promise((resolve) => {
    if (!/^(caddy|all|php:[A-Za-z0-9._-]+)$/u.test(serviceId)) {
      resolve({ ok: false, error: `ervenytelen szolgaltatas: ${serviceId}` });
      return;
    }
    if (!["start", "stop", "restart"].includes(verb)) {
      resolve({ ok: false, error: `ervenytelen muvelet: ${verb}` });
      return;
    }
    const child = spawn("cscript", ["//nologo", DEV_HIDDEN_VBS, "service", serviceId, verb], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (error) => resolve({ ok: false, error: error.message }));
    child.on("spawn", () => {
      child.unref();
      resolve({ ok: true, service: serviceId, verb, queued: true });
    });
  });
}

/**
 * A szolgaltatasok listaja a futasi allapotbol — a felulet ezt rajzolja ki
 * start/stop/restart gombokkal.
 * @param state - a `state\dev\state.json` tartalma (vagy null).
 * @returns {object[]} szolgaltatas-rekordok.
 */
function buildServices(state) {
  const services = [];
  const caddyPid = state?.caddy?.pid ?? null;
  services.push({
    id: "caddy",
    name: "Caddy (HTTPS)",
    kind: "proxy",
    running: pidAlive(caddyPid),
    pid: caddyPid || null,
    detail: state ? `https ${state.caddy.httpsPort} / http ${state.caddy.httpPort}` : "nincs allapot",
    manageable: true,
  });
  for (const site of state?.sites ?? []) {
    services.push({
      id: `php:${site.domain}`,
      name: `php-cgi — ${site.domain}`,
      kind: "php",
      running: pidAlive(site.phpCgiPid),
      pid: site.phpCgiPid || null,
      detail: `php ${site.php} · FastCGI :${site.phpCgiPort}`,
      manageable: true,
    });
  }
  return services;
}

function portOwner(port) {
  return new Promise((resolve) => {
    execFile("netstat", ["-ano"], { windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      const pattern = new RegExp(`[:.]${port}\\s+\\S+\\s+LISTEN\\w*\\s+(\\d+)`, "u");
      for (const line of (stdout ?? "").split(/\r?\n/u)) {
        if (!line.includes("LISTEN")) continue;
        const match = pattern.exec(line);
        if (match) return resolve(Number(match[1]));
      }
      resolve(null);
    });
  });
}

function pidName(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve("");
    execFile(
      "tasklist",
      ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
      { windowsHide: true },
      (error, stdout) => {
        if (error) return resolve("");
        const first = (stdout ?? "").split(/\r?\n/u)[0] ?? "";
        const cells = first.split('","').map((cell) => cell.replace(/^"|"$/gu, ""));
        resolve(cells[0] ?? "");
      },
    );
  });
}

/** TCP elerheto-e a host:port (DBngin / MySQL ellenorzes). */
function testTcp(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: timeoutMs });
    const done = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** Egy site valaszat merjuk a sajat domainjen (a hosts bejegyzes miatt 127.0.0.1). */
function probeUrl(domain, httpsPort, path = "/") {
  return new Promise((resolve) => {
    const secure = httpsPort !== 0;
    const port = secure ? httpsPort : 80;
    const options = {
      host: domain,
      port,
      path,
      method: "GET",
      rejectUnauthorized: false,
      timeout: 8000,
      headers: { "user-agent": "dsh-devadmin" },
    };
    const requester = secure ? httpsRequest : httpRequest;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = requester(options, (response) => {
      response.resume();
      finish({ status: response.statusCode ?? 0, location: response.headers.location ?? "" });
    });
    req.on("timeout", () => {
      req.destroy();
      finish({ status: 0, error: "idotullepes" });
    });
    req.on("error", (error) => finish({ status: 0, error: error.code ?? error.message }));
    req.end();
  });
}

// -------------------------------------------------------------- dev profil ---

/** `.dsh\dev.yaml` minimalis olvasoja (ugyanaz a szemantika, mint a dev.ps1-ben). */
function readDevProfile(root) {
  const profile = { domain: "", docroot: "", php: "current", aliases: "", source: "alapertelmezes" };
  const path = join(root, ".dsh", "dev.yaml");
  if (!existsSync(path)) return profile;
  profile.source = path;
  for (const line of readTextFile(path).split(/\r?\n/u)) {
    if (/^\s*#/u.test(line) || /^\s*$/u.test(line)) continue;
    const match = /^\s*([A-Za-z_]+)\s*:\s*(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1];
    const value = match[2].replace(/\s+#.*$/u, "").trim().replace(/^["']|["']$/gu, "");
    if (Object.hasOwn(profile, key)) profile[key] = value;
  }
  return profile;
}

function discoverSites() {
  if (!isDir(SITES_ROOT)) return [];
  const sites = [];
  for (const entry of readdirSync(SITES_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const project = join(SITES_ROOT, entry.name);
    const profile = readDevProfile(project);
    const docroot = profile.docroot && profile.docroot !== "." ? join(project, profile.docroot) : project;
    if (!existsSync(join(docroot, "index.php"))) continue;
    sites.push({
      project,
      name: entry.name,
      domain: (profile.domain || `${entry.name.toLowerCase()}.test`).toLowerCase(),
      aliases: profile.aliases,
      docroot,
      php: profile.php,
      profileSource: profile.source,
    });
  }
  return sites;
}

function phpVersions() {
  if (!isDir(PHP_ROOT)) return { root: PHP_ROOT, versions: [], current: null };
  const versions = readdirSync(PHP_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+/u.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  let current = null;
  try {
    const link = join(PHP_ROOT, "current");
    const resolved = statSync(link);
    if (resolved.isDirectory()) {
      // A junction celja: a php.exe verzioja a hiteles valasz.
      const out = execFileSync(join(link, "php.exe"), ["-r", "echo PHP_VERSION;"], {
        windowsHide: true,
        encoding: "utf8",
      });
      current = (out ?? "").trim() || null;
    }
  } catch {
    current = null;
  }
  return { root: PHP_ROOT, versions, current };
}

function databaseStatus(project) {
  const envPath = join(project, ".env");
  if (!existsSync(envPath)) return null;
  const cfg = {};
  for (const line of readTextFile(envPath).split(/\r?\n/u)) {
    const match = /^\s*(DB_CONNECTION|DB_HOST|DB_PORT|DB_DATABASE)\s*=\s*(.*)$/u.exec(line);
    if (match) cfg[match[1]] = match[2].trim().replace(/^["']|["']$/gu, "");
  }
  if (!cfg.DB_CONNECTION) return null;
  return {
    connection: cfg.DB_CONNECTION,
    host: cfg.DB_HOST || "127.0.0.1",
    port: Number(cfg.DB_PORT || 3306),
    database: cfg.DB_DATABASE || "",
    reachable: null, // kitoltve a hivoban (async)
  };
}

function hostsEntries() {
  const text = readTextFile(HOSTS_FILE);
  const map = new Set();
  for (const line of text.split(/\r?\n/u)) {
    const clean = line.replace(/#.*$/u, "").trim();
    if (!clean) continue;
    for (const part of clean.split(/\s+/u).slice(1)) map.add(part.toLowerCase());
  }
  return map;
}

async function autostartEntries() {
  const entries = [];
  for (const hive of ["HKCU", "HKLM"]) {
    for (const key of ["Run", "RunOnce"]) {
      const path = `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\${key}`;
      const result = await runFile("reg", ["query", path], 8000);
      if (!result.ok) continue;
      for (const line of result.stdout.split(/\r?\n/u)) {
        const match = /^\s{4}(\S.*?)\s{4}REG_SZ\s{4}(.*)$/u.exec(line);
        if (!match) continue;
        entries.push({ source: `${hive}:${key}`, name: match[1], command: match[2] });
      }
    }
  }
  const startup = join(homedir(), "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  if (isDir(startup)) {
    for (const name of readdirSync(startup)) {
      if (name.toLowerCase() === "desktop.ini") continue;
      entries.push({ source: "Startup", name, command: join(startup, name) });
    }
  }
  return entries;
}

// ------------------------------------------------------------------ routes ---

async function handleState(_req, res) {
  if (process.platform === "linux") return linux.handleState(_req, res);
  // CACHE (2026-11-16, mért terhelés): ez a végpont minden hívásnál HTTP-próbát
  // indít a dev oldalakra (Laravel-indítás) és port-tulajdonosokat kérdez, ezért
  // ~3 s. A fejléc 6 panelből pollozta 2 s-onként → folyamatos kérésözön a dev
  // szerverre. A válasz ezért 15 s-ig cache-elt; a `?fresh=1` megkerüli.
  const wantFresh = String(_req?.url ?? "").includes("fresh=1");
  if (!wantFresh && stateCache.payload !== null && Date.now() - stateCache.at < STATE_TTL_MS) {
    return json(res, 200, stateCache.payload);
  }
  const state = readJsonFile(STATE_FILE, null);
  const caddyPid = state?.caddy?.pid ?? null;
  const caddyAlive = pidAlive(caddyPid);
  const httpsPort = state?.caddy?.httpsPort ?? (state ? 443 : 0);
  const httpPort = state?.caddy?.httpPort ?? 80;

  const discovered = discoverSites();
  const byDomain = new Map();
  for (const site of discovered) byDomain.set(site.domain, { ...site, phpCgiPid: null, phpCgiPort: null });

  for (const site of state?.sites ?? []) {
    const known = byDomain.get(site.domain) ?? { ...site };
    known.phpCgiPid = site.phpCgiPid;
    known.phpCgiPort = site.phpCgiPort;
    known.phpLog = site.phpLog;
    byDomain.set(site.domain, known);
  }

  const hosts = hostsEntries();
  const sites = [];
  for (const site of byDomain.values()) {
    const alive = pidAlive(site.phpCgiPid);
    const db = databaseStatus(site.project);
    if (db && db.connection !== "sqlite") db.reachable = await testTcp(db.host, db.port);
    const probe = caddyAlive && site.phpCgiPort
      ? await probeUrl(site.domain, httpsPort)
      : { status: 0, error: "a dev szerver nem fut" };
    sites.push({
      ...site,
      url: `https://${site.domain}${httpsPort && httpsPort !== 443 ? `:${httpsPort}` : ""}/`,
      phpCgiAlive: alive,
      inHosts: hosts.has(site.domain),
      db,
      probe,
    });
  }

  const ports = [];
  for (const port of INTERESTING_PORTS) {
    const pid = await portOwner(port);
    ports.push({ port, pid, name: pid ? await pidName(pid) : "" });
  }

  // Az adatbazis NEM a mi folyamatunk: a DBngin (emelt) kezeli, ezert a
  // felulet csak ALLAPOTOT mutat ra, inditani/leallitani nem tudja — ezt
  // kimondjuk, nem tapsoljuk el (a "ne legyen ket igazsag" szabaly).
  const dbPort = ports.find((entry) => entry.port === 3306);
  const database = {
    port: 3306,
    running: dbPort ? dbPort.pid !== null : false,
    pid: dbPort?.pid ?? null,
    owner: dbPort?.name ?? "",
    manageable: false,
    note: "A MySQL-t a DBngin kezeli (emelt folyamat); inditas/leallitas a DBnginbol megy.",
  };

  const payload = {
    devServer: {
      running: caddyAlive,
      caddyPid,
      httpsPort,
      httpPort,
      stateFile: STATE_FILE,
      configFile: join(STATE_DIR, "Caddyfile"),
      logDir: LOG_DIR,
      stateMissing: state === null,
    },
    // Az aktiv munkaasztal: a window-desktop.txt-t olvassuk (ugyanaz, amit a
    // DshWindow figyel) — e nelkul a fejlec nem tudta megmutatni, melyiken vagy.
    desktop: readDesktopIndex(),
    desktopCount: readDesktopCount(),
    services: buildServices(state),
    database,
    sites,
    php: phpVersions(),
    ports,
    autostart: await autostartEntries(),
    paths: { repo: REPO_ROOT, tools: TOOLS_DIR, sitesRoot: SITES_ROOT, hosts: HOSTS_FILE },
    checkedAt: new Date().toISOString(),
  };
  stateCache = { at: Date.now(), payload };
  json(res, 200, payload);
}

/**
 * Telepíthető PHP-verziók a hivatalos windows.php.net listából.
 * 10 percig cache-eljük: a felület 5 másodpercenként frissít, a lista viszont
 * ritkán változik, és nem akarjuk minden kérésnél letölteni.
 */
let phpReleasesCache = { at: 0, rows: [] };
async function availablePhpVersions() {
  if (Date.now() - phpReleasesCache.at < 10 * 60 * 1000 && phpReleasesCache.rows.length > 0) {
    return phpReleasesCache.rows;
  }
  const response = await fetch("https://windows.php.net/downloads/releases/releases.json", {
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`windows.php.net: HTTP ${response.status}`);
  const releases = await response.json();
  const installedDirs = phpVersions().versions;
  const rows = [];
  for (const key of Object.keys(releases)) {
    if (!/^\d+\.\d+/u.test(key)) continue;
    // A 8.4+ kiadasok vs17, a regebbi agak (8.3, 8.2, ...) vs16 alatt vannak:
    // mindkettot elfogadjuk, kulonben a lista csak a ket legujabbat mutatja.
    const node = releases[key]["nts-vs17-x64"] || releases[key]["nts-vs16-x64"];
    if (!node || !node.zip) continue;
    const zip = String(node.zip.path ?? "");
    const patch = /php-(\d+\.\d+\.\d+)-/u.exec(zip);
    const version = patch ? patch[1] : key;
    rows.push({
      version,
      zip,
      installed: installedDirs.some((dir) => dir === version || dir.startsWith(`${key}.`)),
      url: `https://windows.php.net/downloads/releases/${zip}`,
    });
  }
  rows.sort((left, right) => {
    const a = left.version.split(".").map(Number);
    const b = right.version.split(".").map(Number);
    for (let index = 0; index < 3; index++) {
      if ((a[index] ?? 0) !== (b[index] ?? 0)) return (b[index] ?? 0) - (a[index] ?? 0);
    }
    return 0;
  });
  phpReleasesCache = { at: Date.now(), rows };
  return rows;
}

/**
 * `/devadmin/php?action=available|install|use`
 *
 * - `available`: mi telepíthető (a már telepítettek jelölve)
 * - `install&version=8.5`: telepítés a háttérben (wscript), mert a letöltés
 *   30–60 s is lehet, és a felület nem várhat ennyit
 * - `use&version=8.5.12`: a `current` junction átállítása (ez gyors, szinkron)
 */
async function handlePhp(url, res) {
  if (process.platform === "linux") return linux.handlePhp(url, res);
  const action = url.searchParams.get("action") ?? "available";
  const version = (url.searchParams.get("version") ?? "").trim();

  if (action === "available") {
    const rows = await availablePhpVersions();
    return json(res, 200, { ok: true, versions: rows, installed: phpVersions() });
  }

  if (!/^\d+\.\d+(\.\d+)?$/u.test(version)) {
    return json(res, 400, { ok: false, error: "ervenytelen verzio" });
  }

  if (action === "install") {
    const result = await new Promise((resolve) => {
      const child = spawn("cscript", ["//nologo", DEV_HIDDEN_VBS, "php-install", version], {
        windowsHide: true,
        detached: true,
        stdio: "ignore",
      });
      child.on("error", (error) => resolve({ ok: false, error: error.message }));
      child.on("spawn", () => {
        child.unref();
        resolve({ ok: true, version, queued: true, log: join(LOG_DIR, "dev-php-install.log") });
      });
    });
    return json(res, result.ok ? 200 : 500, result);
  }

  if (action === "use") {
    const result = await runFile("pwsh", ["-NoProfile", "-NonInteractive", "-File", PHP_VERSION_PS1, "-Use", version], 30000);
    return json(res, result.ok ? 200 : 500, {
      ok: result.ok,
      version,
      output: (result.stdout || result.stderr || result.error).trim(),
    });
  }

  return json(res, 400, { ok: false, error: `ismeretlen php action: ${action}` });
}

/**
 * `/devadmin/site?action=save&project=..&domain=..&docroot=..&php=..&aliases=..[&restart=1]`
 *
 * A projekt `.dsh\dev.yaml`-ját írja (a felület szerkesztője). Ez a
 * "teljes PHP környezet a felületen" lényege: nem kell kézzel fájlt írni.
 * A projekt csak a sites root alatti lehet (biztonsági korlát), és a
 * `restart=1` a projekt saját php-cgi munkását is újraindítja.
 */
/**
 * `/devadmin/desktop?n=1|2` — a munkaasztal átkapcsolása.
 *
 * A `DshWindow` 500 ms-onként figyeli a `state\window-desktop.txt`-t (mért,
 * működő mechanizmus), ezért ide csak be kell írni a számot: az ablak azonnal
 * átvált, újraindítás nélkül. Ez a webes fejléc 1/2 ikonjainak háttere.
 */
/** Az aktív munkaasztal sorszáma (state\window-desktop.txt; hiba esetén 1). */
/**
 * Hány munkaasztal van: a tálca `panes` beállításából (3 panel = 1 asztal,
 * 4-6 = 2 asztal). Ebből dől el, hogy a fejléc 1/2 ikonjai MEGJELENJENEK-e:
 * 3 paneles módban nincs mit váltani, ott nem szabad látszaniuk (felhasználói
 * jelzés, 2026-11-15).
 */
function readDesktopCount() {
  try {
    const tray = JSON.parse(readFileSync(join(REPO_ROOT, "state", "tray-config.json"), "utf8"));
    const panes = Number(tray?.panes ?? 3);
    return panes > 3 ? 2 : 1;
  } catch {
    return 1;
  }
}
/**
 * OLCSÓ munkaasztal-végpont (GET, `n` nélkül) — a fejléc 1/2 gombjainak.
 *
 * MIÉRT (2026-11-16, mért terhelés): a fejléc korábban a TELJES
 * `/devadmin/state`-et pollozta 2 s-onként MINDEN panelből, a state viszont
 * minden hívásnál **HTTP-próbát indít a dev oldalakra** (Laravel-indítás) és
 * port tulajdonosokat kérdez — 6 panel × 2 s mellett ez folyamatos
 * kérésözön volt a dev szerverre (12 MB-os access log, 14 php-cgi munkás
 * pörgött), a hívás pedig ~3 s-ra hízott, ami a kattintást is késleltette.
 * Ez a végpont két fájlt olvas, hálózatot NEM használ.
 */
let desktopCache = { at: 0, payload: null };
const DESKTOP_TTL_MS = 1000;

function desktopPayload() {
  const now = Date.now();
  if (desktopCache.payload !== null && now - desktopCache.at < DESKTOP_TTL_MS) return desktopCache.payload;
  const payload = { ok: true, desktop: readDesktopIndex(), desktopCount: readDesktopCount() };
  desktopCache = { at: now, payload };
  return payload;
}

/** A teljes state válasz rövid ideig cache-elve (a drága próbák miatt). */
let stateCache = { at: 0, payload: null };
const STATE_TTL_MS = 15000;

function readDesktopIndex() {
  try {
    const text = readFileSync(join(REPO_ROOT, "state", "window-desktop.txt"), "utf8").trim();
    const value = Number(text);
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
  } catch {
    return 1;
  }
}
function handleDesktop(url, res) {
  if (process.platform === "linux") return linux.handleDesktop(url, res);
  const n = Number(url.searchParams.get("n") ?? "0");
  // `n` NÉLKÜL: olcsó OLVASÁS (a fejléc pollja) — ez nem ír fájlt, és nem
  // indít HTTP-próbát (lásd desktopPayload()).
  if (url.searchParams.get("n") === null) return json(res, 200, desktopPayload());
  if (n !== 1 && n !== 2) return json(res, 400, { ok: false, error: "n=1 vagy n=2 kell" });
  const file = join(REPO_ROOT, "state", "window-desktop.txt");
  try {
    mkdirSync(join(REPO_ROOT, "state"), { recursive: true });
    writeFileSync(file, String(n), "utf8");
    desktopCache = { at: 0, payload: null };   // friss olvasás a következő kérésnél
  } catch (error) {
    return json(res, 500, { ok: false, error: `iras hiba: ${error?.message ?? error}` });
  }
  return json(res, 200, { ok: true, desktop: n, file });
}
async function handleSite(url, res) {
  if (process.platform === "linux") return linux.handleSite(url, res);
  const action = url.searchParams.get("action") ?? "save";
  if (action !== "save") return json(res, 400, { ok: false, error: `ismeretlen site action: ${action}` });

  const project = (url.searchParams.get("project") ?? "").trim();
  const domain = (url.searchParams.get("domain") ?? "").trim().toLowerCase();
  const docroot = (url.searchParams.get("docroot") ?? ".").trim() || ".";
  const php = (url.searchParams.get("php") ?? "current").trim() || "current";
  const aliases = (url.searchParams.get("aliases") ?? "").trim();
  const restart = url.searchParams.get("restart") === "1";

  const root = SITES_ROOT.toLowerCase();
  if (!project || !project.toLowerCase().startsWith(root)) {
    return json(res, 400, { ok: false, error: `a projekt a ${SITES_ROOT} alatt lehet: ${project}` });
  }
  if (!/^[a-z0-9][a-z0-9.-]*$/u.test(domain)) return json(res, 400, { ok: false, error: "ervenytelen domain" });

  const result = await runFile(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      DEV_PS1,
      "-Action",
      "site-save",
      "-SiteProject",
      project,
      "-SiteDomain",
      domain,
      "-SiteDocroot",
      docroot,
      "-SitePhp",
      php,
      "-SiteAliases",
      aliases,
    ],
    60000,
  );
  const body = { ok: result.ok, output: (result.stdout || result.stderr || result.error).trim() };
  if (result.ok && restart) {
    body.restart = await launchService(`php:${domain}`, "restart");
  }
  return json(res, result.ok ? 200 : 500, body);
}

async function handleAction(url, res) {
  if (process.platform === "linux") return linux.handleAction(url, res);
  const action = url.searchParams.get("action") ?? "";
  if (action === "start" || action === "stop" || action === "restart") {
    const result = await launchHidden(action);
    return json(res, result.ok ? 200 : 500, { ok: result.ok, action, error: result.error ?? "" });
  }
  if (action === "php-use") {
    const version = url.searchParams.get("version") ?? "";
    if (!/^\d+\.\d+(\.\d+)?$/u.test(version)) return json(res, 400, { ok: false, error: "ervenytelen verzio" });
    const result = await runFile("pwsh", ["-NoProfile", "-NonInteractive", "-File", PHP_VERSION_PS1, "-Use", version]);
    return json(res, result.ok ? 200 : 500, {
      ok: result.ok,
      version,
      output: (result.stdout || result.stderr || result.error).trim(),
    });
  }
  if (action === "check-hosts") {
    const hosts = hostsEntries();
    const missing = discoverSites().filter((site) => !hosts.has(site.domain)).map((site) => site.domain);
    return json(res, 200, { ok: true, missing, hostsFile: HOSTS_FILE });
  }
  if (action === "php-install") {
    // A kliens ezt a format hasznalja: /devadmin/action?action=php-install&version=8.5
    const version = (url.searchParams.get("version") ?? "").trim();
    if (!/^\d+\.\d+(\.\d+)?$/u.test(version)) return json(res, 400, { ok: false, error: "ervenytelen verzio" });
    const result = await new Promise((resolve) => {
      const child = spawn("cscript", ["//nologo", DEV_HIDDEN_VBS, "php-install", version], {
        windowsHide: true,
        detached: true,
        stdio: "ignore",
      });
      child.on("error", (error) => resolve({ ok: false, error: error.message }));
      child.on("spawn", () => {
        child.unref();
        resolve({ ok: true, version, queued: true, log: join(LOG_DIR, "dev-php-install.log") });
      });
    });
    return json(res, result.ok ? 200 : 500, result);
  }
  if (action === "service" || url.searchParams.get("service")) {
    // /devadmin/action?action=service&id=caddy&verb=restart  VAGY
    // /devadmin/service?id=...&action=restart  (a route a rövidebb formát adja)
    const id = url.searchParams.get("id") ?? "";
    const verb = url.searchParams.get("verb") ?? url.searchParams.get("serviceAction") ?? "";
    const result = await launchService(id, verb);
    return json(res, result.ok ? 200 : 400, result);
  }
  return json(res, 400, { ok: false, error: `ismeretlen action: ${action}` });
}

function handleLogs(url, res) {
  if (process.platform === "linux") return linux.handleLogs(url, res);
  const site = (url.searchParams.get("site") ?? "").toLowerCase();
  const tail = Number(url.searchParams.get("tail") ?? "80") || 80;
  const body = {
    caddyError: tailFile(join(LOG_DIR, "caddy.err.log"), tail),
    caddyStdout: tailFile(join(LOG_DIR, "caddy.log"), Math.min(tail, 30)),
    php: null,
    access: null,
  };
  if (site) {
    body.php = tailFile(join(LOG_DIR, `php-${site}.log`), tail);
    body.phpError = tailFile(join(LOG_DIR, `php-${site}.err.log`), tail);
    body.access = tailFile(join(LOG_DIR, `access-${site}.log`), tail);
  }
  return json(res, 200, body);
}

/** A route-regisztracio bizonyiteka (a boot-hiba kulonben nem lathato). */
function logRoute(path, result) {
  try {
    appendFileSync(
      join(STATE_DIR, "devadmin.log"),
      `${new Date().toISOString()} route ${path}: ${result}\n`,
      "utf8",
    );
  } catch {
    /* a naplo hibaja nem allithatja meg a plugint */
  }
}

function apply(ctx) {
  if (ctx.webServer === undefined) return;
  const pagePath = join(PACKAGE_ROOT, "web", "index.html");
  const routes = [
    ["/devadmin/state", (req, res) => handleState(req, res)],
    ["/devadmin/action", (req, res) => handleAction(new URL(req.url ?? "/", "http://dsh.invalid"), res)],
    ["/devadmin/service", (req, res) => {
      // /devadmin/service?id=caddy&verb=restart
      const url = new URL(req.url ?? "/", "http://dsh.invalid");
      const id = url.searchParams.get("id") ?? "";
      const verb = url.searchParams.get("verb") ?? url.searchParams.get("action") ?? "";
      return launchService(id, verb).then((result) => json(res, result.ok ? 200 : 400, result));
    }],
    ["/devadmin/logs", (req, res) => handleLogs(new URL(req.url ?? "/", "http://dsh.invalid"), res)],
    ["/devadmin/site", (req, res) => {
      handleSite(new URL(req.url ?? "/", "http://dsh.invalid"), res).catch((error) => {
        json(res, 500, { ok: false, error: `devadmin/site: ${error?.message ?? error}` });
      });
    }],
    ["/devadmin/desktop", (req, res) => {
      handleDesktop(new URL(req.url ?? "/", "http://dsh.invalid"), res);
    }],
    ["/devadmin/php", (req, res) => {
      handlePhp(new URL(req.url ?? "/", "http://dsh.invalid"), res).catch((error) => {
        json(res, 500, { ok: false, error: `devadmin/php: ${error?.message ?? error}` });
      });
    }],
    [
      "/devadmin/",
      (_req, res) => {
        // A felulet egyetlen onallo HTML (nincs build, nincs kliens-bundle):
        // igy a MERT, mukodo host-vegpontokat hasznalja, es nem fugg a
        // kliens-plugin betoltesi sorrendjetol.
        const html = readTextFile(pagePath, "");
        if (!html) return json(res, 500, { ok: false, error: `hianyzik: ${pagePath}` });
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-length": Buffer.byteLength(html),
        });
        res.end(html);
      },
    ],
    [
      "/devadmin",
      (_req, res) => {
        res.writeHead(302, { location: "/devadmin/" });
        res.end();
      },
    ],
  ];
  for (const [path, handler] of routes) {
    ctx.effect(() => {
      try {
        // FONTOS (mert viselkedes): a web szerver route-tablaja KET rekesz -
        // `exact` (pontos egyezes) es prefix (minden mas `kind`). A korabbi
        // valtozat `kind: "exact"`-tal regisztralt, es a szerver a
        // `/devadmin/state`-re 404-et adott ("not yet claimed"), mikozben a
        // `/devadmin/` oldal ment. Ezert - a ui-extras mintajara - KIND NELKUL
        // regisztralunk (prefix rekesz), es a leghosszabb prefix nyer.
        const dispose = ctx.webServer.register({
          path,
          handler: (req, res) => {
            Promise.resolve(handler(req, res)).catch((error) => {
              json(res, 500, { ok: false, error: `devadmin: ${error?.message ?? error}` });
            });
          },
        });
        logRoute(path, "ok");
        return dispose;
      } catch (error) {
        logRoute(path, `hiba: ${error?.message ?? error}`);
        return () => {};
      }
    }, `devadmin: ${path}`);
  }
}

export { apply, inject };
export { discoverSites, phpVersions, testTcp, tailFile, probeUrl, DEV_PS1, DEV_HIDDEN_VBS };
export { handleState, handleAction, handleLogs, databaseStatus, hostsEntries, autostartEntries };
export { buildServices, launchService };
export { handlePhp, availablePhpVersions };
export { handleSite, handleDesktop };
