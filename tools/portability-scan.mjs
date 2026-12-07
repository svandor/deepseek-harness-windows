#!/usr/bin/env node
/**
 * portability-scan.mjs — Linux-portolási leltár a repóra.
 *
 * MIRE VALÓ: a Windows → Linux átállás előtt meg kell tudni, MELYIK fájlok
 * hordoznak Windows-specifikus függőséget, és mennyire. Ez az eszköz ezt
 * méri, ismételhetően (a számok a dokumentációba kerülnek: docs/LINUX-ATTELEPITES.md).
 *
 * NEM módosít semmit: csak olvas és riportot ír a kimenetére.
 *
 * KATEGÓRIÁK
 *   A  windows-native     .cs / .exe — natív Windows program (nem futtatható Linuxon)
 *   B  win-only-script    .ps1 .cmd .bat .vbs — PowerShell/cmd/VBS, Linuxon nincs
 *   C  needs-fix          .mjs / .js, ami Windows-specifikus mintát tartalmaz
 *   D  portable           .mjs / .js, tiszta (Linuxon változatlanul fut)
 *   E  data               .json .yml .yaml — konfiguráció (tartalom szerint lehet
 *                         Windows-specifikus, ezért mintát itt is keresünk)
 *
 * HASZNÁLAT
 *   node tools/portability-scan.mjs            # emberi riport
 *   node tools/portability-scan.mjs --json     # gépi (JSON) riport
 *   node tools/portability-scan.mjs --pattern  # minta szerinti bontás
 *   node tools/portability-scan.mjs --csv      # minden találat CSV-ben
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Ezeket a könyvtárakat nem szkenneljük: futásidejű állapot, telepített kód. */
const SKIP_DIRS = new Set([
  ".git",
  "state",
  "node_modules",
  "dist",
  ".dsh-probe",
  ".dsh-task-temp",
  ".test-dsh-home",
  "browser-profiles",
]);

