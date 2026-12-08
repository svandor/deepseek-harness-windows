/**
 * Host half of the UI extras plugin.
 *
 * Routes (all server-side, so the browser never needs a credential):
 *
 *   GET /ui-extras/balance
 *     DeepSeek account balance through the stored API key.
 *
 *   GET /ui-extras/git?root=<path>
 *     Git repositories below one workspace directory, with branch, tracking,
 *     file states and recent commits.
 *
 *   GET /ui-extras/ssh
 *     The user's SSH setup: connection aliases from ~/.ssh/config, key files
 *     with their fingerprints (never the key material), the known-hosts entry
 *     count, and the live sessions this plugin keeps open.
 *
 *   GET /ui-extras/ssh?action=config | save | test | connect | disconnect
 *     Read or write ~/.ssh/config through the built-in editor, try one
 *     connection, and open or close a live SSH session.
 *
 *   GET /ui-extras/layout?workspace=<path>
 *   GET /ui-extras/layout?workspace=<path>&key=<name>&value=<json>
 *     Remember one workspace's panel layout (selected terminal, expanded
 *     terminal, output filter). Stored on the HOST, not in the browser: each
 *     window generation gets a fresh WebView2 profile directory, and every
 *     profile carries its own local storage, so a browser-side memory is lost
 *     exactly when it is needed.
 *
 *   GET /ui-extras/approvals
 *   GET /ui-extras/approvals?toolName=<name>&reason=<text>
 *     The remembered approval types (`state/approvals.json`) plus the grants that
 *     belong to one session only (host memory), the recent auto-answered
 *     decisions, and — with a tool name and reason — the TYPE of the request the
 *     browser is currently showing, so the approval card can name what a
 *     "remember this" press would store.
 *
 *   POST /ui-extras/approvals   { action: remember | forget | clear | clear-log }
 *     Store one approval type as answered (`remember`, with
 *     `scope: "session" | "tool" | "all" | "path-dir" | "path-file"`), revoke one
 *     rule (`forget` with its `id`), or drop every rule (`clear`). A `session`
 *     grant lives in host memory under the asking session and dies with the host
 *     process; the path scopes are stored with the `path` they were granted for,
 *     and only answer a request whose own tool-call arguments point inside that
 *     path.
 *
 * The same file drives the waterfall answerer below: a request whose TYPE has a
 * remembered rule is answered `allowed-once` on the host, before the browser is
 * asked at all — that is what makes a repeated consent prompt disappear.
 *
 *   GET /ui-extras/usage?days=30&session=<id>
 *     Token and cost usage over the last `days` days, summed from the durable
 *     session logs with the official per-model price table and the peak /
 *     off-peak rate that applied at each request. The cost of one exact session
 *     (`session=`) comes from the same scan. The `delegated` block separates the
 *     work that ran on the ZERO-priced fallback chain from delegated work that
 *     stayed on the paid route, because only the former is a saving.
 *
 *   GET /ui-extras/workspace-session
 *     The sidebar's session channel: the archived (hidden) session ids and the
 *     registered workspaces.
 *
 *   POST /ui-extras/workspace-session   { action: archive | unarchive | workspace, ... }
 *     Hide sessions from the sidebar (`archive` with `sessions: [...]`), bring
 *     them back (`unarchive`), or register a directory as its own workspace
 *     (`workspace` with `path`, so automated runs land in their own group
 *     instead of the project's list). The archive set lives in the RUNNING
 *     host's registry — `storages/workspace.json` is read at startup — so this
 *     route is the only way to change it without a restart.
 *
 *   GET /ui-extras/github-action?action=...
 *     create | connect | clone | commit | push | describe | login | deploy |
 *     install-plugin | restart-node
 *
 * The plugin also serves its own static asset directory.
 */
import { readFileSync, readdirSync, existsSync, writeFileSync, statSync, mkdirSync, copyFileSync, renameSync, appendFileSync, realpathSync } from "node:fs";
import { join, resolve, relative, win32 } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile, spawnSync } from "node:child_process";
import { spawn } from "node:child_process";
import { createZstdDecompress } from "node:zlib";
import { createHash, createHmac, randomUUID } from "node:crypto";
// A commit-üzenet névadása külön, tiszta modulban él (tesztelhető git nélkül).
import { buildCommitSubject, isDocPath } from "./commit-message.js";
// A repó-sorok SZEREPE (fő repó / beágyazott / gitlink / vendor) szintén tiszta modul.
import { classifyRepository, normalizeRepoPath } from "./repo-meta.js";

import { pickReusableRun } from "./terminal-runs.js";

/**
 * A Windows PowerShell abszolút útja (minden spawn ezt használja).
 *
 * MÉRT HIBA (2026-12-01): a tálcából induló Harness gyermekfolyamatában a
 * `powershell.exe` PATH-feloldása elbukik (`spawn powershell.exe ENOENT`,
 * errno -4058, `path: 'powershell.exe'`), és mivel a terminál-panel `spawn`-ján
 * nem volt `error` kezelő, a kezeletlen `error` esemény AZ EGÉSZ HARNESS-T
 * megölte („beindítottam, de pár perc után megint összeomlott”). Ezért a héjat
 * abszolút úttal indítjuk, a PATH-ra nem hagyatkozunk.
 *
 * A `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` a Windows
 * beépített PowerShell 5.1-je; ha valamiért nincs meg, marad a név szerinti
 * feloldás (a régi viselkedés).
 */
const WINDOWS_SHELL = resolveWindowsShell();

/**
 * A héj útvonalának tiszta feloldása (tesztelhető: platform és env befecskendezhető).
 * @param {string} [platform] - `process.platform` értéke.
 * @param {Record<string, string | undefined>} [env] - a környezet (SystemRoot/WINDIR).
 * @param {(path: string) => boolean} [exists] - létezés-ellenőrző (alapból `existsSync`).
 * @returns {string} a futtatandó héj útvonala vagy neve.
 */
function windowsShellPath(platform = process.platform, env = process.env, exists = existsSync) {
  if (platform !== "win32") return "/bin/sh";
  const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
  // win32.join: a függvényt a tesztek Linuxon is win32 módban hívják, ott a
  // sima `join` perjelet tenne a Windows-útba; valódi Windowson ugyanaz.
  const candidate = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return exists(candidate) ? candidate : "powershell.exe";
}

/** A modul-betöltéskor egyszer feloldott héj (a `WINDOWS_SHELL` értéke). */
function resolveWindowsShell() {
  try {
    return windowsShellPath();
  } catch {
    return process.platform === "win32" ? "powershell.exe" : "/bin/sh";
  }
}

/** Package root, used for the static asset directory. */
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * A workspace repo gyökere (a `plugins/dsh-ui-extras` két szinttel feljebb).
 * A kiadás- és telepítő-szkriptek innen érhetők el (`tools/`).
 */
const REPO_ROOT = join(PACKAGE_ROOT, "..", "..");

/**
 * A futásidejű állapot helye. Linuxon a tálca/shell `DSH_STATE_DIR`-t ad, hogy
 * a Windows-os `state\` (WebView2-profilok, panelek, PID-ek) NE keveredjen a
 * Linuxéval; a változó nélkül marad a régi `<repó>/state` (Windows).
 */
const STATE_DIR = process.env.DSH_STATE_DIR ? resolve(process.env.DSH_STATE_DIR) : join(REPO_ROOT, "state");

/** DeepSeek's account balance endpoint (documented, Bearer auth). */
const BALANCE_URL = "https://api.deepseek.com/user/balance";

/** Services this host plugin needs. */
const inject = ["webServer", "credentials", "sessions"];

/** How long a balance answer stays fresh before the route asks again. */
const CACHE_MILLISECONDS = 60000;
/** Repository discovery limits: enough for a workspace, cheap to answer. */
const MAX_DEPTH = 3;
const MAX_REPOSITORIES = 20;
const SKIP_DIRECTORIES = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", ".next", ".venv",
  "venv", "__pycache__", ".cache", "vendor", "coverage"
]);

/** Commit history depth returned per repository. */
const COMMIT_COUNT = 15;

/** Deadline for an external program; overridden per call where a short answer matters. */
const DEFAULT_PROCESS_TIMEOUT_MS = 30000;

/** How long an SSH connection test may take before it is reported as unreachable. */
const SSH_TEST_TIMEOUT_MS = 15000;

let cachedBalance = null;
let cachedBalanceAt = 0;

/**
 * Run one program and resolve with its stdout (never throws).
 *
 * A deadline always applies: an SSH connection attempt or a hung tool would
 * otherwise hold the request open forever, and the panel would wait with it.
 * Callers pass `timeoutMs` when a short answer matters more than a complete one.
 */
function run(program, args, timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(program, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) {
        const timedOut = error.killed === true || error.signal !== null && error.signal !== undefined;
        resolve({
          ok: false,
          stdout: stdout ?? "",
          stderr: timedOut
            ? `a folyamat nem valsaszolt ${String(Math.round(timeoutMs / 1000))} masodpercen belul`
            : (stderr ?? String(error.message ?? error))
        });
        return;
      }
      resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

// ---------------------------------------------------------------- credentials

/** Read the API key from the Harness credential store. */
async function readApiKey(ctx) {
  const candidates = ["DEEPSEEK_API_KEY", "deepseek-api-key", "deepseek"];

  for (const name of candidates) {
    try {
      const provider = ctx.credentials;
      if (provider === undefined) break;

      if (typeof provider.resolve === "function") {
        const resolved = await provider.resolve(name);
        if (typeof resolved === "string" && resolved.length > 0) return resolved;
        if (resolved && typeof resolved.value === "string" && resolved.value.length > 0) return resolved.value;
      }
      if (typeof provider.get === "function") {
        const value = await provider.get(name);
        if (typeof value === "string" && value.length > 0) return value;
        if (value && typeof value.value === "string" && value.value.length > 0) return value.value;
      }
    } catch {
      // Try the next spelling, then the file fallback below.
    }
  }
  return readApiKeyFromFile();
}

/** Last-resort fallback: the local credential file, key parsed as text. */
function readApiKeyFromFile() {
  try {
    const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? "", ".dsh");
    const text = readFileSync(join(home, ".credentials.yaml"), "utf8");
    const match = /DEEPSEEK_API_KEY:\s*["']?(sk-[A-Za-z0-9_-]+)["']?/u.exec(text);
    return match === null ? null : match[1];
  } catch {
    return null;
  }
}

// -------------------------------------------------------------------- balance

/** One balance answer from DeepSeek, normalized for the browser. */
async function queryBalance(apiKey) {
  const response = await fetch(BALANCE_URL, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`
    }
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return { ok: false, error: `HTTP ${String(response.status)}`, detail: detail.slice(0, 200) };
  }

  const body = await response.json();
  const info = Array.isArray(body.balance_infos) ? body.balance_infos[0] : undefined;
  if (info === undefined) return { ok: false, error: "a valasz nem tartalmaz egyenleg-informaciot" };

  return {
    ok: true,
    available: body.is_available === true,
    currency: info.currency ?? "CNY",
    total: info.total_balance ?? null,
    granted: info.granted_balance ?? null,
    toppedUp: info.topped_up_balance ?? null
  };
}

/** Serve the balance (cached briefly so the strip can poll cheaply). */
async function handleBalance(ctx, res) {
  try {
    const now = Date.now();
    if (cachedBalance === null || now - cachedBalanceAt > CACHE_MILLISECONDS) {
      const apiKey = await readApiKey(ctx);
      cachedBalance = apiKey === null
        ? { ok: false, error: "nincs DEEPSEEK_API_KEY a hitelesitesi taroloban" }
        : await queryBalance(apiKey);
      cachedBalanceAt = now;
    }
    sendJson(res, cachedBalance);
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

// --------------------------------------------------- alibaba (BSS) szamla
//
// Az Alibaba pay-as-you-go: nincs elore feltoltott egyenleg (MERVE 2026-10-14:
// AvailableAmount 0.00 USD), ezert a panel a HAVI FIZETENDO szamlat mutatja
// "negativ egyenlegkent". A modell-API kulcs (sk-ws-...) szamlazast NEM tud
// olvasni — RAM AccessKey kell (`AliyunBSSReadOnlyAccess` joggal), ACS3-HMAC-
// SHA256 alairassal. MERVE: a nemzetkozi vegpont mukodik
// (business.ap-southeast-1.aliyuncs.com; a kínai business.aliyuncs.com nem),
// es a QueryAccountBill $0.221737-et adott a 2026-10 honapra — pontosan a
// konzol osszeget. A DescribeInstanceBill 79 modell-szintu tetelt ad.
const ALIBABA_BSS_HOST = "business.ap-southeast-1.aliyuncs.com";
let cachedAlibabaBill = null;
let cachedAlibabaBillAt = 0;
let cachedOpenRouter = null;
let cachedOpenRouterAt = 0;

/** Egy kulcs a DSH credential-store `refs:` szakaszabol. */
function readCredentialRef(name) {
  try {
    const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? "", ".dsh");
    const text = readFileSync(join(home, ".credentials.yaml"), "utf8");
    const m = new RegExp(`^\\s{2}${name}:\\s*(\\S+)\\s*$`, "m").exec(text);
    return m === null ? null : m[1];
  } catch {
    return null;
  }
}

const bssSha256 = (s) => createHash("sha256").update(s).digest("hex");
const bssHmac = (k, s) => createHmac("sha256", k).update(s).digest("hex");
const bssEnc = (s) => encodeURIComponent(s).replace(/[!'()*]/gu, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** ACS3-HMAC-SHA256 alairt BSS RPC hivas (ures torzs, query parameterek). */
async function bssCall(action, version, params, keyId, keySecret) {
  const query = { Action: action, Version: version, Format: "JSON", ...params };
  const canonicalQuery = Object.keys(query).sort().map((k) => `${bssEnc(k)}=${bssEnc(String(query[k]))}`).join("&");
  const hashedPayload = bssSha256("");
  const headers = {
    host: ALIBABA_BSS_HOST,
    "x-acs-action": action,
    "x-acs-version": version,
    "x-acs-date": new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
    "x-acs-signature-nonce": randomUUID(),
    "x-acs-content-sha256": hashedPayload
  };
  const securityToken = readCredentialRef("ALIBABA_CLOUD_SECURITY_TOKEN");
  if (securityToken !== null) headers["x-acs-security-token"] = securityToken;
  const signedHeaders = Object.keys(headers).sort().join(";");
  const canonicalHeaders = Object.keys(headers).sort().map((k) => `${k}:${String(headers[k]).trim()}\n`).join("");
  const canonicalRequest = ["POST", "/", canonicalQuery, canonicalHeaders, signedHeaders, hashedPayload].join("\n");
  const signature = bssHmac(keySecret, `ACS3-HMAC-SHA256\n${bssSha256(canonicalRequest)}`);
  const response = await fetch(`https://${ALIBABA_BSS_HOST}/?${canonicalQuery}`, {
    method: "POST",
    headers: { ...headers, authorization: `ACS3-HMAC-SHA256 Credential=${keyId},SignedHeaders=${signedHeaders},Signature=${signature}` }
  });
  return await response.json().catch(() => null);
}

/** A havi fizetendo szamla, az elerheto osszeg es a modell-szintu bontas. */
async function queryAlibabaBilling() {
  const keyId = readCredentialRef("ALIBABA_CLOUD_ACCESS_KEY_ID");
  const keySecret = readCredentialRef("ALIBABA_CLOUD_ACCESS_KEY_SECRET");
  if (keyId === null || keySecret === null) {
    return { ok: false, error: "nincs ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET a hitelesitesi taroloban" };
  }
  const cycle = new Date().toISOString().slice(0, 7);
  const [bill, balance, instances] = await Promise.all([
    bssCall("QueryAccountBill", "2017-12-14", { BillingCycle: cycle, Granularity: "MONTHLY" }, keyId, keySecret),
    bssCall("QueryAccountBalance", "2017-12-14", {}, keyId, keySecret).catch(() => null),
    bssCall("DescribeInstanceBill", "2017-12-14", { BillingCycle: cycle, Granularity: "MONTHLY", MaxResults: "100" }, keyId, keySecret).catch(() => null)
  ]);
  // BUGFIX korábbi: item[0]-t használtunk, ami CSAK EGY tétel volt.
  // Új: ÖSSZES tétel OutstandingAmount-át adjuk össze → ez a KIVITELEN
  // egyenleg. Fizetés után 0 lesz. Ha nincs OutstandingAmount, fallback
  // PretaxAmount (az a bruttó használat, függetlenül a kifizetéstől).
  const items = bill?.Data?.Items?.Item ?? null;
  const itemList = Array.isArray(items) ? items : [];
  let totalPretaxGross = 0;
  let totalPretax = 0;
  let totalOutstanding = 0;
  let currency = "USD";
  for (const itm of itemList) {
    currency = itm?.Currency ?? currency;
    totalPretax += Number(itm?.PretaxAmount ?? 0);
    totalPretaxGross += Number(itm?.PretaxGrossAmount ?? 0);
    totalOutstanding += Number(itm?.OutstandingAmount ?? 0);
  }
  // Ha az API nem adta vissza PretaxGrossAmount-ot (régi BSS verzió), számoljuk ki:
  if (totalPretaxGross === 0 && totalPretax > 0) {
    totalPretaxGross = totalPretax * 1.27;
  }
  // OutstandingAmount: ez a VALÓDI kivetelen egyenleg (kifizetés után 0).
  // Ha 0 vagy negatív, fallback PretaxGrossAmount (a ciklus teljes költése).
  let displayAmount = totalOutstanding > 0 ? totalOutstanding : totalPretaxGross;
  const raw = instances?.Data?.Items?.Item ?? instances?.Data?.Items ?? [];
  const list = Array.isArray(raw) ? raw : [];
  const byModel = new Map();
  for (const row of list) {
    const parts = String(row?.InstanceID ?? "").split(";");
    const model = parts[2] ?? "(ismeretlen)";
    byModel.set(model, (byModel.get(model) ?? 0) + Number(row?.PretaxAmount ?? 0));
  }
  return {
    ok: bill?.Success === true,
    cycle,
    currency: currency,
    pretaxAmount: totalPretax > 0 ? totalPretax : null,
    pretaxGrossAmount: totalPretaxGross > 0 ? totalPretaxGross : null,
    outstandingAmount: totalOutstanding > 0 ? totalOutstanding : null,
    availableAmount: balance?.Data?.AvailableAmount ?? null,
    availableCashAmount: balance?.Data?.AvailableCashAmount ?? null,
    accountId: bill?.Data?.AccountID ?? null,
    itemCount: itemList.length,
    models: [...byModel.entries()].map(([model, costUsd]) => ({ model, costUsd })).sort((a, b) => b.costUsd - a.costUsd).slice(0, 12),
    error: bill?.Success === true ? null : (bill?.Message ?? "a BSS valasz nem ertelmezheto")
  };
}

