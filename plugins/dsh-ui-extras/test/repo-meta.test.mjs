/**
 * A Git panel repó-sorainak SZEREPÉT eldöntő modul tesztje (lib/repo-meta.js).
 *
 * MÉRT ESET (2026-11-29, a felhasználó képe): a Git panel második blokkja
 * `…\tools\nav-online-invoice (master)` + egy 2026-01-05-i commit volt, magyarázat
 * nélkül. Az a repó a fő repóban GITLINKKÉNT (mode 160000) szerepel, sekély
 * másolat, az originje `https://github.com/nav-gov-hu/Online-Invoice.git` — a
 * panelnek ezt feliratoznia kell, nem a munkaterület saját repójaként mutatnia.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyRepository,
  originLabel,
  normalizeRepoPath,
} from "../lib/repo-meta.js";

const root = "D:\\Herd\\termeszetgyogyaszoktatas-L12";

test("repo-meta: a munkaterület gyökere a FŐ repó", () => {
  const meta = classifyRepository({ path: root, root });
  assert.equal(meta.nested, false);
  assert.equal(meta.role, "main");
  assert.equal(meta.gitlink, false);
  assert.equal(meta.ignoredByParent, false);
});

test("repo-meta: a gitlinkként rögzített beágyazott repó (mért NAV eset)", () => {
  const meta = classifyRepository({
    path: root + "\\tools\\nav-online-invoice",
    root,
    treeMode: "160000",
    shallow: true,
    origin: "https://github.com/nav-gov-hu/Online-Invoice.git",
  });
  assert.equal(meta.nested, true);
  assert.equal(meta.gitlink, true);
  assert.equal(meta.role, "gitlink");
  assert.equal(meta.shallow, true);
  assert.equal(meta.originLabel, "github.com/nav-gov-hu/Online-Invoice");
});

test("repo-meta: a fő repó által kizárt beágyazott repó VENDOR", () => {
  const meta = classifyRepository({
    path: root + "\\tools\\vendor-klon",
    root,
    ignored: true,
    origin: "git@github.com:valaki/vendor-klon.git",
  });
  assert.equal(meta.nested, true);
  assert.equal(meta.gitlink, false);
  assert.equal(meta.role, "vendor");
  assert.equal(meta.ignoredByParent, true);
});

test("repo-meta: a nyoma nélküli beágyazott repó egyszerűen NESTED", () => {
  const meta = classifyRepository({ path: root + "\\tools\\nav-online-invoice", root });
  assert.equal(meta.role, "nested");
  assert.equal(meta.gitlink, false);
});

test("repo-meta: a meghajtó betűje és az elválasztó nem számít az összevetésben", () => {
  assert.equal(normalizeRepoPath("C:\\Herd\\Projekt\\"), "c:/herd/projekt");
  const meta = classifyRepository({ path: "d:/herd/projekt", root: "D:\\Herd\\Projekt" });
  assert.equal(meta.nested, false);
});

test("repo-meta: az origin rövid alakja minden szokásos URL-formából", () => {
  assert.equal(originLabel("https://github.com/nav-gov-hu/Online-Invoice.git"), "github.com/nav-gov-hu/Online-Invoice");
  assert.equal(originLabel("https://github.com/svandor/Deepseek-Harness"), "github.com/svandor/Deepseek-Harness");
  assert.equal(originLabel("git@github.com:svandor/Vector.git"), "github.com/svandor/Vector");
  assert.equal(originLabel("ssh://git@example.com:2222/team/repo.git"), "example.com/team/repo");
  assert.equal(originLabel("https://user:token@example.com/team/repo.git"), "example.com/team/repo");
  assert.equal(originLabel(""), "");
  assert.equal(originLabel("nem-url"), "nem-url");
});
