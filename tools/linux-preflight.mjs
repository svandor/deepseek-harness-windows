#!/usr/bin/env node
/**
 * linux-preflight.mjs — a Linux-áttelepítés követelményeinek ellenőrzése.
 *
 * MIRE VALÓ: a docs/LINUX-ATTELEPITES.md 3. pontjában felsorolt követelményeket
 * méri le egy gépen, mielőtt a DSH-t Linuxon elindítjuk. Nem módosít semmit.
 *
 * HASZNÁLAT
 *   node tools/linux-preflight.mjs             # emberi táblázat
 *   node tools/linux-preflight.mjs --json      # gépi riport
 *   node tools/linux-preflight.mjs --strict    # nem-Linuxon is hibakóddal lép ki
 *
 * KILÉPÉSI KÓD
 *   0 — minden kötelező követelmény rendben (vagy nem Linuxon futunk, tájékoztató mód)
 *   2 — Linuxon kötelező követelmény hiányzik
 *
 * FONTOS: a "kötelező" és az "opcionális" külön van jelölve. A Chromium azért
 * kötelező, mert a `browser` tool és a panelek is rajta futnak (Windows-on ez
 * WebView2/Edge volt); a bwrap/Landlock azért, mert e nélkül a sandbox
 * fail-closed módon `SANDBOX_UNAVAILABLE`-t ad (nem fut sandboxolatlanul).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, platform as osPlatform, release as osRelease, arch as osArch } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const strict = argv.includes("--strict");
const isLinux = osPlatform() === "linux";

/** Parancs futtatása elfogott kimenettel; hiba esetén null (a sandbox csövet tilthat). */
function run(cmd, args = ["--version"]) {
  try {
    const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (result.error) return null;
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    return { status: result.status ?? 0, text };
  } catch {
    return null;
  }
}

/** Végrehajtható fájl keresése PATH-ban (Windows-on is működik, kiterjesztésekkel). */
function which(name) {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, name + ext);
      try {
        if (existsSync(full) && statSync(full).isFile()) return full;
      } catch {
        /* elérhetetlen PATH-bejegyzés */
      }
    }
  }
  return null;
}

function firstLine(text) {
  return (text ?? "").split("\n")[0]?.trim() ?? "";
}

/** Egyszerű major.minor verzió-összevetés (elég a küszöbökhöz). */
function versionAtLeast(text, major, minor = 0) {
  const match = /(\d+)\.(\d+)/.exec(text ?? "");
  if (!match) return false;
  const M = Number(match[1]);
  const m = Number(match[2]);
  return M > major || (M === major && m >= minor);
}

