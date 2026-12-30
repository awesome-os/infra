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
  upsertHardwareEvidence,
  validateEvidenceRecord,
  type HardwareEvidence,
  type HardwareMatrix,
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

test('validateEvidenceRecord accepts valid record and clones flags', () => {
  const rawFlags = { loaded: true, testsPassed: 12, mfStartupHr: '0x00000000' };
  const record = validateEvidenceRecord({
    target: 'Osmium',
    triplet: '0.0.0-tb51ed57c.d0dcda73.daa72092.0',
    poolId: 'ubuntu-24.04-x64',
    status: 'verified',
    flags: rawFlags,
    runUrl: 'https://github.com/awesome-os/Osmium/actions/runs/123',
    notes: 'All checks passed.',
  });
  assert.equal(record.target, 'Osmium');
  assert.equal(record.status, 'verified');
  assert.deepEqual(record.flags, { loaded: true, testsPassed: 12, mfStartupHr: '0x00000000' });

  rawFlags.loaded = false;
  assert.equal(record.flags.loaded, true);
});

test('validateEvidenceRecord rejects invalid inputs', () => {
  const base = {
    target: 'Osmium',
    triplet: '0.0.0',
    poolId: 'ubuntu-24.04-x64',
    status: 'verified',
    flags: { ok: true },
    runUrl: 'https://github.com/awesome-os/Osmium/actions/runs/123',
    notes: 'ok',
  };

  assert.throws(() => validateEvidenceRecord(null), /JSON object/);
  assert.throws(() => validateEvidenceRecord([]), /JSON object/);
  assert.throws(() => validateEvidenceRecord({ ...base, target: '   ' }), /target/);
  assert.throws(() => validateEvidenceRecord({ ...base, triplet: '' }), /triplet/);
  assert.throws(() => validateEvidenceRecord({ ...base, poolId: '' }), /poolId/);
  assert.throws(() => validateEvidenceRecord({ ...base, status: 'unknown' }), /status/);
  assert.throws(() => validateEvidenceRecord({ ...base, flags: [] }), /flags/);
  assert.throws(() => validateEvidenceRecord({ ...base, flags: { bad: {} } }), /bad/);
  assert.throws(() => validateEvidenceRecord({ ...base, flags: { inf: Infinity } }), /inf/);
  assert.throws(() => validateEvidenceRecord({ ...base, runUrl: 'not-a-url' }), /runUrl/);
  assert.throws(() => validateEvidenceRecord({ ...base, runUrl: 'ftp://example.com/run' }), /protocol/);
  assert.throws(() => validateEvidenceRecord({ ...base, notes: 42 }), /notes/);
});

test('upsertHardwareEvidence updates immutably and sorts by target then poolId', () => {
  const initial: HardwareMatrix = {
    schemaVersion: 1,
    kind: 'awesome-os/hw-matrix',
    updatedAt: '2026-01-01T00:00:00.000Z',
    pools: [
      {
        id: 'ubuntu-24.04-x64',
        os: 'linux',
        arch: 'x64',
        labels: ['os:linux'],
        description: 'Linux pool',
      },
    ],
    evidence: [
      {
        target: 'UGDF',
        triplet: '0.0.0-old',
        poolId: 'win11-x64-dev',
        status: 'partial',
        flags: { isHardwareCodec: false },
        runUrl: 'https://github.com/awesome-os/UGDF/actions/runs/1',
        notes: 'old',
      },
      {
        target: 'cap-skia',
        triplet: '0.0.0-a',
        poolId: 'ubuntu-24.04-x64',
        status: 'verified',
        flags: { loaded: true },
        runUrl: 'https://github.com/awesome-os/cap-skia/actions/runs/1',
        notes: 'skia',
      },
    ],
  };

  const added: HardwareEvidence = {
    target: 'cap-dawn',
    triplet: '0.0.0-d',
    poolId: 'win11-x64-dev',
    status: 'verified',
    flags: { loaded: true },
    runUrl: 'https://github.com/awesome-os/cap-dawn/actions/runs/2',
    notes: 'dawn',
  };

  const withAdded = upsertHardwareEvidence(initial, added, '2026-12-30T00:00:00.000Z');
  assert.equal(initial.evidence.length, 2);
  assert.equal(initial.updatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(withAdded.updatedAt, '2026-12-30T00:00:00.000Z');
  assert.deepEqual(
    withAdded.evidence.map((e) => `${e.target}@${e.poolId}`),
    ['cap-dawn@win11-x64-dev', 'cap-skia@ubuntu-24.04-x64', 'UGDF@win11-x64-dev'],
  );

  const replaced: HardwareEvidence = {
    target: 'ugdf',
    triplet: '0.0.0-new',
    poolId: 'win11-x64-dev',
    status: 'verified',
    flags: { isHardwareCodec: true },
    runUrl: 'https://github.com/awesome-os/UGDF/actions/runs/9',
    notes: 'verified',
  };

  const withReplaced = upsertHardwareEvidence(withAdded, replaced, '2026-12-30T01:00:00.000Z');
  assert.equal(withAdded.evidence.find((e) => e.target === 'UGDF')?.notes, 'old');
  assert.equal(withReplaced.evidence.length, 3);
  assert.equal(withReplaced.evidence.find((e) => e.target === 'ugdf')?.notes, 'verified');
});
