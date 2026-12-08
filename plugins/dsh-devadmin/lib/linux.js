/**
 * dsh-devadmin Linux ág.
 *
 * A Windows-os plugin Caddy + php-cgi + PowerShell láncot vezérel. Linuxon a
 * telepített `php` CLI beépített szerverét (`php -S`) használjuk projektenként:
 * nincs szükség Caddyre/php-fpm-re a fejlesztői előnézethez, a szerver a
 * `127.0.0.1:<port>` címen indul, a naplók a repo `state/dev-linux/logs`
 * alá kerülnek.
 *
 * A felület ugyanazt a state-shape-et kapja, mint Windowson.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");
const STATE_DIR = join(REPO_ROOT, "state", "dev-linux");
const LOG_DIR = join(STATE_DIR, "logs");
const ROOTS = ["/mnt/fagylalt/Herd", "/mnt/fagylalt/Szerver"];
const FIRST_PORT = 8000;

/** site.project -> { child, port, log, errLog } */
const children = new Map();

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readDevYaml(path) {
  const profile = { domain: "", docroot: "", php: "", aliases: "", source: "" };
  if (!existsSync(path)) return profile;
  profile.source = path;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/u)) {
    if (/^\s*#/u.test(line) || /^\s*$/u.test(line)) continue;
    const match = /^\s*([A-Za-z_]+)\s*:\s*(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1];
    if (Object.hasOwn(profile, key)) {
      profile[key] = match[2].replace(/\s+#.*$/u, "").trim().replace(/^["']|["']$/gu, "");
    }
  }
  return profile;
}

function siteDocroot(project, profile) {
  const candidates = [];
  if (profile.docroot && profile.docroot !== ".") candidates.push(join(project, profile.docroot));
  candidates.push(project, join(project, "public"));
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "index.php"))) return candidate;
  }
  return null;
}

/** A Linux-os projektfelismerés (tesztelhető, tiszta). */
export function discoverLinuxSites(roots = ROOTS) {
  const sites = [];
  const seen = new Set();
  for (const root of roots) {
    if (!existsSync(root) || !statSync(root).isDirectory()) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || seen.has(entry.name)) continue;
      const project = join(root, entry.name);
      const profile = readDevYaml(join(project, ".dsh", "dev.yaml"));
      const docroot = siteDocroot(project, profile);
      if (docroot === null) continue;
      seen.add(entry.name);
      sites.push({
        project,
        name: entry.name,
        domain: (profile.domain || `${entry.name.toLowerCase()}.test`).toLowerCase(),
        aliases: profile.aliases,
        docroot,
        php: profile.php || "system",
        profileSource: profile.source,
      });
    }
  }
  return sites;
}