const checks = [];
function add(id, title, status, detail, required, hint) {
  checks.push({ id, title, status, detail, required, hint });
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Platform
// ─────────────────────────────────────────────────────────────────────────────
add(
  "platform",
  "Platform",
  isLinux ? "ok" : "info",
  `${osPlatform()} ${osArch()} (${osRelease()})`,
  false,
  isLinux ? "" : "Ez a riport Windowson készült — a Linux-követelmények itt nem mérhetők.",
);

// ─────────────────────────────────────────────────────────────────────────────
// 2. Node.js >= 22
// ─────────────────────────────────────────────────────────────────────────────
{
  const v = process.versions.node;
  add("node", "Node.js ≥ 22", versionAtLeast(v, 22) ? "ok" : "fail", `v${v}`, true,
    "Telepíts Node.js 22 LTS-t vagy újabbat (pl. nvm/fnm, vagy a disztribúció csomagja).");
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. npm (a motor telepítéséhez) + npx
// ─────────────────────────────────────────────────────────────────────────────
{
  const npmPath = which("npm");
  const npm = npmPath ? run(npmPath) : null;
  add("npm", "npm", npmPath ? "ok" : "fail", npmPath ? firstLine(npm?.text) || npmPath : "nincs a PATH-ban", true,
    "Az npm a Node.js-szel jön; ha hiányzik, a Node-telepítés hiányos.");
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. git + ssh (a repó SSH-remote-on van)
// ─────────────────────────────────────────────────────────────────────────────
{
  const gitPath = which("git");
  const git = gitPath ? run(gitPath) : null;
  add("git", "git", gitPath ? "ok" : "fail", gitPath ? firstLine(git?.text) || gitPath : "nincs a PATH-ban", true,
    "apt install git / dnf install git / pacman -S git");
  const sshPath = which("ssh");
  add("ssh", "openssh-client (ssh)", sshPath ? "ok" : "warn", sshPath ?? "nincs a PATH-ban", false,
    "A repó remote-ja git@github.com:… — SSH nélkül csak HTTPS-szel klónozható.");
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. bash + coreutils (a Linux-kompozíció `bash` toolja)
// ─────────────────────────────────────────────────────────────────────────────
{
  const bashPath = which("bash");
  const bash = bashPath ? run(bashPath, ["--version"]) : null;
  add("bash", "bash", bashPath ? "ok" : "fail", bashPath ? firstLine(bash?.text) || bashPath : "nincs a PATH-ban", true,
    "A motor Linuxon a `bash` toolt mountolja; bash nélkül nincs shell-eszköz.");
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Sandbox: bubblewrap vagy Landlock (fail-closed, ha egyik sincs)
// ─────────────────────────────────────────────────────────────────────────────
{
  const bwrapPath = which("bwrap");
  const bwrap = bwrapPath ? run(bwrapPath, ["--version"]) : null;
  const bwrapOk = Boolean(bwrapPath) && (bwrap?.status ?? 1) === 0;
  const kernelOk = versionAtLeast(osRelease(), 5, 13);
  if (bwrapOk) {
    add("sandbox", "Sandbox (bwrap / Landlock)", "ok", `bwrap ${firstLine(bwrap?.text)}`, true, "");
  } else if (kernelOk) {
    add("sandbox", "Sandbox (bwrap / Landlock)", "warn",
      `bwrap nincs; kernel ${osRelease()} → Landlock lehetséges (részleges kényszerítés)`, true,
      "Ajánlott: apt install bubblewrap (a Landlock ABI a kerneltől függ, és lehet részleges).");
  } else {
    add("sandbox", "Sandbox (bwrap / Landlock)", "fail",
      `bwrap nincs, kernel ${osRelease()} < 5.13 → nincs használható runner`, true,
      "Telepíts bubblewrapet, különben a bash-sandbox SANDBOX_UNAVAILABLE-t ad.");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Chromium / Chrome (browser tool + panelek; Windows-on WebView2/Edge volt)
// ─────────────────────────────────────────────────────────────────────────────
{
  const candidates = ["helium", "chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome", "brave-browser"];
  const absolute = ["/usr/bin/helium", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/snap/bin/chromium", "/usr/bin/brave-browser", "/opt/helium/helium"];
  let found = null;
  for (const name of candidates) {
    const hit = which(name);
    if (hit) {
      found = hit;
      break;
    }
  }
  if (!found) found = absolute.find((path) => existsSync(path)) ?? null;
  add("chromium", "Chromium / Chrome / Helium", found ? "ok" : "fail", found ?? "nem található", true,
    "A `browser` tool és a panelek ezt használják (Edge/WebView2 helyett): apt/dnf install chromium, vagy Helium.");
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. systemd --user (autostart + timerek + felügyelet a tálca helyett)
// ─────────────────────────────────────────────────────────────────────────────
{
  const systemctlPath = which("systemctl");
  const probe = systemctlPath ? run(systemctlPath, ["--user", "show-environment"]) : null;
  const userOk = Boolean(systemctlPath) && (probe?.status ?? 1) === 0;
  let sandboxed = false;
  try {
    sandboxed = readFileSync("/proc/1/comm", "utf8").trim() === "bwrap";
  } catch {
    /* nem Linux / nincs proc */
  }
  if (!userOk && sandboxed) {
    add("systemd", "systemd --user", "info",
      "a DSH bash-sandboxából nem mérhető (PID-namespace); Konsole-ból ellenőrizd", false,
      "Konsole: systemctl --user status — a Plasma alatt működnie kell.");
  } else {
    add("systemd", "systemd --user", userOk ? "ok" : systemctlPath ? "warn" : "fail",
      systemctlPath ? (userOk ? "elérhető" : "systemctl van, de a --user bus nem válaszol") : "nincs systemctl", true,
      "Linuxon a tálca/boot-őr szerepét a systemd --user veszi át (Restart=on-failure, timerek).");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 8b. A Linux shell (2×3 + tálca) és a saját profil
// ─────────────────────────────────────────────────────────────────────────────
{
  const python = which("python3");
  const probe = python ? run(python, ["-c", "import PySide6, PySide6.QtWebEngineWidgets; print(PySide6.__version__)"]) : null;
  const ok = Boolean(python) && (probe?.status ?? 1) === 0;
  add("pyside6", "PySide6 + QtWebEngine (2×3 shell)", ok ? "ok" : "warn",
    ok ? `PySide6 ${firstLine(probe?.text) || "?"}` : "nincs (a shell nem indul)", false,
    "Nobara/Fedora: sudo dnf install python3-pyside6 qt6-qtwebengine");

  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  // A 0.2.2 az első booton importálja a settings.yaml-t, és
  // settings.yaml.imported névre nevezi át; utána a settings-store az igazság.
  const settingsPresent = existsSync(join(home, "settings.yaml")) || existsSync(join(home, "settings.yaml.imported"));
  const items = [
    ["dsh profil", join(home, "profiles", "dsh", "cordis.patch.yml")],
    ["home patch", join(home, "cordis.patch.yml")],
    ...(settingsPresent ? [] : [["settings.yaml", join(home, "settings.yaml")]]),
    ["shell wrapper", join(homedir(), ".local", "bin", "dsh-shell")],
    ["autostart", join(configHome, "autostart", "dsh-shell.desktop")],
  ];
  const missing = items.filter(([, path]) => !existsSync(path)).map(([name]) => name);
  add("install", "Linux install (dsh profil + shell)", missing.length === 0 ? "ok" : "warn",
    missing.length === 0 ? "kész" : `hiányzik: ${missing.join(", ")}`, false,
    "Futtasd: bash install.sh --systemd");
}

{
  const dshBin = which("dsh");
  const expectedFile = fileURLToPath(new URL("../linux/engine-version.txt", import.meta.url));
  let expected = "";
  try {
    expected = readFileSync(expectedFile, "utf8").trim();
  } catch {
    /* nincs pin */
  }
  const actual = dshBin ? firstLine(run(dshBin, ["--version"])?.text) : "";
  const ok = expected.length === 0 || actual.startsWith(expected);
  add("engine", "DSH engine verzió", ok ? "ok" : "warn",
    `telepített: ${actual || "?"}; elvárt: ${expected || "?"}`, false,
    "A repó ezzel a motorral készült; eltérésnél a pluginok viselkedése más lehet.");
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. Opcionális: php + caddy (dev környezet), ollama, nvidia-smi, notify-send
// ─────────────────────────────────────────────────────────────────────────────
{
  const php = which("php");
  add("php", "PHP (dev környezet)", php ? "ok" : "warn", php ? firstLine(run(php)?.text) || php : "nincs a PATH-ban", false,
    "Csak a devadmin / dev környezethez kell (a Windows-os tools\\dev.ps1 megfelelője).");
  const caddy = which("caddy");
  add("caddy", "Caddy (dev környezet)", caddy ? "ok" : "warn", caddy ?? "nincs a PATH-ban", false,
    "Csak a dev környezethez kell; a tools/dev.* Linux-változata használja.");
  const ollama = which("ollama");
  add("ollama", "Ollama (helyi modell, opcionális)", ollama ? "ok" : "info", ollama ?? "nincs a PATH-ban", false,
    "Windows alatt tilos (AGENTS.md 2.1); Linuxon a providers/settings.ollama-local-disabled.yaml szerint kapcsolható vissza.");
  const nvidia = which("nvidia-smi");
  add("nvidia", "nvidia-smi (VRAM-ellenőrzés)", nvidia ? "ok" : "info", nvidia ?? "nincs a PATH-ban", false,
    "A modell-betöltés ellenőrzése (az `ollama ps` ezen a gépen mért módon hamis üres listát ad).");
  const notify = which("notify-send");
  add("notify", "notify-send (értesítés)", notify ? "ok" : "info", notify ?? "nincs a PATH-ban", false,
    "A tálca-értesítések Linux-megfelelője (opcionális).");
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. DSH-home és a motor jelenléte
// ─────────────────────────────────────────────────────────────────────────────
{
  const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  add("dsh-home", "DSH_HOME", existsSync(home) ? "ok" : "info", home, false,
    "A `dsh web` első indítása létrehozza; a pluginok symlinkjei ide kerülnek (profiles/node_modules).");
  const dshBin = which("dsh");
  add("dsh", "dsh CLI", dshBin ? "ok" : "info", dshBin ?? "nincs a PATH-ban", false,
    "npm i -g @deepseek-ai/dsh  (vagy használd közvetlenül: npx @deepseek-ai/dsh@<verzió>).");
}

// ─────────────────────────────────────────────────────────────────────────────
// Riport
// ─────────────────────────────────────────────────────────────────────────────
const failures = checks.filter((check) => check.required && check.status === "fail");
const warnings = checks.filter((check) => check.status === "warn");
const exitCode = failures.length > 0 && (isLinux || strict) ? 2 : 0;

if (asJson) {
  process.stdout.write(JSON.stringify({
    platform: { os: osPlatform(), arch: osArch(), release: osRelease() },
    checks,
    failures: failures.map((check) => check.id),
    warnings: warnings.map((check) => check.id),
    ok: failures.length === 0,
    exitCode,
  }, null, 2) + "\n");
  process.exit(exitCode);
}

const icon = { ok: "OK  ", fail: "HIÁNY", warn: "WARN", info: "INFO" };
const line = (text = "") => process.stdout.write(text + "\n");
line(`# Linux-preflight — ${osPlatform()} ${osArch()} (${osRelease()})`);
if (!isLinux) {
  line("# FIGYELEM: nem Linuxon fut — a Linux-követelmények itt nem mérhetők, a riport tájékoztató.");
}
line("");
line(`${"ÁLLAPOT".padEnd(6)} ${"KÖVETELMÉNY".padEnd(32)} RÉSZLETEK`);
for (const check of checks) {
  const required = check.required ? "*" : " ";
  line(`${icon[check.status] ?? check.status}${required} ${check.title.padEnd(32)} ${check.detail}`);
}
line("");
line("* = kötelező Linuxon. A fail kötelező hiány esetén a DSH nem lesz teljes értékű.");
for (const check of checks) {
  if (check.status !== "ok" && check.hint) line(`  → ${check.title}: ${check.hint}`);
}
line("");
if (!isLinux) {
  line(`PREFLIGHT: tájékoztató riport (${osPlatform()}) — a fenti HIÁNY sorok Linuxon értendők, itt nem hibák.`);
} else {
  line(failures.length === 0 ? "PREFLIGHT: minden kötelező követelmény rendben." : `PREFLIGHT: ${failures.length} kötelező hiány — ${failures.map((check) => check.id).join(", ")}`);
}
process.exit(exitCode);
