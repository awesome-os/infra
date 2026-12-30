/**
 * @file tools/aos-cap.mts
 * @description Zero-dependency CLI adapter for the `agent-cap/v1` capability plane.
 * Usage:
 *   node tools/aos-cap.mts probe
 *   node tools/aos-cap.mts matrix
 *   node tools/aos-cap.mts request --target=UGDF [--os=windows] [--arch=x64] [--require-hw-codec] [--require-native-browser] [--require-upstream-gpu]
 *   node tools/aos-cap.mts record-evidence --file=<path> [--dry-run]
 */
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDeps } from '../src/deps.mts';
import {
  parseHardwareMatrix,
  probeLocalHost,
  resolveCapabilityRequest,
  upsertHardwareEvidence,
  validateEvidenceRecord,
} from '../src/agent-cap.mts';

function loadHardwareMatrix(rootDir: string) {
  return parseHardwareMatrix(fs.readFileSync(join(rootDir, 'manifests', 'hw-matrix.json'), 'utf8'));
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [cmd = 'probe', ...args] = process.argv.slice(2);

function getFlag(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

if (cmd === 'probe') {
  console.log(JSON.stringify(probeLocalHost(), null, 2));
} else if (cmd === 'matrix') {
  console.log(JSON.stringify(loadHardwareMatrix(root), null, 2));
} else if (cmd === 'request') {
  const target = getFlag('target');
  if (!target) {
    console.error('Missing --target=<repo-name>');
    process.exit(1);
  }
  const deps = loadDeps(root);
  const matrix = loadHardwareMatrix(root);
  const result = resolveCapabilityRequest(
    {
      kind: 'hw-compat',
      target,
      os: getFlag('os'),
      arch: getFlag('arch'),
      requireHardwareCodec: args.includes('--require-hw-codec'),
      requireNativeBrowser: args.includes('--require-native-browser'),
      requireUpstreamGpu: args.includes('--require-upstream-gpu'),
    },
    deps,
    matrix,
  );
  console.log(JSON.stringify(result, null, 2));
} else if (cmd === 'record-evidence') {
  const file = getFlag('file');
  if (!file) {
    console.error('Missing --file=<path>');
    process.exit(1);
  }
  const dryRun = args.includes('--dry-run');
  const rawJson = fs.readFileSync(resolve(file), 'utf8');
  const validated = validateEvidenceRecord(JSON.parse(rawJson));
  const matrixPath = join(root, 'manifests', 'hw-matrix.json');
  const matrix = parseHardwareMatrix(fs.readFileSync(matrixPath, 'utf8'));
  const updated = upsertHardwareEvidence(matrix, validated);
  if (!dryRun) {
    fs.writeFileSync(matrixPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  }
  console.log(
    JSON.stringify(
      {
        dryRun,
        target: validated.target,
        poolId: validated.poolId,
        status: validated.status,
        evidenceCount: updated.evidence.length,
        updatedAt: updated.updatedAt,
      },
      null,
      2,
    ),
  );
} else {
  console.error(`Unknown command: ${cmd} (expected: probe | matrix | request | record-evidence)`);
  process.exit(1);
}