/** Serve the Alibaba bill (shorter cache so post-payment shows quickly). */
async function handleAlibabaBilling(res) {
  try {
    const now = Date.now();
    if (cachedAlibabaBill === null || now - cachedAlibabaBillAt > CACHE_MILLISECONDS) {
      cachedAlibabaBill = await queryAlibabaBilling();
      cachedAlibabaBillAt = now;
    }
    sendJson(res, cachedAlibabaBill);
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

// ------------------------------------------------------- OpenRouter egyenleg

/**
 * Az OpenRouter pay-as-you-go egyenlege: `credits - usage`.
 * 2026-10-26: a felhasznalo feltoltott 10 USD-t, amitol a `:free` modellek napi
 * kerete 50-rol 1000-re valt (`is_free_tier: false`). Az egyenleg a
 * https://openrouter.ai/api/v1/credits vegpontrol jon, a kulcs a credential-store-bol.
 * Az endpoint a FELHASZNALOI kulccsal hivhato, ezert a valasz csak a ket osszeget
 * adja vissza — nem tartalmaz titkot, de a cache megis 5 perc.
 */
async function queryOpenRouterCredits() {
  const key = readCredentialRef("OPENROUTER_API_KEY") ?? process.env.OPENROUTER_API_KEY ?? null;
  if (key === null || key === "") return { ok: false, error: "nincs OPENROUTER_API_KEY a credential-store-ban" };
  const response = await fetch("https://openrouter.ai/api/v1/credits", {
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  const json = await response.json().catch(() => null);
  const data = json?.data ?? json ?? {};
  const total = Number(data.total_credits);
  const used = Number(data.total_usage ?? 0);
  if (!Number.isFinite(total)) {
    return { ok: false, error: `OpenRouter /credits HTTP ${response.status}` };
  }
  return {
    ok: true,
    currency: "USD",
    totalCredits: total,
    totalUsage: Number.isFinite(used) ? used : 0,
    balance: total - (Number.isFinite(used) ? used : 0),
    freeTier: null,
    at: Date.now(),
  };
}

/** Serve the OpenRouter balance (5-minute cache, same beat as the others). */
async function handleOpenRouter(res) {
  try {
    const now = Date.now();
    if (cachedOpenRouter === null || now - cachedOpenRouterAt > CACHE_MILLISECONDS) {
      cachedOpenRouter = await queryOpenRouterCredits();
      cachedOpenRouterAt = now;
    }
    sendJson(res, cachedOpenRouter);
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

// ------------------------------------------------------------------------ git

/** Breadth-first search for `.git` directories under one root. */
function findRepositories(root) {
  const found = [];
  let level = [root];

  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0 && found.length < MAX_REPOSITORIES; depth++) {
    const next = [];
    for (const directory of level) {
      if (existsSync(join(directory, ".git"))) found.push(directory);
      if (found.length >= MAX_REPOSITORIES) break;
      if (depth === MAX_DEPTH) continue;

      let entries = [];
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) {
          next.push(join(directory, entry.name));
        }
      }
    }
    level = next;
  }
  return found;
}

/** Parse `git status --porcelain=v1 --branch` into a compact shape. */
function parseStatus(stdout) {
  const files = [];
  let branch = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;

  for (const line of stdout.split(/\r?\n/u)) {
    if (line.length === 0) continue;
    if (line.startsWith("## ")) {
      const header = line.slice(3);
      // Examples: "main", "main...origin/main [ahead 1, behind 2]", "No commits yet on main"
      const tracking = /^(?<branch>[^\s.]+|[^.\s][^\s]*?)(?:\.\.\.(?<upstream>\S+))?(?:\s\[(?<track>[^\]]+)\])?$/u.exec(header);
      if (tracking?.groups) {
        branch = tracking.groups.branch ?? null;
        upstream = tracking.groups.upstream ?? null;
        const track = tracking.groups.track ?? "";
        const aheadMatch = /ahead (\d+)/u.exec(track);
        const behindMatch = /behind (\d+)/u.exec(track);
        ahead = aheadMatch ? Number(aheadMatch[1]) : 0;
        behind = behindMatch ? Number(behindMatch[1]) : 0;
      }
      continue;
    }
    const staged = line.slice(0, 1);
    const unstaged = line.slice(1, 2);
    files.push({
      path: line.slice(3).trim(),
      staged: staged !== " " && staged !== "?",
      unstaged: unstaged !== " ",
      untracked: staged === "?"
    });
  }

  return { branch, upstream, ahead, behind, files };
}

/** One repository snapshot: branch, tracking, file states, recent commits. */
async function describeRepository(path) {
  const [statusResult, logResult, tagAtHeadResult, lastTagResult] = await Promise.all([
    run("git", ["-C", path, "status", "--porcelain=v1", "--branch"]),
    run("git", ["-C", path, "log", `-n${String(COMMIT_COUNT)}`, "--date=iso-strict", "--pretty=format:%h\u001f%an\u001f%ad\u001f%s"]),
    // A KIADÁS GOMB NÉMÍTÁSA: ha a legfrissebb commiton már van kiadási tag,
    // akkor ehhez a commithoz már készült kiadás — új kiadás csak ÚJ committal
    // készíthető, ezért a gomb ilyenkor inaktív (a felhasználó kérése,
    // 2026-11-16). A tag a kiadás-kirakó szkript és a GitHub Release közös
    // nyoma, ezért offline is elég (nincs `gh` hívás).
    run("git", ["-C", path, "tag", "--points-at", "HEAD", "--list", "v*"]),
    run("git", ["-C", path, "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"])
  ]);

  if (!statusResult.ok) {
    return { path, ok: false, error: statusResult.stderr.split(/\r?\n/u)[0] || "git status failed" };
  }

  const status = parseStatus(statusResult.stdout);
  const commits = logResult.ok
    ? logResult.stdout.split(/\r?\n/u).filter((line) => line.length > 0).map((line) => {
      const [hash, author, date, subject] = line.split("\u001f");
      return { hash, author, date, subject };
    })
    : [];

  const isReleaseTag = (value) => /^v\d+\.\d+\.\d+$/u.test(String(value ?? "").trim());
  const tagsHere = tagAtHeadResult.ok
    ? tagAtHeadResult.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0)
    : [];
  const releaseTag = tagsHere.find(isReleaseTag) ?? "";
  const lastTagRaw = lastTagResult.ok ? lastTagResult.stdout.trim() : "";
  const lastReleaseTag = isReleaseTag(lastTagRaw) ? lastTagRaw : "";
  // Hány commit van a legutolsó kiadás óta (a gomb tooltipjéhez).
  let sinceRelease = null;
  if (lastReleaseTag !== "" && releaseTag === "") {
    const count = await run("git", ["-C", path, "rev-list", "--count", `${lastReleaseTag}..HEAD`]);
    if (count.ok) {
      const parsed = Number.parseInt(count.stdout.trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 0) sinceRelease = parsed;
    }
  }

  return {
    path,
    ok: true,
    branch: status.branch,
    upstream: status.upstream,
    ahead: status.ahead,
    behind: status.behind,
    changed: status.files.filter((file) => !file.untracked).length,
    untracked: status.files.filter((file) => file.untracked).length,
    files: status.files.slice(0, 50),
    commits,
    releaseTag,
    lastReleaseTag,
    sinceRelease
  };
}

/**
 * A repó SZEREPE a Git panelhez: beágyazott-e, gitlink-e (a fő repó adott
 * commitként rögzíti), sekély másolat-e, és honnan származik (origin).
 *
 * MIÉRT: a panel eddig MINDEN talált repót ugyanúgy rajzolt ki, ezért egy
 * harmadik féltől származó, beágyazott klón (mért eset:
 * `tools\nav-online-invoice`, master, 2026-01-05-i commit) úgy tűnt, mintha a
 * munkaterület saját repója lenne — a felhasználó joggal kérdezte, miért van
 * „köztes master” és miért az a januári commit látszik. A plusz git-hívások
 * csak a beágyazott repókra futnak (a fő repónál nincs rájuk szükség).
 */
async function repositoryMeta(root, path) {
  if (normalizeRepoPath(path) === normalizeRepoPath(root)) {
    return classifyRepository({ path, root });
  }

  const rel = relative(root, path).replaceAll("\\", "/");
  const [originResult, shallowResult, treeResult, ignoreResult] = await Promise.all([
    run("git", ["-C", path, "remote", "get-url", "origin"]),
    run("git", ["-C", path, "rev-parse", "--is-shallow-repository"]),
    // A szülő repóban hogyan szerepel: `160000` mód = gitlink (submodule-szerű).
    run("git", ["-C", root, "ls-files", "-s", "--", rel]),
    // A szülő repó kizárja-e (akkor idegen függőség másolata, nem munkaterület).
    run("git", ["-C", root, "check-ignore", "-q", "--", rel])
  ]);

  return classifyRepository({
    path,
    root,
    treeMode: treeResult.ok ? (treeResult.stdout.trim().split(/\s+/u)[0] ?? "") : "",
    ignored: ignoreResult.ok,
    shallow: shallowResult.ok && shallowResult.stdout.trim().toLowerCase() === "true",
    origin: originResult.ok ? (originResult.stdout.trim().split(/\r?\n/u)[0] ?? "") : ""
  });
}

/** Serve the repositories of one workspace root. */
async function handleGit(req, res) {
  try {
    const url = new URL(req.url ?? "/", "http://dsh.invalid");
    const root = url.searchParams.get("root");
    if (root === null || root.length === 0) {
      sendJson(res, { ok: false, error: "hianyzik a root parameter" });
      return;
    }
    if (!existsSync(root)) {
      sendJson(res, { ok: false, error: "a megadott gyoker nem letezik: " + root });
      return;
    }

    const probe = await run("git", ["--version"]);
    if (!probe.ok) {
      sendJson(res, { ok: false, error: "a git nem erheto el a hoston" });
      return;
    }

    const repositories = findRepositories(root);
    const described = [];
    for (const path of repositories) {
      const snapshot = await describeRepository(path);
      described.push({ ...snapshot, ...(await repositoryMeta(root, path)) });
    }

    sendJson(res, { ok: true, root, git: probe.stdout.trim(), repositories: described });
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

// ------------------------------------------------------------------- github

/** Parse `gh repo list --json ...` output into a flat array. */
function parseRepoList(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((entry) => ({
      name: entry.nameWithOwner ?? entry.name ?? "",
      description: entry.description ?? "",
      visibility: entry.visibility ?? (entry.isPrivate === true ? "PRIVATE" : "PUBLIC"),
      updatedAt: entry.updatedAt ?? null,
      url: entry.url ?? null
    }));
  } catch {
    return [];
  }
}

/** GitHub state for the panel: tool availability plus the signed-in account. */
async function handleGithub(req, res) {
  try {
    const url = new URL(req.url ?? "/", "http://dsh.invalid");
    const root = url.searchParams.get("root");

    const [ghVersion, authStatus] = await Promise.all([
      run("gh", ["--version"]),
      run("gh", ["auth", "status"])
    ]);

    if (!ghVersion.ok) {
      sendJson(res, {
        ok: true,
        ghInstalled: false,
        authenticated: false,
        hint: "A GitHub CLI (gh) nincs telepitve a hoston."
      });
      return;
    }

    const listResult = await run("gh", ["repo", "list", "--limit", "60", "--json", "nameWithOwner,description,visibility,updatedAt,url"]);

    sendJson(res, {
      ok: true,
      ghInstalled: true,
      authenticated: authStatus.ok,
      authMessage: authStatus.ok ? null : authStatus.stderr.split(/\r?\n/u)[0],
      repositories: listResult.ok ? parseRepoList(listResult.stdout) : [],
      root
    });
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

/**
 * GitHub action for one repository:
 *   action=create  -> `gh repo create <name> --source <root> --remote origin --push`
 *   action=connect -> `git remote add origin <url>` in the root
 *   action=clone   -> `gh repo clone <nameWithOwner> <target>`
 */
/**
 * A kiadás állapotfájlja (a `tools/release.ps1` írja) és a folyamat él-e.
 *
 * MIÉRT KELL: a Git panel „Kiadás" gombja leválasztott folyamatot indít
 * (`detached`, `stdio: ignore`), ezért a kimenet nem megy vissza a böngészőbe.
 * A panel ebből a fájlból tudja meg, hogy a kiadás fut, kész vagy elbukott —
 * és ugyanez a forrás véd a két egyidejű kiadás ellen is.
 */
const RELEASE_STATUS_FILE = join(STATE_DIR, "release-status.json");
const RELEASE_LOG_FILE = join(STATE_DIR, "release-log.txt");

/** A kiadás állapotfájlja ennyi után számít elavultnak (a build+feltöltés bőven belefér). */
const RELEASE_STALE_MS = 45 * 60 * 1000;

function readReleaseStatus() {
  try {
    if (!existsSync(RELEASE_STATUS_FILE)) return { ok: false };
    // A szkript PowerShellből ír, a `Set-Content -Encoding utf8` pedig BOM-ot tesz
    // a fájl elejére — a JSON.parse azt elutasítja, és a panel „nincs kiadás"
    // állapotot látna egy SIKERES kiadás után is (MÉRT HIBA 2026-11-16: a gomb
    // aktív maradt a v0.2.8 kiadás után). Ezért a BOM-ot levágjuk.
    const raw = readFileSync(RELEASE_STATUS_FILE, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    }
    // MÉRT HIBA (2026-11-16): a `state:"starting"` rekord a pid halála után is a
    // lemezen maradt, a gomb pedig újra aktív lett, miközben a kiadás futott.
    // A futás tényét ezért NEM a pid dönti el, hanem az állapot + az életkor:
    // a szkript a saját pid-jét írja, a leválasztott gyermek pid-je viszont a
    // hostból nem mindig ellenőrizhető (jogosultság).
    let ageMs = Number.POSITIVE_INFINITY;
    try { ageMs = Date.now() - statSync(RELEASE_STATUS_FILE).mtimeMs; } catch { ageMs = Number.POSITIVE_INFINITY; }
    const state = String(parsed?.state ?? "");
    const inFlight = (state === "starting" || state === "running")
      && (alive === true || ageMs < RELEASE_STALE_MS);
    return {
      ok: true,
      ...parsed,
      alive,
      inFlight,
      ageSec: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null
    };
  } catch {
    return { ok: false };
  }
}

/** A kiadási napló utolsó ~6 KB-a (a panel összecsukható „Napló" blokkja). */
function readReleaseLogTail() {
  try {
    if (!existsSync(RELEASE_LOG_FILE)) return "";
    return readFileSync(RELEASE_LOG_FILE, "utf8").slice(-6000);
  } catch {
    return "";
  }
}

/** A kiadás folyamatban van-e (indul vagy fut; a pid mellett az életkor is dönt). */
function releaseInFlight() {
  return readReleaseStatus().inFlight === true;
}

async function handleGithubAction(req, res) {
  try {
    const url = new URL(req.url ?? "/", "http://dsh.invalid");
    const action = url.searchParams.get("action");
    const root = url.searchParams.get("root");
    const name = url.searchParams.get("name");
    const repo = url.searchParams.get("repo");

    if (action === "login") {
      // The interactive sign-in needs a terminal for its prompt; a detached
      // helper window is opened so the user can finish it there, and the panel
      // reports the state after the next refresh.
      try {
        const child = spawn("cmd.exe", ["/c", "start", "GitHub bejelentes", "cmd.exe", "/k", "gh auth login --hostname github.com --git-protocol https --web"], {
          // Ugyanaz a mérés: `detached` mellett a gyermek elhal, ezért nem
          // választjuk le (a `start` maga is azonnal visszatér).
          detached: false,
          stdio: "ignore",
          windowsHide: false
        });
        child.unref();
        sendJson(res, { ok: true, output: "A bejelentkezesi ablak megnyilt; a bongeszoben hagyd jova." });
      } catch (error) {
        sendJson(res, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }

    if (action === "create") {
      if (!root || !name) {
        sendJson(res, { ok: false, error: "hianyzik a root vagy a name parameter" });
        return;
      }
      const visibility = url.searchParams.get("visibility") === "public" ? "--public" : "--private";
      const description = url.searchParams.get("description");
      const args = ["repo", "create", name, "--source", root, "--remote", "origin", "--push", visibility];
      if (description) args.push("--description", description);
      const result = await run("gh", args);
      sendJson(res, result.ok
        ? { ok: true, output: result.stdout.trim() }
        : { ok: false, error: result.stderr.split(/\r?\n/u)[0] || "gh repo create failed" });
      return;
    }

    if (action === "connect") {
      if (!root || !repo) {
        sendJson(res, { ok: false, error: "hianyzik a root vagy a repo parameter" });
        return;
      }
      const remoteUrl = `https://github.com/${repo}.git`;
      const existing = await run("git", ["-C", root, "remote", "get-url", "origin"]);
      const result = existing.ok
        ? await run("git", ["-C", root, "remote", "set-url", "origin", remoteUrl])
        : await run("git", ["-C", root, "remote", "add", "origin", remoteUrl]);
      sendJson(res, result.ok
        ? { ok: true, remote: remoteUrl }
        : { ok: false, error: result.stderr.split(/\r?\n/u)[0] || "git remote failed" });
      return;
    }

    if (action === "clone") {
      if (!repo) {
        sendJson(res, { ok: false, error: "hianyzik a repo parameter" });
        return;
      }
      const target = url.searchParams.get("target");
      const args = target ? ["repo", "clone", repo, target] : ["repo", "clone", repo];
      const result = await run("gh", args);
      sendJson(res, result.ok
        ? { ok: true, output: result.stdout.trim() }
        : { ok: false, error: result.stderr.split(/\r?\n/u)[0] || "gh repo clone failed" });
      return;
    }

    if (action === "install-plugin") {
      // Write the profile patch directly from the host: the running server owns
      // the profile, so it needs no helper script, no PowerShell window and no
      // quoting. The patch backup keeps the previous state recoverable.
      try {
        const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? "", ".dsh");
        const patchPath = join(home, "profiles", "web", "cordis.patch.yml");
        const existing = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "";
        writeFileSync(`${patchPath}.pre-install-backup`, existing, "utf8");

        const body = [
          "# Your patch layer for this dsh profile, applied after every bundle layer:",
          "# a top-level YAML array of loader patch entries (id-targeted config",
          "# overrides, disables, and insert lists; `!!js` expressions allowed).",
          "#",
          "# DeepSeek Harness UI-bovitesek (dsh-ui-extras): sajat panelek.",
          "# Forras: C:\\Szerver\\Deepseek Harness\\plugins\\dsh-ui-extras",
          "# Kikapcsolas: torold az alabbi bejegyzest, majd inditsd ujra a harness-t.",
          "- insert:",
          "    - id: ui-extras",
          "      name: dsh-ui-extras",
          ""
        ].join("\n");
        writeFileSync(patchPath, body, "utf8");
        sendJson(res, { ok: true, output: "A profil patch frissitve: " + patchPath });
      } catch (error) {
        sendJson(res, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }

    if (action === "restart-node") {
      // Spawn the Node.js restart helper OUTSIDE this process: it kills the
      // listeners, waits for the port to free, starts a fresh server and writes
      // the fresh token URL. A detached Node helper survives the Harness
      // process being killed, unlike a PowerShell one-liner.
      //
      // The helper waits `delay` milliseconds before killing anything. Without
      // that pause the kill races this very response: the socket closes before
      // the browser reads it, the request never settles, and the interface is
      // left on "Reconnecting" with no way back. The client also stops
      // depending on this response (it retries the page reload instead), so the
      // delay only has to cover the normal case.
      const port = url.searchParams.get("port") ?? "3080";
      // A kliens üresen hagyja: a host oldja fel a futó dsh CLI útját.
      const bin = url.searchParams.get("bin") || resolveDshBin();
      const delay = url.searchParams.get("delay") ?? "1500";
      const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? "", ".dsh");
      if (!bin) {
        sendJson(res, { ok: false, error: "hianyzik a bin parameter" });
        return;
      }
      const helper = join(PACKAGE_ROOT, "restart-node.js");
      const child = spawn(process.execPath, [helper, port, bin, home, delay], {
        detached: true,
        stdio: "ignore",
        windowsHide: true
      });
      child.unref();
      sendJson(res, {
        ok: true,
        url: `/ui-extras/harness-url`,
        output: `A harness ujrainditasa elindult (${Number(delay) || 0} ms mulva all le a szerver).`
      });
      return;
    }
    if (action === "restart") {
      // Restart through the detached helper, NOT by running the restart script
      // in-process: the script waits for the old server to die and the new one
      // to boot, which both blocks this request and gets killed along with the
      // server it is restarting. The helper is a separate Node process with a
      // delayed kill, so this answer always reaches the browser.
      const port = url.searchParams.get("port") ?? "3080";
      // A kliens üresen hagyja: a host oldja fel a futó dsh CLI útját.
      const bin = url.searchParams.get("bin") || resolveDshBin();
      const delay = url.searchParams.get("delay") ?? "1500";
      const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? "", ".dsh");
      if (!bin) {
        sendJson(res, { ok: false, error: "hianyzik a bin parameter" });
        return;
      }
      const helper = join(PACKAGE_ROOT, "restart-node.js");
      const child = spawn(process.execPath, [helper, port, bin, home, delay], {
        detached: true,
        stdio: "ignore",
        windowsHide: true
      });
      child.unref();
      sendJson(res, {
        ok: true,
        url: "/ui-extras/harness-url",
        output: `A harness ujrainditasa elindult (${Number(delay) || 0} ms mulva all le a szerver).`
      });
      return;
    }
    if (action === "deploy") {
      // Legacy path kept for compatibility: the preferred route is install-plugin
      // + restart-node (see the client's deployPlugin). This one writes the
      // profile patch WITHOUT restarting (`-NoRestart`), then hands the restart
      // over to the same detached helper as `restart`.
      //
      // MIERT NINCS `-Detached`: a `restart-harness.ps1`-ben a `-Detached` ma
      // BELSŐ kapcsoló (a leválasztott másolat jelzése) — átadva a szervert
      // leállítva hagyhatná. A `deploy-plugin.ps1` pedig nem is ismeri, ezért a
      // PowerShell hibát adna, és a patch el sem készülne.
      const script = url.searchParams.get("script") || join(REPO_ROOT, "tools", "deploy-plugin.ps1");
      if (!script) {
        sendJson(res, { ok: false, error: "hianyzik a script parameter" });
        return;
      }
      const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script, "-NoRestart"];
      const patchChild = spawn(WINDOWS_SHELL, args, { detached: true, stdio: "ignore", windowsHide: true });
      // Kezeletlen `error` esemény megölné a Harness-t (2026-12-01), ezért itt elnyeljük.
      patchChild.on("error", () => { });
      patchChild.unref();

      // A restart ugyanazon az úton, mint a `restart` action: a tálcára bízva,
      // ha az fut (a tálca a DSH folyamatfáján kívül van, ezért nem szakad félbe).
      const port = url.searchParams.get("port") ?? "3080";
      // A kliens üresen hagyja: a host oldja fel a futó dsh CLI útját.
      const bin = url.searchParams.get("bin") || resolveDshBin();
      const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? "", ".dsh");
      if (bin) {
        const helper = join(PACKAGE_ROOT, "restart-node.js");
        // 2500 ms: a patch-írás (npm/fs) rendszerint 1 s alatt lefut, a restart
        // előtt viszont be kell fejeződnie, különben a friss patch nem érvényesül.
        const restartChild = spawn(process.execPath, [helper, port, bin, home, "2500"], {
          detached: true,
          stdio: "ignore",
          windowsHide: true
        });
        restartChild.unref();
      }
      sendJson(res, {
        ok: true,
        url: "/ui-extras/harness-url",
        output: bin
          ? "Az elesites elindult hatterben (patch + ujrainditas a talcan at); a felulet a friss tokenre tolti magat."
          : "A patch elindult hatterben, de a dsh eleresi ut hianyzik, ezert az ujrainditas elmarad."
      });
      return;
    }
    // --- commit / push / description -----------------------------------------
    // Development happens on `main` unless stated otherwise, so push targets the
    // branch's own upstream (or origin/main when it has none).
    if (action === "release-status") {
      const status = readReleaseStatus();
      if (!status.ok) { sendJson(res, { ok: true, state: "none" }); return; }
      sendJson(res, { ok: true, ...status, logTail: readReleaseLogTail() });
      return;
    }

    if (action === "release") {
      // `dry=1`: a teljes lánc lefut, de nem ír verziót/commitot/taget és nem
      // publikál — így a gomb és a host-út maga is próbálható éles kiadás nélkül.
      const dry = url.searchParams.get("dry") === "1";
      // EGYIDEJŰ KIADÁS TILTVA: két kattintás két verzióemelést indítana (verseny
      // a VERSION fájlon és a tagen), ezért futó kiadásnál elutasítjuk.
      if (releaseInFlight()) {
        const running = readReleaseStatus();
        sendJson(res, {
          ok: false,
          error: `már fut egy kiadás (pid ${running.pid}, ${running.state}${running.tag ? `, ${running.tag}` : ""}) — várd meg a végét (napló: state\\release-log.txt)`
        });
        return;
      }
      // MÁR KIADOTT COMMIT: ha a legfrissebb commiton van kiadási tag, ehhez a
      // commithoz már készült kiadás; a szkript verziót emelne és DUPLIKÁLT
      // kiadást csinálna ugyanarra a tartalomra. A panel gombja ilyenkor inaktív
      // (felhasználói kérés, 2026-11-16), ez a host-oldali kényszer ugyanarra.
      if (!dry) {
        const tagsHere = await run("git", ["-C", REPO_ROOT, "tag", "--points-at", "HEAD", "--list", "v*"]);
        const tagged = tagsHere.ok
          ? tagsHere.stdout.split(/\r?\n/u).map((line) => line.trim()).find((line) => /^v\d+\.\d+\.\d+$/u.test(line))
          : "";
        if (tagged) {
          sendJson(res, { ok: false, error: `a legújabb commit már kiadva (${tagged}) — új kiadás csak ÚJ commit után készíthető` });
          return;
        }
      }
      // Kiadás: a teljes folyamat a workspace tools\release.ps1-ében van (verzió +
      // commit + tag + push + GitHub Release). Azért szkript és nem itt: ugyanez
      // parancssorból is elérhető kell legyen, és a Git panel gombja pontosan azt
      // futtatja, amit a fejlesztő kézzel tenne. A szkript `-Yes`-szal fut, mert
      // innen nincs kitől megkérdezni.
      const script = join(REPO_ROOT, "tools", "release.ps1");
      if (!existsSync(script)) {
        sendJson(res, { ok: false, error: "nincs tools/release.ps1 a repo gyökerében" });
        return;
      }
      const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script, "-Yes"];
      const version = url.searchParams.get("version");
      if (version) args.push("-Version", version);
      const bump = url.searchParams.get("bump");
      if (bump) args.push("-Bump", bump);
      const message = url.searchParams.get("message");
      if (message) args.push("-Message", message);
      if (dry) args.push("-DryRun");
      const child = spawn(WINDOWS_SHELL, args, {
        cwd: REPO_ROOT,
        // MÉRT HIBA (2026-11-16 13:18): `detached: true` mellett a gyermek
        // `powershell.exe` SOHA nem futott le (a `DETACHED_PROCESS` miatt nincs
        // konzolja, és a Windows PowerShell 5.1 ettől azonnal elhal — 3 minta:
        // detached=3/3 halott, nem-detached=1/1 lefutott, marker-fájllal mérve).
        // Ez volt az oka, hogy a panel Kiadás gombja „indítás után" semmit nem
        // csinált (a státusz `starting` maradt, transcript nem készült).
        // Leválasztás nélkül a szkript a harness gyermeke: a kiadás ideje alatt
        // a harness úgyis fut (a panel pollozza az állapotot).
        detached: false,
        stdio: "ignore",
        windowsHide: true
      });
      // MÉRT HIBA (2026-11-16 12:5x): a leválasztott gyermek azonnal elhalt, a
      // státusz „starting” maradt, és semmi nem mondta meg, miért. Ezért a
      // spawn hibája és a gyermek kilépése is nyomot hagy az állapotfájlban.
      child.on("error", (error) => {
        try {
          writeFileSync(RELEASE_STATUS_FILE, JSON.stringify({
            state: "failed",
            pid: child.pid ?? 0,
            version: "",
            tag: "",
            url: "",
            error: `a kiadás folyamata nem indult el: ${String(error?.message ?? error)}`,
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            logPath: RELEASE_LOG_FILE
          }, null, 2), "utf8");
        } catch { /* ignored */ }
      });
      child.unref();
      // Az első állapot AZONNAL: a szkript ~1 s múlva felülírja a sajátjával, de a
      // panel addig is látja, hogy fut (és a dupla-indítás védelme is működik).
      try {
        const now = new Date().toISOString();
        writeFileSync(RELEASE_STATUS_FILE, JSON.stringify({
          state: "starting",
          pid: child.pid ?? 0,
          version: "",
          tag: "",
          url: "",
          error: "",
          startedAt: now,
          updatedAt: now,
          logPath: RELEASE_LOG_FILE
        }), "utf8");
      } catch { /* a szkript úgyis ír saját állapotot */ }
      sendJson(res, {
        ok: true,
        pid: child.pid ?? 0,
        output: "A kiadás elindult (verzió + commit + tag + push + GitHub Release). Az állapot a panelen követhető, a napló: state\\release-log.txt."
      });
      return;
    }
    // A robot panel (a 4180-as port) KÜLÖN originen fut, ezért nem látja a DSH
    // témabeállítását. A kliens ezért a témaváltáskor ide szól, és a host
    // szerver-szerver hívással értesíti a robot panelt (böngészőből CORS zárná el).
    if (action === "theme-sync") {
      const value = url.searchParams.get("value") === "light" ? "light" : "dark";
      const port = url.searchParams.get("port") ?? "4180";
      try {
        const response = await fetch(`http://127.0.0.1:${port}/theme`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ theme: value })
        });
        const body = await response.json().catch(() => ({}));
        sendJson(res, { ok: true, output: `robot panel tema: ${value}`, upstream: body });
      } catch (error) {
        sendJson(res, {
          ok: false,
          error: `a robot panel (${port}) nem erheto el: ${String(error?.message ?? error)}`
        });
      }
      return;
    }

    // A robot panel jelenlegi témája (a fenti theme-sync párja): a kliens
    // időnként lekérdezi, így a robot panel saját gombjával indított témaváltás
    // is átkerül a DSH panelekre — kétirányú szinkron.
    if (action === "robot-theme") {
      const port = url.searchParams.get("port") ?? "4180";
      try {
        const response = await fetch(`http://127.0.0.1:${port}/theme`, {
          headers: { accept: "application/json" }
        });
        const body = await response.json().catch(() => ({}));
        sendJson(res, { ok: true, theme: body.theme === "light" ? "light" : "dark" });
      } catch (error) {
        sendJson(res, { ok: false, error: String(error?.message ?? error) });
      }
      return;
    }

    if (action === "commit") {
      if (!root) {
        sendJson(res, { ok: false, error: "hianyzik a root parameter" });
        return;
      }
      const message = url.searchParams.get("message") ?? "";
      // A commit üzenetének nyelve: a felület nyelve nem feltétlenül azonos a
      // repó nyelvével (nyilvános projektnél angol üzenet kell). A kliens ezért
      // külön `lang` paramétert küld; minden ismeretlen érték angolra esik
      // vissza, ami egy nyilvános repónál a biztonságos irány.
      const lang = url.searchParams.get("lang") === "hu" ? "hu" : "en";
      const staged = await run("git", ["-C", root, "add", "-A"]);
      if (!staged.ok) {
        sendJson(res, { ok: false, error: staged.stderr.split(/\r?\n/u)[0] || "git add failed" });
        return;
      }
      const pending = await run("git", ["-C", root, "status", "--porcelain"]);
      if (!pending.ok || pending.stdout.trim().length === 0) {
        sendJson(res, { ok: false, error: "nincs commitolni valo valtozas" });
        return;
      }
      // Automatikus üzenet: SZÖVEGES funkció-leírás, nem fájlnév.
      //
      // A névadás szabályai a `lib/commit-message.js`-ben élnek (tiszta
      // függvények, `test/commit-message.test.mjs` fedi le). Sorrend:
      //   1) CHANGELOG.md legfrissebb „## …” fejléce (ember írta funkciócím),
      //   2) egy VÁLTOZOTT dokumentum első „# …” címe (a projekt minden
      //      funkcióhoz dokumentumot ír, ezért ez a leggyakoribb jó forrás),
      //   3) a változott programfájlok neve (osztály/komponens, szerep nélkül),
      //   4) terület-címkék DARABSZÁMMAL (a régi viselkedés tartaléka).
      // A nyelv a panel HU/EN kapcsolóját követi.
      //
      // MÉRT OK (2026-11-29, a felhasználó jelzése): a régi kimenet minden
      // commitra „Frissítés: alkalmazáslogika, dokumentáció, tesztek (dátum)”
      // volt, mert csak a mappa-neveket látta — két különböző munka ugyanazt a
      // címkét kapta. A dokumentum-cím ezt emberi, funkciót leíró tárgyra váltja.
      const entries = pending.stdout
        .split(/\r?\n/u)
        .map((line) => {
          const code = line.slice(0, 2);
          const raw = line.slice(3).trim();
          const path = raw.includes(" -> ") ? raw.split(" -> ").pop().trim() : raw;
          const status = code.includes("A")
            ? "added"
            : code.includes("D")
              ? "deleted"
              : code.includes("R")
                ? "renamed"
                : "modified";

          return { path, status };
        })
        .filter((entry) => entry.path.length > 0);

      /** A legfrissebb CHANGELOG „##” fejléc szövege (a tisztítás a modulé). */
      const changelogHeading = () => {
        if (!entries.some((entry) => entry.path === "CHANGELOG.md")) return "";
        const changelogPath = join(root, "CHANGELOG.md");
        if (!existsSync(changelogPath)) return "";
        try {
          const head = readFileSync(changelogPath, "utf8").slice(0, 8000);
          const match = /^##\s+(.+)$/mu.exec(head);

          return match ? match[1] : "";
        } catch {
          return "";
        }
      };

      /**
       * A változott dokumentumok ELSŐ „# …” címe. Csak az első 4 KB-ot olvassuk
       * (a cím az elején van), és legfeljebb 8 dokumentumot nézünk meg — a
       * commit-nak nem szabad lassúnak lennie.
       */
      const docTitles = () => {
        const titles = [];
        for (const entry of entries) {
          if (!isDocPath(entry.path)) continue;
          const file = join(root, entry.path);
          if (!existsSync(file)) continue;
          try {
            const head = readFileSync(file, "utf8").slice(0, 4096);
            const match = /^#\s+(.+)$/mu.exec(head);
            if (match) titles.push({ path: entry.path, title: match[1] });
          } catch {
            // Olvashatatlan dokumentum: marad a következő forrás.
          }
          if (titles.length >= 8) break;
        }

        return titles;
      };

      const base = message.trim().length > 0
        ? message.trim()
        : buildCommitSubject({
          paths: entries,
          lang,
          changelogTitle: changelogHeading(),
          docTitles: docTitles(),
          date: new Date().toISOString().slice(0, 10),
          // A legutóbbi commit tárgya: ha ugyanaz a dokumentum-cím jönne ki,
          // a névadó részletekkel egészíti ki (különben három egymás utáni
          // commit ugyanazt a szöveget kapná — 2026-11-29, mért eset).
          previousSubject: (await run("git", ["-C", root, "log", "-1", "--pretty=%s"])).stdout.trim()
        });

      // ── A HOOK NYELVI KAPUJA (2026-11-12) ──────────────────────────────────
      // MEGMÉRT HIBA: a repó publikus, ezért a `commit-msg` hook
      // (tools/check-commit-msg.mjs) ANGOL üzenetet követel. A panel HU módja
      // viszont magyar üzenetet állít elő ("Frissítés: szabályok, …"), így MINDEN
      // HU-s commit elhalt a hookon — a panel pedig csak ennyit mutatott:
      // "git commit failed", mert a hook stderr-je ÜRES SORRAL kezdődik, és a
      // kód az első sort vette (az üres). Két javítás:
      //   1) magyar üzenethez a hook által ismert `commit-lang: any` tracert
      //      fűzzük — a repó DOKUMENTÁLT kivétele, tehát a magyar üzenet nem
      //      csendben csúszik át, hanem JELÖLVE (és a hook továbbra is fogja a
      //      jelöletlen magyart, pl. kézzel írt üzenetet EN kapcsoló mellett);
      //   2) a hibaüzenet az első NEM ÜRES sort adja vissza, vagyis a valódi okot
      //      ("*** COMMIT REJECTED: … ***"), ne egy üres karakterláncot.
      const HUNGARIAN_LETTER = /[\u00e1\u00e9\u00ed\u00f3\u00f6\u0151\u00fa\u00fc\u0171\u00c1\u00c9\u00cd\u00d3\u00d6\u0150\u00da\u00dc\u0170]/u;
      const LANG_OPT_OUT = /^commit-lang:\s*any\s*$/imu;
      const looksHungarian = lang === "hu" || HUNGARIAN_LETTER.test(base);
      const text = looksHungarian && !LANG_OPT_OUT.test(base)
        ? base.replace(/\s+$/u, "") + "\n\ncommit-lang: any"
        : base;
      const committed = await run("git", ["-C", root, "commit", "-m", text]);
      const firstReason = String(committed.stderr ?? "")
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
      sendJson(res, committed.ok
        ? { ok: true, output: text, message: text }
        : { ok: false, error: firstReason || "git commit failed" });
      return;
    }

    if (action === "push") {
      if (!root) {
        sendJson(res, { ok: false, error: "hianyzik a root parameter" });
        return;
      }
      const upstream = await run("git", ["-C", root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      const args = upstream.ok && upstream.stdout.trim().length > 0
        ? ["-C", root, "push"]
        : ["-C", root, "push", "-u", "origin", "main"];
      const pushed = await run("git", args);
      sendJson(res, pushed.ok
        ? { ok: true, output: pushed.stdout.trim() || pushed.stderr.trim() || "pushed" }
        : { ok: false, error: pushed.stderr.split(/\r?\n/u)[0] || "git push failed" });
      return;
    }

    if (action === "describe") {
      if (!repo) {
        sendJson(res, { ok: false, error: "hianyzik a repo parameter" });
        return;
      }
      const description = url.searchParams.get("description") ?? "";
      const result = await run("gh", ["repo", "edit", repo, "--description", description]);
      sendJson(res, result.ok
        ? { ok: true, output: description }
        : { ok: false, error: result.stderr.split(/\r?\n/u)[0] || "gh repo edit failed" });
      return;
    }

    sendJson(res, { ok: false, error: "ismeretlen action: " + String(action) });
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

// ------------------------------------------------------------------------ ssh

/**
 * Parse ~/.ssh/config into connection entries. Only the fields the panel shows
 * are read: Host aliases plus the HostName/User/Port/IdentityFile of each block.
 */
function parseSshConfig(text) {
  const connections = [];
  let current = null;

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;

    const match = /^(\w+)\s+(.+)$/u.exec(line);
    if (match === null) continue;
    const [, key, value] = match;
    const name = key.toLowerCase();

    if (name === "host") {
      // A block may list several aliases; only the first is shown as the name.
      current = { host: value.split(/\s+/u)[0], hostName: null, user: null, port: null, identityFile: null };
      connections.push(current);
      continue;
    }
    if (current === null) continue;
    if (name === "hostname") current.hostName = value;
    else if (name === "user") current.user = value;
    else if (name === "port") current.port = value;
    else if (name === "identityfile") current.identityFile = value;
  }
  return connections;
}

/** The user's SSH directory, honouring USERPROFILE on Windows. */
function sshDirectory() {
  const home = process.env.USERPROFILE ?? homedir();
  return join(home, ".ssh");
}

/** SSH setup for the panel: config aliases, key files, known-hosts count. */
async function handleSsh(req, res, url) {
  try {
    const action = url?.searchParams.get("action") ?? "state";

    if (action === "config") {
      sendJson(res, readSshConfigFile());
      return;
    }
    if (action === "save") {
      const content = url.searchParams.get("content") ?? "";
      sendJson(res, writeSshConfigFile(content));
      return;
    }
    if (action === "test") {
      await testSshConnection(res, url);
      return;
    }
    if (action === "connect") {
      connectSshSession(res, url);
      return;
    }
    if (action === "disconnect") {
      disconnectSshSession(res, url);
      return;
    }
    if (action === "sessions") {
      sendJson(res, { ok: true, sessions: listSshSessions() });
      return;
    }
    if (action !== "state") {
      sendJson(res, { ok: false, error: "ismeretlen action: " + action });
      return;
    }

    const directory = sshDirectory();
    const result = {
      ok: true,
      directory,
      exists: existsSync(directory),
      connections: [],
      keys: [],
      knownHosts: 0,
      agentKeys: null,
      sessions: listSshSessions()
    };

    if (!result.exists) {
      sendJson(res, result);
      return;
    }

    // Connection aliases.
    const configPath = join(directory, "config");
    if (existsSync(configPath)) {
      result.connections = parseSshConfig(readFileSync(configPath, "utf8"));
    }

    // Key files: fingerprints only, never the key material.
    let entries = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch { }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith(".pub")) continue;
      const fingerprint = await run("ssh-keygen", ["-lf", join(directory, entry.name)]);
      result.keys.push({
        name: entry.name.replace(/\.pub$/u, ""),
        fingerprint: fingerprint.ok ? fingerprint.stdout.trim() : null
      });
    }

    // Known hosts: one entry per non-empty, non-comment line.
    const knownHostsPath = join(directory, "known_hosts");
    if (existsSync(knownHostsPath)) {
      result.knownHosts = readFileSync(knownHostsPath, "utf8")
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0 && !line.startsWith("#"))
        .length;
    }

    // Keys currently loaded into the agent, when an agent is running.
    const agent = await run("ssh-add", ["-l"]);
    if (agent.ok) {
      result.agentKeys = agent.stdout
        .split(/\r?\n/u)
        .filter((line) => line.trim().length > 0)
        .map((line) => line.trim());
    }

    sendJson(res, result);
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

/** Commented starting point for a fresh ~/.ssh/config. */
const SSH_CONFIG_TEMPLATE = [
  "# SSH kapcsolatok a DeepSeek Harness panelhez.",
  "#",
  "# Egy bejegyzes igy nez ki:",
  "#",
  "# Host sajatnev",
  "#     HostName 192.168.1.10",
  "#     User felhasznalo",
  "#     Port 22",
  "#     IdentityFile ~/.ssh/id_ed25519",
  ""
].join("\n");

/**
 * Read the SSH config for the built-in editor. A NEW file starts from a worked
 * example instead of an empty box, so the first save cannot produce a file whose
 * syntax the user has to guess.
 */
function readSshConfigFile() {
  const directory = sshDirectory();
  const configPath = join(directory, "config");
  try {
    if (existsSync(configPath)) {
      const stat = statSync(configPath);
      return {
        ok: true,
        path: configPath,
        exists: true,
        content: readFileSync(configPath, "utf8"),
        size: stat.size,
        modifiedAt: stat.mtime.toISOString()
      };
    }
    return {
      ok: true,
      path: configPath,
      exists: false,
      content: SSH_CONFIG_TEMPLATE,
      size: 0,
      modifiedAt: null
    };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * Save the SSH config from the built-in editor.
 *
 * Two safety rules: the previous file is backed up next to it (so a broken edit
 * is recoverable without a git history), and the content is written atomically,
 * because a half-written config breaks every ssh invocation at once.
 */
function writeSshConfigFile(content) {
  const directory = sshDirectory();
  const configPath = join(directory, "config");
  try {
    mkdirSync(directory, { recursive: true });
    let backup = null;
    if (existsSync(configPath)) {
      backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/gu, "-")}`;
      copyFileSync(configPath, backup);
    }
    const temporary = `${configPath}.tmp-${String(process.pid)}`;
    writeFileSync(temporary, content, "utf8");
    renameSync(temporary, configPath);

    const connections = parseSshConfig(content);
    return {
      ok: true,
      path: configPath,
      backup,
      bytes: Buffer.byteLength(content, "utf8"),
      connectionCount: connections.length,
      output: `Mentve: ${configPath} (${String(connections.length)} kapcsolat)` +
        (backup === null ? "" : `\nMentes elotte: ${backup}`)
    };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * Live SSH sessions kept open by the panel, keyed by the connection alias.
 *
 * A connection test answers one question and exits; this is the other half —
 * a channel that stays open until the user closes it, so "disconnect" has
 * something real to close and nothing keeps running unnoticed in the
 * background. Each entry holds the child process and its state.
 */
const SSH_SESSIONS = new Map();

/** How a live session is kept open: read the remote stdin until it is closed. */
const SSH_KEEPALIVE_COMMAND = "cat";

/** Seconds between SSH-level keepalives on a live session. */
const SSH_KEEPALIVE_INTERVAL = 15;

/**
 * Open a live SSH session for one alias and keep it open.
 *
 * The remote runs `cat` and consumes stdin, so the channel lives exactly as long
 * as this process holds its stdin pipe. Closing that pipe (or killing the
 * process, which is what the panel's disconnect does) ends the session
 * immediately, with no orphaned ssh left behind.
 */
function connectSshSession(res, url) {
  const alias = url.searchParams.get("host") ?? "";
  if (!alias) {
    sendJson(res, { ok: false, error: "hianyzik a host parameter" });
    return;
  }
  if (SSH_SESSIONS.has(alias)) {
    const existing = SSH_SESSIONS.get(alias);
    if (isProcessAlive(existing.pid)) {
      sendJson(res, { ok: true, already: true, session: describeSession(alias, existing), output: `Mar nyitva: ${alias}` });
      return;
    }
    SSH_SESSIONS.delete(alias);
  }

  const known = parseSshConfig(safeReadFile(join(sshDirectory(), "config")))
    .find((connection) => connection.host === alias);
  const address = known !== undefined
    ? (known.hostName ?? null)
    : alias;
  if (address === null) {
    sendJson(res, { ok: false, error: "ennek a bejegyzesnek nincs HostName mezoje, ezert nem nyithato" });
    return;
  }
  const target = known !== undefined && known.user
    ? `${known.user}@${address}`
    : address;

  try {
    const child = spawn("ssh", [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "ServerAliveInterval=" + String(SSH_KEEPALIVE_INTERVAL),
      "-o", "ServerAliveCountMax=3",
      target,
      SSH_KEEPALIVE_COMMAND
    ], {
      windowsHide: true,
      // stdin stays a pipe: holding it open is what keeps the session alive.
      stdio: ["pipe", "pipe", "pipe"]
    });

    const session = {
      alias,
      target,
      pid: child.pid,
      startedAt: new Date().toISOString(),
      child,
      stderr: "",
      exited: false,
      exitCode: null
    };
    SSH_SESSIONS.set(alias, session);

    child.stderr.on("data", (chunk) => {
      session.stderr = (session.stderr + String(chunk)).slice(-2000);
    });
    child.stdout.on("data", () => { });
    child.on("close", (code) => {
      session.exited = true;
      session.exitCode = code;
      // Keep the record so the panel can still explain why it ended, but drop it
      // from the live set after a while so it does not linger forever.
      setTimeout(() => {
        if (SSH_SESSIONS.get(alias) === session) SSH_SESSIONS.delete(alias);
      }, 60000);
    });
    child.on("error", (error) => {
      session.exited = true;
      session.stderr = String(error?.message ?? error);
    });

    sendJson(res, {
      ok: true,
      session: describeSession(alias, session),
      output: `Kapcsolodva: ${target} (pid ${String(child.pid)})`
    });
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

/** Close a live session: end its stdin, then make sure the process is gone. */
function disconnectSshSession(res, url) {
  const alias = url.searchParams.get("host") ?? "";
  const session = SSH_SESSIONS.get(alias);
  if (session === undefined) {
    sendJson(res, { ok: true, closed: false, output: `Nem volt nyitva: ${alias}` });
    return;
  }

  try {
    // Closing stdin ends the remote `cat`, which closes the channel politely.
    try { session.child.stdin.end(); } catch { }
    try { session.child.kill(); } catch { }
    SSH_SESSIONS.delete(alias);
    sendJson(res, { ok: true, closed: true, output: `Lecsatlakozva: ${session.target}` });
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

/** Is a pid still running? Signal 0 only tests for existence. */
function isProcessAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** One session as the panel sees it: no process handle, no secrets. */
function describeSession(alias, session) {
  return {
    alias,
    target: session.target,
    pid: session.pid,
    startedAt: session.startedAt,
    live: session.exited !== true && isProcessAlive(session.pid),
    exitCode: session.exitCode,
    detail: session.exited === true ? session.stderr.trim().split(/\r?\n/u)[0] ?? null : null
  };
}

/** Every session this plugin currently holds, live or just finished. */
function listSshSessions() {
  const sessions = [];
  for (const [alias, session] of SSH_SESSIONS) {
    sessions.push(describeSession(alias, session));
  }
  return sessions;
}

/**
 * Try one SSH connection and report what happened.
 *
 * `ssh` itself is the test, in batch mode with a deadline: a working key gives
 * the remote banner, while a refused or unreachable host is reported as the
 * connection error instead of silently waiting for a password prompt that a
 * browser request can never answer.
 */
async function testSshConnection(res, url) {
  const target = url.searchParams.get("host") ?? "";
  if (!target) {
    sendJson(res, { ok: false, error: "hianyzik a host parameter" });
    return;
  }

  // A named alias is resolved through the config; a raw address is used as is.
  const known = parseSshConfig(safeReadFile(join(sshDirectory(), "config")))
    .find((connection) => connection.host === target);
  const resolved = known !== undefined
    ? [known.hostName ?? known.host, known.user === null ? null : `${known.user}@${known.hostName ?? known.host}`]
    : [target, target];

  const started = Date.now();
  const result = await run("ssh", [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "StrictHostKeyChecking=accept-new",
    resolved[1],
    "echo dsh-ok"
  ], SSH_TEST_TIMEOUT_MS);
  const elapsed = Math.round((Date.now() - started) / 1000);

  const detail = (result.stdout + result.stderr).split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 6)
    .join("\n");

  if (result.ok && result.stdout.includes("dsh-ok")) {
    sendJson(res, {
      ok: true,
      host: resolved[0],
      alias: known === undefined ? null : known.host,
      seconds: elapsed,
      output: `Kapcsolodas rendben: ${resolved[0]} (${String(elapsed)} mp)`
    });
    return;
  }

  sendJson(res, {
    ok: false,
    host: resolved[0],
    alias: known === undefined ? null : known.host,
    seconds: elapsed,
    error: detail.length > 0 ? detail : "a kapcsolodas nem sikerult",
    hint: /permission denied|publickey/iu.test(detail)
      ? "A szerver elutasította a kulcsot. Ellenőrizd az IdentityFile-t és hogy a nyilvános kulcs fent van-e a szerveren."
      : /host key verification failed/iu.test(detail)
        ? "A hoszt kulcsa nem egyezik a known_hosts bejegyzéssel."
        : /timed out|unreachable|refused/iu.test(detail)
          ? "A hoszt nem elérhető ebből a hálózatból (tűzfal, VPN vagy hibás cím)."
          : null
  });
}

/** Read a file, returning an empty string when it does not exist or cannot be read. */
function safeReadFile(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

// ------------------------------------------------------- terminal and commands

/**
 * In-memory command registry. The panel runs one command per workspace entry and
 * polls its buffered output, so no websocket is needed and a page reload does not
 * lose a running process' output.
 */
const RUNS = new Map();
let runSequence = 0;

/**
 * A panel-futások metaadata, ami TÚLÉLI a harness folyamatot.
 *
 * MIÉRT KELL: a `RUNS` szándékosan memóriabeli, a panel viszont hosszú életű
 * folyamatokat indít (`npm run dev`, `npm run build`). Harness-restart után
 * eddig a rekord NYOM NÉLKÜL eltűnt, a folyamat pedig árvaként tovább élt: a
 * panelben nem látszott, csak `taskkill`-lel lehetett elérni. Mért eset
 * (2026-11-13): két `vite` futott (5173/5174), a panelben egyik sem — a
 * felhasználó joggal hitte, hogy eltűnt a munkája.
 *
 * A fájl a héjak pid-jét és a megtalált túlélő gyerekeket (`survivors`) tárolja:
 * a héj ugyanis a restartkor kilép, a gyerekei viszont maradnak, és csak a
 * munkaterület-útvonaluk alapján azonosíthatók újra.
 */
function runsFilePath() {
  return join(STATE_DIR, "runs.json");
}

/**
 * A jelenleg futó panel-héjak kiírása a `state\runs.json`-ba.
 *
 * Egy rekord akkor is megmarad, ha a héj már nincs meg, de a gyerekei élnek
 * (`survivors`): különben a visszatöltés utáni első kiírás elfelejtené őket, és
 * a KÖVETKEZŐ restartnál megint láthatatlan árvák lennének.
 */
function persistRuns(kept = []) {
  try {
    const rows = [];
    for (const run of RUNS.values()) {
      if (run.done === true) continue;
      // Az üres terminál (`shell`, parancs nélkül) nem érdemes rekordot: a héja
      // a restartkor amúgy is kilép, és nincs benne leállítanivaló folyamat.
      const label = typeof run.label === "string" ? run.label.trim() : "";
      if (label === "shell" && run.recovered !== true) continue;
      const pid = typeof run.pid === "number" ? run.pid : (typeof run.child?.pid === "number" ? run.child.pid : null);
      const survivors = Array.isArray(run.survivors) ? run.survivors.filter((value) => typeof value === "number") : [];
      // A rekord akkor is marad, ha nincs élő pid, de van PARANCS: azt a
      // következő boot automatikusan újraindíthatja (lásd `autoResumeRuns`).
      const command = typeof run.command === "string" ? run.command : "";
      if (pid === null && survivors.length === 0 && command.length === 0) continue;
      const row = { id: run.id, workspace: canonicalWorkspace(run.workspace), label: run.label, pid, startedAt: run.startedAt };
      if (command.length > 0) row.command = command;
      if (survivors.length > 0) row.survivors = survivors;
      // A kimenet lemezes naplója: ebből tölti vissza a következő boot a
      // terminál TARTALMÁT, nem csak a folyamatot.
      if (typeof run.logFile === "string" && run.logFile.length > 0) row.logFile = run.logFile;
      rows.push(row);
    }
    // A MEGŐRZÖTT rekordok: azok a sorok, amelyeket a boot nem tudott
    // visszatölteni, de van parancsuk — ezeket az `autoResumeRuns()` indítja
    // újra néhány másodperccel később. Ha itt kihagynánk őket, a fájl minden
    // bootnál FOGYNA, és a folytatás forrása elveszne (mért eset 2026-11-14:
    // a `runs.json` egyetlen sorra zsugorodott, a két dev szerver rekordja
    // pedig eltűnt, ezért nem indultak újra).
    const seen = new Set(rows.map((row) => row.id));
    for (const row of kept) {
      if (typeof row?.id !== "string" || seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
    writeFileSync(runsFilePath(), JSON.stringify(rows, null, 2), "utf8");
  } catch {
    /* a tárolás hibája nem hathat a panelre */
  }
}

/**
 * A MEGSZAKADT futások automatikus újraindítása bootkor.
 *
 * MIÉRT: ha a harness leáll, a panel-héj EOF-ot kap és kilép. A hosszú életű
 * gyerekek (`vite`) túlélik és recovered rekordként megjelennek — de ha a
 * gyerek is elment (összeomlás, `taskkill`, gép-újraindítás), eddig a
 * felhasználónak kellett kézzel újraindítania. A rekord mostantól a PARANCSOT
 * is tárolja, így a boot maga indíthatja újra, ugyanazzal a munkaterülettel.
 *
 * MIKOR NEM INDÍT ÚJRA:
 *  - ha a munkaterületen MÉG ÉL folyamat (az a folytatás, nem kell második),
 *  - ha a rekordnak nincs parancsa (üres terminál),
 *  - ha a `state\no-auto-resume` jelölő vagy a `DSH_NO_AUTO_RESUME=1` kikapcsolja.
 * Legfeljebb 8 rekord indul, 3 s késleltetéssel és 1,5 s lépésközzel, hogy a
 * boot ne kapjon egyszerre nyolc indulást.
 *
 * A felhasználói szándékot a rekord ELTŰNÉSE hordozza: ha ő állította le
 * (`stop`) vagy zárta be (`forget`), a futás `done` lesz, a `persistRuns()`
 * kiveszi a fájlból, tehát semmi nem indítja újra.
 * @param rows - a visszatöltés után megmaradt (nem recovered) rekordok.
 * @returns {number} az újraindított rekordok száma.
 */
function autoResumeRuns(rows) {
  if (process.env.DSH_NO_AUTO_RESUME === "1") return 0;
  if (existsSync(join(STATE_DIR, "no-auto-resume"))) return 0;
  const attempts = rows
    .filter((row) => typeof row?.command === "string" && row.command.trim().length > 0)
    .filter((row) => typeof row?.workspace === "string" && existsSync(row.workspace))
    .slice(0, 8);
  if (attempts.length === 0) return 0;
  attempts.forEach((row, index) => {
    const timer = setTimeout(() => {
      try {
        const id = startRun(row.workspace, row.command);
        const run = RUNS.get(id);
        if (run !== undefined) {
          appendOutput(run, `\r\n[automatikus folytatas a korabbi bootbol: ${row.command}]\r\n`);
        }
        diagLine(`runs: automatikus folytatás ${String(row.id)} (${row.command})`);
      } catch (error) {
        diagLine(`runs: az automatikus folytatás nem sikerült (${String(row.id)}): ${String(error?.message ?? error)}`);
      }
    }, 3000 + index * 1500);
    timer.unref?.();
  });
  return attempts.length;
}

/**
 * Egy munkaterülethez tartozó kereső-tűk.
 *
 * A KANONIKUS útvonal mellé a `\<mappanév>\` szegmens is kell: a folyamat a
 * MEGINDÍTÁSKORI útvonalat hordozza, az pedig a junctionos alak lehet
 * (`C:\Herd\…`), miközben a rekord kulcsa a valódi (`D:\Herd\…`). Mért eset
 * (2026-11-13 23:33): a `C:` alakkal indult `vite` (41572) láthatatlan maradt,
 * miközben a `D:` alakkal indult társa (46676) megjelent — és a második
 * példány `esbuild`-je (7112) tévesen az első rekordhoz került.
 * @param workspace
 * @returns {string[]} a tűk (az összehasonlítás kisbetűs).
 */
function workspaceNeedles(workspace) {
  /** @type {string[]} */
  const needles = [];
  if (typeof workspace !== "string" || workspace.length <= 3) return needles;
  needles.push(workspace);
  const base = workspace.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() ?? "";
  if (base.length > 3) needles.push("\\" + base + "\\");
  return needles;
}

/**
 * A panel által KÍVÜL indított, de a munkaterületen futó folyamatok.
 *
 * MIÉRT KELL: a felhasználó elvárása egyszerű — „ha fut egy dev szerver, akkor
 * látnom kell a DSH-ban". Eddig csak a panel SAJÁT futásait látta (memóriabeli
 * `RUNS` + a `state\runs.json` rekordjai), így egy másik ablakban/terminálban
 * indított `npm run dev` LÁTHATATLAN maradt, és minden restart után újra el
 * kellett indítani. Ez a függvény a munkaterület-útvonalra illesztve
 * (ugyanazokkal a tűkkel, mint a túlélő-keresés) megtalálja a FUTÓ
 * folyamatokat, és „külső folyamat" néven a panel listájába teszi őket.
 *
 * Költség: 5 s-os gyorsítótár, mert a panel ~1-2 s-onként kérdezi a listát, a
 * CIM-hívás pedig ~100 ms.
 * @type {{at: number, runs: object[]}}
 */
let externalDiscovery = { at: 0, runs: [] };

/**
 * @param {string[]} workspaces
 * @returns {object[]} pszeudo-futások (`external: true`, `survivors: [pid]`).
 */
function discoverExternalRuns(workspaces) {
  const now = Date.now();
  if (now - externalDiscovery.at < 5000) return externalDiscovery.runs;
  const wanted = [...new Set(workspaces.filter((value) => typeof value === "string" && value.length > 3))].slice(0, 8);
  if (wanted.length === 0) {
    externalDiscovery = { at: now, runs: [] };
    return externalDiscovery.runs;
  }
  const scan = survivorPidsByWorkspace(wanted.map((workspace) => ({ workspace, notBefore: null })));
  /** @type {Set<number>} */
  const known = new Set();
  for (const run of RUNS.values()) {
    const pid = typeof run.pid === "number" ? run.pid : (typeof run.child?.pid === "number" ? run.child.pid : null);
    if (pid !== null) known.add(pid);
    for (const survivor of Array.isArray(run.survivors) ? run.survivors : []) known.add(survivor);
  }
  /** @type {object[]} */
  const runs = [];
  for (const [workspace, pids] of scan) {
    for (const pid of pids) {
      if (known.has(pid)) continue;
      runs.push({
        id: `ext-${pid}`,
        workspace,
        command: "",
        label: `külső folyamat (pid ${pid})`,
        startedAt: new Date().toISOString(),
        output: "(ez a folyamat NEM a panel indította: a munkaterületen fut, és a folyamatlistából derült ki. A kimenete nem olvasható, de innen leállítható.)\r\n",
        done: false,
        code: null,
        detached: false,
        promptAt: 0,
        pid: null,
        survivors: [pid],
        recovered: true,
        external: true,
        // A külső folyamat DEFINÍCIÓ SZERINT él (a folyamatlistából került elő),
        // ezért a panel a munkaterülettől függetlenül mutathatja (lásd a kliens
        // `alive` szűrőjét).
        alive: true,
        child: null
      });
    }
  }
  externalDiscovery = { at: now, runs };
  return runs;
}

/**
 * Túlélő folyamatok keresése munkaterület szerint, EGYETLEN CIM-hívással.
 *
 * @param targets - `{workspace, notBefore}` rekordok (a `notBefore` a futás indulása, ms).
 * @returns {Map<string, number[]>} munkaterület -> élő pid-ek.
 */
function survivorPidsByWorkspace(targets) {
  const result = new Map();
  /** @type {{workspace: string, needle: string, notBefore: number|null}[]} */
  const wanted = [];
  for (const target of targets) {
    const workspace = typeof target === "string" ? target : target?.workspace;
    const notBefore = typeof target === "object" && target !== null && Number.isFinite(target.notBefore)
      ? target.notBefore
      : null;
    for (const needle of workspaceNeedles(workspace)) wanted.push({ workspace, needle, notBefore });
  }
  if (process.platform !== "win32" || wanted.length === 0) return result;
  try {
    const indexList = wanted.map((_entry, index) => String(index)).join(",");
    const needleList = wanted.map((entry) => "'" + entry.needle.replace(/'/gu, "''") + "'").join(",");
    const script = [
      `$idx = @(${indexList})`,
      `$ndl = @(${needleList})`,
      `$skipPid = ${process.pid}`,
      "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {",
      "  $cl = $_.CommandLine",
      "  if ($null -eq $cl) { return }",
      // A kereső saját parancssora és a harness is tartalmazhatja az útvonalat.
      "  if ($_.ProcessId -eq $PID -or $_.ProcessId -eq $skipPid) { return }",
      "  if ($cl -like '*Get-CimInstance Win32_Process*') { return }",
      // Héjakat ÉS a DSH saját asztali binárisait NEM vesszük túlélőnek: ezek
      // parancssorában is ott a munkaterület útvonala, mégsem munkafolyamatok.
      // Mért eset (2026-11-14 04:58): a `DshWindow.exe` (36392) és a
      // `DshTray.exe` (37368) került be „túlélőként” egy teszt-rekordhoz.
      // A dev-környezet saját szolgáltatásai is ki: a `caddy.exe` és a
      // `php-cgi.exe` a `D:\Tools` alatt fut, de a kimenete nem a panelé, és
      // „külső folyamat"-ként hamis terminált csinált (mért: ext-17200 = caddy).
      "  if ($_.Name -eq 'powershell.exe' -or $_.Name -eq 'pwsh.exe' -or $_.Name -eq 'conhost.exe' -or $_.Name -eq 'WindowsTerminal.exe' -or $_.Name -eq 'explorer.exe' -or $_.Name -eq 'DshWindow.exe' -or $_.Name -eq 'DshTray.exe' -or $_.Name -eq 'DshLauncher.exe' -or $_.Name -eq 'caddy.exe' -or $_.Name -eq 'php-cgi.exe' -or $_.Name -eq 'mysqld.exe' -or $_.Name -eq 'nginx.exe') { return }",
      "  for ($k = 0; $k -lt $ndl.Count; $k++) { if ($cl.IndexOf($ndl[$k], [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { Write-Output ('{0}|{1}|{2}|{3}|{4}' -f $idx[$k], $_.ProcessId, $_.ParentProcessId, $(if ($null -eq $_.CreationDate) { '' } else { $_.CreationDate.ToUniversalTime().ToString('o') }), $cl); break } }",
      "}"
    ].join("\n");
    const probe = spawnSync(WINDOWS_SHELL, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script
    ], { windowsHide: true, timeout: 15000, encoding: "utf8" });
    const matched = [];
    // A MOSTANI harness indulása: ennél fiatalabb folyamat nem lehet a korábbi
    // boot túlélője — csak a saját gyerekünk (mért eset 2026-11-14 04:00: a
    // sandbox-runner és a grep is bekerült „túlélőként”, mert a munkaterület
    // útvonala a parancssorukban van).
    const harnessStart = Date.now() - Math.round(process.uptime() * 1000);
    for (const line of String(probe.stdout ?? "").split(/\r?\n/u)) {
      const parts = line.split("|");
      if (parts.length < 3) continue;
      const index = Number(parts[0]);
      const pid = Number(parts[1]);
      const parentPid = Number(parts[2]);
      const createdAt = Date.parse(parts[3] ?? "");
      const entry = wanted[index];
      if (entry === undefined) continue;
      if (Number.isFinite(pid) !== true || pid <= 0) continue;
      // (a) a mostani harness közvetlen gyereke nem túlélő;
      if (parentPid === process.pid) continue;
      // (b) ami a mostani boot UTÁN született, az sem túlélő;
      if (Number.isFinite(createdAt) && createdAt > harnessStart + 2000) continue;
      // (c) a túlélő nem születhetett a futás indulása ELŐTT (5 s tűréssel).
      if (entry.notBefore !== null && Number.isFinite(createdAt) && createdAt < entry.notBefore - 5000) continue;
      // A parancssor az 5. mezőtől (a `|` karakterek miatt összefűzve).
      const commandLine = parts.slice(4).join("|");
      // A DSH SAJÁT segédfolyamatai nem „külső munkafolyamatok” — kizárjuk.
      if (/\\Deepseek Harness\\(bot|providers|tools|bin)\\/iu.test(commandLine)) continue;
      if (/npm-cache\\_npx\\/iu.test(commandLine)) continue;
      matched.push({ workspace: entry.workspace, pid, parentPid, commandLine });
    }
    // Csak a GYÖKEREKET adjuk vissza: ha egy jelölt szülője is jelölt, akkor a
    // gyereket a szülő `taskkill /T`-je amúgy is elviszi, és így nem lövünk rá
    // kétszer (egyszer a saját, egyszer a szülő rekordjából).
    const pids = new Set(matched.map((entry) => entry.pid));
    const claimedPids = new Set();
    for (const entry of matched) {
      if (pids.has(entry.parentPid)) continue;
      if (claimedPids.has(entry.pid)) continue;
      claimedPids.add(entry.pid);
      const bucket = result.get(entry.workspace);
      if (bucket === undefined) result.set(entry.workspace, [entry.pid]);
      else if (bucket.includes(entry.pid) !== true) bucket.push(entry.pid);
    }
  } catch {
    /* a keresés hibája nem hathat a bootra */
  }
  return result;
}

/**
 * Halott terminál-csempék törlése a `state\panel-layout.json`-ból.
 *
 * A layout munkaterületenként `height:run-N` és `active: run-N` kulcsokat őriz,
 * és a panel MINDEGYIKHEZ külön csempét rajzol. Minden boot új `run-N`
 * azonosítókat oszt, a meghalt futások rekordjai pedig eltűnnek — a csempék
 * tehát GYŰLNEK, és a felhasználó „szaporodó üres terminálablakokat" lát (mért
 * eset 2026-11-14: hét kulcs egy munkaterületre, egyetlen élő futás mellett).
 * Csak azt tartjuk meg, amihez él futás van; a többi kulcs (search, zoom, repo,
 * terminalWanted, commitLang, …) ÉRINTETLEN.
 * @returns {{height: number, active: number}} a törölt kulcsok száma.
 */
function pruneLayoutRuns() {
  const result = { height: 0, active: 0 };
  const layout = readLayout();
  let changed = false;
  for (const entry of Object.values(layout)) {
    if (entry === null || typeof entry !== "object") continue;
    for (const key of Object.keys(entry)) {
      const match = /^height:(run-\d+)$/u.exec(key);
      if (match === null) continue;
      if (RUNS.has(match[1])) continue;
      delete entry[key];
      result.height += 1;
      changed = true;
    }
    const active = entry.active;
    if (typeof active === "string" && /^run-\d+$/u.test(active) && RUNS.has(active) !== true) {
      delete entry.active;
      result.active += 1;
      changed = true;
    }
  }
  if (changed) {
    try {
      writeFileSync(layoutPath(), JSON.stringify(layout, null, 2), "utf8");
    } catch {
      /* a mentés hibája nem hathat a bootra */
    }
  }
  return result;
}

/**
 * A korábbi boot panel-futásainak visszatöltése olvasható rekordként.
 *
 * Két eset van: (1) a HÉJ él — ilyenkor a pid-je elég; (2) a héj kilépett
 * (a restart EOF-ja miatt ez a tipikus), de a gyerekei élnek — ilyenkor a
 * `survivorPidsByWorkspace()` találja meg őket. Mindkettő recovered rekord
 * lesz: olvasható, leállítható, de nem írható.
 * @returns {number} a visszatöltött rekordok száma
 */
function restoreRuns() {
  let rows;
  try {
    rows = JSON.parse(readFileSync(runsFilePath(), "utf8"));
  } catch {
    return 0;
  }
  if (Array.isArray(rows) !== true) return 0;
  // A rekordokat KANONIKUS munkaterület-kulccsal vesszük vissza, hogy a
  // junctionos `C:`\s alak ne hozzon létre második bejegyzést ugyanarra a projektre.
  for (const row of rows) {
    if (typeof row?.workspace === "string") row.workspace = canonicalWorkspace(row.workspace);
  }

  const liveRows = [];
  const orphanRows = [];
  for (const row of rows) {
    if (typeof row?.pid === "number" && isAlive(row.pid) === true) liveRows.push(row);
    else if (typeof row?.workspace === "string" && row.workspace.length > 3) {
      // Az ÜRES terminálokat (`shell` felirat, parancs nélkül) nem keressük: a
      // munkaterület-útvonal a parancssorban bármilyen, később indított
      // folyamatra is illeszkedhet (például egy `node tools\…` futásra), és
      // abból hamis „túlélő" lenne. Üres terminálnál nincs mit megmenteni.
      const label = typeof row.label === "string" ? row.label.trim() : "";
      if (label.length > 0 && label !== "shell") orphanRows.push(row);
    }
  }
  // Munkaterületenként a LEGKORÁBBI indulás a küszöb: ennél régebbi folyamat
  // nem lehet a futás túlélője (a `DshWindow.exe`/`DshTray.exe` például ilyen).
  // A boot-oldali egyetlen CIM-hívás így is elég.
  /** @type {Map<string, number|null>} */
  const notBeforeByWorkspace = new Map();
  for (const row of orphanRows) {
    const startedAt = typeof row.startedAt === "string" ? Date.parse(row.startedAt) : NaN;
    const value = Number.isFinite(startedAt) ? startedAt : null;
    const current = notBeforeByWorkspace.get(row.workspace);
    if (current === undefined) notBeforeByWorkspace.set(row.workspace, value);
    else if (value !== null && (current === null || value < current)) notBeforeByWorkspace.set(row.workspace, value);
  }
  const survivorsByWorkspace = orphanRows.length === 0
    ? new Map()
    : survivorPidsByWorkspace([...notBeforeByWorkspace].map(([workspace, notBefore]) => ({ workspace, notBefore })));

  let restored = 0;
  // Egy folyamat CSAK EGY rekordhoz tartozhat. Enélkül két rekord ugyanarra a
  // munkaterületre ugyanazokat a pid-eket követelné (mért eset 2026-11-13
  // 23:33: a `run-3` és a `run-7` is `[46676, 7112]`-t kapott), és a panelben
  // két azonos bejegyzés látszana ugyanarra a folyamatra.
  const claimedPids = new Set();
  const restore = (row, pid, survivors) => {
    const id = typeof row.id === "string" && row.id.length > 0 ? row.id : "run-" + String(++runSequence);
    const match = /^run-(\d+)$/u.exec(id);
    if (match !== null) runSequence = Math.max(runSequence, Number(match[1]));
    const pidList = survivors.filter((value) => isAlive(value) === true && claimedPids.has(value) !== true);
    // Ha a héj sincs meg és a gyerekek is máshoz tartoznak, nincs mit mutatni.
    if (pid === null && pidList.length === 0) return false;
    for (const value of pidList) claimedPids.add(value);
    const note = pid === null
      ? `(a héj, ami ezt indította, a harness újraindulásakor kilépett — a folyamat viszont ÉL: ${pidList.join(", ")}. A kimenet innen olvasható, a bemenet nem irányítható, de a folyamat leállítható.)\r\n`
      : "(ez a futás egy KORÁBBI bootból maradt folyamat. A kimenet innen olvasható, a bemenet nem irányítható, de a folyamat él — innen leállítható.)\r\n";
    // A KORÁBBI kimenet visszatöltése a lemezes naplóból: enélkül a terminál
    // tartalma elveszne (a felhasználó jelezte 2026-11-14: „az npm run dev
    // terminált bár újra megnyitotta, de a tartalmát elejtette").
    const logFile = typeof row.logFile === "string" ? row.logFile : "";
    const history = tailRunLog(logFile);
    RUNS.set(id, {
      id,
      workspace: typeof row.workspace === "string" ? row.workspace : "",
      // A parancsot is megtartjuk: ha a folyamat a KÖVETKEZŐ restartra teljesen
      // eltűnik, ebből indul újra (`autoResumeRuns`).
      command: typeof row.command === "string" ? row.command : "",
      label: typeof row.label === "string" ? row.label : "shell",
      startedAt: typeof row.startedAt === "string" ? row.startedAt : new Date().toISOString(),
      output: history + (history.length > 0 ? "\r\n" : "") + note,
      logFile,
      done: false,
      code: null,
      detached: false,
      promptAt: 0,
      pid,
      survivors: pidList,
      recovered: true,
      child: null
    });
    restored++;
    return true;
  };

  for (const row of liveRows) restore(row, row.pid, []);
  // KÉT FÁZIS. Két rekord UGYANARRA a munkaterületre a kereséssel nem
  // különböztethető meg (a tűk mindkettőre ugyanazokat a pid-eket adják), ezért
  // előbb a rekord SAJÁT, mentett túlélőit vesszük vissza — mért eset
  // (2026-11-14 04:35): emiatt a `run-3` mindkét `vite`-ot elorozta, és a
  // `run-7` egyáltalán nem töltődött vissza. Csak aztán jönnek a keresés
  // maradékai azoknak, akiknek nincs mentett (vagy már foglalt) túlélőjük.
  const pending = [];
  for (const row of orphanRows) {
    const recorded = Array.isArray(row.survivors) ? row.survivors : [];
    // A MENTETT pid-eket is ellenőrizzük: csak az maradhat, amit a keresés is
    // talált (azaz a parancssora tényleg a munkaterülethez tartozik). Enélkül
    // egy elavult/rossz rekord idegen folyamatra mutathatna — mért eset
    // (2026-11-14 04:58): a teszt-rekord túlélőiként a `DshWindow.exe` és a
    // `DshTray.exe` került a fájlba, és egy `stop` kilőtte volna a tálcát.
    const found = survivorsByWorkspace.get(row.workspace) ?? [];
    const survivors = recorded.filter((pid) => isAlive(pid) === true && found.includes(pid));
    if (restore(row, null, survivors)) continue;
    pending.push(row);
  }
  const interrupted = [];
  for (const row of pending) {
    if (restore(row, null, survivorsByWorkspace.get(row.workspace) ?? [])) continue;
    interrupted.push(row);
  }
  // Amiről kiderült, hogy a munkaterületen SEMMI nem él, azt a parancsával
  // újraindítjuk (ha van parancsa) — ez a „megszakadt folyamat folytatása”.
  const resumeCandidates = interrupted.filter((row) => {
    const found = survivorsByWorkspace.get(row.workspace) ?? [];
    const recorded = Array.isArray(row.survivors) ? row.survivors : [];
    return [...found, ...recorded].every((pid) => isAlive(pid) !== true);
  });
  const autoResumed = autoResumeRuns(resumeCandidates);
  diagLine(`runs: ${restored} korábbi futás visszatöltve (${rows.length} rekord, ebből ${orphanRows.length} héj nélküli)${autoResumed > 0 ? `, ${autoResumed} automatikus folytatás` : ""}`);
  // A még el nem indított, de parancsos rekordokat MEGŐRIZZÜK: ezekből lesz a
  // következő booton az automatikus folytatás (lásd `persistRuns(kept)`).
  persistRuns(resumeCandidates);
  return restored;
}

/** Append one chunk to a run's bounded output buffer. */
function appendOutput(run, chunk) {
  appendToRunOutput(run, chunk);
}

/**
 * A panel-futás kimenetének fájlia (a memóriabeli puffer tükre).
 *
 * MIÉRT KELL: a restart után visszatöltött futás kimenete eddig elveszett — a
 * felhasználó jelezte („az npm run dev terminált bár újra megnyitotta, de a
 * tartalmát elejtette, ez baj"). A memóriabeli puffer a folyamattal együtt
 * hal meg, ezért minden darabot a lemezre is írunk, és a visszatöltés a
 * fájlból tölti fel a terminált.
 * @param id - a futás azonosítója (`run-<n>`).
 * @param startedAt - ISO időbélyeg; a névbe kerül, hogy két boot azonos
 *   `run-<n>` id-je ne írja felül egymás naplóját.
 * @returns a naplófájl abszolút útja.
 */
function runLogPath(id, startedAt) {
  const stamp = String(startedAt ?? new Date().toISOString()).replace(/[^0-9]/gu, "").slice(0, 14);
  return join(STATE_DIR, "runs", `${id}-${stamp}.log`);
}

/** A kimenet hozzáfűzése a memóriabeli pufferhez ÉS a lemezes naplóhoz. */
function appendToRunOutput(run, text) {
  run.output += text;
  if (run.output.length > 200000) run.output = run.output.slice(-200000);
  if (typeof run.logFile !== "string" || run.logFile.length === 0) return;
  try {
    const dir = join(STATE_DIR, "runs");
    if (existsSync(dir) !== true) mkdirSync(dir, { recursive: true });
    appendFileSync(run.logFile, text, "utf8");
  } catch {
    // A napló írása soha nem állíthatja meg a terminált.
  }
}

/** A lemezes napló utolsó `limit` karaktere (a visszatöltött kimenethez). */
function tailRunLog(path, limit = 150000) {
  if (typeof path !== "string" || path.length === 0) return "";
  try {
    if (existsSync(path) !== true) return "";
    const text = readFileSync(path, "utf8");
    return text.length > limit ? text.slice(-limit) : text;
  } catch {
    return "";
  }
}

/** The workspace-level run-command configuration path. */
function runnablesPath() {
  return join(STATE_DIR, "runnables.json");
}

/**
 * Egy munkaterület-útvonal KANONIKUS alakja (junction-feloldással).
 *
 * MIÉRT KELL: a `C:\Szerver` junction a `D:\Szerver`-re mutat, ugyanaz a projekt
 * tehát kétféle kulccsal él a panel állapotfájljaiban (mért 2026-11-13: 14 kulcs,
 * 9 valódi projekt). A session-tároló már `realpath`-kulcsot használ, a panel
 * viszont a kliens által küldött literális útvonalat mentette — így ugyanaz a
 * projekt duplán jelent meg. A `realpathSync.native` az OS igazi útját adja
 * (Windows alatt fel is oldja a junctiont és a valódi betűzést).
 *
 * Ha az útvonal nem létezik (törölt projekt), a bemenetet adja vissza: a
 * kanonizálás soha nem dob, mert a panel memóriája nem halhat meg egy hiányzó
 * mappától.
 * @param value - a nyers munkaterület-útvonal.
 * @returns a kanonikus útvonal, vagy a bemenet, ha nem oldható fel.
 */
function canonicalWorkspace(value) {
  if (typeof value !== "string" || value.length === 0) return "";
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(value) : realpathSync(value);
  } catch {
    return value;
  }
}

/**
 * Egyszeri kulcs-kanonizálás a panel állapotfájljaiban.
 *
 * A `panel-layout.json` kulcsai a kliens literális útvonalai voltak, ezért a
 * `C:`\s és `D:`\s változat külön bejegyzésként élt. Itt egyszer összevonjuk
 * (a bővebb bejegyzés nyer), és a további írások már a `handleLayout`
 * kanonizálásán mennek át.
 * @returns {{layout: number, runnables: number, runs: number}} összevont kulcsok
 */
function migrateWorkspaceKeys() {
  const result = { layout: 0, runnables: 0, runs: 0 };
  // 1) panel-layout.json
  const layout = readLayout();
  /** @type {Record<string, any>} */
  const mergedLayout = {};
  let layoutChanged = false;
  for (const [key, value] of Object.entries(layout)) {
    const canonical = canonicalWorkspace(key);
    if (canonical !== key) {
      result.layout++;
      layoutChanged = true;
    }
    const previous = mergedLayout[canonical];
    mergedLayout[canonical] = previous === undefined ? value : { ...previous, ...value };
  }
  if (layoutChanged) {
    try {
      writeFileSync(layoutPath(), JSON.stringify(mergedLayout, null, 2), "utf8");
    } catch {
      /* a mentés hibája nem hathat a bootra */
    }
  }
  // 2) runnables.json — a `readRunnables()` olvasáskor már kanonizál, ezért itt
  // csak azt nézzük, történt-e változás, és ha igen, kiírjuk a kanonikus alakot.
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(runnablesPath(), "utf8"));
  } catch {
    raw = null;
  }
  if (raw !== null && typeof raw === "object") {
    const keys = Object.keys(raw);
    const canonicalKeys = keys.map((key) => canonicalWorkspace(key));
    if (canonicalKeys.some((key, index) => key !== keys[index])) {
      result.runnables = canonicalKeys.filter((key, index) => key !== keys[index]).length;
      writeRunnables(readRunnables());
    }
  }
  // 3) runs.json — a visszatöltés a rekord munkaterületét is kanonizálja, itt
  // csak a fájlt igazítjuk, hogy a következő boot már tiszta kulcsot olvasson.
  let runs = null;
  try {
    runs = JSON.parse(readFileSync(runsFilePath(), "utf8"));
  } catch {
    runs = null;
  }
  if (Array.isArray(runs)) {
    let changed = false;
    for (const row of runs) {
      if (typeof row?.workspace !== "string") continue;
      const canonical = canonicalWorkspace(row.workspace);
      if (canonical !== row.workspace) {
        row.workspace = canonical;
        result.runs++;
        changed = true;
      }
    }
    if (changed) {
      try {
        writeFileSync(runsFilePath(), JSON.stringify(runs, null, 2), "utf8");
      } catch {
        /* nem kritikus */
      }
    }
  }
  return result;
}

/** Read the configured run commands (per workspace root), kanonikus kulcsokkal. */
function readRunnables() {
  try {
    const parsed = JSON.parse(readFileSync(runnablesPath(), "utf8"));
    if (parsed === null || typeof parsed !== "object") return {};
    /** @type {Record<string, any[]>} */
    const merged = {};
    for (const [key, value] of Object.entries(parsed)) {
      const canonical = canonicalWorkspace(key);
      const bucket = Array.isArray(merged[canonical]) ? merged[canonical] : [];
      const ids = new Set(bucket.map((entry) => entry?.id));
      for (const entry of Array.isArray(value) ? value : []) {
        if (ids.has(entry?.id) !== true) bucket.push(entry);
      }
      merged[canonical] = bucket;
    }
    return merged;
  } catch {
    return {};
  }
}

/**
 * Persist the run commands.
 *
 * The failure is returned rather than swallowed: "the save button did nothing"
 * is exactly what a silent write error looks like from the interface, and the
 * panel needs something to show.
 * @param data - the whole runnable document.
 * @returns null on success, or the reason it failed.
 */
function writeRunnables(data) {
  try {
    mkdirSync(join(STATE_DIR), { recursive: true });
    writeFileSync(runnablesPath(), JSON.stringify(data, null, 2), "utf8");
    return null;
  } catch (error) {
    return String(error?.message ?? error);
  }
}

/** npm scripts of one workspace, when it has a package.json. */
function npmScriptsOf(workspace) {
  try {
    const pkg = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8"));
    const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts !== null ? pkg.scripts : {};
    return Object.keys(scripts).map((name) => ({
      id: "npm:" + name,
      label: "npm run " + name,
      command: "npm run " + name,
      source: "package.json"
    }));
  } catch {
    return [];
  }
}

/** Everything runnable for one workspace: npm scripts plus saved custom commands. */
function runnablesOf(workspace) {
  const saved = readRunnables();
  const custom = Array.isArray(saved[workspace]) ? saved[workspace] : [];
  return { npm: npmScriptsOf(workspace), custom };
}

/**
 * Start a terminal session in a workspace and return its run id.
 *
 * The child is an INTERACTIVE shell that stays alive until it is closed: stdin
 * remains open for further commands, so the panel behaves like a real terminal
 * (a prompt, several commands in a row, a persistent working directory) instead
 * of a one-shot command runner. The command, when there is one, is the first
 * thing that shell reads.
 */
function startRun(workspace, command, owner) {
  const id = "run-" + String(++runSequence);
  // A futás a KANONIKUS útvonalat kapja (junction-feloldás), különben ugyanaz a
  // projekt két külön terminál-fakként és két `runs.json`-rekordként élne.
  const canonical = canonicalWorkspace(workspace);
  const cwd = canonical.length > 0 ? canonical : workspace;
  // Abszolút út: a PATH-feloldás a harness gyermekében MÉRTEN elbukhat (ENOENT).
  const shell = WINDOWS_SHELL;
  // `-NoExit -Command -` reads statements from stdin and keeps the session.
  const shellArgs = process.platform === "win32"
    ? ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command", "-"]
    : ["-i"];

  // spawn, not execFile: the terminal panel writes to the process's standard
  // input, which is what keeps the session interactive.
  //
  // `detached` on POSIX puts the shell in its own process GROUP, which is what
  // lets a stop signal reach the commands it started (`killRun`); on Windows it
  // would open a console window, and the tree is taken by `taskkill /T` instead.
  const child = spawn(shell, shellArgs, {
    cwd,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"]
  });

  const run = {
    id,
    workspace: cwd,
    // A létrehozó MUNKAMENET (a terminal tool `clientId` mezője). Üres, ha a
    // kérés nem hozta (régi kliens / a felhasználó a panelből indított terminált):
    // ilyenkor a korábbi, csak-munkaterület szerinti viselkedés érvényes.
    owner: typeof owner === "string" ? owner : "",
    command: command ?? "",
    label: command && command.length > 0 ? command : "shell",
    startedAt: new Date().toISOString(),
    output: "",
    // A kimenet lemezes tükre: ebből töltődik vissza a tartalom a következő
    // booton (lásd `runLogPath`).
    logFile: runLogPath(id, new Date().toISOString()),
    done: false,
    code: null,
    // Whether the child owns its process group (POSIX only); `killRun` needs it.
    detached: process.platform !== "win32",
    // Where the shell's own output starts; everything before it is the echoed
    // command, which the panel draws differently.
    promptAt: 0,
    child
  };

  child.stdout?.on("data", (chunk) => appendOutput(run, chunk.toString()));
  child.stderr?.on("data", (chunk) => appendOutput(run, chunk.toString()));
  // MÉRT HIBA (2026-12-01): a kezeletlen `error` esemény (pl. `spawn
  // powershell.exe ENOENT`) AZ EGÉSZ HARNESS-T megölte. Itt a futás hibaként zárul.
  child.on("error", (error) => {
    run.spawnFailed = true;
    run.done = true;
    run.code = null;
    appendOutput(run, "\r\n[hiba: a hej nem indithato: "
      + String(error && error.message ? error.message : error) + "]\r\n");
    run.pid = null;
    persistRuns();
  });
  child.on("close", (code) => {
    if (run.spawnFailed === true) {
      run.pid = null;
      persistRuns();
      return;
    }
    run.done = true;
    run.code = code;
    appendOutput(run, "\r\n[vege, kilepesi kod: " + String(code) + "]\r\n");
    run.pid = null;
    persistRuns();
    // A session that ended is removed after a short grace period, so the panel
    // can still read its last output — but not so long that a closed terminal
    // looks like it came back. `action=forget` removes one immediately.
    setTimeout(() => {
      if (RUNS.get(id) === run && run.forgotten !== true) RUNS.delete(id);
    }, 15000);
  });

  RUNS.set(id, run);
  // A pid azért kerül a rekordba, hogy a következő boot vissza tudja tölteni:
  // a panel-futás így akkor sem tűnik el a szem elől, ha a harness újraindul.
  run.pid = typeof child.pid === "number" ? child.pid : null;
  persistRuns();
  // Several terminals can run at once, so the history is deeper than a single
  // command's would need to be.
  if (RUNS.size > 24) {
    const oldest = [...RUNS.keys()][0];
    RUNS.delete(oldest);
  }

  // A command given at start-up is typed into the session, exactly as if the
  // user had written it, so the session then waits for the next one.
  if (typeof command === "string" && command.trim().length > 0) {
    setTimeout(() => {
      try {
        writeToRun(run, command + "\n");
      } catch { }
    }, 150);
  }
  return id;
}

/**
 * Write a line (or a multi-line block) to a session's input.
 *
 * Multi-line text is sent as it is: PowerShell reads statements line by line, so
 * a whole block can be pasted in at once, which is what makes multi-line
 * commands work.
 *
 * `promptAt`/`echoAt` mark the two boundaries the panel needs. `promptAt` is
 * where this write starts, so everything after it is the shell's fresh output.
 * `echoAt` is where that output starts, so everything between the two is the
 * line the shell echoed back — which the panel shows on its own, without
 * repeating the result.
 */
function writeToRun(run, text) {
  if (run.recovered === true) return { ok: false, error: "ez a futas egy korabbi bootbol maradt folyamat: a bemenete nem iranyithato (allitsd le, es indits ujat)" };
  if (run.done === true) return { ok: false, error: "a folyamat mar lezarult" };
  if (!run.child || !run.child.stdin) return { ok: false, error: "a folyamat bemenete nem iranyithato" };
  const payload = text.endsWith("\n") ? text : text + "\n";
  // MÉRT HIBA (2026-11-13): a felhasználó szerint „amit beírok, az elveszik".
  // A héj `-NoExit -Command -` módban CSŐVEZETÉKEN nem echo-zik, ezért a beírt
  // sor soha nem jelent meg a panelen. Ezért a host maga rajzolja ki a sort
  // (ugyanúgy, ahogy egy terminál tenne), a kimenet pedig utána jön.
  run.output += "\r\n> " + payload.replace(/\n$/u, "") + "\r\n";
  if (run.output.length > 200000) run.output = run.output.slice(-200000);
  // A beírt sor is a lemezes naplóba kerül, különben a visszatöltött terminál
  // kimenetéből hiányozna, hogy MIT futtatott a felhasználó.
  if (typeof run.logFile === "string" && run.logFile.length > 0) {
    try {
      appendFileSync(run.logFile, "\r\n> " + payload.replace(/\n$/u, "") + "\r\n", "utf8");
    } catch {
      /* nem állíthatja meg a beírást */
    }
  }
  run.promptAt = run.output.length;
  run.echoAt = null;
  run.child.stdin.write(payload);
  // A héj visszhangja aszinkron; a határt nem blokkolva jelöljük.
  const before = run.output.length;
  setTimeout(() => {
    if (run.echoAt === null && run.output.length > before) run.echoAt = before;
  }, 250);
  return { ok: true };
}

/**
 * The shell and its process TREE, deepest first.
 *
 * `taskkill /F /T` is what normally ends a run, and it does take `npm run dev`
 * and the dev server it starts. It cannot be the only answer, though: a native
 * child that was already re-parented when its parent died survives the tree walk,
 * and such an orphan keeps holding its port — the "stuck process I cannot stop"
 * this panel must never produce. Enumerating the descendants BEFORE the kill is
 * therefore what makes an explicit cleanup possible afterwards; the ids are
 * returned deepest-first so no parent is removed while its children still exist.
 * @param rootPid - the run's shell process id.
 * @returns descendant pids, deepest first (empty when the tree cannot be read).
 */
function descendantPids(rootPid) {
  if (process.platform !== "win32" || typeof rootPid !== "number") return [];
  try {
    const script = [
      "$all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId",
      `$root = ${rootPid}`,
      "$byParent = @{}",
      "foreach ($p in $all) { if (-not $byParent.ContainsKey([int]$p.ParentProcessId)) { $byParent[[int]$p.ParentProcessId] = @() }; $byParent[[int]$p.ParentProcessId] += [int]$p.ProcessId }",
      "$order = New-Object System.Collections.ArrayList",
      "function Walk($id) { foreach ($child in $byParent[$id]) { Walk $child; [void]$order.Add($child) } }",
      "Walk $root",
      "$order -join ','"
    ].join("; ");
    const result = spawnSync(WINDOWS_SHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000
    });
    const raw = String(result.stdout ?? "").trim();
    if (raw === "") return [];
    return raw.split(",").map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0);
  } catch {
    return [];
  }
}

/**
 * Stop one run: the shell AND whatever it started.
 *
 * Measured: `child.kill()` alone ends the shell and leaves the whole command
 * tree running — `npm run dev`, a webpack watcher, a `php artisan serve` keep
 * going and keep holding their port, which is exactly the "stuck process I cannot
 * stop" a terminal panel must not produce. `taskkill /F /T /PID` (Win32) and a
 * negative-pid signal to the detached process group (POSIX) take the children
 * with them. `detached` is false for a run that never owned its process group, so
 * a plain `kill` stays the fallback.
 *
 * The chosen strategy and the pids involved are recorded on `run.evidence` so the
 * host log and the check script can see WHICH stop was used instead of guessing.
 * @param run - the registry entry.
 * @returns null on success, or the failure text.
 */
/**
 * Egy KORÁBBI bootból maradt futás leállítása.
 *
 * Két eset: (1) a héj pid-je él; (2) a héj kilépett, de a `survivors` listán
 * szereplő gyerekek élnek (a `-NoExit` héj a szülő halálakor EOF-ot kap és
 * kilép, a `vite` viszont marad). A pid újrahasznosítható, ezért NEM elég a
 * `taskkill`: a parancssort is ellenőrizzük (CIM) — a héjnál `-NoExit`, a
 * túlélőknél a munkaterület útvonala —, és csak egyezés esetén lövünk. Ha már
 * nem egyezik, azt a pid-et kihagyjuk: az idegen folyamat életéhez nem nyúlunk.
 * @param run - a visszatöltött (recovered) futás rekordja.
 * @returns {string|null} hibaüzenet vagy null.
 */
function killRecoveredRun(run) {
  if (process.platform !== "win32") return "csak Windows alatt tamogatott";
  /** @type {{pid: number, needles: string[]}[]} */
  const targets = [];
  if (typeof run.pid === "number") targets.push({ pid: run.pid, needles: ["-NoExit"] });
  // A túlélőnél a tűk között ott van a `\<mappanév>\` szegmens is, mert a
  // folyamat a MEGINDÍTÁSKORI (junctionos) útvonalat hordozza a parancssorában.
  const survivorNeedles = workspaceNeedles(run.workspace);
  for (const pid of Array.isArray(run.survivors) ? run.survivors : []) {
    if (typeof pid === "number" && targets.some((entry) => entry.pid === pid) !== true) {
      targets.push({ pid, needles: survivorNeedles });
    }
  }
  if (targets.length === 0) return "a rekordnak nincs pid-je";
  const killed = [];
  const skipped = [];
  for (const target of targets) {
    if (isAlive(target.pid) !== true) continue;
    let commandLine = "";
    try {
      const probe = spawnSync(WINDOWS_SHELL, [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${target.pid}').CommandLine`
      ], { windowsHide: true, timeout: 8000, encoding: "utf8" });
      commandLine = String(probe.stdout ?? "");
    } catch {
      commandLine = "";
    }
    const matches = target.needles.some((needle) => needle.length > 0
      && commandLine.toLowerCase().includes(needle.toLowerCase()));
    if (matches !== true) {
      skipped.push(target.pid);
      continue;
    }
    const result = spawnSync("taskkill", ["/F", "/T", "/PID", String(target.pid)], { windowsHide: true, timeout: 10000 });
    run.evidence = { strategy: "recovered: verified taskkill /F /T", pid: target.pid, status: result.status };
    if (isAlive(target.pid) !== true) killed.push(target.pid);
    else skipped.push(target.pid);
  }
  const stillAlive = targets.filter((target) => isAlive(target.pid) === true).map((target) => target.pid);
  run.survivors = stillAlive;
  if (stillAlive.length > 0) {
    persistRuns();
    appendOutput(run, `\r\n[reszben leallitva: ${killed.join(", ") || "semmi"}; meg el: ${stillAlive.join(", ")}]\r\n`);
    return `a folyamat egy resze nem vette a leallitast (el: ${stillAlive.join(", ")})`;
  }
  run.done = true;
  run.code = 0;
  run.pid = null;
  appendOutput(run, `\r\n[leallitva: ${killed.join(", ") || "a folyamat mar nem elt"}]\r\n`);
  persistRuns();
  return null;
}

function killRun(run) {
  if (run?.recovered === true) return killRecoveredRun(run);
  const child = run?.child;
  if (child === undefined || child === null) return null;
  try {
    if (process.platform === "win32" && typeof child.pid === "number") {
      const descendants = descendantPids(child.pid);
      // /T takes the tree, /F makes it immediate: the shell has no console to
      // answer a graceful request in the first place.
      const result = spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
        windowsHide: true,
        timeout: 10000
      });
      // Anything that survived the walk (a re-parented orphan) is killed by pid.
      // A pid that is already gone makes taskkill report an error and changes
      // nothing, so this can be run unconditionally.
      const survivors = descendants.filter((pid) => isAlive(pid));
      for (const pid of survivors) {
        try {
          spawnSync("taskkill", ["/F", "/PID", String(pid)], { windowsHide: true, timeout: 5000 });
        } catch {
          // Best effort: the tree kill already reported its own result.
        }
      }
      run.evidence = {
        strategy: survivors.length > 0 ? "taskkill /F /T + orphan sweep" : "taskkill /F /T",
        pid: child.pid,
        descendants: descendants.length,
        orphans: survivors.length,
        status: result.status,
        stdout: String(result.stdout ?? "").trim().slice(0, 200),
        error: result.error === undefined || result.error === null ? null : String(result.error.message ?? result.error)
      };
      if (result.status === 0 || survivors.length > 0) return null;
      // A failing taskkill on a process that is already gone is success.
      if (isAlive(child.pid) !== true) return null;
    } else if (run.detached === true && typeof child.pid === "number") {
      process.kill(-child.pid, "SIGTERM");
      run.evidence = { strategy: "process-group SIGTERM", pid: child.pid };
      return null;
    }
  } catch (error) {
    run.evidence = { strategy: "fallback", error: String(error?.message ?? error) };
  }
  try {
    const killed = child.kill();
    run.evidence = Object.assign({ strategy: "child.kill" }, run.evidence ?? {}, { killed });
    return killed === false ? "a folyamat nem vette a leallitast" : null;
  } catch (error) {
    return String(error?.message ?? error);
  }
}

