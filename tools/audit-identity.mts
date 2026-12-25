/**
 * @file tools/audit-identity.mts
 * @description Zero-dependency CLI generating `manifests/identity-registry.json`
 * from `DEPS.json` and reporting per-org/per-grade quality scores.
 *
 * Usage:
 *   node tools/audit-identity.mts
 *   node tools/audit-identity.mts --write
 *   node tools/audit-identity.mts --json
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDeps } from '../src/deps.mts';
import { buildUnifiedIdentityRegistry } from '../src/identity.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  const start = performance.now();
  const args = process.argv.slice(2);
  const shouldWrite = args.includes('--write');
  const asJson = args.includes('--json');

  const deps = loadDeps(root);
  const registry = buildUnifiedIdentityRegistry(deps);

  if (shouldWrite) {
    const outDir = resolve(root, 'manifests');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, 'identity-registry.json'),
      JSON.stringify(registry, null, 2) + '\n',
      'utf8',
    );
  }

  const elapsedMs = (performance.now() - start).toFixed(2);

  if (asJson) {
    console.log(JSON.stringify({ elapsedMs: Number(elapsedMs), ...registry }, null, 2));
  } else {
    console.log(`[timing] audit-identity -> ${elapsedMs} ms`);
    console.log('');
    console.log('=== Unified Capability Identity Registry ===');
    console.log(`Repos: ${registry.totals.repos} | Avg Quality Score: ${registry.totals.averageScore}/100`);
    console.log(`By Org: ${JSON.stringify(registry.totals.byOrg)}`);
    console.log(`By Grade: ${JSON.stringify(registry.totals.byGrade)}`);
    if (shouldWrite) {
      console.log('Wrote: manifests/identity-registry.json');
    }
    const low = registry.entries.filter((e) => e.qualityScore < 70);
    if (low.length > 0) {
      console.log('');
      console.log(`=== Lowest-Scoring Repos (${low.length}, score < 70) ===`);
      for (const e of low.slice(0, 15)) {
        console.log(`- ${e.repo} (${e.grade}, ${e.qualityScore}): ${e.gaps.join(', ')}`);
      }
    }
  }
}
