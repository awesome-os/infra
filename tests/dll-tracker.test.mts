import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type DllLedger,
  diffLedgers,
  formatDriftReport,
  parsePrebuiltManifest,
  scanBinaryDirectory,
  sha256File,
  sortAndSerializeLedger,
  validateLedgerText,
} from '../scripts/track-dlls.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('sortAndSerializeLedger produces deterministic output regardless of input order', () => {
  const entryA = {
    abi: 'pe-x64',
    name: 'alpha.dll',
    peVersion: '1.2.3.4',
    platform: 'win32-x64',
    sha256: 'a'.repeat(64),
    sizeBytes: 100,
    source: 'sectium-browser@test',
  };
  const entryB = {
    abi: 'elf-x64',
    name: 'libbeta.so',
    platform: 'linux-x64',
    sha256: 'b'.repeat(64),
    sizeBytes: 200,
    source: 'sectium-browser@test',
  };

  const ledger1: DllLedger = {
    entries: [entryA, entryB],
    org: 'awesome-os',
    schemaVersion: 1,
    sources: {
      'z-src': { entryCount: 1, kind: 'directory-scan' },
      'a-src': { entryCount: 1, kind: 'directory-scan' },
    },
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const ledger2: DllLedger = {
    entries: [entryB, entryA],
    org: 'awesome-os',
    schemaVersion: 1,
    sources: {
      'a-src': { entryCount: 1, kind: 'directory-scan' },
      'z-src': { entryCount: 1, kind: 'directory-scan' },
    },
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const out1 = sortAndSerializeLedger(ledger1);
  const out2 = sortAndSerializeLedger(ledger2);
  assert.equal(out1, out2);
  assert.deepEqual(validateLedgerText(out1).errors, []);
});

test('sha256File and scanBinaryDirectory verify exact streaming SHA-256 and PE/ELF detection', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dll-tracker-'));
  try {
    // Minimal fake PE64 header (MZ + e_lfanew=0x40 + PE\0\0 + machine=0x8664)
    const peBuf = Buffer.alloc(128);
    peBuf[0] = 0x4d;
    peBuf[1] = 0x5a;
    peBuf.writeUInt32LE(0x40, 0x3c);
    peBuf.writeUInt32LE(0x00004550, 0x40);
    peBuf.writeUInt16LE(0x8664, 0x44);

    // Minimal fake ELF x86_64 header
    const elfBuf = Buffer.alloc(64);
    elfBuf[0] = 0x7f;
    elfBuf[1] = 0x45;
    elfBuf[2] = 0x4c;
    elfBuf[3] = 0x46;
    elfBuf.writeUInt16LE(62, 18);

    const dllPath = join(tmp, 'sample.dll');
    const soPath = join(tmp, 'libsample.so');
    writeFileSync(dllPath, peBuf);
    writeFileSync(soPath, elfBuf);
    writeFileSync(join(tmp, 'ignored.txt'), 'not a binary');

    const expectedPeHash = createHash('sha256').update(peBuf).digest('hex');
    const expectedElfHash = createHash('sha256').update(elfBuf).digest('hex');
    assert.equal(await sha256File(dllPath), expectedPeHash);

    const entries = await scanBinaryDirectory(tmp, { source: 'unit-test@v1' });
    assert.equal(entries.length, 2);

    const elfEntry = entries.find((e) => e.name === 'libsample.so');
    const peEntry = entries.find((e) => e.name === 'sample.dll');
    assert.ok(elfEntry && peEntry);
    assert.equal(elfEntry.platform, 'linux-x64');
    assert.equal(elfEntry.abi, 'elf-x64');
    assert.equal(elfEntry.sha256, expectedElfHash);
    assert.equal(elfEntry.sizeBytes, elfBuf.length);

    assert.equal(peEntry.platform, 'win32-x64');
    assert.equal(peEntry.abi, 'pe-x64');
    assert.equal(peEntry.sha256, expectedPeHash);
    assert.equal(peEntry.sizeBytes, peBuf.length);
  } finally {
    rmSync(tmp, { force: true, recursive: true });
  }
});