/**
 * Whether a process id is still there.
 * @param pid - the process id to test.
 * @returns true when the process exists.
 */
function isAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to another user.
    return error?.code === "EPERM";
  }
}

/** Serve the run-command routes. */
async function handleCmd(req, res, url) {
  try {
    const action = url.searchParams.get("action") ?? "list";
    const workspace = url.searchParams.get("workspace") ?? "";

    if (action === "list") {
      if (!workspace) {
        sendJson(res, { ok: false, error: "hianyzik a workspace parameter" });
        return;
      }
      sendJson(res, { ok: true, workspace, ...runnablesOf(workspace) });
      return;
    }

    if (action === "add" || action === "remove") {
      if (!workspace) {
        sendJson(res, { ok: false, error: "hianyzik a workspace parameter" });
        return;
      }
      const name = url.searchParams.get("name") ?? "";
      const command = url.searchParams.get("command") ?? "";
      // The label is what the quick-command button shows. Deriving it from the
      // first word alone made "npm run build" appear as "npm", which is
      // misleading, so the whole command is the label unless one is given.
      const label = url.searchParams.get("label") ?? command;
      const all = readRunnables();
      const list = Array.isArray(all[workspace]) ? all[workspace] : [];
      if (action === "add") {
        if (!name || !command) {
          sendJson(res, { ok: false, error: "hianyzik a name vagy a command parameter" });
          return;
        }
        const existing = list.filter((entry) => entry.id !== "custom:" + name);
        existing.push({ id: "custom:" + name, label, command, source: "custom" });
        all[workspace] = existing;
        const addFailure = writeRunnables(all);
        if (addFailure !== null) {
          sendJson(res, { ok: false, error: "a mentes nem sikerult: " + addFailure });
          return;
        }
        sendJson(res, { ok: true, workspace, ...runnablesOf(workspace) });
        return;
      }
      all[workspace] = list.filter((entry) => entry.id !== "custom:" + name);
      const failure = writeRunnables(all);
      if (failure !== null) {
        sendJson(res, { ok: false, error: "a mentes nem sikerult: " + failure });
        return;
      }
      sendJson(res, { ok: true, workspace, ...runnablesOf(workspace) });
      return;
    }

    if (action === "runs") {
      // Every known run with its output so far. The panel renders several
      // terminals at once and can be reopened or reloaded at any time, so the
      // list is the source of truth instead of whatever the page happened to
      // accumulate.
      const runs = [];
      for (const run of RUNS.values()) {
        // ÜRES, HALOTT terminál ne jelenjen meg „meglévő futásként": a
        // felhasználó jelezte (2026-11-14), hogy a panel a kiválasztott repóhoz
        // „behasalt egy üres terminált". Az ilyen rekordnak nincs parancsa,
        // nincs kimenete és nincs élő folyamata — semmit nem hordoz, viszont
        // úgy néz ki, mintha lenne ott egy terminál.
        const shellPid = typeof run.pid === "number" ? run.pid : (typeof run.child?.pid === "number" ? run.child.pid : null);
        const anyAlive = isAlive(shellPid) === true
          || (Array.isArray(run.survivors) && run.survivors.some((value) => isAlive(value) === true));
        const emptyShell = String(run.command ?? "").trim().length === 0
          && String(run.output ?? "").trim().length === 0
          && anyAlive !== true;
        if (emptyShell) continue;
        runs.push({
          id: run.id,
          workspace: run.workspace,
          command: run.command,
          label: run.label,
          startedAt: run.startedAt,
          done: run.done,
          // Van-e élő folyamat: a panel ebből tudja, hogy egy visszatöltött
          // rekordnál nincs mit „folytatni", csak újraindítani.
          alive: anyAlive,
          code: run.code,
          // `promptAt` and `echoAt` mark where the shell's own output starts and
          // where the echoed input line starts: the panel draws the echo as
          // input instead of repeating it as output.
          promptAt: run.promptAt,
          echoAt: run.echoAt === null || run.echoAt === undefined ? null : run.echoAt,
          length: run.output.length,
          // A korábbi bootból visszatöltött futás: a panel innen tudhatja, hogy
          // a bemenet nem irányítható, csak leállítható.
          recovered: run.recovered === true,
          external: run.external === true,
          output: run.output
        });
      }
      // KÍVÜL indított, de FUTÓ folyamatok is megjelennek: „ha fut egy dev
      // szerver, akkor látszania kell a DSH-ban” — függetlenül attól, hogy a
      // panel indította-e, és hány restart történt azóta.
      const knownPids = new Set(runs.flatMap((run) => [Number(run.id?.replace(/^ext-/u, "")) || -1]));
      const workspaces = [...new Set([...RUNS.values()].map((run) => run.workspace).filter((value) => typeof value === "string" && value.length > 0))];
      for (const layoutKey of Object.keys(readLayout())) workspaces.push(layoutKey);
      // NEM tesszük be a külső folyamatokat a terminál-listába.
      //
      // MIÉRT (2026-11-14, a felhasználó jelzése): a folyamatlistából felismert
      // folyamatokból „üres terminálok" lettek a panelen — nem olvasható a
      // kimenetük, nem irányítható a bemenetük, és a kiválasztott repó
      // könyvtárával jelentek meg. Ez teleszemetelte a felületet. A
      // `discoverExternalRuns()` megmarad a folyamat-őrhöz (leállítás), de a
      // TERMINÁL-lista kizárólag a panel által indított valódi futásokat
      // tartalmazza.
      sendJson(res, { ok: true, runs });
      return;
    }

    if (action === "run") {
      if (!workspace) {
        sendJson(res, { ok: false, error: "hianyzik a workspace parameter" });
        return;
      }
      // No command at all is valid: that is an EMPTY terminal, which is what the
      // panel's "+" needs.
      const command = url.searchParams.get("command") ?? "";
      sendJson(res, { ok: true, id: startRun(workspace, command) });
      return;
    }

    if (action === "output") {
      const id = url.searchParams.get("id") ?? "";
      const run = RUNS.get(id);
      if (run === undefined) {
        sendJson(res, { ok: false, error: "ismeretlen futas: " + id });
        return;
      }
      const since = Number(url.searchParams.get("since") ?? "0") || 0;
      sendJson(res, {
        ok: true,
        id: run.id,
        done: run.done,
        code: run.code,
        length: run.output.length,
        chunk: run.output.slice(since)
      });
      return;
    }

    if (action === "stdin") {
      // Send a line (or a whole multi-line block) to a live session's input.
      const id = url.searchParams.get("id") ?? "";
      const run = RUNS.get(id);
      if (run === undefined) {
        sendJson(res, { ok: false, error: "ismeretlen futas: " + id });
        return;
      }
      const data = url.searchParams.get("data") ?? "";
      sendJson(res, writeToRun(run, data));
      return;
    }

    if (action === "forget") {
      // Drop a run for good. Without this the panel's "clean up" and its
      // per-terminal close were undone by the next poll: a finished run stays in
      // the registry for a while so its last output can still be read, and the
      // poll brought it straight back.
      const id = url.searchParams.get("id") ?? "";
      const run = RUNS.get(id);
      if (run === undefined) {
        sendJson(res, { ok: true, forgotten: false });
        return;
      }
      // The whole tree, not just the shell: a forgotten terminal must not leave
      // the command it started holding a port.
      killRun(run);
      RUNS.delete(id);
      sendJson(res, { ok: true, forgotten: true });
      return;
    }

    if (action === "kill") {
      const id = url.searchParams.get("id") ?? "";
      const run = RUNS.get(id);
      if (run === undefined) {
        // Kívül indított (felfedezett) folyamat: `ext-<pid>` alakú azonosító.
        const external = externalDiscovery.runs.find((entry) => entry.id === id);
        if (external === undefined) {
          sendJson(res, { ok: false, error: "ismeretlen futas: " + id });
          return;
        }
        const externalFailure = killRecoveredRun(external);
        if (externalFailure === null) externalDiscovery = { at: 0, runs: [] };
        sendJson(res, externalFailure === null ? { ok: true, tree: true } : { ok: false, error: externalFailure });
        return;
      }
      const killFailure = killRun(run);
      sendJson(res, killFailure === null ? { ok: true, tree: true } : { ok: false, error: killFailure });
      return;
    }

    sendJson(res, { ok: false, error: "ismeretlen action: " + action });
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

// -------------------------------------------------------- remembered approvals

/**
 * Remembered approval types — the "ne kérdezze meg többször" mechanism.
 *
 * The built-in approval seam has exactly one grant: `allowed-once`. Every wider
 * retry therefore asks again, even when the user answered the very same question
 * a minute earlier. This half remembers a decision for one approval TYPE and
 * answers the `approval/request` waterfall itself, so a remembered type stops
 * prompting — while every other type keeps asking.
 *
 * What a "type" is, and why it is deliberately narrow:
 *
 *   * A sandbox escalation (`escalate sandbox to <mode>: <justification>`) is
 *     remembered per TARGET MODE. Widening the fence to `danger-full-access` is
 *     one decision whoever asks for it, so that type may be remembered for one
 *     tool or for every tool. A remembered `danger-full-access` never answers an
 *     `workspace-write` request: this is a remembered permission for one
 *     access type, NOT a blanket "no more approvals" switch.
 *   * Any other reason has no vocabulary to key on, so it is remembered for the
 *     exact tool and the exact reason text the user actually saw. A wider rule
 *     would grant more than the card ever showed.
 *
 * The document is a plain JSON file in the workspace's `state` directory, next
 * to the panel layout, so it is inspectable and deletable by hand.
 */

/** Path of the remembered-approval document: `state/approvals.json`. */
function approvalsPath() {
  return join(STATE_DIR, "approvals.json");
}

/** Document version, so a later shape change can migrate instead of guessing. */
const APPROVALS_VERSION = 1;

/** How many decisions the document keeps for inspection. */
const APPROVAL_LOG_LIMIT = 60;

/** Human labels for the sandbox modes an escalation can target. */
const SANDBOX_MODE_LABELS = {
  "read-only": { hu: "csak olvasás (read-only)", en: "read-only" },
  "workspace-write": { hu: "munkaterület-írás (workspace-write)", en: "workspace write" },
  "danger-full-access": { hu: "teljes hozzáférés (danger-full-access)", en: "full access (danger-full-access)" }
};

/**
 * Rule scopes: what one remembered answer actually covers.
 *
 *   * `session` — the same approval type, for the asking session, in host memory
 *     only. This is the answer to "widen my fence for THIS conversation, not for
 *     ever": the grant is gone when the host process ends.
 *   * `tool` / `all` — the durable, type-wide forms (one tool, or every tool).
 *   * `path-dir` / `path-file` — the durable, location-narrow form: the same
 *     approval type, but only while the asking tool call touches that folder (or
 *     that exact file).
 */
const APPROVAL_SCOPES = ["session", "tool", "all", "path-dir", "path-file"];

/**
 * Argument names carrying a filesystem target, in the order they are trusted.
 *
 * The approval request itself has no path field: the asker sends a tool name, an
 * optional call id and a prose reason, so the ONLY machine-readable location is
 * the tool call's own arguments (logged as the `tool/call` event). A sandbox
 * escalation carries the model's justification, not the path, which is why a
 * path-scoped grant has to be matched against the call arguments instead.
 */
const APPROVAL_PATH_KEYS = ["file_path", "path", "filePath", "target_file", "notebook_path", "directory", "dir"];

/** Separator used when comparing two normalized paths. */
const APPROVAL_PATH_SEPARATOR = process.platform === "win32" ? "\\" : "/";

/**
 * Normalize one path for COMPARISON (never for display).
 *
 * `resolve` makes both sides of a comparison independent of how the model spelled
 * the path (relative vs absolute); Windows compares case-insensitively and
 * accepts both separators, so the key is lower-cased and separator-normalized
 * there. A trailing separator never matters: "C:\a\b\" is the folder "C:\a\b".
 *
 * @param value - the raw path as it appears in a rule or a tool call.
 * @returns the comparison key, or null when the value names nothing usable.
 */
function approvalPathKey(value) {
  const text = String(value ?? "").trim();
  if (text === "") return null;
  let resolved;
  try {
    resolved = resolve(text);
  } catch {
    return null;
  }
  if (process.platform === "win32") resolved = resolved.replace(/\//gu, "\\");
  resolved = resolved.replace(/[\\/]+$/u, "");
  if (resolved === "") return null;
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Whether one granted path covers the requested one. Fail-closed: a comparison
 * key that is missing on either side matches NOTHING, so a rule stored for a
 * path we can no longer parse can never answer a request.
 *
 * @param scopeKey - the rule's normalized path.
 * @param requestKey - the request's normalized path.
 * @param kind - `"dir"` (the whole subtree) or `"file"` (that one file).
 */
function approvalPathWithin(scopeKey, requestKey, kind) {
  if (scopeKey === null || scopeKey === undefined) return false;
  if (requestKey === null || requestKey === undefined) return false;
  if (kind === "file") return scopeKey === requestKey;
  if (requestKey === scopeKey) return true;
  const prefix = scopeKey.endsWith(APPROVAL_PATH_SEPARATOR) ? scopeKey : scopeKey + APPROVAL_PATH_SEPARATOR;
  return requestKey.startsWith(prefix);
}

/**
 * The path a pending approval is about, read from the tool call it belongs to.
 *
 * The approval request hands over the agent and the call id, and the agent's
 * session log holds the `tool/call` event with the exact arguments — so the host
 * derives the path from the SAME data the model produced, never from whatever the
 * browser claims. The arguments are usually a raw JSON string (as the model
 * emitted them) but a normalized object is accepted too.
 *
 * @param request - the `approval/request` payload ({agent, toolName, callId, reason}).
 * @returns the argument value naming a path, or null when the call has none.
 */
function approvalPathOf(request) {
  try {
    const session = request?.agent?.session;
    const callId = request?.callId;
    if (session === undefined || session === null) return null;
    if (typeof callId !== "string" || callId === "") return null;
    if (typeof session.eventAt !== "function") return null;
    const end = Number(session.seq);
    if (!Number.isSafeInteger(end) || end < 0) return null;
    for (let index = end - 1; index >= 0; index -= 1) {
      const event = session.eventAt(index);
      if (event === null || event === undefined || event.type !== "tool/call") continue;
      const data = event.data ?? {};
      if (data.callId !== callId) continue;
      let args = data.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          return null;
        }
      }
      if (args === null || typeof args !== "object") return null;
      for (const key of APPROVAL_PATH_KEYS) {
        const value = args[key];
        if (typeof value === "string" && value.trim() !== "") return value.trim();
      }
      return null;
    }
  } catch {
    // A session whose log cannot be read simply contributes no path: every
    // path-scoped rule then stops matching, which is the fail-closed direction.
  }
  return null;
}

/**
 * Session-scoped grants, in host memory: `sessionId -> rules[]`.
 *
 * Deliberately NOT persisted. "For this session" means exactly that: the grant
 * dies with the host process (and is not inherited by a new conversation), so a
 * remembered session scope can never quietly become a durable permission.
 */
const sessionApprovalRules = new Map();

/** The session-scoped rules of one asking session (never null). */
function sessionRulesOf(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") return [];
  const rules = sessionApprovalRules.get(sessionId);
  return Array.isArray(rules) ? rules : [];
}

/** Every session-scoped rule of every live session, for the permissions panel. */
function allSessionRules() {
  const collected = [];
  for (const rules of sessionApprovalRules.values()) collected.push(...rules);
  return collected;
}

/** Remove one session-scoped rule by id; returns the removed rule or null. */
function forgetSessionRule(id) {
  for (const [sessionId, rules] of sessionApprovalRules) {
    const index = rules.findIndex((rule) => rule.id === id);
    if (index < 0) continue;
    const removed = rules[index];
    rules.splice(index, 1);
    if (rules.length === 0) sessionApprovalRules.delete(sessionId);
    return removed;
  }
  return null;
}

/** An empty, valid approval document. */
function emptyApprovals() {
  return { version: APPROVALS_VERSION, rules: [], log: [] };
}

/** Whether one stored entry is a rule this module can match and display. */
function isApprovalRule(rule) {
  if (rule === null || typeof rule !== "object") return false;
  if (typeof rule.id !== "string" || typeof rule.key !== "string") return false;
  if (typeof rule.kind !== "string" || typeof rule.target !== "string") return false;
  if (!(rule.tools === null || Array.isArray(rule.tools))) return false;
  // The location narrowing is optional; when it IS present it must be complete,
  // because a half-read path scope would match either everything or nothing.
  if (rule.pathScope === undefined || rule.pathScope === null) return true;
  return typeof rule.pathScope === "string" && rule.pathScope !== ""
    && (rule.pathKind === "dir" || rule.pathKind === "file");
}

/** Read the remembered approvals; an unreadable file is an empty document. */
function readApprovals() {
  try {
    const parsed = JSON.parse(readFileSync(approvalsPath(), "utf8"));
    if (parsed === null || typeof parsed !== "object") return emptyApprovals();
    return {
      version: APPROVALS_VERSION,
      rules: Array.isArray(parsed.rules) ? parsed.rules.filter(isApprovalRule) : [],
      log: Array.isArray(parsed.log) ? parsed.log.slice(0, APPROVAL_LOG_LIMIT) : []
    };
  } catch {
    return emptyApprovals();
  }
}

/**
 * Write the document through a temporary file, so a crash mid-write cannot
 * leave a half-written rule list that fail-closed matching would then misread.
 * @returns the failure message, or null when the write landed.
 */
function writeApprovals(document) {
  try {
    const target = approvalsPath();
    const temporary = `${target}.tmp`;
    mkdirSync(join(STATE_DIR), { recursive: true });
    writeFileSync(temporary, JSON.stringify(document, null, 2), "utf8");
    renameSync(temporary, target);
    return null;
  } catch (error) {
    return String(error?.message ?? error);
  }
}

/** Collapse a free-form reason into a comparable one-line signature. */
function reasonSignature(reason) {
  return String(reason ?? "").replace(/\s+/gu, " ").trim().slice(0, 400);
}

/**
 * Derive the approval TYPE of one request from what the asker actually sent.
 *
 * @param toolName - tool whose operation needs the decision.
 * @param reason - the asker's explanation (the only vocabulary a request has).
 * @returns the type: its key for matching, both labels, and which scopes the
 *   approval card may offer for it.
 */
function approvalTypeOf(toolName, reason) {
  const text = reasonSignature(reason);
  const escalation = /^escalate sandbox to ([A-Za-z0-9_-]+):\s*([\s\S]*)$/u.exec(text);
  if (escalation !== null) {
    const target = escalation[1];
    const label = SANDBOX_MODE_LABELS[target] ?? { hu: target, en: target };
    return {
      kind: "sandbox-escalation",
      target,
      key: `sandbox-escalation|${target}`,
      labelHu: label.hu,
      labelEn: label.en,
      justification: escalation[2].trim(),
      // A widened fence is one decision with a real vocabulary, so it may be
      // remembered for the session, for one tool, for every tool, or for one
      // folder — the widest-to-narrowest ladder the card offers.
      scopes: ["session", "tool", "all", "path-dir", "path-file"]
    };
  }
  return {
    kind: "reason",
    target: text,
    key: `reason|${text}`,
    labelHu: text === "" ? "(nincs megadott indok)" : text.slice(0, 180),
    labelEn: text === "" ? "(no reason given)" : text.slice(0, 180),
    justification: "",
    // Without a vocabulary there is nothing to widen safely: the exact reason
    // text stays the target, so every offered scope is still one exact question.
    scopes: ["session", "tool", "path-dir", "path-file"]
  };
}

/** Whether one rule's tool scope covers the asking tool. */
function ruleCoversTool(rule, toolName) {
  if (!Array.isArray(rule.tools) || rule.tools.length === 0) return true;
  return rule.tools.includes(toolName);
}

/**
 * Whether one rule's location scope covers the path the request is about.
 * A rule without a location scope answers wherever the path goes (the old
 * behaviour); a rule WITH one answers only inside its folder, or exactly its
 * file — and never answers a request that has no path at all.
 */
function ruleCoversPath(rule, requestPath) {
  const scope = typeof rule.pathScope === "string" && rule.pathScope !== "" ? rule.pathScope : null;
  if (scope === null) return true;
  return approvalPathWithin(
    approvalPathKey(scope),
    approvalPathKey(requestPath),
    rule.pathKind === "file" ? "file" : "dir"
  );
}

/**
 * The remembered rule that already answers this request, or null. Fail-closed:
 * an unknown kind or target never matches, a rule that only covers one tool does
 * not answer another tool's request, and a path-scoped rule answers only a
 * request whose own call arguments point inside its path.
 *
 * @param rules - the candidate rules (durable document rules or session rules).
 * @param toolName - the asking tool.
 * @param reason - the prose the asker sent.
 * @param requestPath - the path derived from the pending tool call, when the
 *   caller has one (`approvalPathOf`).
 */
function findApprovalRule(rules, toolName, reason, requestPath) {
  const type = approvalTypeOf(toolName, reason);
  const path = requestPath === undefined ? null : requestPath;
  for (const rule of rules) {
    if (rule.kind !== type.kind || rule.target !== type.target) continue;
    if (!ruleCoversTool(rule, toolName)) continue;
    if (!ruleCoversPath(rule, path)) continue;
    return rule;
  }
  return null;
}

/** One new rule id; readable and unique enough for a local document. */
function newApprovalRuleId() {
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Append one audit line to the document's bounded log. */
function appendApprovalLog(document, entry) {
  document.log.unshift(entry);
  if (document.log.length > APPROVAL_LOG_LIMIT) document.log.length = APPROVAL_LOG_LIMIT;
}

/** The same tool scope, expressed for storage (null means "every tool"). */
function approvalToolsFor(scope, toolName) {
  return scope === "all" ? null : [toolName];
}

/**
 * The scope the browser asked for, narrowed to what this type may actually offer.
 * An unknown or unavailable scope falls back to the per-tool rule the card has
 * always offered — never to a wider one.
 */
function normalizedApprovalScope(rawScope, type) {
  const wanted = APPROVAL_SCOPES.includes(rawScope) ? rawScope : "tool";
  return type.scopes.includes(wanted) ? wanted : "tool";
}

/** The location a path scope narrows to: the file itself, or its folder. */
function approvalPathScopeOf(scope, rawPath) {
  const text = String(rawPath ?? "").trim();
  if (approvalPathKey(text) === null) return null;
  let absolute;
  try {
    absolute = resolve(text);
  } catch {
    return null;
  }
  if (scope === "path-file") return { path: absolute, kind: "file" };
  // The folder of the file the call names. A bare root ("C:\") stays itself.
  const cut = Math.max(absolute.lastIndexOf("\\"), absolute.lastIndexOf("/"));
  const folder = cut <= 0 ? absolute : absolute.slice(0, cut);
  return { path: folder, kind: "dir" };
}

/** One human label for the log line of a stored grant. */
function approvalScopeLabel(scope, toolName, location) {
  if (scope === "all") return "minden eszköz";
  if (scope === "session") return `${toolName}, munkamenetre`;
  if (location !== null && location !== undefined) return `${toolName}, ${location}`;
  if (scope === "path-dir") return `${toolName}, mappa`;
  if (scope === "path-file") return `${toolName}, fájl`;
  return toolName;
}

/**
 * Whether one stored rule is the same grant as what is being remembered now.
 * Identity is the type plus everything that narrows it: the tool set, the
 * location scope, and (for session grants) the session it was given to.
 *
 * @param rule - the candidate already in the store.
 * @param type - the derived approval type.
 * @param tools - the tool set about to be stored (null = every tool).
 * @param sessionId - the session for a session grant, `""` for a durable one.
 * @param location - `{path, kind}` for a path grant, null otherwise.
 */
function sameApprovalGrant(rule, type, tools, sessionId, location) {
  if (rule.key !== type.key) return false;
  if (JSON.stringify(rule.tools ?? null) !== JSON.stringify(tools)) return false;
  if (String(rule.sessionId ?? "") !== sessionId) return false;
  const ruleScope = typeof rule.pathScope === "string" && rule.pathScope !== "" ? rule.pathScope : null;
  if (location === null) return ruleScope === null;
  if (ruleScope === null) return false;
  if ((rule.pathKind === "file" ? "file" : "dir") !== location.kind) return false;
  return approvalPathKey(ruleScope) === approvalPathKey(location.path);
}

/** The rules as the browser sees them: this host process's session grants first. */
function visibleApprovalRules(document) {
  return [...allSessionRules(), ...(document === null ? [] : document.rules)];
}

/** Read, mutate, write — the three steps every route performs. */
function updateApprovals(mutate) {
  const document = readApprovals();
  mutate(document);
  return { document, error: writeApprovals(document) };
}

/** The type as the browser needs it: no storage fields, both labels. */
function describeApprovalType(type) {
  return {
    kind: type.kind,
    target: type.target,
    key: type.key,
    labelHu: type.labelHu,
    labelEn: type.labelEn,
    justification: type.justification,
    scopes: type.scopes
  };
}

/** Read one JSON request body, bounded so a broken client cannot balloon. */
function readJsonBody(req, limit, done) {
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > limit) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    try {
      done(null, JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch (error) {
      done(error, null);
    }
  });
  req.on("error", (error) => done(error, null));
}

/**
 * The approval store's one route: read the rules, or act on them.
 *
 * Every write answers with the resulting rule list, so the panel renders what
 * the host stored instead of what it hoped it stored.
 */
function handleApprovals(req, res, url) {
  if (String(req.method ?? "GET").toUpperCase() === "GET") {
    const toolName = url.searchParams.get("toolName") ?? "";
    const reason = url.searchParams.get("reason") ?? "";
    const requestPath = url.searchParams.get("path") ?? "";
    const document = readApprovals();
    const rules = visibleApprovalRules(document);
    sendJson(res, {
      ok: true,
      rules,
      log: document.log.slice(0, 25),
      type: toolName === "" ? null : describeApprovalType(approvalTypeOf(toolName, reason)),
      covered: toolName !== "" && findApprovalRule(rules, toolName, reason, requestPath === "" ? null : requestPath) !== null
    });
    return;
  }

  readJsonBody(req, 64 * 1024, (error, body) => {
    if (error !== null) {
      sendJson(res, { ok: false, error: "a keres test nem ertelmezheto JSON-kent" });
      return;
    }
    const action = String(body?.action ?? "");
    const at = new Date().toISOString();

    if (action === "remember") {
      const toolName = typeof body?.toolName === "string" ? body.toolName : "";
      if (toolName === "") {
        sendJson(res, { ok: false, error: "hianyzik a toolName" });
        return;
      }
      const reason = typeof body?.reason === "string" ? body.reason : "";
      const type = approvalTypeOf(toolName, reason);
      // Only a scope this type really offers may be stored; anything else
      // degrades to the per-tool rule, never to a wider grant.
      const scope = normalizedApprovalScope(String(body?.scope ?? ""), type);
      const tools = approvalToolsFor(scope, toolName);
      const sessionId = scope === "session" && typeof body?.session === "string" ? body.session : "";

      let location = null;
      if (scope === "path-dir" || scope === "path-file") {
        location = approvalPathScopeOf(scope, body?.path);
        if (location === null) {
          sendJson(res, { ok: false, error: "a mappa/fajl hatokorhoz ervenyes path kell" });
          return;
        }
      }

      // A session grant never touches the file: it lives in host memory for as
      // long as this process serves that session.
      if (scope === "session") {
        if (sessionId === "") {
          sendJson(res, { ok: false, error: "a munkamenet-hatokorhoz hianyzik a session" });
          return;
        }
        const rules = sessionApprovalRules.get(sessionId) ?? [];
        const existing = rules.find((rule) => sameApprovalGrant(rule, type, tools, sessionId, null));
        let stored = existing ?? null;
        if (existing === undefined) {
          stored = {
            id: newApprovalRuleId(),
            key: type.key,
            kind: type.kind,
            target: type.target,
            tools,
            labelHu: type.labelHu,
            labelEn: type.labelEn,
            note: type.justification,
            createdAt: at,
            updatedAt: at,
            hits: 0,
            sessionScoped: true,
            sessionId
          };
          rules.unshift(stored);
          sessionApprovalRules.set(sessionId, rules);
        } else {
          existing.labelHu = type.labelHu;
          existing.labelEn = type.labelEn;
          if (type.justification !== "") existing.note = type.justification;
          existing.updatedAt = at;
        }
        appendClientLog(`approval remembered for the session: ${type.key} (${toolName})`);
        sendJson(res, { ok: true, error: null, rule: stored, rules: visibleApprovalRules(readApprovals()) });
        return;
      }

      let stored = null;
      const result = updateApprovals((document) => {
        const existing = document.rules.find((rule) => sameApprovalGrant(rule, type, tools, "", location));
        if (existing !== undefined) {
          existing.labelHu = type.labelHu;
          existing.labelEn = type.labelEn;
          if (type.justification !== "") existing.note = type.justification;
          existing.updatedAt = at;
          stored = existing;
          appendApprovalLog(document, { at, event: "remember-again", key: type.key, toolName, scope, label: type.labelHu });
          return;
        }
        const rule = {
          id: newApprovalRuleId(),
          key: type.key,
          kind: type.kind,
          target: type.target,
          tools,
          labelHu: type.labelHu,
          labelEn: type.labelEn,
          note: type.justification,
          createdAt: at,
          updatedAt: at,
          hits: 0,
          ...location === null ? {} : { pathScope: location.path, pathKind: location.kind }
        };
        document.rules.unshift(rule);
        appendApprovalLog(document, { at, event: "remember", key: type.key, toolName, scope, label: type.labelHu });
        stored = rule;
      });
      appendClientLog(`approval remembered: ${type.key} (${approvalScopeLabel(scope, toolName, location === null ? null : `${location.kind}: ${location.path}`)})`
        + (result.error === null ? "" : `, write failed: ${result.error}`));
      sendJson(res, {
        ok: result.error === null,
        error: result.error,
        rule: stored,
        rules: visibleApprovalRules(result.document)
      });
      return;
    }

    if (action === "forget") {
      const id = typeof body?.id === "string" ? body.id : "";
      const fromSession = forgetSessionRule(id);
      if (fromSession !== null) {
        appendClientLog(`session approval rule revoked: ${fromSession.key}`);
        sendJson(res, { ok: true, error: null, rules: visibleApprovalRules(readApprovals()) });
        return;
      }
      let removed = null;
      const result = updateApprovals((document) => {
        removed = document.rules.find((rule) => rule.id === id) ?? null;
        document.rules = document.rules.filter((rule) => rule.id !== id);
        if (removed !== null) appendApprovalLog(document, { at, event: "forget", key: removed.key, label: removed.labelHu });
      });
      appendClientLog(`approval rule revoked: ${removed === null ? id : removed.key}`);
      sendJson(res, { ok: result.error === null, error: result.error, rules: visibleApprovalRules(result.document) });
      return;
    }

    if (action === "clear" || action === "clear-log") {
      if (action === "clear") sessionApprovalRules.clear();
      const result = updateApprovals((document) => {
        if (action === "clear") {
          const count = document.rules.length;
          document.rules = [];
          appendApprovalLog(document, { at, event: "clear", label: `${count} szabály törölve` });
          return;
        }
        document.log = [];
      });
      sendJson(res, {
        ok: result.error === null,
        error: result.error,
        rules: visibleApprovalRules(result.document),
        log: result.document.log
      });
      return;
    }

    sendJson(res, { ok: false, error: `ismeretlen muvelet: ${action}` });
  });
}

/**
 * Answer a remembered approval type on the host, before the browser is asked.
 *
 * `prepend` is load-bearing: the browser's answerer is the Remote forwarder,
 * which registers when its own plugin loads — earlier than this one. Without
 * prepending, the page would already be showing the prompt by the time this
 * listener ran, and the remembered type would prompt again.
 *
 * Only `allowed-once` is a legal outcome, so a remembered rule answers exactly
 * like a user pressing the button, and every other outcome path (an aborted
 * request, a `never` policy) is left untouched: the policy check happens in the
 * approval service BEFORE the waterfall, so a session with approvals disabled
 * still rejects instead of silently auto-allowing.
 *
 * Two stores are consulted, narrowest first:
 *
 *   1. the asking session's own grants (host memory) — answered without touching
 *      the disk, because a session grant is not a record, just a live consent;
 *   2. the durable document (`state/approvals.json`), where a path-scoped rule
 *      only answers when the pending call's own arguments point inside its path.
 */
function installApprovalAnswerer(ctx) {
  return ctx.on("approval/request", function (request, next) {
    try {
      const toolName = typeof request?.toolName === "string" ? request.toolName : "";
      const reason = typeof request?.reason === "string" ? request.reason : "";
      const toolPath = approvalPathOf(request);
      const sessionId = typeof request?.agent?.session?.id === "string" ? request.agent.session.id : "";

      const sessionRule = findApprovalRule(sessionRulesOf(sessionId), toolName, reason, toolPath);
      if (sessionRule !== null) {
        sessionRule.hits = (Number(sessionRule.hits) || 0) + 1;
        sessionRule.lastUsedAt = new Date().toISOString();
        appendClientLog(`approval auto-allowed for the session: ${sessionRule.key} (${toolName})`);
        return "allowed-once";
      }

      const document = readApprovals();
      const rule = findApprovalRule(document.rules, toolName, reason, toolPath);
      if (rule === null) return next();
      rule.hits = (Number(rule.hits) || 0) + 1;
      rule.lastUsedAt = new Date().toISOString();
      appendApprovalLog(document, {
        at: rule.lastUsedAt,
        event: "auto-allowed",
        key: rule.key,
        toolName,
        label: rule.labelHu,
        scope: Array.isArray(rule.tools) ? rule.tools.join(", ") : "minden eszköz"
      });
      const failure = writeApprovals(document);
      appendClientLog(`approval auto-allowed: ${rule.key} (${toolName})`
        + (failure === null ? "" : `, write failed: ${failure}`));
      return "allowed-once";
    } catch (error) {
      // A broken answerer must never answer for the user: fall through to the
      // built-in chain, which asks the browser.
      appendClientLog(`remembered-approval answerer failed: ${String(error?.stack ?? error)}`);
      return next();
    }
  }, { prepend: true });
}

// ------------------------------------------------------------------ usage

/**
 * Token and cost usage from the durable session logs.
 *
 * Why the host owns this: a real "30-day cost" is not a number the browser can
 * compute. It needs every request's token usage, the model that served it, and
 * the rate that applied at that moment (DeepSeek bills input cache hits, input
 * cache misses and output separately, at DOUBLE the price during peak hours),
 * and all of that lives in the session logs under DSH_HOME.
 *
 * The logs are append-only zstd streams: each append is its own frame, so they
 * are decompressed frame by frame rather than in one shot (a single-frame
 * reader returns only the session header — which is exactly how a "30-day"
 * figure would silently come out as zero).
 */

/**
 * Official DeepSeek list prices, USD per 1M tokens, peak and off-peak.
 *
 * PEAK is a non-holiday weekday in the two windows below; every other instant
 * — the whole weekend, and every Chinese public holiday — is off-peak at half
 * the peak rate. Weekends that the Chinese calendar turns into working days
 * (调休) are billed off-peak as well, so the weekend rule needs no exception.
 */
const PEAK_WINDOWS_UTC = [[1, 4], [6, 10]];

/** Offset of the Chinese public-holiday calendar from UTC, in minutes. */
const BEIJING_OFFSET_MINUTES = 8 * 60;

/**
 * Chinese public holidays, as BEIJING calendar dates, straight from the State
 * Council notice for 2026 ("Notice ... on Arrangements for Several Public
 * Holidays in 2026", Guo Ban Fa Ming Dian [2025] No. 7): New Year 1/1-3, Spring
 * Festival 2/15-23, Qingming 4/4-6, Labor Day 5/1-5, Dragon Boat 6/19-21,
 * Mid-Autumn 9/25-27, National Day 10/1-7.
 *
 * The provider bills these days off-peak, so pricing without them over-counts
 * every holiday request by a factor of two. The list must be refreshed when the
 * next year's notice is published: {@link holidaysCovered} reports the years the
 * table knows, and an uncovered year simply prices its holidays as peak days.
 */
const CHINESE_HOLIDAYS = (() => {
  const days = new Set();
  const spread = (year, month, from, to) => {
    for (let day = from; day <= to; day += 1) {
      days.add(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    }
  };
  spread(2026, 1, 1, 3);
  spread(2026, 2, 15, 23);
  spread(2026, 4, 4, 6);
  spread(2026, 5, 1, 5);
  spread(2026, 6, 19, 21);
  spread(2026, 9, 25, 27);
  spread(2026, 10, 1, 7);
  return days;
})();

/** Beijing calendar date of an instant (`YYYY-MM-DD`). */
function beijingDay(time) {
  return new Date(time + BEIJING_OFFSET_MINUTES * 60000).toISOString().slice(0, 10);
}

/** Whether an instant falls on a Chinese public holiday (Beijing calendar). */
function isChineseHoliday(time) {
  return CHINESE_HOLIDAYS.has(beijingDay(time));
}

/** The years the holiday table covers, for the diagnostics and the checks. */
function holidaysCovered() {
  const years = new Set();
  for (const day of CHINESE_HOLIDAYS) years.add(day.slice(0, 4));
  return [...years].sort();
}

/**
 * Official DeepSeek list prices, USD per 1M tokens, peak and off-peak.
 *
 * `deepseek-flash` serves the retired `deepseek-v4-flash` and
 * `deepseek-v4-flash-vision-exp` names (the provider bills them at the Flash
 * price), so those map to the same numbers.
 */
const MODEL_PRICES = {
  "deepseek-flash": { hitPeak: 0.006, hitOff: 0.003, missPeak: 0.3, missOff: 0.15, outPeak: 1.2, outOff: 0.6 },
  "deepseek-v4-flash": { hitPeak: 0.006, hitOff: 0.003, missPeak: 0.3, missOff: 0.15, outPeak: 1.2, outOff: 0.6 },
  "deepseek-v4-flash-vision-exp": { hitPeak: 0.006, hitOff: 0.003, missPeak: 0.3, missOff: 0.15, outPeak: 1.2, outOff: 0.6 },
  "deepseek-v4-pro": { hitPeak: 0.044, hitOff: 0.022, missPeak: 1.32, missOff: 0.66, outPeak: 3.96, outOff: 1.98 },
  // Legacy routes, kept so an older session log still prices sensibly.
  "deepseek-chat": { hitPeak: 0.07, hitOff: 0.035, missPeak: 0.27, missOff: 0.135, outPeak: 1.1, outOff: 0.55 },
  "deepseek-reasoner": { hitPeak: 0.14, hitOff: 0.07, missPeak: 0.55, missOff: 0.275, outPeak: 2.19, outOff: 1.095 },
  // SZINGAPÚR (ap-southeast-1) — "International" listaarak [D 2026-10-13].
  // Az elso 1M token/modeLL INGYENES (90 nap, csak Szingapur), ezt a
  // scanUsage kulon szamolja el (SG_FREE_TOKENS_PER_MODEL).
  "alibaba-intl/qwen3.8-flash": { hitPeak: 0.015, hitOff: 0.015, missPeak: 0.15, missOff: 0.15, outPeak: 0.47, outOff: 0.47 },
  "alibaba-intl/qwen3.8-max": { hitPeak: 0.2, hitOff: 0.2, missPeak: 2.0, missOff: 2.0, outPeak: 6.0, outOff: 6.0 },
  "alibaba-intl/qwen3.7-plus": { hitPeak: 0.04, hitOff: 0.04, missPeak: 0.4, missOff: 0.4, outPeak: 1.6, outOff: 1.6 },
  "alibaba-intl/qwen3.7-flash": { hitPeak: 0.003, hitOff: 0.003, missPeak: 0.03, missOff: 0.03, outPeak: 0.13, outOff: 0.13 },
  "alibaba-intl/qwen3.5-flash": { hitPeak: 0.01, hitOff: 0.01, missPeak: 0.1, missOff: 0.1, outPeak: 0.4, outOff: 0.4 },
  "alibaba-intl/qwen3-coder": { hitPeak: 0.03, hitOff: 0.03, missPeak: 0.3, missOff: 0.3, outPeak: 1.5, outOff: 1.5 },
  // Ismeretlen szingapuri modell: a qwen3.8-flash International ara az alap.
  "alibaba-intl/": { hitPeak: 0.015, hitOff: 0.015, missPeak: 0.15, missOff: 0.15, outPeak: 0.47, outOff: 0.47 },
  // Alibaba Model Studio EU (Frankfurt) listaarak [D 2026-10-13], USD / 1M token.
  // LAPOS arak: a Peak/Off mezok egyszinuek (a DeepSeek-fajta napi csucs-ablak
  // nem letteznek). A kulcsok PROVIDER-elotaggesek, mert ugyanaz az id a
  // szallitotol fuggoen lehet ingyenes (NVIDIA kimi-k3) es fizetosek
  // (Alibaba kimi-k3) — a provdert a session-log `source.provider` adja.
  // JAVITVA (2026-10-14): a korabbi "qwen3.8" kulcs substringkent a fizetosek
  // qwen3.8-flash/max-at ingyenesnek minositette; szukul a "qwen3.8-27b"-re
  // (OpenRouter/Groq :free cel), es a fizetosek sorok ELOLE kerulnek.
  "alibaba/qwen3.8-flash": { hitPeak: 0.0113, hitOff: 0.0113, missPeak: 0.113, missOff: 0.113, outPeak: 0.382, outOff: 0.382 },
  "alibaba/qwen3.8-max": { hitPeak: 0.165, hitOff: 0.165, missPeak: 1.65, missOff: 1.65, outPeak: 4.951, outOff: 4.951 },
  "alibaba/qwen3.7-plus": { hitPeak: 0.0276, hitOff: 0.0276, missPeak: 0.276, missOff: 0.276, outPeak: 1.101, outOff: 1.101 },
  "alibaba/qwen3.7-flash": { hitPeak: 0.0028, hitOff: 0.0028, missPeak: 0.028, missOff: 0.028, outPeak: 0.11, outOff: 0.11 },
  "alibaba/qwen3-coder": { hitPeak: 0.0144, hitOff: 0.0144, missPeak: 0.144, missOff: 0.144, outPeak: 0.574, outOff: 0.574 },
  // Ismeretlen alibaba modell (kimi/glm/vl/...): a flash ar a konzervativ
  // belepteto alap — igy sosem a deepseek-flash fallbackre esnek.
  "alibaba/": { hitPeak: 0.0113, hitOff: 0.0113, missPeak: 0.113, missOff: 0.113, outPeak: 0.382, outOff: 0.382 },
  // A helyi fallback-lanc route-jai: ezek INGYENESEK (Groq / NVIDIA NIM /
  // OpenRouter :free szint), ezert 0 arral kell szerepelniuk. Enelkul az
  // ismeretlen modell a Flash arat kapna, es a megtakaritas-szamitas
  // ertelmetlen lenne (0-t mutatna, holott a munka ingyen ment at).
  // A `worker` a proxy virtualis modellje; a tobbi a lanc tagjai, ha
  // kozvetlenul (proxy nelkul) valasztod oket.
  "worker": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "nemotron": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "gpt-oss": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "qwen3.8-27b": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "gemini": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "gemma": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "kimi": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "llama": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 },
  "mistral": { hitPeak: 0, hitOff: 0, missPeak: 0, missOff: 0, outPeak: 0, outOff: 0 }
};

/** The price row a model id is billed with; unknown models fall back to Flash. */
function modelPrices(model) {
  if (typeof model === "string") {
    const lower = model.toLowerCase();
    for (const key of Object.keys(MODEL_PRICES)) {
      if (lower.indexOf(key) !== -1) return { key, ...MODEL_PRICES[key] };
    }
  }
  return { key: "deepseek-flash", ...MODEL_PRICES["deepseek-flash"] };
}

// ── ÁFA + DSH-pótdíj: a VALÓS, fizetendő ár (2026-11-20, felhasználói döntés) ─
/**
 * A kimutatott USD összeg a FIZETENDŐ (bruttó) ár, nem a szolgáltató listaára.
 *
 * MIÉRT: a magyar ÁFÁ-t is fizetjük, a DeepSeek-számlán pedig a listaárra még
 * 6% DSH-pótdíj is rákerül. A listaárat kimondó szám ezért minden felületen
 * ALÁMÉRTE a valós költséget (MÉRT különbség: a lábléc DSH-oldala csak ×1,06-ot
 * számolt, az ÁFA teljesen hiányzott). A szorzók:
 *
 *   DeepSeek (dsh):  1,27 × 1,06 = 1,3462  (27% magyar ÁFA + 6% DSH-pótdíj)
 *   Alibaba (EU/SG): 1,27                  (27% magyar ÁFA)
 *   OpenRouter:      1,27                  (27% magyar ÁFA)
 *   ingyenes lánc:   1                     (0 × bármi = 0)
 *
 * A `MODEL_PRICES` tábla NETTÓ marad: az a szolgáltató listája, és ehhez lehet a
 * számlát egyeztetni (`providers/check-vs-bill.mjs`). A bruttó szorzó a
 * KÖLTSÉGSZÁMÍTÁS fölött él (`requestCost` / `cacheReadCost`), ezért minden
 * fogyasztó — a költségelszámolás panel token-sora, a lábléc költség-parja, a
 * delegálási megtakarítás és a cache-kedvezmény is — automatikusan a valós árat
 * kapja. A NETTÓ érték ott marad, ahol kell (`requestCostNet`,
 * `totals.netCostUsd`): ez a szám egyeztethető a szolgáltató számlájával.
 *
 * Az EGYENLEG (a számla oldali, szinkronizált összeg a láblécen) NEM kap
 * szorzót — az a befizetett/elérhető összeg, nem számított ár.
 */
const VAT_PERCENT = 27;
const DSH_SURCHARGE_PERCENT = 6;
const VAT_MULTIPLIER = 1 + VAT_PERCENT / 100;
/** 1,27 × 1,06 = 1,3462 (négy tizedesre kerekítve, hogy a felület ezt mondja). */
const DSH_GROSS_RATE = Number((VAT_MULTIPLIER * (1 + DSH_SURCHARGE_PERCENT / 100)).toFixed(4));

/** A bruttó szorzók családonként — a felület ezt a táblát írja ki. */
const GROSS_RATES = Object.freeze({
  dsh: DSH_GROSS_RATE,
  alibaba: VAT_MULTIPLIER,
  openrouter: VAT_MULTIPLIER,
  free: 1
});

/**
 * Melyik áfacsaládba esik a modell (a bruttó szorzóhoz).
 *
 * A sorrend számít: az INGYENES lánc előbb dől el (a 0 árhoz nincs mit
 * felszámítani), utána az OpenRouter, utána az Alibaba, és minden más — a
 * DeepSeek mellett az ismeretlen modell is, mert az a Flash ár-sorral
 * számolódik — a DSH szorzót kapja.
 */
function grossFamily(model) {
  const lower = String(model ?? "").toLowerCase();
  if (isFreeModel(model)) return "free";
  if (lower.indexOf("openrouter") !== -1) return "openrouter";
  if (lower.indexOf("alibaba") !== -1 || lower.indexOf("qwen") !== -1) return "alibaba";
  return "dsh";
}

/** A modell bruttó (áfás, DSH-nál pótdíjas) szorzója. */
function grossMultiplier(model) {
  return GROSS_RATES[grossFamily(model)];
}

// ── Szingapúr: ingyenes keret + provider-bontás (2026-10-14) ───────────────
/**
 * Az Alibaba Model Studio SZINGAPÚRI workspace új fiókhoz 1 000 000
 * token/MODELL ingyenes keretet ad (90 napig, csak Szingapúrban) [D].
 * A keret modellenként értendő, ezért a számítás modellenként vonja le: ami
 * alatta van, az 0 USD; ami felette, az a szingapúri listaár.
 *
 * FONTOS: a DSH nem látja a számla oldali tényleges keret-állapotot — ez a
 * számítás a SAJÁT naplóinkból becsül. Ha más eszköz is használja ugyanazt a
 * kulcsot, a keret hamarabb elfogyhat, mint itt látszik.
 */
const SG_FREE_TOKENS_PER_MODEL = 1000000;
const SG_FREE_WINDOW_DAYS = 90;

/** Melyik szolgáltató-család szolgálta ki a modellt (provider-előtag alapján). */
function providerFamily(model) {
  const m = String(model ?? "").toLowerCase();
  if (m.startsWith("alibaba-intl/")) return "alibabaSg";
  if (m.startsWith("alibaba/") || m.startsWith("alibaba-compat/")) return "alibabaEu";
  if (m.startsWith("deepseek-official/") || m.startsWith("deepseek/")) return "deepseek";
  if (isFreeModel(model)) return "free";
  return "other";
}

/**
 * Whether a model is served at no charge — the free fallback chain.
 *
 * This is the line between the two kinds of delegated work. A child that ran on
 * the zero-priced chain saved its whole paid baseline; a child that ran on the
 * PAID parent route cost what the parent would have cost, so it saved nothing.
 * Only the price row decides: a model the table does not know falls back to the
 * Flash row, which is not free, and must never be counted as a saving.
 */
function isFreeModel(model) {
  const price = modelPrices(model);
  return price.hitPeak === 0 && price.hitOff === 0
    && price.missPeak === 0 && price.missOff === 0
    && price.outPeak === 0 && price.outOff === 0;
}

/**
 * Whether one instant is billed at the PEAK rate.
 *
 * Peak needs all three: a weekday (UTC), a non-holiday Beijing day, and an hour
 * inside a peak window. The windows sit far from the Beijing midnight boundary
 * (09:00-12:00 and 14:00-18:00 Beijing time), so the UTC weekday and the Beijing
 * weekday agree inside them and the holiday test is unambiguous.
 */
function isPeakInstant(time) {
  const at = new Date(time);
  const weekday = at.getUTCDay();                    // 0 = Sunday
  if (weekday === 0 || weekday === 6) return false;  // weekends are off-peak
  if (isChineseHoliday(time)) return false;          // holidays are off-peak
  const hour = at.getUTCHours();
  for (const window of PEAK_WINDOWS_UTC) {
    if (hour >= window[0] && hour < window[1]) return true;
  }
  return false;
}

/** The model that served an assistant message, from its durable source field. */
function messageModel(data) {
  const source = (data.message !== undefined && data.message !== null ? data.message.source : undefined)
    ?? data.source
    ?? null;
  if (source !== null && typeof source.model === "string") {
    // Provider-elotag (2026-10-14): ugyanaz a modell-id erkezhet INGYENES
    // celrol (NVIDIA kimi-k3) es FIZETOSEKrol (Alibaba kimi-k3), ezert az
    // ar-illesztes a providerrel egyutt tortenik, nem a csupasz id-vel.
    const provider = typeof source.provider === "string" ? source.provider : "";
    if (provider.length > 0 && provider !== "unknown" && !source.model.startsWith(`${provider}/`)) {
      return `${provider}/${source.model}`;
    }
    return source.model;
  }
  if (data.message !== undefined && data.message !== null && typeof data.message.model === "string") return data.message.model;
  return "";
}

/**
 * Cost of one request at the PROVIDER LIST PRICE, in USD (net of Hungarian VAT).
 *
 * Use this only where the figure is compared with the provider's own invoice;
 * everywhere else the answer is {@link requestCost} (the payable, gross amount).
 * @param usage - the durable usage object (`inputTokens` is the cache MISS part,
 *   `cacheReadTokens` the cache hit part).
 * @param model - the model that served the request.
 * @param time - the request instant (peak and off-peak rates differ twofold).
 */
function requestCostNet(usage, model, time) {
  const price = modelPrices(model);
  const peak = isPeakInstant(time);
  const miss = usage.inputTokens || 0;
  const hit = usage.cacheReadTokens || 0;
  const out = usage.outputTokens || 0;
  return (miss * (peak ? price.missPeak : price.missOff)
    + hit * (peak ? price.hitPeak : price.hitOff)
    + out * (peak ? price.outPeak : price.outOff)) / 1000000;
}

/**
 * Cost of one request in USD, GROSS — the amount actually paid.
 *
 * This is the default on purpose: every figure the panel, the footer and the
 * delegation accounting shows is money leaving the account, so it carries the
 * 27% Hungarian VAT (and the extra 6% on the DeepSeek bill). See
 * {@link GROSS_RATES} for the exact multipliers and the reason.
 */
function requestCost(usage, model, time) {
  return requestCostNet(usage, model, time) * grossMultiplier(model);
}

/**
 * A cache-elt (talált) bemenet költsége ÉS az az alap, amit cache nélkül
 * fizetnénk (ugyanazok a tokenek a cache-MISS áron).
 *
 * MIÉRT (2026-11-17, felhasználói észrevétel: „a 98% cache kedvezményt nem vonja
 * le”): a kedvezmény létezik és érvényesül (`requestCost` a `hitPeak`/`hitOff`
 * árat használja, ami a DeepSeek-flash sorban a miss-ár 2%-a), de a panelben
 * SEHOL nem látszott, mennyi volt a cache-elt bemenet és mennyit hozott a
 * kedvezmény — így a szám ellenőrizhetetlennek tűnt. Ezért a válasz kiadja a
 * két összeget, a felület pedig kimondja a százalékot.
 * A két összeg BRUTTÓ (a `cacheReadCost` a valós, fizetendő áron számol, lásd
 * {@link GROSS_RATES}) — így a panel megtakarítása ugyanabban a pénzben van,
 * mint a token-sor.
 */
function cacheReadCost(usage, model, time) {
  const price = modelPrices(model);
  const peak = isPeakInstant(time);
  const hit = usage.cacheReadTokens || 0;
  const rate = grossMultiplier(model);
  return {
    cost: (hit * (peak ? price.hitPeak : price.hitOff)) / 1000000 * rate,
    baseline: (hit * (peak ? price.missPeak : price.missOff)) / 1000000 * rate
  };
}

/** The session log directory of this deployment. */
function sessionsRoot() {
  const home = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), ".dsh");
  return join(home, "sessions");
}

