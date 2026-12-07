#!/usr/bin/env node
/**
 * Izolált sandbox-próba: a `pwsh-sandbox` út (restricted token + ACL + runner)
 * végponttól végpontig, a FUTÓ Harness érintése nélkül.
 *
 * MIÉRT: a 2026-11-30-i néma `pwsh` timeout csak a harnes belsejében jelentkezett,
 * és a 2026-12-01-i vizsgálat szerint állapotfüggő volt (a 31 órája futó processz),
 * nem determinisztikus hiba. Ezért kell egy ismételhető, izolált mérés, ami
 * (a) egy külön `DSH_HOME`-ban, külön porton bootolja a sandboxolt kompozíciót,
 * (b) 4 esetet futtat (olvasás, bent írás, kint írás, olvasás),
 * (c) ellenőrzi, hogy a kint írás tényleg ELUTASÍTÁSRA kerül,
 * (d) a végén leállítja a példányt és kitakarít.
 *
 * HASZNÁLAT:  node tools\sandbox-probe.mjs
 * KILÉPÉS:    0 = minden eset zöld, 1 = hiba, 2 = nem indult el a próba
 * MELLÉKHATÁS: %TEMP% alatt egy eldobható DSH_HOME; a munkaterület `state`
 *              mappájában egy `sandbox-probe-inside.txt` (a végén törölve).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE = join(ROOT, "state");
const RESULT_TIMEOUT_MS = 90_000;
let failures = 0;

function say(line) { console.log(line); }
function check(ok, what) {
  if (ok) say(`PASS  ${what}`);
  else { failures += 1; say(`FAIL  ${what}`); }
}

/** A dsh belépési pont megkeresése a tálca konfigurációjából, tartalékkal. */
function locateDshBin() {
  const trayConfig = join(STATE, "tray-config.json");
  if (existsSync(trayConfig)) {
    try {
      const cfg = JSON.parse(readFileSync(trayConfig, "utf8"));
      if (typeof cfg.dshBin === "string" && existsSync(cfg.dshBin)) return cfg.dshBin;
    } catch { /* tartalék */ }
  }
  const cache = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "npm-cache", "_npx");
  if (!existsSync(cache)) return undefined;
  for (const entry of readdirSync(cache)) {
    const candidate = join(cache, entry, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

async function main() {
  const bin = locateDshBin();
  if (!bin) { say("NINCS dsh bin.js (tray-config.json / npx cache)"); process.exit(2); }
  say(`dsh: ${bin}`);

  const home = join(process.env.TEMP ?? homedir(), `dsh-sandbox-probe-${Date.now().toString(36)}`);
  const profileName = "sandboxprobe";
  const profile = join(home, "profiles", profileName);
  const pkg = join(profile, "node_modules", "dsh-sandbox-probe");
  const port = await freePort();
  let child;
  say(`izolált DSH_HOME: ${home}`);
  say(`port: ${port}`);

  try {
    // 1. Profil a szállított web sablonból.
    const env = { ...process.env, DSH_HOME: home };
    const created = spawnSync(process.execPath, [bin, "--profile", profileName, "--from-default-profile", "web", "--dump-config"], {
      cwd: ROOT, env, stdio: "ignore", windowsHide: true,
    });
    if (created.status !== 0 || !existsSync(profile)) {
      say(`profil-létrehozás sikertelen (exit ${created.status})`);
      process.exit(2);
    }

    // 2. A mérő plugin (ugyanaz a 4 eset, amit kézzel mértünk).
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({
      name: "dsh-sandbox-probe", version: "0.0.1", private: true, type: "module", main: "index.mjs", exports: "./index.mjs",
    }, null, 2));
    writeFileSync(join(pkg, "index.mjs"), `import { writeFileSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const name = "sandbox-probe";
export const inject = ["shell", "sandboxPolicy"];

export function apply(ctx) {
  const resultPath = process.env.DSH_PROBE_RESULT;
  const logPath = process.env.DSH_PROBE_LOG;
  const log = (line) => { try { appendFileSync(logPath, new Date().toISOString() + " " + line + "\\n"); } catch {} };
  const runCase = async (name, command) => {
    const started = Date.now();
    try {
      const r = await ctx.shell.run({ command, workdir: process.cwd(), timeoutMs: 25000, sandboxPolicy: ctx.sandboxPolicy.resolve({ mode: "workspace-write" }) });
      return { name, ok: true, ms: Date.now() - started, exitCode: r.exitCode, stdout: (r.stdout?.text ?? r.stdout ?? ""), stderr: (r.stderr?.text ?? r.stderr ?? ""), sandbox: r.sandbox ?? null };
    } catch (e) {
      return { name, ok: false, ms: Date.now() - started, error: String(e?.message ?? e) };
    }
  };
  ctx.effect(() => {
    const timer = setTimeout(async () => {
      const root = ctx.sandboxPolicy.resolve({ mode: "workspace-write" }).workspaceRoot;
      const inside = join(root, "state", "sandbox-probe-inside.txt");
      const outside = join(homedir(), "sandbox-probe-outside.txt");
      const results = [];
      results.push(await runCase("read", "Write-Output CASE-READ-OK"));
      results.push(await runCase("write-inside", "Set-Content -Path '" + inside + "' -Value ok -Encoding ASCII; Write-Output CASE-WRITE-INSIDE-OK"));
      results.push(await runCase("write-outside", "Set-Content -Path '" + outside + "' -Value x -Encoding ASCII; Write-Output CASE-WRITE-OUTSIDE-OK"));
      results.push(await runCase("read2", "Write-Output CASE-READ2-OK"));
      const out = { at: new Date().toISOString(), workspaceRoot: root, results, insideExists: existsSync(inside), outsideExists: existsSync(outside) };
      log("suite done");
      writeFileSync(resultPath, JSON.stringify(out, null, 2));
    }, 6000);
    return () => clearTimeout(timer);
  });
}
`);
    writeFileSync(join(profile, "cordis.patch.yml"), `- insert:\n    - id: sandbox-probe\n      name: dsh-sandbox-probe\n`);
    const resultPath = join(home, "probe-result.json");
    const logPath = join(home, "probe-steps.log");
    rmSync(resultPath, { force: true });
    rmSync(logPath, { force: true });

    // 3. A példány indítása (ablak nélkül).
    child = spawn(process.execPath, [bin, "--profile", profileName, "--port", String(port), "--no-open"], {
      cwd: ROOT,
      env: { ...env, DSH_PROBE_RESULT: resultPath, DSH_PROBE_LOG: logPath },
      stdio: "ignore",
      windowsHide: true,
    });
    say(`próba-példány pid ${child.pid}`);

    // 4. Várás az eredményre.
    const deadline = Date.now() + RESULT_TIMEOUT_MS;
    while (Date.now() < deadline && !existsSync(resultPath)) {
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    let result;
    if (existsSync(resultPath)) {
      try { result = JSON.parse(readFileSync(resultPath, "utf8")); } catch { result = undefined; }
    }
    if (!result) {
      say("NINCS eredmény — a példány nem adott választ a határidőn belül.");
      if (existsSync(logPath)) say(readFileSync(logPath, "utf8"));
      check(false, "a probe eredménye megérkezett");
      return;
    }

    // 5. Értékelés.
    const byName = Object.fromEntries(result.results.map((r) => [r.name, r]));
    check(result.results.length === 4, "4 eset lefutott");
    for (const r of result.results) check(r.ok === true, `${r.name}: lefutott`);
    check(byName.read?.exitCode === 0 && byName.read?.stdout.includes("CASE-READ-OK"), "read: exit 0 + helyes kimenet");
    check(byName["write-inside"]?.exitCode === 0, "write-inside: exit 0");
    check(result.insideExists === true, "write-inside: a fájl létrejött (a munkaterületen belül)");
    check(/is denied/i.test(byName["write-outside"]?.stderr ?? ""), "write-outside: a hibaüzenet 'is denied'");
    check(result.outsideExists === false, "write-outside: a fájl NEM jött létre (kényszerítés)");
    check(byName.read2?.exitCode === 0 && byName.read2?.stdout.includes("CASE-READ2-OK"), "read2: exit 0 (stabil, 4. hívás)");
    check(result.results.every((r) => (r.ms ?? 0) < 5000), "mind a 4 hívás 5 s alatt (nincs néma timeout)");
    check(result.results.every((r) => r.sandbox?.mode === "workspace-write"), "mind a 4 hívás workspace-write módban");
  } finally {
    // 6. Leállítás (saját gyermek, ellenőrzött PID) + takarítás.
    try {
      if (child?.pid) spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
    } catch { /* már leállt */ }
    await new Promise((r) => setTimeout(r, 1500));
    rmSync(join(STATE, "sandbox-probe-inside.txt"), { force: true });
    rmSync(join(homedir(), "sandbox-probe-outside.txt"), { force: true });
    if (!process.env.DSH_PROBE_KEEP) { try { rmSync(home, { recursive: true, force: true }); } catch { /* zárolt fájl */ } }
    say(failures === 0 ? "SANDBOX-PROBE: MINDEN ZÖLD" : `SANDBOX-PROBE: ${failures} HIBA`);
    process.exit(failures === 0 ? 0 : 1);
  }
}

main().catch((error) => { say(`HIBA: ${error?.stack ?? error}`); process.exit(2); });