function phpVersion() {
  try {
    return execFileSync("php", ["-r", "echo PHP_VERSION;"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

function siteEntries() {
  return discoverLinuxSites().map((site, index) => {
    const run = children.get(site.project);
    const port = run?.port ?? FIRST_PORT + index;
    return {
      ...site,
      url: `http://127.0.0.1:${run?.port ?? port}/`,
      phpCgiPid: run?.child.pid ?? null,
      phpCgiPort: run ? run.port : null,
      phpCgiAlive: Boolean(run),
      phpLog: run?.log ?? null,
      inHosts: false,
      db: { connection: "none", host: "", port: 0, database: "", reachable: false },
      probe: run ? { status: 0, error: "" } : { status: 0, error: "a PHP-szerver nem fut" },
    };
  });
}

function tailFile(path, lines) {
  try {
    return readFileSync(path, "utf8").split(/\r?\n/u).slice(-lines).join("\n");
  } catch {
    return "";
  }
}

function startSite(site) {
  if (children.has(site.project)) return { ok: true, already: true, port: children.get(site.project).port };
  mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
  const safe = site.domain.replace(/[^a-z0-9.-]/gu, "_");
  const log = join(LOG_DIR, `php-${safe}.log`);
  const errLog = join(LOG_DIR, `php-${safe}.err.log`);
  const used = new Set([...children.values()].map((run) => run.port));
  let port = FIRST_PORT;
  while (used.has(port)) port += 1;
  const child = spawn(
    "php",
    ["-S", `127.0.0.1:${port}`, "-t", site.docroot, join(site.docroot, "index.php")],
    {
      detached: true,
      stdio: ["ignore", openSync(log, "a"), openSync(errLog, "a")],
    },
  );
  child.on("error", () => {});
  child.unref();
  children.set(site.project, { child, port, log, errLog });
  return { ok: true, port, pid: child.pid };
}

function stopSite(site) {
  const run = children.get(site.project);
  if (!run) return { ok: true, already: true };
  try {
    run.child.kill("SIGTERM");
  } catch {
    /* már nem él */
  }
  children.delete(site.project);
  return { ok: true };
}

function startAll() {
  const sites = discoverLinuxSites();
  const results = sites.map((site) => ({ domain: site.domain, ...startSite(site) }));
  return { ok: true, sites: results };
}

function stopAll() {
  const sites = discoverLinuxSites();
  const results = sites.map((site) => ({ domain: site.domain, ...stopSite(site) }));
  return { ok: true, sites: results };
}

export async function handleState(_req, res) {
  const sites = siteEntries();
  const running = [...children.entries()];
  const php = phpVersion();
  const payload = {
    devServer: {
      running: running.length > 0,
      caddyPid: null,
      httpsPort: 0,
      httpPort: running[0]?.[1].port ?? 0,
      stateFile: join(STATE_DIR, "state.json"),
      configFile: null,
      logDir: LOG_DIR,
      stateMissing: false,
      engine: "php -S (Linux)",
    },
    desktop: 1,
    desktopCount: 2,
    services: [],
    database: {
      port: 3306,
      running: false,
      pid: null,
      owner: "",
      manageable: false,
      note: "Linuxon a MySQL/MariaDB külön szolgáltatás; a devadmin nem kezeli.",
    },
    sites,
    php: { root: "/usr/bin/php", versions: php ? [php] : [], current: php },
    ports: [],
    autostart: [],
    paths: {
      repo: REPO_ROOT,
      tools: join(REPO_ROOT, "tools"),
      sitesRoot: ROOTS.join(", "),
      hosts: "/etc/hosts",
      note: "Linux: php -S, nincs Caddy/hosts szükséges a 127.0.0.1-es előnézethez.",
    },
    checkedAt: new Date().toISOString(),
  };
  json(res, 200, payload);
}

export async function handleAction(url, res) {
  const action = url.searchParams.get("action") ?? "";
  if (action === "start") return json(res, 200, startAll());
  if (action === "stop") return json(res, 200, stopAll());
  if (action === "restart") {
    stopAll();
    return json(res, 200, startAll());
  }
  if (action === "service") {
    const verb = url.searchParams.get("verb") ?? url.searchParams.get("serviceAction") ?? "";
    if (verb === "start") return json(res, 200, startAll());
    if (verb === "stop") return json(res, 200, stopAll());
    if (verb === "restart") { stopAll(); return json(res, 200, startAll()); }
    return json(res, 400, { ok: false, error: `ismeretlen service-művelet: ${verb}` });
  }
  if (action === "check-hosts") {
    return json(res, 200, { ok: true, missing: [], hostsFile: "/etc/hosts", note: "Linuxon 127.0.0.1-es előnézet, nincs hosts-bejegyzés." });
  }
  if (action === "php-use" || action === "php-install") {
    return json(res, 200, {
      ok: false,
      error: "Linuxon a PHP a rendszer csomagja (php/php-fpm); verzióváltás: sudo dnf install php-<verzió>.",
    });
  }
  return json(res, 400, { ok: false, error: `ismeretlen action: ${action}` });
}

export async function handleLogs(url, res) {
  const site = (url.searchParams.get("site") ?? "").toLowerCase();
  const tail = Number(url.searchParams.get("tail") ?? "80") || 80;
  const body = { caddyError: "", caddyStdout: "", php: null, phpError: null, access: null, engine: "php -S (Linux)" };
  if (site) {
    body.php = tailFile(join(LOG_DIR, `php-${site}.log`), tail);
    body.phpError = tailFile(join(LOG_DIR, `php-${site}.err.log`), tail);
  }
  return json(res, 200, body);
}

export async function handlePhp(_url, res) {
  const version = phpVersion();
  return json(res, 200, {
    ok: true,
    current: version,
    versions: version ? [version] : [],
    root: "/usr/bin/php",
    note: "Linux: a PHP a rendszer csomagkezelőjéből jön.",
  });
}

export async function handleSite(url, res) {
  const domain = url.searchParams.get("domain") ?? "";
  return json(res, 200, {
    ok: false,
    domain,
    error: "Linux devadmin: a projekt beállításait a projekt .dsh/dev.yaml fájljában kell szerkeszteni.",
  });
}

export async function handleDesktop(_url, res) {
  return json(res, 200, { ok: true, desktop: 1, count: 2 });
}

export async function launchService(_serviceId, verb) {
  if (verb === "start") return { ok: true, ...startAll() };
  if (verb === "stop") return { ok: true, ...stopAll() };
  if (verb === "restart") { stopAll(); return { ok: true, ...startAll() }; }
  return { ok: false, error: `ismeretlen service-művelet: ${verb}` };
}