/** Every session log file below the sessions root, newest first. */
function sessionLogFiles(root) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith(".jsonl.zstd") || entry.name.endsWith(".jsonl")) found.push(full);
    }
  };
  walk(root, 0);
  return found;
}

/** One zstd frame of an append-only session log. */
function readZstdFrame(buffer) {
  return new Promise((resolve) => {
    const stream = createZstdDecompress();
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8"), consumed: stream.bytesWritten }));
    stream.on("error", () => resolve({ text: "", consumed: buffer.length }));
    stream.end(buffer);
  });
}

/**
 * The whole log of one session, frame by frame.
 *
 * Bounded twice over: a frame budget and an output budget, so a pathological
 * file cannot pin the host. A truncated read still yields a usable (if partial)
 * aggregate instead of an error.
 */
async function decompressSessionLog(buffer) {
  let offset = 0;
  let text = "";
  let frames = 0;
  while (offset < buffer.length && frames < 200000 && text.length < 200 * 1024 * 1024) {
    const frame = await readZstdFrame(buffer.subarray(offset));
    if (frame.consumed <= 0) break;
    offset += frame.consumed;
    frames += 1;
    text += frame.text;
  }
  return text;
}

/** Budapest calendar day of an instant, the day the user actually lived in. */
function budapestDay(time) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Budapest", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(new Date(time));
  } catch {
    return new Date(time).toISOString().slice(0, 10);
  }
}

