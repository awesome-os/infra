/**
 * @file tools/verify-all.mts
 * @description Unified single-command AwesomeOS / Stealify verification gate.
 * Runs FS coupling, cross-host determinism, graph integrity + ABI sealing,
 * and unit tests in one fast pass with deterministic JSON & timing output.
 *
 * Usage:
 *   node tools/verify-all.mts
 *   node tools/verify-all.mts --json
 *   node tools/verify-all.mts --skip-tests
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const asJson = process.argv.includes('--json');
const skipTests = process.argv.includes('--skip-tests');

interface GateStep {
  readonly name: string;
  readonly command: readonly string[];
  readonly ok: boolean;
  readonly exitCode: number;
  readonly elapsedMs: number;
}

const checks: Array<{ name: string; command: string[] }> = [
  { name: 'fs-coupling', command: [process.execPath, 'tools/audit-fs-coupling.mts', '--strict'] },
  { name: 'determinism', command: [process.execPath, 'tools/check-determinism.mts', '--check'] },
  { name: 'graph-and-sealing', command: [process.execPath, 'tools/check-graph-integrity.mts', '--strict-islands', '--seal-check'] },
];

if (!skipTests) {
  checks.push({
    name: 'unit-tests',
    command: [
      process.execPath,
      '--test',
      'tests/verify.test.mts',
      'tests/storage-port.test.mts',
      'tests/prebuilt-loader.test.mts',
      'tests/determinism.test.mts',
      'tests/sealing.test.mts',
      'tests/graph-integrity.test.mts',
      'tests/identity.test.mts',
      'tests/infra.test.mts',
      'tests/sync-releases.test.mts',
    ],
  });
}

const totalStart = performance.now();
const steps: GateStep[] = [];

for (const check of checks) {
  const t0 = performance.now();
  const res = spawnSync(check.command[0], check.command.slice(1), {
    cwd: root,
    stdio: asJson ? 'pipe' : 'inherit',
    encoding: 'utf8',
  });
  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  const exitCode = res.status ?? 1;
  steps.push({ name: check.name, command: check.command, ok: exitCode === 0, exitCode, elapsedMs });
  if (!asJson) {
    console.log(`[timing] verify-all:${check.name} -> ${elapsedMs} ms (${exitCode === 0 ? 'PASS' : 'FAIL'})`);
  }
}

const totalMs = Number((performance.now() - totalStart).toFixed(2));
const ok = steps.every((s) => s.ok);

if (asJson) {
  console.log(JSON.stringify({ schema: 'stealify.verify-all.v1', ok, totalMs, steps }, null, 2));
} else {
  console.log(`[timing] verify-all:TOTAL -> ${totalMs} ms (${ok ? 'PASS' : 'FAIL'})`);
}

process.exit(ok ? 0 : 1);
