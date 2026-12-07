// A terminál-héj feloldásának tesztje.
//
// MÉRT HIBA (2026-12-01): a tálcából induló Harness gyermekfolyamatában a
// `powershell.exe` PATH-feloldása elbukott (`spawn powershell.exe ENOENT`), és
// mivel a terminál-panel `spawn`-ján nem volt `error` kezelő, a kezeletlen
// `error` esemény az egész Harness-t megölte. A javítás: abszolút út, és a
// spawn hibája futás-hibaként zárul.
import { test } from "node:test";
import assert from "node:assert/strict";
import { windowsShellPath, WINDOWS_SHELL } from "../lib/index.js";

const WIN_ROOT = "C:\\Windows";
const EXPECTED = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

test("nem Windows alatt /bin/sh a héj", () => {
  assert.equal(windowsShellPath("linux", {}, () => true), "/bin/sh");
  assert.equal(windowsShellPath("darwin", {}, () => true), "/bin/sh");
});

test("Windows alatt a System32 alatti abszolút utat adja", () => {
  assert.equal(windowsShellPath("win32", { SystemRoot: WIN_ROOT }, () => true), EXPECTED);
});

test("WINDIR is elfogadott SystemRoot hiányában", () => {
  assert.equal(windowsShellPath("win32", { WINDIR: WIN_ROOT }, () => true), EXPECTED);
});

test("ha a beépített PowerShell nem létezik, név szerinti feloldás marad", () => {
  assert.equal(windowsShellPath("win32", { SystemRoot: WIN_ROOT }, () => false), "powershell.exe");
});

test("a létezés-ellenőrzés a valódi abszolút útra fut", () => {
  const seen = [];
  windowsShellPath("win32", { SystemRoot: WIN_ROOT }, (path) => {
    seen.push(path);
    return true;
  });
  assert.deepEqual(seen, [EXPECTED]);
});

test("a modul-szintű WINDOWS_SHELL nem üres, és Windows alatt létező fájlra mutat", () => {
  assert.equal(typeof WINDOWS_SHELL, "string");
  assert.ok(WINDOWS_SHELL.length > 0);
  if (process.platform === "win32") {
    assert.equal(WINDOWS_SHELL, windowsShellPath());
  }
});