/** A Windowstól függő minták. A `label` a riportban megjelenő név. */
const SIGNALS = [
  { label: "powershell.exe", re: /\bpowershell\.exe\b/i },
  { label: "pwsh", re: /\bpwsh(?:\.exe)?\b/i },
  { label: "cmd.exe", re: /\bcmd(?:\.exe)?\s*\/[cCkK]\b/ },
  { label: "wscript", re: /\bwscript(?:\.exe)?\b/i },
  { label: "schtasks", re: /\bschtasks\b/i },
  { label: "Register-ScheduledTask", re: /\bRegister-ScheduledTask\b/ },
  { label: "CIM/WMI", re: /\b(Get-CimInstance|Win32_\w+|Get-WmiObject)\b/ },
  { label: "taskkill", re: /\btaskkill\b/i },
  { label: "Stop-Process", re: /\bStop-Process\b/ },
  { label: "process.platform", re: /process\.platform/ },
  { label: "win32", re: /['"]win32['"]/ },
  { label: "%TEMP%/LOCALAPPDATA", re: /%(TEMP|LOCALAPPDATA|APPDATA|USERPROFILE)%|LOCALAPPDATA|APPDATA/i },
  { label: "drive-letter-path", re: /["'`]\s?[A-Za-z]:[\\/]/ },
  { label: "mklink/junction", re: /\bmklink\b|[Jj]unction/i },
  { label: "nvidia-smi", re: /nvidia-smi/i },
  { label: "WebView2/Edge", re: /WebView2|msedge/i },
  { label: "explorer.exe/clip.exe", re: /\b(explorer|clip)\.exe\b/i },
  { label: "icacls/ACL", re: /\bicacls\b|AccessControl|\bACL\b/ },
  { label: "registry", re: /\breg(?:\.exe)?\s+(?:add|query|delete)\b|HKEY_|HKLM|HKCU/ },
  { label: "console-hide", re: /-WindowStyle\s+Hidden|CREATE_NO_WINDOW|Start-Process\s+-WindowStyle/i },
];

const WIN_ONLY_EXT = new Set([".ps1", ".cmd", ".bat", ".vbs"]);
const NATIVE_EXT = new Set([".exe", ".dll", ".pdb"]);
const CODE_EXT = new Set([".mjs", ".js", ".cjs"]);
const DATA_EXT = new Set([".json", ".yml", ".yaml"]);

/** Egyszerre olvasott fájlméret-plafon (a nagy naplók/asset-ek kimaradnak). */
const MAX_BYTES = 2 * 1024 * 1024;

/** A saját forrás nem számít (különben a saját mintalistáját találná meg). */
const SELF = join(REPO_ROOT, "tools", "portability-scan.mjs");

async function walk(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      // A böngésző-profilok és a .git minden szinten kimaradnak.
      if (entry.name === ".git") continue;
      await walk(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function classify(rel, ext) {
  if (NATIVE_EXT.has(ext)) return "A-native";
  if (WIN_ONLY_EXT.has(ext)) return "B-win-script";
  if (CODE_EXT.has(ext)) return "code"; // a minták döntenek: C vagy D
  if (DATA_EXT.has(ext)) return "E-data";
  return "other";
}

/** A repó-szintű top-mappa (plugins/dsh-ui-extras/lib/index.js → plugins/dsh-ui-extras). */
function topArea(rel) {
  const parts = rel.split(sep);
  if (parts[0] === "plugins" && parts.length > 1) return `plugins/${parts[1]}`;
  return parts[0] || ".";
}

async function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const showPatterns = argv.includes("--pattern");
  const asCsv = argv.includes("--csv");

  const files = await walk(REPO_ROOT);
  const rows = [];
  const buckets = { "A-native": [], "B-win-script": [], "C-needs-fix": [], "D-portable": [], "E-data": [], other: [] };
  const skippedDirsNote = [...SKIP_DIRS].join(", ");

  for (const abs of files) {
    if (abs === SELF) continue;
    const ext = extname(abs).toLowerCase();
    let size = 0;
    try {
      size = (await stat(abs)).size;
    } catch {
      continue;
    }
    const rel = relative(REPO_ROOT, abs);
    const kind = classify(rel, ext);

    let hits = [];
    let lineCount = 0;
    if (size > 0 && size <= MAX_BYTES) {
      let text;
      try {
        text = await readFile(abs, "utf8");
      } catch {
        text = "";
      }
      if (text) {
        lineCount = text.split("\n").length;
        for (const signal of SIGNALS) {
          const matches = text.match(new RegExp(signal.re.source, signal.re.flags.includes("g") ? signal.re.flags : signal.re.flags + "g"));
          if (matches && matches.length) hits.push({ label: signal.label, count: matches.length });
        }
      }
    }

    const signalCount = hits.reduce((sum, hit) => sum + hit.count, 0);
    let bucket;
    if (kind === "A-native") bucket = "A-native";
    else if (kind === "B-win-script") bucket = "B-win-script";
    else if (kind === "code") bucket = signalCount > 0 ? "C-needs-fix" : "D-portable";
    else if (kind === "E-data") bucket = "E-data";
    else bucket = "other";

    const row = { rel, ext, size, lines: lineCount, bucket, signalCount, hits };
    rows.push(row);
    buckets[bucket].push(row);
  }

  if (asCsv) {
    const lines = ["path,bucket,ext,lines,signals,patterns"];
    for (const row of rows) {
      const patterns = row.hits.map((hit) => `${hit.label}x${hit.count}`).join(" ");
      lines.push(`${row.rel.replace(/"/g, '""')},${row.bucket},${row.ext},${row.lines},${row.signalCount},"${patterns}"`);
    }
    process.stdout.write(lines.join("\n") + "\n");
    return;
  }

  const summary = Object.fromEntries(Object.entries(buckets).map(([key, list]) => [key, list.length]));
  const patternTotals = {};
  for (const row of rows) {
    for (const hit of row.hits) patternTotals[hit.label] = (patternTotals[hit.label] ?? 0) + hit.count;
  }
  const areaTotals = {};
  for (const row of buckets["C-needs-fix"].concat(buckets["B-win-script"])) {
    const area = topArea(row.rel);
    areaTotals[area] = (areaTotals[area] ?? 0) + 1;
  }

  if (asJson) {
    const payload = {
      repoRoot: REPO_ROOT,
      skippedDirs: [...SKIP_DIRS],
      counts: summary,
      patternTotals,
      areaTotals,
      files: rows.map(({ rel, ext, size, lines, bucket, signalCount, hits }) => ({ rel, ext, size, lines, bucket, signalCount, hits })),
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return;
  }

  const line = (text = "") => process.stdout.write(text + "\n");
  line(`# Linux-portolási leltár — ${REPO_ROOT}`);
  line(`# kihagyott mappák: ${skippedDirsNote}`);
  line("");
  line("## Összegzés");
  line(`  A  natív Windows program (.cs/.exe)      : ${summary["A-native"]}`);
  line(`  B  Windows-only szkript (.ps1/.cmd/.vbs) : ${summary["B-win-script"]}`);
  line(`  C  JS, ami javításra szorul               : ${summary["C-needs-fix"]}`);
  line(`  D  JS, ami változatlanul fut Linuxon      : ${summary["D-portable"]}`);
  line(`  E  konfiguráció (.json/.yml/.yaml)        : ${summary["E-data"]}`);
  if (summary.other) line(`  -  egyéb                                  : ${summary.other}`);
  line("");

  if (showPatterns) {
    line("## Minta szerinti összesítés (találatszám)");
    for (const [label, count] of Object.entries(patternTotals).sort((a, b) => b[1] - a[1])) {
      line(`  ${String(count).padStart(5)}  ${label}`);
    }
    line("");
    line("## Terület szerinti bontás (B + C fájlok)");
    for (const [area, count] of Object.entries(areaTotals).sort((a, b) => b[1] - a[1])) {
      line(`  ${String(count).padStart(4)}  ${area}`);
    }
    line("");
  }

  const listSection = (title, list, limit = 40) => {
    line(`## ${title} (${list.length})`);
    const sorted = [...list].sort((a, b) => b.signalCount - a.signalCount || a.rel.localeCompare(b.rel));
    for (const row of sorted.slice(0, limit)) {
      const patterns = row.hits.slice(0, 4).map((hit) => hit.label).join(", ");
      line(`  [${String(row.signalCount).padStart(3)}] ${row.rel}${patterns ? ` — ${patterns}` : ""}`);
    }
    if (sorted.length > limit) line(`  … +${sorted.length - limit} további`);
    line("");
  };

  listSection("B — Windows-only szkriptek", buckets["B-win-script"], 60);
  listSection("C — Javítandó JS (Windows-minta)", buckets["C-needs-fix"], 40);
  line(`## D — Változatlanul futó JS: ${buckets["D-portable"].length} fájl`);
  line(`## A — Natív Windows program: ${buckets["A-native"].map((row) => row.rel).join(", ") || "nincs"}`);
}

await main();