/**
 * A kibontott használati összesítés KULCSONKÉNT, rövid ideig.
 *
 * MIÉRT KULCSONKÉNT (2026-11-18, mért hiba): a korábbi EGYSLOTOS cache és a
 * KÖZÖS `running` ígéret azt okozta, hogy egy MÁS kulcsra futó szkennelés
 * szolgálta ki ezt a kérést — a `days=29&workspace=D:\Szerver\Antikolt` kérés
 * a GLOBÁLIS összesítést adta vissza (mért: 5959 bájt a szűrt 2974 helyett),
 * azaz a munkaterület token-költsége csendben a teljes deployment száma lett.
 * A közös `running` miatt pedig egy lassú globális szkennelés BLOKKOLTA a
 * munkaterület-szűrt kérést (a panel token-sora emiatt tűnt el).
 */
const usageCache = { entries: new Map(), running: new Map(), maxEntries: 8 };

/** How long one usage scan stays fresh. */
const USAGE_CACHE_MILLISECONDS = 120000;

/**
 * A legutóbbi összesítés LEMEZEN is: DSH-újraindítás után a panel token-sora
 * különben megint egy hideg szkennelést várna (~58 s), és addig nem mutat
 * semmit. A lemezes pillanatkép azonnal ad értéket, a frissítés a háttérben fut.
 *
 * Miért biztonságos: a kulcs a kérés paramétereiből épül (napok + munkaterület),
 * a pillanatkép legfeljebb 10 percig érvényes, és a háttérben induló szkennelés
 * hamarosan felülírja — a számok 30 napos összegek, tehát pár perc késés nem
 * téveszt meg senkit.
 */
