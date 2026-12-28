import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkAbiSealing, parseTriplet, type AbiSealRecord } from '../src/sealing.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL_PATH = resolve(root, 'tools', 'check-graph-integrity.mts');

test('parseTriplet parses SemVer-Triplet and standard semver safely', () => {
  const t = parseTriplet('0.0.0-ta49364f6.826f9fc3.b96788bf.0');
  assert.ok(t);
  assert.equal(t.isTriplet, true);
  assert.equal(t.baseVersion, '0.0.0');
  assert.equal(t.target, 'a49364f6');
  assert.equal(t.abi, '826f9fc3');
  assert.equal(t.impl, 'b96788bf');
  assert.equal(t.rev, 0);

  const s = parseTriplet('1.2.3-rc.1+build.42');
  assert.ok(s);
  assert.equal(s.isTriplet, false);
  assert.equal(s.major, 1);
  assert.equal(s.minor, 2);
  assert.equal(s.patch, 3);
  assert.equal(s.abi, null);
  assert.equal(s.prerelease, 'rc.1');
  assert.equal(s.build, 'build.42');

  assert.equal(parseTriplet(''), null);
  assert.equal(parseTriplet('not-a-version'), null);
});

test('clean impl-only bump with identical abi8 passes', () => {
  const prev: AbiSealRecord[] = [
    {
      repo: 'awesome-os/cap-uv-arena',
      capabilityId: 'io.github.awesome-os.cap-uv-arena',
      version: '0.0.0-t83251743.11223344.aaaaaaaa.0',
      abi: '83251743',
      targetTuple: 'x86_64-v3-b8g_v1@dispatch',
    },
  ];
  const next: AbiSealRecord[] = [
    {
      repo: 'awesome-os/cap-uv-arena',
      capabilityId: 'io.github.awesome-os.cap-uv-arena',
      version: '0.0.0-t83251743.11223344.bbbbbbbb.1',
      abi: '83251743',
      targetTuple: 'x86_64-v3-b8g_v1@dispatch',
    },
  ];

  const report = checkAbiSealing(prev, next);
  assert.equal(report.ok, true);
  assert.equal(report.sealedCount, 1);
  assert.equal(report.preservedAbis, 1);
  assert.equal(report.violations.length, 0);
});

test('new backend added alongside existing sealed entry passes', () => {
  const prev: AbiSealRecord[] = [
    {
      repo: 'awesome-os/cap-dawn',
      capabilityId: 'io.github.awesome-os.cap-dawn',
      version: '0.0.0-tc91abcd5.c9a425c5.84b6dba8.0',
      abi: 'c91abcd5',
      targetTuple: 'x86_64-v3-b8g_v1@dispatch',
    },
  ];
  const next: AbiSealRecord[] = [
    ...prev,
    {
      repo: 'awesome-os/cap-dawn',
      capabilityId: 'io.github.awesome-os.cap-dawn',
      version: '0.0.0-taabbccdd.99887766.12345678.0',
      abi: 'aabbccdd',
      targetTuple: 'web(wasm32-simd)-wasi-wasm32',
    },
  ];

  const report = checkAbiSealing(prev, next);
  assert.equal(report.ok, true);
  assert.equal(report.sealedCount, 1);
  assert.equal(report.preservedAbis, 1);
  assert.equal(report.newEntries, 1);
  assert.equal(report.violations.length, 0);
});

test('mutated abi8 on impl-only bump fails with abi-mutated-on-impl-bump', () => {
  const prev: AbiSealRecord[] = [
    {
      repo: 'awesome-os/cap-uv-arena',
      capabilityId: 'io.github.awesome-os.cap-uv-arena',
      version: '0.0.0-t83251743.11223344.aaaaaaaa.0',
      abi: '83251743',
      targetTuple: 'x86_64-v3-b8g_v1@dispatch',
    },
  ];
  const next: AbiSealRecord[] = [
    {
      repo: 'awesome-os/cap-uv-arena',
      capabilityId: 'io.github.awesome-os.cap-uv-arena',
      version: '0.0.0-tdeadbeef.11223344.bbbbbbbb.0',
      abi: 'deadbeef',
      targetTuple: 'x86_64-v3-b8g_v1@dispatch',
    },
  ];

  const report = checkAbiSealing(prev, next);
  assert.equal(report.ok, false);
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].kind, 'abi-mutated-on-impl-bump');
  assert.equal(report.violations[0].prevAbi, '83251743');
  assert.equal(report.violations[0].nextAbi, 'deadbeef');

  // Also detects mutation of the triplet's <abi> segment when explicit abi is omitted.
  const tripletOnlyReport = checkAbiSealing(
    [{ repo: 'awesome-os/cap-foo', version: '0.0.0-t11111111.22222222.33333333.0' }],
    [{ repo: 'awesome-os/cap-foo', version: '0.0.0-t11111111.99999999.44444444.0' }],
  );
  assert.equal(tripletOnlyReport.ok, false);
  assert.equal(tripletOnlyReport.violations[0].kind, 'abi-mutated-on-impl-bump');
});

test('removed sealed abi8 fails with abi-removed', () => {
  const prev: AbiSealRecord[] = [
    {
      repo: 'awesome-os/cap-hw-detect',
      capabilityId: 'io.github.awesome-os.cap-hw-detect',
      version: '0.0.0-tcff1da81.2f2579f5.13d40b80.0',
      abi: 'cff1da81',
      targetTuple: 'x86_64-v3-b8g_v1@dispatch',
    },
  ];
  const next: AbiSealRecord[] = [
    {
      repo: 'awesome-os/cap-hw-detect',
      capabilityId: 'io.github.awesome-os.cap-hw-detect',
      version: '0.0.0',
      abi: null,
      targetTuple: 'x86_64-v3-b8g_v1@dispatch',
    },
  ];

  const report = checkAbiSealing(prev, next);
  assert.equal(report.ok, false);
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].kind, 'abi-removed');
  assert.equal(report.violations[0].prevAbi, 'cff1da81');
  assert.equal(report.violations[0].nextAbi, null);
});

test('current live manifests/identity-registry.json passes self-sealed check', () => {
  const regPath = join(root, 'manifests', 'identity-registry.json');
  const reg = JSON.parse(readFileSync(regPath, 'utf8')) as { entries: AbiSealRecord[] };

  const report = checkAbiSealing(reg.entries, reg.entries);
  assert.equal(report.ok, true);
  assert.ok(report.sealedCount > 0);
  assert.equal(report.preservedAbis, report.sealedCount);
  assert.equal(report.violations.length, 0);

  const cli = spawnSync(
    process.execPath,
    [TOOL_PATH, '--deps', join(root, 'DEPS.json'), '--seal-check', '--registry', regPath],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0);
  assert.match(cli.stdout, /=== ABI Sealing Gate \(\d+\/\d+ sealed ABIs preserved\) ===/);
  assert.match(cli.stdout, /OK: No ABI sealing violations detected\./);
});
