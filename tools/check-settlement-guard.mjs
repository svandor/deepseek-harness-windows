#!/usr/bin/env node
/**
 * dsh-settlement-guard ellenőrző.
 *
 * MIÉRT: a plugin a boot gráfba kerül (profile junction + agent-preset bejegyzés),
 * ezért a „telepítve van-e" kérdésre nem elég a fájlok megléte — a junctionnek a
 * repó pluginjára kell mutatnia, a preset-bejegyzésnek pedig érvényesnek kell
 * lennie, különben a javítás NÉMÁN nem lép életbe (a harness a következő
 * indításnál betölti, hiba esetén csak a naplóban szól).
 *
 * Használat:
 *   node tools/check-settlement-guard.mjs            # összefoglaló, kilépés 0/1
 *   node tools/check-settlement-guard.mjs --verbose  # minden ellenőrzés
 *
 * Kilépés: 0 = minden rendben, 1 = a repó része hibás, 2 = csak a telepítés hiányos.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const verbose = process.argv.includes('--verbose');
const here = fileURLToPath(new URL('.', import.meta.url));
const repo = resolve(here, '..');
const pluginDir = join(repo, 'plugins', 'dsh-settlement-guard');
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');

const REPO_CHECKS = new Set([
  'plugin mappa',
  'package.json (név + ESM)',
  'lib/index.js exportjai (apply, inject, name)',
  'lib/guard.js tiszta logika betölthető'
]);

/** @type {Array<{name: string, fn: () => unknown | Promise<unknown>}>} */
const checks = [
  {
    name: 'plugin mappa',
    fn: () => {
      if (!existsSync(pluginDir)) throw new Error(`nincs: ${pluginDir}`);
      return pluginDir;
    }
  },
  {
    name: 'package.json (név + ESM)',
    fn: () => {
      const file = join(pluginDir, 'package.json');
      if (!existsSync(file)) throw new Error('hiányzó package.json');
      const pkg = JSON.parse(readFileSync(file, 'utf8'));
      if (pkg.name !== 'dsh-settlement-guard') throw new Error(`várt név: dsh-settlement-guard, kapott: ${pkg.name}`);
      if (pkg.type !== 'module') throw new Error('type != module');
      return `${pkg.name}@${pkg.version}`;
    }
  },
  {
    name: 'lib/index.js exportjai (apply, inject, name)',
    fn: async () => {
      const module = await import(pathToFileURL(join(pluginDir, 'lib', 'index.js')).href);
      if (typeof module.apply !== 'function') throw new Error('hiányzó apply');
      if (!Array.isArray(module.inject)) throw new Error('a inject nem lista');
      if (module.name !== 'dsh-settlement-guard') throw new Error(`várt név: dsh-settlement-guard, kapott: ${module.name}`);
      return `name=${module.name}`;
    }
  },
  {
    name: 'lib/guard.js tiszta logika betölthető',
    fn: async () => {
      const module = await import(pathToFileURL(join(pluginDir, 'lib', 'guard.js')).href);
      for (const key of ['decidePreStep', 'isSettlementNotice', 'createInterruptRegistry', 'interruptTargetOf']) {
        if (typeof module[key] !== 'function') throw new Error(`hiányzó export: ${key}`);
      }
      return 'decidePreStep, isSettlementNotice, createInterruptRegistry, interruptTargetOf';
    }
  },
  {
    name: 'junction a profilban',
    fn: () => {
      const junction = join(dshHome, 'profiles', 'node_modules', 'dsh-settlement-guard');
      if (!existsSync(junction)) throw new Error(`nincs junction: ${junction}`);
      if (!existsSync(join(junction, 'lib', 'index.js'))) throw new Error('a junction nem a plugint látja');
      return junction;
    }
  },
  {
    name: 'agent-preset bejegyzés',
    fn: () => {
      const preset = join(dshHome, '.agent-presets', 'standard-free', 'agent.cordis.yml');
      if (!existsSync(preset)) throw new Error(`nincs preset: ${preset}`);
      const text = readFileSync(preset, 'utf8');
      if (!text.includes('dsh-settlement-guard')) throw new Error('a preset nem tartalmazza a plugint');
      const lines = text.split(/\r?\n/u);
      const index = lines.findIndex((line) => line.includes('name: dsh-settlement-guard'));
      if (index < 0) throw new Error('nincs `name: dsh-settlement-guard` sor');
      const previous = lines[index - 1] ?? '';
      if (!/^\s*-\s*id:\s*\S+/u.test(previous)) throw new Error(`a bejegyzés előtti sor nem id: — ${previous}`);
      return `${preset} (${previous.trim()})`;
    }
  },
  {
    name: 'napló (opcionális, ha már futott)',
    fn: () => {
      const log = join(dshHome, 'settlement-guard.log');
      if (!existsSync(log)) return 'még nincs (a plugin a következő indításnál ír először)';
      const lines = readFileSync(log, 'utf8').split(/\r?\n/u).filter((line) => line.trim() !== '');
      let suppresses = 0;
      for (const line of lines) {
        try {
          if (JSON.parse(line).kind === 'suppress') suppresses += 1;
        } catch {
          /* sérült sor: nem számoljuk */
        }
      }
      return `${lines.length} sor, ebből ${suppresses} elnyelés`;
    }
  }
];

const results = [];
for (const item of checks) {
  try {
    results.push({ name: item.name, ok: true, detail: String(await item.fn()) });
  } catch (error) {
    results.push({ name: item.name, ok: false, detail: String(error?.message ?? error) });
  }
}

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  const optional = item.name === 'napló (opcionális, ha már futott)';
  if (!verbose && item.ok && optional) continue;
  console.log(`${item.ok ? 'OK  ' : 'HIBA'} ${item.name}: ${item.detail}`);
}
if (verbose) console.log(`\nDSH home: ${dshHome}`);

if (failed.length > 0) {
  const repoBroken = failed.some((item) => REPO_CHECKS.has(item.name));
  console.log(`\n${failed.length} ellenőrzés bukott.`);
  process.exit(repoBroken ? 1 : 2);
}
console.log('\nMinden ellenőrzés zöld.');
process.exit(0);