const USAGE_SNAPSHOT_MAX_AGE_MILLISECONDS = 600000;
const USAGE_SNAPSHOT_MAX_KEYS = 4;

/** A pillanatkép fájlja (tesztben `DSH_USAGE_STATE_DIR`-rel átirányítható). */
function usageSnapshotFile() {
  const override = typeof process.env.DSH_USAGE_STATE_DIR === "string" ? process.env.DSH_USAGE_STATE_DIR : "";
  const dir = override.length > 0 ? override : join(STATE_DIR);
  return join(dir, "usage-snapshot.json");
}

function readUsageSnapshots() {
  try {
    const file = usageSnapshotFile();
    if (!existsSync(file)) return {};
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/u, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.entries || typeof parsed.entries !== "object") return {};
    return parsed.entries;
  } catch {
    return {};
  }
}

function writeUsageSnapshot(key, at, value) {
  try {
    const file = usageSnapshotFile();
    const entries = readUsageSnapshots();
    entries[key] = { at, value };
    const keys = Object.keys(entries);
    if (keys.length > USAGE_SNAPSHOT_MAX_KEYS) {
      keys.sort((left, right) => Number(entries[left]?.at ?? 0) - Number(entries[right]?.at ?? 0));
      while (keys.length > USAGE_SNAPSHOT_MAX_KEYS) delete entries[keys.shift()];
    }
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, entries }), "utf8");
  } catch (error) {
    appendClientLog(`usage snapshot write failed: ${String(error?.message ?? error)}`);
  }
}

/**
 * Two workspace paths are the same directory (drive-letter and case
 * insensitive on Windows, like the rest of the workspace routing).
 *
 * MIÉRT KELL (2026-11-17, felhasználói hiba): a költségelszámolás panel
 * token-sora a TELJES deployment 30 napos költségét mutatta a kiválasztott
 * munkaterület helyett (mért: 2 session-höz $133.76 a $0.62 helyett), mert a
 * `/ui-extras/usage` végpont nem tudott munkaterületre szűrni. A munka­terület-
 * szűrés a session-napló FEJLÉCÉNEK `cwd` mezőjén megy.
 */
