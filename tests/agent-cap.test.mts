import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadDeps } from '../src/deps.mts';
import {
  parseHardwareMatrix,
  probeLocalHost,
  resolveCapabilityRequest,
} from '../src/agent-cap.mts';

function loadHardwareMatrix(rootDir: string) {
  return parseHardwareMatrix(fs.readFileSync(join(rootDir, 'manifests', 'hw-matrix.json'), 'utf8'));
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('probeLocalHost returns honest false hardware flags', () => {
  const probe = probeLocalHost();
  assert.equal(probe.schemaVersion, 1);
  assert.equal(probe.isUpstreamGpu, false);
  assert.equal(probe.isNativeBrowser, false);
  assert.equal(probe.isHardwareCodec, false);
  assert.ok(probe.cpuCount >= 1);
});

test('loadHardwareMatrix loads seeded pools and evidence', () => {
  const matrix = loadHardwareMatrix(root);
  assert.equal(matrix.schemaVersion, 1);
  assert.ok(matrix.pools.length >= 3);
  assert.ok(matrix.evidence.some((e) => e.target === 'cap-skia'));
  assert.ok(matrix.evidence.some((e) => e.target === 'UGDF'));
});

test('resolveCapabilityRequest returns hit, partial (honesty gate), and miss craft briefs', () => {
  const deps = loadDeps(root);
  const matrix = loadHardwareMatrix(root);

  const hit = resolveCapabilityRequest(
    { kind: 'cap-build', target: 'Osmium', os: 'linux', arch: 'x64' },
    deps,
    matrix,
  );
  assert.equal(hit.status, 'hit');
  assert.equal(hit.repo, 'awesome-os/Osmium');
  assert.equal(hit.craftBrief, null);

  const partial = resolveCapabilityRequest(
    { kind: 'hw-compat', target: 'UGDF', os: 'windows', arch: 'x64', requireHardwareCodec: true },
    deps,
    matrix,
  );
  assert.equal(partial.status, 'partial');
  assert.ok(partial.gaps.some((g) => g.includes('isHardwareCodec is false')));
  assert.ok(partial.craftBrief !== null);

  const browserPartial = resolveCapabilityRequest(
    { kind: 'hw-compat', target: 'cap-chromium-content', requireNativeBrowser: true },
    deps,
    matrix,
  );
  assert.equal(browserPartial.status, 'partial');
  assert.ok(browserPartial.gaps.some((g) => g.includes('isNativeBrowser is false')));

  const miss = resolveCapabilityRequest(
    { kind: 'hw-compat', target: 'nonexistent-npu-cap', os: 'linux' },
    deps,
    matrix,
  );
  assert.equal(miss.status, 'miss');
  assert.equal(miss.repo, null);
  assert.ok(miss.craftBrief !== null);
});