test('diffLedgers detects added, removed, and modified DLLs', () => {
  const base: DllLedger = {
    entries: [
      {
        abi: 'pe-x64',
        name: 'keep.dll',
        peVersion: '1.0.0.0',
        platform: 'win32-x64',
        sha256: '1'.repeat(64),
        sizeBytes: 10,
        source: 'src@v1',
      },
      {
        abi: 'pe-x64',
        name: 'changed.dll',
        peVersion: '1.0.0.0',
        platform: 'win32-x64',
        sha256: '2'.repeat(64),
        sizeBytes: 20,
        source: 'src@v1',
      },
      {
        abi: 'pe-x64',
        name: 'removed.dll',
        platform: 'win32-x64',
        sha256: '3'.repeat(64),
        sizeBytes: 30,
        source: 'src@v1',
      },
    ],
    org: 'awesome-os',
    schemaVersion: 1,
    sources: {},
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  const current: DllLedger = {
    ...base,
    entries: [
      base.entries[0],
      {
        ...base.entries[1],
        peVersion: '1.0.1.0',
        sha256: '4'.repeat(64),
        sizeBytes: 24,
      },
      {
        abi: 'pe-x64',
        name: 'added.dll',
        platform: 'win32-x64',
        sha256: '5'.repeat(64),
        sizeBytes: 50,
        source: 'src@v1',
      },
    ],
  };

  const diff = diffLedgers(base, current);
  assert.equal(diff.unchangedCount, 1);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0].name, 'added.dll');
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.removed[0].name, 'removed.dll');
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0].after.name, 'changed.dll');
  assert.deepEqual(diff.changed[0].fields, ['sha256', 'sizeBytes', 'peVersion']);

  const report = formatDriftReport(diff);
  assert.ok(report.includes('1 added, 1 removed, 1 changed, 1 unchanged'));
  assert.ok(report.includes('+ [win32-x64] added.dll'));
  assert.ok(report.includes('- [win32-x64] removed.dll'));
  assert.ok(report.includes('~ [win32-x64] changed.dll'));
});

test('parsePrebuiltManifest extracts SemVer-Triplet and per-platform SHA-256 digests', () => {
  const sample = [
    '# Release OCI layers for awesome-os/cap-skia',
    'abi=4beeec2f',
    'signature=fc0c2bc9',
    'impl=ec5913db',
    'version=0.0.0-t4beeec2f.fc0c2bc9.ec5913db.0',
    'source_commit=9b71deb805f29b38ff5ce5c939c822bb4bbccff9',
    `elf_x86_64=${'a'.repeat(64)}`,
    `win32_x86_64=${'b'.repeat(64)}`,
    `linux_x86_64=${'b'.repeat(64)}`,
  ].join('\n');

  const parsed = parsePrebuiltManifest(sample, 'cap-skia');
  assert.equal(parsed.sourceKey, 'cap-skia@0.0.0-t4beeec2f.fc0c2bc9.ec5913db.0');
  assert.equal(parsed.summary.commit, '9b71deb');
  assert.equal(parsed.summary.triplet, '0.0.0-t4beeec2f.fc0c2bc9.ec5913db.0');
  // Identical host metadata hashes collapse to a single truthful `noarch` entry
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries.find((e) => e.platform === 'elf-x64')?.sha256, 'a'.repeat(64));
  assert.equal(parsed.entries.find((e) => e.platform === 'noarch')?.name, 'cap-skia.oci-meta');
  assert.equal(parsed.entries.find((e) => e.platform === 'noarch')?.abi, '0.0.0-t4beeec2f.fc0c2bc9.ec5913db.0');
});

test('committed manifests/dll-versions.json is valid and deterministically sorted', () => {
  const ledgerPath = join(root, 'manifests', 'dll-versions.json');
  const raw = readFileSync(ledgerPath, 'utf8');
  const { errors, ledger } = validateLedgerText(raw);
  assert.deepEqual(errors, []);
  assert.ok(ledger && ledger.entries.length > 0);
});
