/**
 * A terminál-panel futás-választásának tesztjei (`pickReusableRun`).
 *
 * MIÉRT: 2026-11-30-án a `pwsh` hibája miatt minden ágens a közös terminálpanelre
 * váltott, és a panel — munkaterület szerint választva — két munkamenet parancsait
 * szúrta egy shellbe. A javítás a hívó munkamenetéhez köti az újrahasznosítást.
 *
 * Futtatás: `node plugins/dsh-ui-extras/test/terminal-runs.test.mjs`
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pickReusableRun } from "../lib/terminal-runs.js";

const A = "D:\\Herd\\termeszetgyogyaszoktatas-L12";
const B = "D:\\Szerver\\Raider";

const run = (id, workspace, owner, extra = {}) => ({
  id,
  workspace,
  owner,
  startedAt: `2026-11-30T1${id.slice(-1)}:00:00.000Z`,
  done: false,
  recovered: false,
  ...extra
});

test("a MÁSIK munkamenet futása NEM hasznosítható újra (ez volt a hiba)", () => {
  const runs = [run("run-1", A, "session-A")];
  assert.equal(pickReusableRun(runs, A, "session-B"), null, "új shell kell, nem a másiké");
});

test("a SAJÁT futás újrahasznosítható ugyanabban a munkaterületben", () => {
  const own = run("run-2", A, "session-B");
  assert.equal(pickReusableRun([run("run-1", A, "session-A"), own], A, "session-B"), own);
});

test("saját futás MÁS munkaterületen nem hasznosítható (a kért helyen új kell)", () => {
  const runs = [run("run-3", B, "session-B")];
  assert.equal(pickReusableRun(runs, A, "session-B"), null);
});

test("clientId nélkül a KORÁBBI viselkedés: a munkaterület legfrissebb élő futása", () => {
  const newer = run("run-5", A, "session-A", { startedAt: "2026-11-30T20:00:00.000Z" });
  const older = run("run-4", A, null, { startedAt: "2026-11-30T10:00:00.000Z" });
  assert.equal(pickReusableRun([older, newer], A, ""), newer);
  // Más munkaterület legfrissebb futása nem jó.
  assert.equal(pickReusableRun([run("run-6", B, null)], A, ""), null);
});

test("lezárt és visszatöltött (nem írható) futás soha nem hasznosítható", () => {
  const runs = [
    run("run-7", A, "session-B", { done: true }),
    run("run-8", A, "session-B", { recovered: true })
  ];
  assert.equal(pickReusableRun(runs, A, "session-B"), null);
  assert.equal(pickReusableRun(runs, A, ""), null);
});

test("hibás bemenet nem dob (üres lista, hiányzó mezők, nem tömb)", () => {
  assert.equal(pickReusableRun([], A, "session-B"), null);
  assert.equal(pickReusableRun(null, A, "session-B"), null);
  assert.equal(pickReusableRun([{}, { workspace: A }], A, "session-B"), null);
  assert.equal(pickReusableRun([run("run-9", A, "session-B")], "", "session-B"), null);
});
