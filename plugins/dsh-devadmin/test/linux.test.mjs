import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLinuxSites } from "../lib/linux.js";

test("Linux devadmin: Laravel public/index.php-t és .dsh/dev.yaml-t felismer", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-devadmin-linux-"));
  try {
    const project = join(root, "demo");
    mkdirSync(join(project, "public"), { recursive: true });
    mkdirSync(join(project, ".dsh"), { recursive: true });
    writeFileSync(join(project, "public", "index.php"), "<?php echo 'ok';");
    writeFileSync(join(project, ".dsh", "dev.yaml"), "domain: demo.test\nphp: system\n");
    const sites = discoverLinuxSites([root]);
    assert.equal(sites.length, 1);
    assert.equal(sites[0].domain, "demo.test");
    assert.equal(sites[0].docroot, join(project, "public"));
    assert.equal(sites[0].name, "demo");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Linux devadmin: index.php nélküli projektet kihagy", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-devadmin-linux-"));
  try {
    mkdirSync(join(root, "empty"), { recursive: true });
    assert.deepEqual(discoverLinuxSites([root]), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