function sameWorkspace(left, right) {
  const a = canonicalWorkspace(left);
  const b = canonicalWorkspace(right);
  if (a.length === 0 || b.length === 0) return false;
  const norm = (value) => (process.platform === "win32" ? value.replace(/\//gu, "\\").toLowerCase() : value);
  return norm(a) === norm(b);
}

/**
 * Sum tokens and cost over the last `days` days of session logs.
 * @param days - window length; the file mtime filter uses it, so untouched
 *   sessions are never opened.
 * @param sessionId - when given, that one session's own figures are attached.
 * @param workspace - when given, only sessions whose header `cwd` is that
 *   workspace are counted (the cost line of a per-workspace measurement).
 * @returns the aggregate: totals, per-day and per-model breakdowns, and (when
 *   `sessionId` is given) that one session's own figures.
 */
async function scanUsage(days, sessionId, workspace) {
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  const root = sessionsRoot();
  const files = sessionLogFiles(root);
  const perDay = new Map();
  const perModel = new Map();
  // A `costUsd` mindenhol a FIZETENDŐ (bruttó) összeg, a `netCostUsd` a
  // szolgáltató nettó listaára (számla-egyeztetéshez) — lásd GROSS_RATES.
  const totals = { requests: 0, miss: 0, hit: 0, out: 0, reasoning: 0, total: 0, costUsd: 0, netCostUsd: 0 };
  const wanted = typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
  const wantedWorkspace = typeof workspace === "string" && workspace.length > 0 ? workspace : "";
  const session = { id: wanted, requests: 0, miss: 0, hit: 0, out: 0, total: 0, costUsd: 0, netCostUsd: 0 };
  // Delegalt (subagent) munkat kulon merjuk: a megtakaritas-szamlashoz kell,
  // hogy mennyi ment at az ingyenes fallback-lancra a fizetos route helyett.
  // A "nem deepseek" szamitas a delegalt tokeneket a fizetos baseline aron
  // ertekeli — azaz mennyibe kerult volna, ha a szulo route-ja szolgalja ki.
  //
  // KET ZSEB, mert kulonben a szam hazudik: a `free` az ingyenes lanc
  // (0 aron szamolt) modelljein ment munka, a `paid` a delegalva is a FIZETOS
  // route-on futott munka. Utóbbi baseline-ja ugyanannyi, mint a tenyleges
  // koltsege, tehat nulla megtakaritas — a korabbi összevont szam ezt a ket
  // esetet mosta egybe, ezert tunt ugy, hogy "nincs ingyenes delegalas".
  const delegated = {
    requests: 0, miss: 0, hit: 0, out: 0, total: 0, costUsd: 0, netCostUsd: 0, baselineUsd: 0, baselineNetUsd: 0, sessions: 0,
    /** A legutolso delegalt keres ideje (epoch ms), 0 ha nincs ilyen. */
    lastAt: 0,
    free: { requests: 0, miss: 0, hit: 0, out: 0, total: 0, costUsd: 0, baselineUsd: 0, sessions: 0 },
    paid: { requests: 0, miss: 0, hit: 0, out: 0, total: 0, costUsd: 0, baselineUsd: 0, sessions: 0 }
  };
  /** Delegalt session-tokenek modellelkent: melyik ut mennyit vitt. */
  const delegatedModels = new Map();
  // ── provider-bontas (2026-10-14) ────────────────────────────────────────
  // A labléc "$DSH / $Alibaba" ertekéhez es a statisztika csalad-szintu
  // bontasahoz. A `free` az ingyenes fallback-lanc (0 aron szamolt) munkaja.
  const byProvider = {
    deepseek: { family: "deepseek", label: "DeepSeek (közvetlen)", requests: 0, tokens: 0, costUsd: 0, netCostUsd: 0, freeUsd: 0 },
    alibabaEu: { family: "alibabaEu", label: "Alibaba EU (Frankfurt)", requests: 0, tokens: 0, costUsd: 0, netCostUsd: 0, freeUsd: 0 },
    alibabaSg: { family: "alibabaSg", label: "Alibaba Szingapúr", requests: 0, tokens: 0, costUsd: 0, netCostUsd: 0, freeUsd: 0 },
    free: { family: "free", label: "Ingyenes lánc", requests: 0, tokens: 0, costUsd: 0, netCostUsd: 0, freeUsd: 0 },
    other: { family: "other", label: "Egyéb", requests: 0, tokens: 0, costUsd: 0, netCostUsd: 0, freeUsd: 0 }
  };
  /** SG keret-elszamolashoz: modellenkent es (nap, modell) bontasban. */
  const sgModels = new Map();
  const sgDayModel = new Map();
  /** A cache-kedvezmény tényleges hatása (lásd {@link cacheReadCost}). */
  const cacheEffect = { hitTokens: 0, hitCostUsd: 0, baselineUsd: 0 };
  let scanned = 0;
  let skipped = 0;

  for (const file of files) {
    let modifiedAt = 0;
    try {
      modifiedAt = statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (modifiedAt < since) {
      skipped += 1;
      continue;
    }
    const isWanted = wanted !== null && file.indexOf(wanted) !== -1;
    let text = "";
    try {
      const raw = readFileSync(file);
      text = file.endsWith(".zstd") ? await decompressSessionLog(raw) : raw.toString("utf8");
    } catch (error) {
      appendClientLog(`usage scan: ${file} nem olvashato (${String(error?.message ?? error)})`);
      continue;
    }
    // A session-fejlec az elso sor: ebbol derul ki, hogy ez egy DELEGALT
    // (subagent) session-e. A DSH a `delegationDepth`-et es az `origin`
    // mezot irja ide; a `cwd` pedig a munkaterulet-szureshez kell.
    let delegatedFile = false;
    // Melyik uton ment ez a gyermek? Egy session keverheti is (a proxy
    // kiesese utan a gyermek mar a fizetos route-on futhat), ezert nem
    // cimkezzuk a fajlt, hanem keresenkent szamoljuk.
    let delegatedFreeFile = false;
    let delegatedPaidFile = false;
    let headerCwd = "";
    const firstLine = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
    if (firstLine.indexOf('"type":"session"') !== -1 || firstLine.indexOf('"type": "session"') !== -1) {
      try {
        const header = JSON.parse(firstLine);
        const depth = typeof header.delegationDepth === "number" ? header.delegationDepth : 0;
        delegatedFile = depth > 0 || header.origin === "subagent";
        headerCwd = typeof header.cwd === "string" ? header.cwd : "";
      } catch { /* a fejlec ertelmezhetetlen: nem tekintjuk delegaltnak */ }
    }
    // Munkaterulet-szures: a mérés es a token-sor UGYANARRA a munkaterületre
    // vonatkozzon. Fejlec nelkul nem tudjuk besorolni, ezert kihagyjuk.
    if (wantedWorkspace.length > 0 && (headerCwd.length === 0 || !sameWorkspace(headerCwd, wantedWorkspace))) {
      skipped += 1;
      continue;
    }
    scanned += 1;
    if (delegatedFile) delegated.sessions += 1;

    for (const line of text.split("\n")) {
      if (line.length === 0) continue;
      if (line.indexOf('"assistant/message"') === -1) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type !== "assistant/message") continue;
      const data = event.data;
      if (data === undefined || data === null || data.usage === undefined || data.usage === null) continue;
      if (typeof event.time !== "number" || event.time < since) continue;
      const usage = data.usage;
      const model = messageModel(data);
      // Bruttó = a fizetendő ár; nettó = a szolgáltató listája (számla-egyeztetés).
      const cost = requestCost(usage, model, event.time);
      const costNet = requestCostNet(usage, model, event.time);
      const cacheCost = cacheReadCost(usage, model, event.time);
      cacheEffect.hitTokens += usage.cacheReadTokens || 0;
      cacheEffect.hitCostUsd += cacheCost.cost;
      cacheEffect.baselineUsd += cacheCost.baseline;
      const tokens = usage.totalTokens || ((usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.outputTokens || 0));

      totals.requests += 1;
      totals.miss += usage.inputTokens || 0;
      totals.hit += usage.cacheReadTokens || 0;
      totals.out += usage.outputTokens || 0;
      totals.reasoning += usage.reasoningTokens || 0;
      totals.total += tokens;
      totals.costUsd += cost;
      totals.netCostUsd += costNet;

      // Provider-csalad szerinti gyujtes (a labléc es a statisztika ehhez nyul).
      const family = providerFamily(model);
      const providerBucket = byProvider[family] ?? byProvider.other;
      providerBucket.requests += 1;
      providerBucket.tokens += tokens;
      providerBucket.costUsd += cost;
      providerBucket.netCostUsd += costNet;
      if (family === "alibabaSg") {
        const sg = sgModels.get(model) ?? { model, tokens: 0, costUsd: 0, netCostUsd: 0, requests: 0 };
        sg.tokens += tokens;
        sg.costUsd += cost;
        sg.netCostUsd += costNet;
        sg.requests += 1;
        sgModels.set(model, sg);
        const sgDay = budapestDay(event.time);
        const dayMap = sgDayModel.get(sgDay) ?? new Map();
        const dayCell = dayMap.get(model) ?? { tokens: 0, costUsd: 0 };
        dayCell.tokens += tokens;
        dayCell.costUsd += cost;
        dayMap.set(model, dayCell);
        sgDayModel.set(sgDay, dayMap);
      }

      if (delegatedFile) {
        // A baseline: ugyanezek a tokenek a fizetos DeepSeek-flash aron, BRUTTÓ
        // aron (a DSH-t szorzó: 27% áfa + 6% pótdíj) — így a megtakarítás
        // ugyanabban a pénzben van, mint a token-sor.
        const baseline = requestCost(usage, "deepseek-flash", event.time);
        const baselineNet = requestCostNet(usage, "deepseek-flash", event.time);
        const free = isFreeModel(model);
        const pocket = free ? delegated.free : delegated.paid;
        delegated.requests += 1;
        delegated.miss += usage.inputTokens || 0;
        delegated.hit += usage.cacheReadTokens || 0;
        delegated.out += usage.outputTokens || 0;
        delegated.total += tokens;
        delegated.costUsd += cost;
        delegated.netCostUsd += costNet;
        delegated.baselineUsd += baseline;
        delegated.baselineNetUsd += baselineNet;
        pocket.requests += 1;
        pocket.miss += usage.inputTokens || 0;
        pocket.hit += usage.cacheReadTokens || 0;
        pocket.out += usage.outputTokens || 0;
        pocket.total += tokens;
        pocket.costUsd += cost;
        pocket.baselineUsd += baseline;
        if (typeof event.time === "number" && event.time > delegated.lastAt) delegated.lastAt = event.time;
        if (free) delegatedFreeFile = true;
        else delegatedPaidFile = true;

        const delegatedKey = model === "" ? "ismeretlen" : model;
        const delegatedBucket = delegatedModels.get(delegatedKey)
          ?? { model: delegatedKey, requests: 0, tokens: 0, costUsd: 0, baselineUsd: 0, free };
        delegatedBucket.requests += 1;
        delegatedBucket.tokens += tokens;
        delegatedBucket.costUsd += cost;
        delegatedBucket.baselineUsd += baseline;
        delegatedModels.set(delegatedKey, delegatedBucket);
      }

      const day = budapestDay(event.time);
      const dayBucket = perDay.get(day) ?? { day, requests: 0, tokens: 0, costUsd: 0 };
      dayBucket.requests += 1;
      dayBucket.tokens += tokens;
      dayBucket.costUsd += cost;
      perDay.set(day, dayBucket);

      const modelKey = model === "" ? "ismeretlen" : model;
      const modelBucket = perModel.get(modelKey) ?? { model: modelKey, requests: 0, tokens: 0, costUsd: 0 };
      modelBucket.requests += 1;
      modelBucket.tokens += tokens;
      modelBucket.costUsd += cost;
      perModel.set(modelKey, modelBucket);

      if (isWanted) {
        session.requests += 1;
        session.miss += usage.inputTokens || 0;
        session.hit += usage.cacheReadTokens || 0;
        session.out += usage.outputTokens || 0;
        session.total += tokens;
        session.costUsd += cost;
        session.netCostUsd += costNet;
      }
    }

    // A session-zaszlo a keresek utan: egy gyermek mindket zsebbe is tehet.
    if (delegatedFile) {
      if (delegatedFreeFile) delegated.free.sessions += 1;
      if (delegatedPaidFile) delegated.paid.sessions += 1;
    }
  }

  // ── A SZINGAPURI INGYENES KERET elszamolasa (modellenkent) ───────────────
  // A keret alatti resz 0 USD: levonjuk a totalbol, a modell-sorokbol es a
  // napi sorokbol. A szamla oldali tenyleges keret-allapotot nem latjuk —
  // ez a becsles a sajat naploinkbol szamol.
  const sgQuotaModels = [];
  let sgFreeUsd = 0;
  let sgPaidUsd = 0;
  let sgFreeNetUsd = 0;
  let sgPaidNetUsd = 0;
  for (const [sgModel, sg] of sgModels) {
    const freeTokens = Math.min(sg.tokens, SG_FREE_TOKENS_PER_MODEL);
    const ratio = sg.tokens > 0 ? freeTokens / sg.tokens : 0;
    const freeUsd = sg.costUsd * ratio;
    const paidUsd = sg.costUsd - freeUsd;
    sgFreeUsd += freeUsd;
    sgPaidUsd += paidUsd;
    // A nettó oldalon ugyanaz az arány (a keret tokenben értendő, az ár
    // lineáris a tokenekben), ezért a levonás arányos.
    sgFreeNetUsd += sg.netCostUsd * ratio;
    sgPaidNetUsd += sg.netCostUsd - sg.netCostUsd * ratio;
    sgQuotaModels.push({
      model: sgModel,
      requests: sg.requests,
      tokens: sg.tokens,
      freeTokens,
      paidTokens: sg.tokens - freeTokens,
      grossUsd: sg.costUsd,
      freeUsd,
      paidUsd,
      usedShare: Math.min(1, sg.tokens / SG_FREE_TOKENS_PER_MODEL)
    });
    const modelBucket = perModel.get(sgModel);
    if (modelBucket !== undefined) modelBucket.costUsd = Math.max(0, modelBucket.costUsd - freeUsd);
    for (const [dayKey, dayMap] of sgDayModel) {
      const cell = dayMap.get(sgModel);
      if (cell === undefined) continue;
      const dayBucket = perDay.get(dayKey);
      if (dayBucket === undefined) continue;
      dayBucket.costUsd = Math.max(0, dayBucket.costUsd - cell.costUsd * ratio);
    }
  }
  totals.costUsd = Math.max(0, totals.costUsd - sgFreeUsd);
  totals.netCostUsd = Math.max(0, totals.netCostUsd - sgFreeNetUsd);
  byProvider.alibabaSg.costUsd = sgPaidUsd;
  byProvider.alibabaSg.netCostUsd = sgPaidNetUsd;
  byProvider.alibabaSg.freeUsd = sgFreeUsd;

  const days0 = [...perDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  return {
    ok: true,
    days,
    since: new Date(since).toISOString(),
    files: files.length,
    scanned,
    skipped,
    totals,
    // A delegalt (subagent) munka es a belole szarmazo megtakaritas.
    // `baselineUsd` = mennyibe kerult volna ugyanez a fizetos DeepSeek-flash
    // aron, BRUTTÓ aron (27% áfa + 6% DSH-pótdíj); `savedUsd` = baseline -
    // tenyleges. A `share` a delegalt keresek aranya az osszeshez kepest.
    //
    // A `free` / `paid` zseb es a `models` bontas azert van, hogy a felulet meg
    // tudja mondani, MENNYI ment at az ingyenes lancon: a felhasznalo kerdezese
    // pont ez volt ("nem jelenik meg az ingyenes delegalas adata").
    // `freeSavingsUsd` a tenyleges megtakaritas (csak a 0 aron futott keresek).
    // `lastAt` pedig megmutatja, mikor volt az utolso delegalas — enelkul a
    // valoban regi szam beégettnek latszik.
    delegated: {
      ...delegated,
      savedUsd: Math.max(0, delegated.baselineUsd - delegated.costUsd),
      freeSavingsUsd: Math.max(0, delegated.free.baselineUsd - delegated.free.costUsd),
      lastAt: delegated.lastAt > 0 ? delegated.lastAt : null,
      models: [...delegatedModels.values()].sort((a, b) => b.requests - a.requests),
      share: totals.requests > 0 ? delegated.requests / totals.requests : 0,
      baselineModel: "deepseek-flash"
    },
    perDay: days0,
    perModel: [...perModel.values()].sort((a, b) => b.costUsd - a.costUsd),
    // ── Szolgaltato-csalad bontas (2026-10-14) ────────────────────────────
    // A labléc `$DSH / $Alibaba` erteke innen jon: deepseekUsd / alibabaUsd.
    // A `free` csalad 0 USD (az ingyenes fallback-lanc), az `alibabaSg`
    // costUsd-je a keret FELETTI resz, a freeUsd a keret alatti (0 USD).
    byProvider: [
      byProvider.deepseek,
      byProvider.alibabaEu,
      byProvider.alibabaSg,
      byProvider.free,
      byProvider.other
    ],
    spend: {
      deepseekUsd: byProvider.deepseek.costUsd,
      alibabaEuUsd: byProvider.alibabaEu.costUsd,
      alibabaSgUsd: byProvider.alibabaSg.costUsd,
      alibabaSgFreeUsd: byProvider.alibabaSg.freeUsd,
      alibabaUsd: byProvider.alibabaEu.costUsd + byProvider.alibabaSg.costUsd,
      freeUsd: byProvider.free.costUsd,
      otherUsd: byProvider.other.costUsd,
      totalUsd: totals.costUsd,
      // Ugyanaz NETTÓ listáron (a szolgáltató számlájával egyeztethető).
      deepseekNetUsd: byProvider.deepseek.netCostUsd,
      alibabaEuNetUsd: byProvider.alibabaEu.netCostUsd,
      alibabaSgNetUsd: byProvider.alibabaSg.netCostUsd,
      alibabaNetUsd: byProvider.alibabaEu.netCostUsd + byProvider.alibabaSg.netCostUsd,
      otherNetUsd: byProvider.other.netCostUsd,
      totalNetUsd: totals.netCostUsd
    },
    // A szingapúri ingyenes keret allapota (modellenkent).
    alibabaSg: {
      quotaTokensPerModel: SG_FREE_TOKENS_PER_MODEL,
      windowDays: SG_FREE_WINDOW_DAYS,
      usedTokens: [...sgModels.values()].reduce((sum, sg) => sum + sg.tokens, 0),
      freeUsd: sgFreeUsd,
      paidUsd: sgPaidUsd,
      grossUsd: sgFreeUsd + sgPaidUsd,
      models: sgQuotaModels.sort((a, b) => b.tokens - a.tokens)
    },
    // A cache-kedvezmeny kimondva: enelkul a szam ellenorizhetetlen.
    cache: {
      hitTokens: cacheEffect.hitTokens,
      hitCostUsd: cacheEffect.hitCostUsd,
      baselineUsd: cacheEffect.baselineUsd,
      savedUsd: Math.max(0, cacheEffect.baselineUsd - cacheEffect.hitCostUsd),
      discountPercent: cacheEffect.baselineUsd > 0
        ? Math.round((1 - cacheEffect.hitCostUsd / cacheEffect.baselineUsd) * 100)
        : 0
    },
    activeDays: days0.length,
    // A szures visszhangja: a panel ebol tudja, hogy a token-sor a sajat
    // munkateruletere vonatkozik-e.
    workspace: wantedWorkspace.length > 0 ? canonicalWorkspace(wantedWorkspace) : null,
    session: wanted === null ? null : session,
    pricing: {
      note: "hivatalos DeepSeek listárák, csúcsidőben dupla",
      peakWindowUtc: "hétköznap 01:00-04:00 és 06:00-10:00 UTC",
      peakWindowNote: "hétvégén és kínai ünnepnapokon mindig völgyidőszak",
      holidaysCovered: holidaysCovered(),
      alibabaNote: `Szingapúrban az első ${SG_FREE_TOKENS_PER_MODEL / 1000000}M token/modell ingyenes (${SG_FREE_WINDOW_DAYS} napig); a keret a saját naplóinkból becsült, a számla oldali állapotot nem látjuk. A proxy-útvonalon (worker/vision-worker/auto) futó kéréseknél a napló a route nevét rögzíti, ezért az ottani Alibaba-költség közelítés.`,
      alibabaRows: "alibaba/ = EU Frankfurt, alibaba-intl/ = Szingapúr",
      // ── Bruttó (fizetendő) ár (2026-11-20) ─────────────────────────────
      // A felület ebből a blokkból tudja, hogy a `costUsd` mezők MÁR bruttók,
      // és mekkora szorzó él családonként — így nem kell a kliensbe égetett
      // számot használnia, és nem lehet kétszeres szorzás (`basis`).
      gross: {
        basis: "gross",
        net: "netCostUsd",
        vatPercent: VAT_PERCENT,
        dshSurchargePercent: DSH_SURCHARGE_PERCENT,
        rates: { ...GROSS_RATES },
        balanceNote: "Az egyenleg (a számla oldali, szinkronizált összeg) NEM kap szorzót; csak a számított költségek bruttók.",
        note: `Minden kimutatott USD összeg a fizetendő (bruttó) ár: ${VAT_PERCENT}% magyar ÁFA, a DeepSeeknél további ${DSH_SURCHARGE_PERCENT}% DSH-pótdíj (×${DSH_GROSS_RATE}). Az Alibaba és az OpenRouter ×${VAT_MULTIPLIER}. A nettó (számla-egyeztethető) érték a netCostUsd mezőkben van.`
      }
    }
  };
}

/**
 * Elindít (vagy újrahasznál) EGY szkennelést a kulcsra. A `running` térkép
 * kulcsonként tartja a futó ígéretet, tehát más kulcs munkája nem szolgálhatja
 * ki ezt a kérést, és nem is blokkolhatja.
 */
function startUsageScan(key, days, workspace) {
  const existing = usageCache.running.get(key);
  if (existing !== undefined) return existing;
  const running = scanUsage(days, null, workspace)
    .then((value) => {
      const at = Date.now();
      usageCache.entries.set(key, { at, value });
      writeUsageSnapshot(key, at, value);
      // Csak néhány kulcs maradjon (a panel 1-2 kulcsot használ).
      while (usageCache.entries.size > usageCache.maxEntries) {
        const oldest = usageCache.entries.keys().next().value;
        usageCache.entries.delete(oldest);
      }
      return value;
    })
    .catch((error) => {
      appendClientLog(`usage scan failed: ${String(error?.stack ?? error)}`);
      return null;
    })
    .finally(() => {
      usageCache.running.delete(key);
    });
  usageCache.running.set(key, running);
  return running;
}

/** Cached wrapper around {@link scanUsage}; one scan per cache key at a time. */
async function usageSnapshot(days, sessionId, workspace) {
  const wantedWorkspace = typeof workspace === "string" ? workspace : "";
  // A kulcsban a munkaterulet is benne van: kulonben egy globalis szkennelés
  // kiszolgalna egy munkaterulet-szurt kérést (forditva is).
  const key = `${days}|${wantedWorkspace.toLowerCase()}`;
  const now = Date.now();
  const cached = usageCache.entries.get(key);
  if (cached !== undefined && now - cached.at < USAGE_CACHE_MILLISECONDS) {
    return withSessionFigures(cached.value, sessionId, cached.at);
  }
  // Lemezes pillanatkép: azonnal ad értéket, a frissítés a háttérben fut, így a
  // panel token-sora DSH-újraindítás után sem tűnik el egy percig.
  if (cached === undefined) {
    const stored = readUsageSnapshots()[key];
    if (stored !== undefined && stored !== null
      && typeof stored.at === "number" && stored.value !== null && typeof stored.value === "object"
      && now - stored.at < USAGE_SNAPSHOT_MAX_AGE_MILLISECONDS) {
      usageCache.entries.set(key, { at: now, value: stored.value });
      startUsageScan(key, days, wantedWorkspace); // háttérben frissül (kötött: egy fut kulcsonként)
      return withSessionFigures(stored.value, sessionId, stored.at);
    }
  }
  const value = await startUsageScan(key, days, wantedWorkspace);
  if (value === null) return { ok: false, error: "a használati adat nem olvasható" };
  const fresh = usageCache.entries.get(key);
  return withSessionFigures(value, sessionId, fresh === undefined ? Date.now() : fresh.at);
}

/**
 * Attach one session's own figures to a cached scan.
 *
 * The heavy scan is cached without a session id, so a session change must not
 * throw it away: this reads just that session's log and prices it with the same
 * engine. The result is memoized per (scan, session).
 */
async function withSessionFigures(value, sessionId, scanAt) {
  const wanted = typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
  if (wanted === null) return { ...value, session: null };
  if (value.session !== null && value.session !== undefined && value.session.id === wanted) return value;
  const stamp = typeof scanAt === "number" ? scanAt : Date.now();
  const cached = sessionFigureCache.get(wanted);
  if (cached !== undefined && cached.scan === stamp) return { ...value, session: cached.session };
  const session = await scanOneSession(wanted, value.since);
  sessionFigureCache.set(wanted, { scan: stamp, session });
  // A session-figura gyorsítótár is kötött méretű maradjon.
  while (sessionFigureCache.size > 64) {
    const oldest = sessionFigureCache.keys().next().value;
    sessionFigureCache.delete(oldest);
  }
  return { ...value, session };
}

/** One session's own figures, from its own log only. */
async function scanOneSession(sessionId, sinceIso) {
  const since = Date.parse(sinceIso);
  const root = sessionsRoot();
  const file = sessionLogFiles(root).find((candidate) => candidate.indexOf(sessionId) !== -1);
  const session = { id: sessionId, requests: 0, miss: 0, hit: 0, out: 0, total: 0, costUsd: 0, netCostUsd: 0 };
  if (file === undefined) return session;
  let text = "";
  try {
    const raw = readFileSync(file);
    text = file.endsWith(".zstd") ? await decompressSessionLog(raw) : raw.toString("utf8");
  } catch {
    return session;
  }
  for (const line of text.split("\n")) {
    if (line.indexOf('"assistant/message"') === -1) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== "assistant/message" || !event.data || !event.data.usage) continue;
    if (typeof event.time === "number" && Number.isFinite(since) && event.time < since) continue;
    const usage = event.data.usage;
    const model = messageModel(event.data);
    session.requests += 1;
    session.miss += usage.inputTokens || 0;
    session.hit += usage.cacheReadTokens || 0;
    session.out += usage.outputTokens || 0;
    session.total += usage.totalTokens || ((usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.outputTokens || 0));
    session.costUsd += requestCost(usage, model, event.time);
    session.netCostUsd += requestCostNet(usage, model, event.time);
  }
  return session;
}

/** Memoized single-session figures, keyed to the scan they belong to. */
const sessionFigureCache = new Map();

/** Answer one usage request. */
async function handleUsage(req, res, url) {
  const rawDays = Number(url.searchParams.get("days") ?? "30");
  const days = Number.isFinite(rawDays) && rawDays > 0 && rawDays <= 365 ? Math.round(rawDays) : 30;
  const sessionId = url.searchParams.get("session") ?? "";
  // Munkaterulet-szures (2026-11-17): a költségelszámolás panel token-sora a
  // kiválasztott munkaterület költségét kérdezze, ne a teljes deploymentét.
  const workspace = url.searchParams.get("workspace") ?? "";
  let snapshot;
  try {
    snapshot = await usageSnapshot(days, sessionId, workspace);
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
    return;
  }
  sendJson(res, snapshot);
}

// -------------------------------------------------------------------- plumbing

/**
 * The sidebar's session channel: hide sessions, bring them back, and register
 * the directory automated runs work in as its own workspace.
 *
 * Why a host route instead of editing `storages/workspace.json`: that file is
 * read once, at startup, and the RUNNING host keeps the archive set and the
 * workspace table in memory. A file edit under a live server is therefore either
 * invisible or overwritten by the next registry write; this route mutates the
 * live registry, so the sidebar updates immediately and durably.
 *
 * The archived set is registry-global: an archived session leaves every grouping
 * and search surface, but its log stays on disk, so the statistics above keep
 * counting its tokens — hiding is not deleting.
 */
async function handleWorkspaceSession(req, res, url, ctx) {
  const registry = typeof ctx?.get === "function" ? ctx.get("workspaceRegistry") : undefined;
  if (registry === undefined) {
    sendJson(res, { ok: false, error: "a workspace-nyilvantartas ebben a profilban nem elerheto" });
    return;
  }

  if (String(req.method ?? "GET").toUpperCase() === "GET") {
    sendJson(res, {
      ok: true,
      archivedSessionIds: [...registry.archivedSessionIds],
      workspaces: registry.list().map((workspace) => ({
        id: workspace.id,
        path: workspace.path,
        title: workspace.title,
        sessions: workspace.sessionIds.length
      }))
    });
    return;
  }

  readJsonBody(req, 256 * 1024, async (error, body) => {
    if (error !== null) {
      sendJson(res, { ok: false, error: "a keres test nem ertelmezheto JSON-kent" });
      return;
    }
    const action = String(body?.action ?? "");
    try {
      if (action === "archive" || action === "unarchive") {
        const wanted = Array.isArray(body?.sessions)
          ? body.sessions.filter((id) => typeof id === "string" && id.length > 0)
          : [];
        if (wanted.length === 0) {
          sendJson(res, { ok: false, error: "hianyzik a sessions lista" });
          return;
        }
        const changed = [];
        const failed = [];
        for (const sessionId of wanted) {
          try {
            if (action === "archive") await registry.archiveSession(sessionId);
            else await unarchiveSession(registry, sessionId);
            changed.push(sessionId);
          } catch (error) {
            failed.push({ sessionId, error: String(error?.message ?? error) });
          }
        }
        sendJson(res, {
          ok: failed.length === 0,
          action,
          changed,
          failed,
          archivedSessionIds: [...registry.archivedSessionIds]
        });
        return;
      }

      if (action === "workspace") {
        const path = typeof body?.path === "string" ? body.path : "";
        if (path === "") {
          sendJson(res, { ok: false, error: "hianyzik a path" });
          return;
        }
        // A channel directory is created on demand: the caller asks for a
        // separate group, and an empty directory is exactly what that group is.
        mkdirSync(path, { recursive: true });
        const existing = await registry.resolveByPath(path);
        if (existing !== undefined) {
          sendJson(res, {
            ok: true,
            created: false,
            workspace: { id: existing.id, path: existing.path, title: existing.title }
          });
          return;
        }
        const title = typeof body?.title === "string" && body.title.length > 0 ? body.title : undefined;
        const workspace = await registry.create(path, title);
        sendJson(res, {
          ok: true,
          created: true,
          workspace: { id: workspace.id, path: workspace.path, title: workspace.title }
        });
        return;
      }

      sendJson(res, { ok: false, error: `ismeretlen action: ${action}` });
    } catch (error) {
      sendJson(res, { ok: false, error: String(error?.message ?? error) });
    }
  });
}

/**
 * Remove one session from the registry-global archive set.
 *
 * This build publishes `archiveSession` but no inverse, so the inverse is
 * written here against the same durable state object the registry itself writes
 * (initialized, order, archive set). It is deliberately narrow: it only REMOVES
 * one id from the archive set and never touches the workspace order, so a
 * mistaken archive can be undone without a restart.
 */
async function unarchiveSession(registry, sessionId) {
  if (!registry.archivedSessionIds.includes(sessionId)) return;
  if (typeof registry.setState !== "function") {
    throw new Error("ez a host nem tud visszavonni archiválást (nincs registry.setState)");
  }
  await registry.setState({
    initialized: true,
    workspaceIds: registry.list().map((workspace) => workspace.id),
    archivedSessionIds: registry.archivedSessionIds.filter((id) => id !== sessionId)
  });
}

/**
 * Path of the panel-layout file: `state/panel-layout.json`, keyed by workspace
 * and then by panel.
 */
function layoutPath() {
  return join(STATE_DIR, "panel-layout.json");
}

/** Read the whole layout document; an unreadable file is treated as empty. */
function readLayout() {
  try {
    const parsed = JSON.parse(readFileSync(layoutPath(), "utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * One workspace's remembered layout, or one key's new value written into it.
 *
 * A layout is small and unvalidated by design: it holds the panel's own choices
 * (which terminal is selected, which is expanded, the filter text). The host
 * stores whatever the panel sends and hands it back, so the panel can evolve its
 * own state without a host change.
 */
function handleLayout(req, res, url) {
  // Kanonikus kulcs: a `C:`\s és `D:`\s írásmód ugyanaz a projekt legyen.
  const workspace = canonicalWorkspace(url.searchParams.get("workspace") ?? "");
  if (!workspace) {
    sendJson(res, { ok: false, error: "hianyzik a workspace parameter" });
    return;
  }
  const key = url.searchParams.get("key");
  const value = url.searchParams.get("value");

  const all = readLayout();
  if (key === null) {
    sendJson(res, { ok: true, workspace, layout: all[workspace] ?? {} });
    return;
  }

  const entry = all[workspace] !== null && typeof all[workspace] === "object" ? all[workspace] : {};
  if (value === null) delete entry[key];
  else {
    try {
      entry[key] = JSON.parse(value);
    } catch {
      // A plain string is a valid value too; only JSON-shaped text is parsed.
      entry[key] = value;
    }
  }
  all[workspace] = entry;
  try {
    mkdirSync(join(STATE_DIR), { recursive: true });
    writeFileSync(layoutPath(), JSON.stringify(all, null, 2), "utf8");
    sendJson(res, { ok: true, workspace, layout: entry });
  } catch (error) {
    sendJson(res, { ok: false, error: String(error?.message ?? error) });
  }
}

/** One JSON answer with no-store caching. */
function sendJson(res, body) {
  try {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    });
    res.end(JSON.stringify(body));
  } catch {
    // The response is already gone; nothing left to report to.
  }
}

/** Serve one file from the plugin's own asset directory. */
function handleAsset(res, relativePath) {
  const safe = relativePath.replaceAll("\\", "/").replace(/^\/+/u, "");
  if (safe.includes("..")) {
    res.writeHead(403).end("forbidden");
    return;
  }
  try {
    const bytes = readFileSync(join(PACKAGE_ROOT, safe));
    const type = safe.endsWith(".js")
      ? "text/javascript; charset=utf-8"
      : safe.endsWith(".css")
        ? "text/css; charset=utf-8"
        : "application/octet-stream";
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    res.end(bytes);
  } catch {
    res.writeHead(404).end("not found");
  }
}

/**
 * Last language-pack report posted by the browser. The client cannot be asked
 * "did your dictionaries register?" from the host, so it POSTs the answer to
 * this route and the deploy check reads it back. Kept in memory only: a fresh
 * server must not claim a report from the previous boot.
 */
let i18nReport = null;

/**
 * POST body: `{ active, locales, namespaces, failures }`.
 * GET: the last report, plus whether one arrived at all.
 */
function handleI18n(req, res) {
  const send = (status, payload) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS"
    });
    res.end(JSON.stringify(payload, null, 2));
  };

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS"
    });
    return res.end();
  }

  if (req.method === "POST") {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      // A report is a handful of strings; anything larger is a mistake.
      if (size > 64 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        i18nReport = { receivedAt: new Date().toISOString(), ...body };
        send(200, { ok: true });
      } catch (error) {
        send(400, { ok: false, error: String(error?.message ?? error) });
      }
    });
    req.on("error", () => send(400, { ok: false, error: "request stream failed" }));
    return undefined;
  }

  if (i18nReport === null) {
    return send(200, {
      ok: false,
      reason: "no report yet",
      hint: "load the interface with ?dsh-ui-extras-probe=1 so the client posts its language-pack report"
    });
  }
  return send(200, { ok: true, ...i18nReport });
}

/**
 * The host's own working directory, as the last-resort workspace for panels.
 *
 * A freshly opened window can have no session and no workspace selected yet,
 * while the terminal panel still needs a directory to run in. The harness is
 * started in the workspace, so its own cwd is the right answer — and it is only
 * consulted when the client knows nothing better.
 */
function handleWorkspace(res) {
  sendJson(res, { ok: true, workspace: process.cwd() });
}

/**
 * Fresh sign-in URL of the running Harness, as written by the restart helper.
 *
 * This route is what makes a reload survive a restart: the window and the page
 * are signed in through a token in the URL, and a restarted server mints a NEW
 * token, so reloading the old address would land on a 401. The client asks here
 * for the address to reload onto. A running server holds a valid token, so the
 * file normally exists; when it does not, the caller keeps the current address.
 */
function handleHarnessUrl(res) {
  const candidates = [
    join(STATE_DIR, "harness.url"),
    join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? "", ".dsh"), "dsh-web", "harness.url")
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const url = readFileSync(candidate, "utf8").trim();
      if (!/^https?:\/\//u.test(url)) continue;
      const stat = statSync(candidate);
      sendJson(res, {
        ok: true,
        url,
        // The serving server's own pid is the reliable "is this a new process?"
        // marker: the client remembers the first pid it sees and reloads only
        // when it changes. A file timestamp can be too coarse (two writes inside
        // the same second) and would strand the page on a dead token.
        pid: process.pid,
        // A stale file must still be distinguishable from a fresh one.
        file: candidate,
        modifiedAt: stat.mtime.toISOString(),
        ageSeconds: Math.round((Date.now() - stat.mtimeMs) / 1000)
      });
      return;
    } catch {
      // Try the next candidate.
    }
  }
  sendJson(res, { ok: false, error: "nincs mentett token URL" });
}

/**
 * Append a line to state\ui-extras-client.log.
 *
 * A client-side failure is invisible from here: a thrown error leaves a blank
 * panel or a frozen control and nothing in the server log. The browser POSTs
 * what went wrong to /ui-extras/log, which is what this writes — so a problem
 * in the interface can be diagnosed with `Get-Content state\ui-extras-client.log`
 * instead of asking for DevTools.
 */
function appendClientLog(text) {
  try {
    const dir = join(STATE_DIR);
    const file = join(dir, "ui-extras-client.log");
    const stamp = new Date().toISOString();
    writeFileSync(file, `[${stamp}] ${String(text).slice(0, 4000)}\n`, { flag: "a" });
    // Bounded history: the file is a debugging aid, not a record.
    const stat = statSync(file);
    if (stat.size > 2 * 1024 * 1024) writeFileSync(file, "", "utf8");
  } catch {
    // Logging must never become the failure.
  }
}

