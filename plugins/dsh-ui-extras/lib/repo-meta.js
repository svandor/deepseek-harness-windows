/**
 * repo-meta.js — a Git panel repó-sorainak SZEREPE (fő repó / beágyazott repó).
 *
 * MIÉRT: a felhasználó a képen egy „köztes master” sort látott
 * (`…\tools\nav-online-invoice (master)`, egy januári committal) a Git panel
 * második blokkjában, és nem volt világos, mi az. MÉRT OK: az a sor egy
 * BEÁGYAZOTT, harmadik féltől származó git-repó (a NAV Online-Invoice kliens
 * sekély másolata), amelyet a fő repó egy gitlinkként (mode 160000) rögzít —
 * a panel viszont eddig ugyanúgy rajzolta, mint a munkaterület saját repóját.
 * A besorolás ezért a hoston történik, a felület pedig feliratot ad neki.
 *
 * A függvények tiszták (git nélkül), hogy tesztelhetők legyenek
 * (`test/repo-meta.test.mjs`).
 */

/** Útvonal-egyeztetéshez: perjel, kisbetű, záró perjel nélkül. */
export function normalizeRepoPath(value) {
  return String(value ?? "").replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
}

/**
 * `origin` URL → rövid, felismerhető alak („github.com/nav-gov-hu/Online-Invoice”).
 * Ismeretlen alaknál az eredeti szöveget adja vissza (nem hazudik).
 */
export function originLabel(url) {
  const value = String(url ?? "").trim();
  if (value === "") return "";

  const ssh = /^[\w.-]+@([^:/]+)[:/](.+)$/u.exec(value);
  if (ssh !== null) {
    const clean = ssh[2].replace(/^\/+/u, "").replace(/\.git$/iu, "").replace(/\/+$/u, "");

    return `${ssh[1]}/${clean}`;
  }

  try {
    const parsed = new URL(value);
    const clean = parsed.pathname.replace(/^\/+/u, "").replace(/\.git$/iu, "").replace(/\/+$/u, "");

    return clean === "" ? parsed.hostname : `${parsed.hostname}/${clean}`;
  } catch {
    return value;
  }
}

/**
 * Egy repó-sor besorolása.
 *
 * `role`:
 *   - `main`    — a munkaterület saját repója (a panel gombjai erre vonatkoznak),
 *   - `gitlink` — beágyazott repó, amelyet a fő repó adott commitként rögzít
 *                 (submodule-szerű bejegyzés `.gitmodules` nélkül),
 *   - `vendor`  — beágyazott repó, amelyet a fő repó kizár (gitignore): idegen
 *                 függőség másolata,
 *   - `nested`  — egyéb beágyazott repó (pl. külön eszköz a munkaterületen).
 */
export function classifyRepository({
  path = "",
  root = "",
  treeMode = "",
  ignored = false,
  shallow = false,
  origin = "",
} = {}) {
  const nested = normalizeRepoPath(path) !== normalizeRepoPath(root);
  const gitlink = nested && String(treeMode).startsWith("160000");
  const role = !nested ? "main" : gitlink ? "gitlink" : ignored === true ? "vendor" : "nested";

  return {
    nested,
    gitlink,
    ignoredByParent: nested && ignored === true,
    shallow: shallow === true,
    origin: String(origin ?? "").trim(),
    originLabel: originLabel(origin),
    role,
  };
}