function handleClientLog(req, res) {
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > 256 * 1024) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    if (raw) appendClientLog(raw);
    sendJson(res, { ok: true });
  });
  req.on("error", () => sendJson(res, { ok: false, error: "request stream failed" }));
}

/**
 * A futó dsh CLI útja, szerveroldalon feloldva.
 *
 * MIÉRT A HOSTON: a kliens-bundle nem tudhatja, hol van a dsh ezen a gépen, és
 * korábban a fejlesztő gépének abszolút útja volt beégetve (más gépen hibás,
 * nyilvános repóban felhasználónevet szivárogtat). A harness maga a dsh CLI-vel
 * indult, ezért a saját `process.argv[1]`-je a legjobb forrás.
 *
 * @returns a bin.js útvonala, vagy "" ha nem ismerhető fel.
 */
function resolveDshBin() {
  const argv = process.argv[1] ?? "";
  if (/@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/u.test(argv) && existsSync(argv)) return argv;
  // Tartalék: npm globális telepítés.
  try {
    const global = join(process.env.APPDATA ?? "", "npm", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    if (existsSync(global)) return global;
  } catch {
    // marad az üres válasz: a hívó hibát jelez, nem találgat
  }
  return "";
}

/** Host plugin body: register the routes. */
// ------------------------------------------------------- ágens-terminál (2026-11-13)

/**
 * MIÉRT: eddig a "futtatás" panel csak a böngészőből volt használható, az ágens
 * (a DSH saját modellje) nem tudott benne futtatni. Ez a tool UGYANAZT a `RUNS`
 * nyilvántartást használja, amit a panel, ezért az ágens ugyanabban a
 * terminálban dolgozik, amit a felhasználó lát — és a parancs megjelenik a
 * panelen (a host echo-zza, mert a csővezetékes héj nem tesz ilyet).
 *
 * `action=insert` szándékosan ENTER NÉLKÜL írja be a parancsot: a felhasználó
 * látja, és ő indítja el. Az `action=run` azonnal futtat és visszaadja a
 * kimenetet.
 */

/** Az utolsó munkaterület, ahol a panel terminált indított. */
let lastRunWorkspace = null;

/**
 * Egy sor a plugin saját diagnosztikájába. MIÉRT: a `terminal` tool
 * regisztrációja csendben kimaradt (2026-11-13), és a plugin `ctx.logger`-je nem
 * hagy nyomot a harness naplójában — így nem lehetett kideríteni, hol áll meg.
 * A fájl a repó `state\` mappájába megy (a PACKAGE_ROOT-ból számolva).
 * @param {string} line
 */
function diagLine(line) {
  try {
    const dir = join(STATE_DIR);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "ui-extras-terminal-diag.log"), `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    /* a diagnosztika soha nem hathat a bootra */
  }
}

/** A legfrissebb élő futás, vagy null. */
function latestLiveRun() {
  let best = null;
  for (const run of RUNS.values()) {
    if (run.done === true) continue;
    // A visszatöltött (korábbi bootból maradt) futásba nem lehet írni, ezért a
    // postafiók `run` kérésének mindig ÚJ, írható héjat kell találnia.
    if (run.recovered === true) continue;
    if (best === null || String(run.startedAt) > String(best.startedAt)) best = run;
  }
  return best;
}

/** Egy futás kimenetének vége (a panel 200 kB-os puffere miatt elég a farok). */
function outputTail(run, limit = 8000) {
  const text = String(run?.output ?? "");
  return text.length > limit ? `…${text.slice(-limit)}` : text;
}

/** @returns {Promise<void>} */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A `terminal` tool regisztrálása. Hibatűrő: ha a tools szolgáltatás vagy a
 * `defineTool` nem érhető el, a plugin többi része akkor is működik.
 * @param {object} ctx
 */
async function registerTerminalTool(ctx) {
  if (ctx?.tools === undefined || typeof ctx.tools.register !== "function") {
    diagLine(`register: nincs tools (ctx.tools=${ctx?.tools === undefined ? "undefined" : typeof ctx.tools})`);
    return;
  }
  /** @type {(definition: object) => object} */
  let defineTool = (definition) => definition;
  try {
    const module = await import("@deepseek-ai/dsh-tools");
    if (typeof module.defineTool === "function") defineTool = module.defineTool;
  } catch {
    /* a nyers definíció is elfogadható */
  }

  const asText = (text) => [{ type: "text", text }];

  try {
    ctx.tools.register(defineTool({
      name: "terminal",
      description: "Run and type in the DSH built-in terminal panel (the same panel the user sees). "
        + "action=run: start or reuse a terminal for the workspace, type the command, wait, and return the output. "
        + "action=insert: type the command into the panel WITHOUT pressing Enter, so the user can start it. "
        + "action=input: send a line to the running shell. action=output: read the recent output. "
        + "action=stop: stop the run and its process tree. action=list: list live runs.",
      parameters: {
        action: { type: "string", required: true, description: "run | insert | input | output | stop | list" },
        command: { type: "string", description: "Command (or text) to send. Omit for output/stop/list." },
        workspace: { type: "string", description: "Workspace root; defaults to the panel's last workspace." },
        wait_ms: { type: "number", description: "action=run: how long to wait for output (200..30000 ms, default 3000)." }
      },
      async execute(args) {
        const action = String(args?.action ?? "output").toLowerCase();
        const command = typeof args?.command === "string" ? args.command : "";
        const explicit = typeof args?.workspace === "string" && args.workspace.length > 0 ? args.workspace : null;
        const workspace = explicit ?? lastRunWorkspace ?? process.cwd();

        if (action === "list") {
          const lines = [...RUNS.values()].map((run) => `${run.id}  ${run.workspace}  ${run.done ? `kész (${run.code})` : "fut"}  ${run.label}`);
          return asText(lines.length > 0 ? lines.join("\n") : "nincs terminál-futás");
        }

        let run = latestLiveRun();

        if (action === "run") {
          if (run === null || run.workspace !== workspace) {
            const id = startRun(workspace, null);
            run = RUNS.get(id) ?? null;
          }
          if (run === null) return asText("nem indult el a terminál");
          lastRunWorkspace = workspace;
          if (command.length > 0) writeToRun(run, command);
          const waitMs = Math.min(Math.max(Number(args?.wait_ms ?? 3000), 200), 30000);
          await sleep(waitMs);
          return asText(`workspace: ${workspace}\nrun: ${run.id}\n> ${command}\n\n${outputTail(run)}`);
        }

        if (run === null) return asText("nincs élő terminál-futás — előbb action=run (vagy nyisd meg a panel terminálját)");

        if (action === "insert") {
          if (command.length === 0) return asText("az insert parancsot kér (command)");
          // ENTER NÉLKÜL: a héj a sort puffereli, a felhasználó Enterje futtatja.
          // A host echo-zza, mert a csővezetékes héj nem tenné.
          run.output += `\r\n> ${command}`;
          if (run.output.length > 200000) run.output = run.output.slice(-200000);
          run.child.stdin.write(command);
          return asText(`beillesztve a(z) ${run.id} terminálba Enter nélkül: ${command}`);
        }

        if (action === "input") {
          if (command.length === 0) return asText("az input parancsot kér (command)");
          const result = writeToRun(run, command);
          if (result.ok !== true) return asText(`nem sikerült: ${result.error}`);
          await sleep(500);
          return asText(outputTail(run));
        }

        if (action === "stop") {
          const failure = killRun(run);
          return asText(failure === null ? `leállítva: ${run.id}` : `a leállítás nem sikerült: ${failure}`);
        }

        return asText(outputTail(run));
      }
    }));
  } catch (error) {
    ctx?.logger?.warn?.(`[ui-extras] a terminal tool nem regisztrálható: ${String(error)}`);
  }
}

// ------------------------------------------------- ágens-terminál postafiók (2026-11-13)

/**
 * MIÉRT fájl és nem HTTP: az ágens toolja az **AGENT-síkon** fut (a preset
 * kompozíciójában), a panel `RUNS` állapota a **HOST-síkon** él. A két sík
 * között nincs közös szolgáltatás (a preset `isolate` realmjei miatt), a HTTP
 * végpont pedig tokent kérne. Egy kérés/válasz fájlpár determinisztikus,
 * síkfüggetlen, és nem igényel hitelesítést.
 *
 * A host itt figyeli a `state\terminal-request.json`-t, végrehajtja a kérést a
 * panel `RUNS` nyilvántartásán, és a `state\terminal-response.json`-ba írja a
 * választ. Az agent-oldali tool (`plugins\dsh-terminal-tool`) ezt a fájlpárt
 * használja.
 */
const handledMailboxIds = new Set();

/** A postafiók fájlpárjai a repó `state\` mappájában. */
function terminalMailboxPaths() {
  const stateDir = join(STATE_DIR);
  return {
    request: join(stateDir, "terminal-request.json"),
    response: join(stateDir, "terminal-response.json")
  };
}

/** @param {object} payload */
function writeTerminalResponse(payload) {
  try {
    const { response } = terminalMailboxPaths();
    writeFileSync(response, JSON.stringify(payload), "utf8");
  } catch {
    /* a postafiók hibája nem hathat a panelre */
  }
}

/**
 * Egy postafiók-kérés végrehajtása a panel állapotán.
 * @param {object} request
 * @returns {Promise<object>} a válasz törzse
 */
async function runMailboxAction(request) {
  const action = String(request?.action ?? "output").toLowerCase();
  const command = typeof request?.command === "string" ? request.command : "";
  const workspace = typeof request?.workspace === "string" && request.workspace.length > 0
    ? request.workspace
    : (lastRunWorkspace ?? process.cwd());
  // A hívó munkamenet azonosítója (a terminal tool `clientId` mezője). Üres,
  // ha a kérés nem hozta: ilyenkor a korábbi viselkedés érvényes.
  const clientId = typeof request?.clientId === "string" ? request.clientId : "";

  if (action === "list") {
    return {
      ok: true,
      runs: [...RUNS.values()].map((run) => ({
        id: run.id,
        workspace: run.workspace,
        done: run.done === true,
        code: run.code,
        label: run.label
      }))
    };
  }

  let run = latestLiveRun();
  /** A hívó SAJÁT élő futása (csak ha a kérés hozott munkamenet-azonosítót). */
  const ownedLive = () => {
    if (clientId === "") return null;
    const live = [...RUNS.values()].filter((candidate) => candidate.done !== true && candidate.owner === clientId);
    return live.length > 0 ? live[live.length - 1] : null;
  };
  if (clientId !== "") {
    const owned = ownedLive();
    if (owned !== null) run = owned;
  }

  if (action === "run") {
    // 2026-11-30: CSAK a SAJÁT munkamenet terminálját használjuk újra; a döntés
    // tiszta függvényben van (`terminal-runs.js`, teszttel). clientId nélkül a
    // korábbi viselkedés érvényes, ezért a felhasználó panelje nem törik el.
    const reusable = pickReusableRun([...RUNS.values()], workspace, clientId);
    if (reusable === null) {
      const id = startRun(workspace, null, clientId);
      run = RUNS.get(id) ?? null;
    } else {
      run = reusable;
    }
    if (run === null) return { ok: false, error: "nem indult el a terminál" };
    lastRunWorkspace = workspace;
    if (command.length > 0) writeToRun(run, command);
    const waitMs = Math.min(Math.max(Number(request?.waitMs ?? 3000), 200), 30000);
    await sleep(waitMs);
    return { ok: true, runId: run.id, workspace, output: outputTail(run) };
  }

  if (run === null) return { ok: false, error: "nincs élő terminál-futás; előbb action=run" };

  if (action === "insert") {
    if (command.length === 0) return { ok: false, error: "az insert parancsot kér (command)" };
    // ENTER NÉLKÜL: a héj puffereli a sort, a felhasználó Enterje futtatja.
    // A host echo-zza, mert a csővezetékes héj nem tenné.
    run.output += `\r\n> ${command}`;
    if (run.output.length > 200000) run.output = run.output.slice(-200000);
    run.child.stdin.write(command);
    return { ok: true, runId: run.id, output: `beillesztve Enter nélkül: ${command}` };
  }

  if (action === "input") {
    if (command.length === 0) return { ok: false, error: "az input parancsot kér (command)" };
    const result = writeToRun(run, command);
    if (result.ok !== true) return { ok: false, error: result.error };
    await sleep(500);
    return { ok: true, runId: run.id, output: outputTail(run) };
  }

  if (action === "stop") {
    const failure = killRun(run);
    return failure === null
      ? { ok: true, runId: run.id, output: `leállítva: ${run.id}` }
      : { ok: false, error: `a leállítás nem sikerült: ${failure}` };
  }

  return { ok: true, runId: run.id, output: outputTail(run) };
}

/** Egy kérés kiszolgálása, ha új (az `id` a deduplikáció kulcsa). */
async function drainTerminalMailbox() {
  const { request: requestPath } = terminalMailboxPaths();
  let request;
  try {
    request = JSON.parse(readFileSync(requestPath, "utf8"));
  } catch {
    return; // nincs kérés (vagy félig írt) — ez a normál eset
  }
  const id = request?.id;
  if (typeof id !== "string" || id.length === 0 || handledMailboxIds.has(id)) return;
  // ELAVULT KÉRÉS ELDOBÁSA. A kérésfájl a lemezen marad, a `handledMailboxIds`
  // viszont MEMÓRIABELI, ezért a harness újraindulásakor (üres halmaz) a
  // legutolsó kérést újra végrehajtaná. Mért eset (2026-11-13, 21:15:56Z):
  // egy korábbi `insert` a boot UTÁN újra beíródott a panelbe — `run` esetén ez
  // minden bootnál lefuttatna egy parancsot. Ezért a 30 s-nál régebbi kérést
  // eldobjuk (a tool oldalán egy kérés élettartama legfeljebb ~38 s).
  let requestAgeMs = 0;
  try {
    requestAgeMs = Date.now() - statSync(requestPath).mtimeMs;
  } catch {
    /* olvashatatlan mtime esetén nem dobjuk el */
  }
  if (requestAgeMs > 30000) {
    diagLine(`mailbox: elavult kérés eldobva (${Math.round(requestAgeMs / 1000)} s) id=${id}`);
    return;
  }
  handledMailboxIds.add(id);
  if (handledMailboxIds.size > 64) {
    const oldest = handledMailboxIds.values().next().value;
    if (oldest !== undefined) handledMailboxIds.delete(oldest);
  }
  diagLine(`mailbox: ${String(request.action)} id=${id}`);
  try {
    const result = await runMailboxAction(request);
    writeTerminalResponse({ id, ...result });
  } catch (error) {
    writeTerminalResponse({ id, ok: false, error: String(error?.message ?? error) });
  }
}

/**
 * A postafiók figyelése. A `ctx.effect` miatt a plugin leszerelésekor leáll.
 * @returns {() => void} disposer
 */
function startTerminalMailbox() {
  const timer = setInterval(() => {
    void drainTerminalMailbox();
  }, 250);
  timer.unref?.();
  return () => clearInterval(timer);
}

function apply(ctx) {
  // The answerer is registered BEFORE the web-server guard: remembering an
  // approval type is useful even in a composition without a browser route, and
  // losing it silently would reintroduce the repeated prompt.
  ctx.effect(() => installApprovalAnswerer(ctx), "ui-extras: remembered approvals");

  // ── ágens-terminál: HOST oldal ─────────────────────────────────────────
  // A host-síkon NEM regisztrálunk agent-toolt: az ágens tool-listája a preset
  // (agent-plane) kompozícióból jön, ezért a `terminal` toolt a
  // `plugins\dsh-terminal-tool` adja, a preset-bejegyzéssel. Itt csak a
  // postafiók figyelése van, ami a panel `RUNS` állapotát szolgálja ki.
  // A korábbi boot panel-futásainak visszatöltése ELŐBB, mint a postafiók
  // elindul: így a `list` már a valós, túlélő futásokat is mutatja.
  try {
    restoreRuns();
  } catch (error) {
    diagLine(`runs: a visszatoltes hibara futott: ${String(error?.message ?? error)}`);
  }
  // Egyszeri kulcs-kanonizálás: a panel állapotfájljaiban a `C:`\s / `D:`\s
  // írásmód ugyanazt a projektet jelentette, ezért dupla bejegyzések voltak.
  try {
    const migrated = migrateWorkspaceKeys();
    if (migrated.layout + migrated.runnables + migrated.runs > 0) {
      diagLine(`workspace-kulcsok kanonizalva: layout=${migrated.layout} runnables=${migrated.runnables} runs=${migrated.runs}`);
    }
  } catch (error) {
    diagLine(`workspace-kulcsok kanonizalasa hibara futott: ${String(error?.message ?? error)}`);
  }
  // Halott terminál-csempék törlése a layoutból: minden boot új `run-N`-eket
  // oszt, a régi `height:run-*` kulcsok pedig megmaradnak, és a panel
  // MINDEGYIKHEZ külön (üres) csempét rajzol. Mért eset (2026-11-14): hét
  // `height:run-*` kulcs egy munkaterületre, miközben egy futás élt — a
  // felhasználó ezt „szaporodó üres terminálablakként" látja.
  try {
    const pruned = pruneLayoutRuns();
    if (pruned.height + pruned.active > 0) {
      diagLine(`layout: ${pruned.height} halott csempe-kulcs es ${pruned.active} active torolve`);
    }
  } catch (error) {
    diagLine(`layout tisztitas hiba: ${String(error?.message ?? error)}`);
  }
  ctx.effect(() => startTerminalMailbox(), "ui-extras: terminal mailbox");
  diagLine("apply: terminal mailbox elindult");

  if (ctx.webServer === undefined) return;

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/approvals",
    handler: (req, res) => handleApprovals(req, res, new URL(req.url ?? "/", "http://dsh.invalid"))
  }), "ui-extras: approvals route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/i18n",
    handler: (req, res) => handleI18n(req, res)
  }), "ui-extras: i18n report route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/log",
    handler: (req, res) => handleClientLog(req, res)
  }), "ui-extras: client log route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/workspace",
    handler: (_req, res) => handleWorkspace(res)
  }), "ui-extras: default workspace route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/layout",
    handler: (req, res) => handleLayout(req, res, new URL(req.url ?? "/", "http://dsh.invalid"))
  }), "ui-extras: panel layout route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/harness-url",
    handler: (_req, res) => handleHarnessUrl(res)
  }), "ui-extras: harness url route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/balance",
    handler: (_req, res) => handleBalance(ctx, res)
  }), "ui-extras: balance route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/alibaba",
    handler: (_req, res) => handleAlibabaBilling(res)
  }), "ui-extras: alibaba bill route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/usage",
    handler: (req, res) => handleUsage(req, res, new URL(req.url ?? "/", "http://dsh.invalid"))
  }), "ui-extras: usage route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/openrouter",
    handler: (_req, res) => handleOpenRouter(res)
  }), "ui-extras: openrouter balance route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/workspace-session",
    handler: (req, res) => handleWorkspaceSession(req, res, new URL(req.url ?? "/", "http://dsh.invalid"), ctx)
  }), "ui-extras: workspace session route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/git",
    handler: (req, res) => handleGit(req, res)
  }), "ui-extras: git route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/cmd",
    handler: (req, res) => handleCmd(req, res, new URL(req.url ?? "/", "http://dsh.invalid"))
  }), "ui-extras: run-command route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/ssh",
    handler: (req, res) => handleSsh(req, res, new URL(req.url ?? "/", "http://dsh.invalid"))
  }), "ui-extras: ssh route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/github",
    handler: (req, res) => handleGithub(req, res)
  }), "ui-extras: github route");

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/github-action",
    handler: (req, res) => handleGithubAction(req, res)
  }), "ui-extras: github action route");

  // ── Auto-route célja PANELENKÉNT (2026-10-22) ─────────────────────────────
  // MERT HIBA: a proxy a `settings.yaml` `auto-router.models[].name` mezőjébe
  // írt címkével dolgozott, az viszont EGY, GLOBÁLIS bejegyzés — a három
  // párhuzamos panel ezért mindig ugyanazt a modellt mutatta. A proxynál a
  // címke-írás ki van kapcsolva (config.json `autoLabel.enabled: false`), a
  // tényleges cél pedig innen, session-önként jön.
  //
  // MIÉRT A HOST SZÁMOL: a proxy a kérést a `messages` listából azonosítja
  // (FNV-1a az ELSŐ felhasználói üzenet szövegéből, 1200 karakterig — lásd
  // proxy.mjs `firstUserKeyOf`). A böngésző ezt nem tudja hűségesen
  // kiszámolni: a DSH a beszélgetést konvertálva küldi (a rendszerprompt a
  // kliensen nem is látszik), egy hosszú session ablaka pedig nem is
  // tartalmazza az első üzenetet. A host az `llm/stream` waterfallon minden
  // kérésnél megkapja a `sessionId`-t ÉS a `messages` listát — ugyanazt,
  // amiből a proxy hash-el —, így itt egyszer, pontosan kiszámolható; a
  // proxy `/healthz?session=<hash>` szűrője pedig visszaadja a session saját
  // Auto-célját.
  //
  // Kikapcsolás: config.json `autoLabel.enabled: true` visszaállítja a régi,
  // globális viselkedést (a kliens ekkor is a host végpontot kérdezi).
  const HEALTHZ_URL = process.env.PROXY_HEALTH_URL ?? 'http://127.0.0.1:4123/healthz';
  /** dsh session id -> a proxy session-kulcsa (firstUser hash). */
  const firstUserBySessionId = new Map();
  const FIRST_USER_SESSIONS_MAX = 500;

  /**
   * Az első felhasználói üzenet szövege PONTOSAN úgy, ahogy a pi-ai adapter a
   * proxy elé küldi: a nem üres `text` blokkok összefűzve ("" közt), a
   * `tool-result` blokkok kimaradnak. Ha kép/fájl blokk van, a proxy JSON-t
   * hashel, amit innen nem lehet hűségesen előállítani -> null (nincs címke).
   */
  function firstUserTextOf(messages) {
    if (!Array.isArray(messages)) return null;
    for (const message of messages) {
      if (!message || message.role !== 'user') continue;
      const blocks = Array.isArray(message.content) ? message.content : [];
      let text = '';
      let representable = true;
      for (const block of blocks) {
        if (!block) continue;
        if (block.type === 'text') {
          if (typeof block.text === 'string' && block.text.length > 0) text += block.text;
          continue;
        }
        if (block.type === 'tool-result') continue;
        representable = false;
        break;
      }
      if (!representable) return null;
      if (text.length === 0) continue; // az üres user-üzenet kiesik a küldésből
      return text;
    }
    return null;
  }

  /** A proxy FNV-1a-ja (proxy.mjs `firstUserKeyOf`): 32 bit, kisbetűs hex. */
  function fnv1aHex(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  /**
   * A pi-ai `sanitizeSurrogates` párja: a magányos szürrogátumokat dobja ki.
   * Csak a hibás UTF-16-ot érinti, a normál szöveget (emoji-párral együtt) nem.
   */
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

  /** Egy kérésből rögzíti a session -> firstUser hash párost (LRU-szerű). */
  function rememberSessionFirstUser(options) {
    const sessionId = options?.sessionId;
    if (sessionId === undefined || sessionId === null) return;
    const text = firstUserTextOf(options?.messages);
    if (text === null) return;
    const id = String(sessionId);
    firstUserBySessionId.delete(id);
    firstUserBySessionId.set(id, fnv1aHex(text.replace(LONE_SURROGATE, '').slice(0, 1200)));
    while (firstUserBySessionId.size > FIRST_USER_SESSIONS_MAX) {
      const oldest = firstUserBySessionId.keys().next().value;
      firstUserBySessionId.delete(oldest);
    }
  }

  // Ugyanaz a hallgatási minta, mint a beépített dsh-session-checkpoint-policy
  // `apply()`-jében: opciók nélküli `ctx.on("llm/stream", ...)`.
  ctx.effect(() => ctx.on("llm/stream", function (options, next) {
    try { rememberSessionFirstUser(options); } catch { /* a kérést nem törhetjük el */ }
    return next();
  }), "ui-extras: session first-user key");

  /** Egy proxy /healthz hívás; hiba esetén null. */
  function fetchProxyHealth(query) {
    try {
      return fetch(HEALTHZ_URL + query, { signal: AbortSignal.timeout(3000) })
        .then(r => r.json())
        .catch(() => null);
    } catch { return Promise.resolve(null); }
  }

  /**
   * A session első felhasználói üzenetének hash-e a DSH ÉLŐ session-állapotából.
   *
   * Miért kell a `llm/stream` mellett ez is: a feljegyzett térkép csak azután
   * tud válaszolni, ha abban a sessionben már ment kérés (a harness
   * újraindítása után tehát a panel addig "Auto"-t mutatna). A `SessionStore`
   * viszont a megnyitott sessionhöz `deriveMessages()`-szel odaadja a
   * modellnek küldendő üzenetlistát — ugyanazt, amiből a proxy hash-el.
   */
  function firstUserKeyOfSession(sessionId) {
    try {
      const store = ctx.sessions;
      if (!store || typeof store.get !== "function") return null;
      const session = store.get(sessionId);
      if (!session || typeof session.deriveMessages !== "function") return null;
      const text = firstUserTextOf(session.deriveMessages());
      if (text === null) return null;
      const key = fnv1aHex(text.replace(LONE_SURROGATE, '').slice(0, 1200));
      // Eltároljuk: a deriveMessages() egy hosszú sessionön nem ingyen van, a
      // panel viszont 5 másodpercenként kérdez. A következő valós kérés
      // (llm/stream) úgyis felülírja a friss értékkel.
      const id = String(sessionId);
      if (!firstUserBySessionId.has(id)) {
        firstUserBySessionId.set(id, key);
        while (firstUserBySessionId.size > FIRST_USER_SESSIONS_MAX) {
          const oldest = firstUserBySessionId.keys().next().value;
          firstUserBySessionId.delete(oldest);
        }
      }
      return key;
    } catch {
      return null;
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: "/ui-extras/auto-target",
    handler: (req, res) => {
      const url = new URL(req.url ?? "/", "http://dsh.invalid");
      const sessionId = url.searchParams.get("session");
      // Elsőként a KÉRÉSBŐL feljegyzett kulcs (az pontosan az, amit a proxy
      // utoljára hashelt); ha az még nincs, az élő session állapotából.
      const key = sessionId === null
        ? null
        : firstUserBySessionId.get(sessionId) ?? firstUserKeyOfSession(sessionId);
      if (key === null) {
        // Ebben a sessionben még nem ment kérés (vagy kép/fájl az első
        // üzenetben): nincs mit mutatni — a panel sima "Auto"-t mutat.
        sendJson(res, { ok: true, known: false, target: null });
        return;
      }
      fetchProxyHealth("?session=" + encodeURIComponent(key)).then(data => {
        const sessions = Array.isArray(data?.intelligent?.sessions) ? data.intelligent.sessions : [];
        // Elméletben egy firstUser hash-hez több session is tartozhat (ha két
        // beszélgetés első üzenete szó szerint azonos). A panel az, amelyik az
        // imént kérést adott, ezért a LEGFRISSEBB találat a sajátja.
        const matches = sessions.filter(s => s && (s.firstUser === key || s.session === key));
        matches.sort((a, b) => Number(a.idleSec ?? 1e9) - Number(b.idleSec ?? 1e9));
        const hit = matches[0] ?? null;
        const target = hit && typeof hit.label === 'string' && hit.label.length > 0
          ? { label: hit.label, reason: hit.reason ?? null, idleSec: hit.idleSec ?? null, firstUser: key }
          : null;
        sendJson(res, { ok: true, known: true, target });
      }).catch(err => {
        sendJson(res, { ok: false, known: true, error: err?.message ?? String(err), target: null });
      });
    }
  }), "ui-extras: auto-target route");

  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: "/ui-extras/assets",
    handler: (req, res) => handleAsset(res, (req.url ?? "").replace(/^\/ui-extras\/assets/u, ""))
  }), "ui-extras: asset route");
}

export { apply, inject };

/**
 * Exported for `tools/check-plugin.mjs`: "stop" has to take the whole process
 * tree, because a shell-only kill leaves `npm run dev` running and holding its
 * port. The check spawns a real shell with a real child and calls this.
 */
export { killRun };

/**
 * Exported for `tools/check-git-commit-lang.mjs`: the commit action's
 * automatic message depends on the `lang` parameter, and that has to be
 * provable against a throw-away repository instead of the real one.
 */
export { handleGithubAction };

/**
 * Exported for the repo-role probe: a repository's ROLE (`main` / `gitlink` /
 * `vendor` / `nested`) plus origin/shallow come from live git state, which a pure
 * unit test cannot prove. The panel shows a badge from these fields, so a wrong
 * classification must be caught before the user sees a misleading row.
 */
export { handleGit };

/**
 * Exported for `tools/check-approvals.mjs`: the type derivation and the rule
 * matcher are the security-relevant part of the remembered-approval store, so
 * they are exercised directly instead of only through a live prompt. The path
 * helpers and the route come with them because a path-scoped rule decides with
 * `approvalPathOf`, and the session store is only reachable through
 * `handleApprovals` — both are checked against a fake request, not a live one.
 */
export { approvalTypeOf, findApprovalRule, readApprovals, writeApprovals, approvalsPath };
export { approvalPathKey, approvalPathOf, approvalPathWithin, approvalPathScopeOf, handleApprovals, sessionApprovalRules, APPROVAL_PATH_KEYS };

/**
 * Exported for `tools/check-usage.mjs`: the price table, the peak-window
 * predicate and the log scan are what the displayed cost is made of, so they are
 * exercised against the real session logs and against explicit instants. The
 * holiday table is exported so `tools/check-plugin.mjs` can prove the client's
 * copy of it has not drifted from this one.
 */
export { isPeakInstant, modelPrices, requestCost, requestCostNet, cacheReadCost, scanUsage, usageSnapshot, sessionsRoot };
export { isFreeModel, grossFamily, grossMultiplier, GROSS_RATES, VAT_PERCENT, DSH_SURCHARGE_PERCENT };

/**
 * Exported for `tools/check-workspace-session.mjs`: the channel route is the one
 * place that mutates the RUNNING host's workspace registry (archive, unarchive,
 * register a channel directory), so its decisions are exercised against a fake
 * registry instead of only through a live server.
 */
export { handleWorkspaceSession, unarchiveSession };
export { CHINESE_HOLIDAYS, beijingDay, holidaysCovered, isChineseHoliday, PEAK_WINDOWS_UTC };

/**
 * Exportalva a `plugins/dsh-ui-extras/test/run-log.test.mjs` tesztnek: a
 * futas-kimenet lemezes tukre az egyetlen hely, ahol a restart utani tartalom
 * megmarad, ezert a primitivek (utvonal, hozzafuzes, farok-olvasas) onalloan
 * merhetok.
 */
export { runLogPath, appendToRunOutput, tailRunLog };
/** A héj-feloldó (teszt: `test/shell-path.test.mjs`) — a PATH-ra hagyatkozás hibája miatt. */
export { windowsShellPath, WINDOWS_SHELL };






