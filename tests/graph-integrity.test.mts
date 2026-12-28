import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  analyzeDepsGraph,
  auditUrlsInTargets,
  type DepsManifest,
} from '../tools/check-graph-integrity.mts';

const TOOL_PATH = resolve(import.meta.dirname, '..', 'tools', 'check-graph-integrity.mts');

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'graph-integrity-test-'));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test('detects dangling dependsOn edges and exits 1', async () => {
  await withTempDir(async (dir) => {
    const manifest: DepsManifest = {
      org: 'awesome-os',
      repos: [
        { name: '.github', repo: 'awesome-os/.github', dependsOn: [] },
        { name: 'buildchain', repo: 'awesome-os/buildchain', dependsOn: ['.github'] },
        { name: 'app-a', repo: 'awesome-os/app-a', dependsOn: ['.github', 'buildchain', 'ghost-dep'] },
      ],
    };
    const report = await analyzeDepsGraph(manifest);
    assert.equal(report.ok, false);
    assert.equal(report.danglingEdges.length, 1);
    assert.deepEqual(report.danglingEdges[0], { repo: 'app-a', missingDep: 'ghost-dep' });

    const depsFile = join(dir, 'DEPS.json');
    writeFileSync(depsFile, JSON.stringify(manifest, null, 2));
    const res = spawnSync(process.execPath, [TOOL_PATH, '--deps', depsFile, '--json'], { encoding: 'utf8' });
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.summary.danglingCount, 1);
    assert.match(res.stderr, /\[timing\] check-graph-integrity -> \d+(\.\d+)? ms/);
  });
});

test('detects dependency cycles and exits 1', async () => {
  await withTempDir(async (dir) => {
    const manifest: DepsManifest = {
      org: 'awesome-os',
      repos: [
        { name: '.github', repo: 'awesome-os/.github', dependsOn: [] },
        { name: 'alpha', repo: 'awesome-os/alpha', dependsOn: ['beta'] },
        { name: 'beta', repo: 'awesome-os/beta', dependsOn: ['gamma'] },
        { name: 'gamma', repo: 'awesome-os/gamma', dependsOn: ['alpha'] },
      ],
    };
    const report = await analyzeDepsGraph(manifest);
    assert.equal(report.ok, false);
    assert.equal(report.cycles.length, 1);
    assert.ok(report.cycles[0].includes('alpha'));
    assert.ok(report.cycles[0].includes('beta'));
    assert.ok(report.cycles[0].includes('gamma'));

    const depsFile = join(dir, 'DEPS.json');
    writeFileSync(depsFile, JSON.stringify(manifest, null, 2));
    const res = spawnSync(process.execPath, [TOOL_PATH, '--deps', depsFile], { encoding: 'utf8' });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /\[timing\] check-graph-integrity -> \d+(\.\d+)? ms/);
    assert.match(res.stdout, /ERROR:/);
  });
});

test('detects explicit topological column inversions', async () => {
  const manifest: DepsManifest = {
    org: 'awesome-os',
    repos: [
      { name: '.github', repo: 'awesome-os/.github', dependsOn: [], displayDepth: 0 },
      { name: 'buildchain', repo: 'awesome-os/buildchain', dependsOn: ['.github'], displayDepth: 2 },
      { name: 'cap-bad', repo: 'awesome-os/cap-bad', dependsOn: ['.github', 'buildchain'], displayDepth: 2 },
    ],
  };
  const report = await analyzeDepsGraph(manifest);
  assert.equal(report.ok, false);
  assert.ok(report.inversions.some((inv) => inv.repo === 'cap-bad' && inv.dep === 'buildchain' && inv.source === 'explicit'));
});

test('detects island core repos and respects --strict-islands', async () => {
  await withTempDir(async (dir) => {
    const manifest: DepsManifest = {
      org: 'awesome-os',
      repos: [
        { name: '.github', repo: 'awesome-os/.github', layer: 'org', dependsOn: [] },
        { name: 'buildchain', repo: 'awesome-os/buildchain', layer: 'toolchain', dependsOn: ['.github'] },
        { name: 'cap-island', repo: 'awesome-os/cap-island', layer: 'capability', dependsOn: ['.github', 'buildchain'] },
        { name: 'cap-used', repo: 'awesome-os/cap-used', layer: 'capability', dependsOn: ['.github', 'buildchain'] },
        { name: 'edition-main', repo: 'awesome-os/edition-main', layer: 'edition', dependsOn: ['.github', 'buildchain', 'cap-used'] },
      ],
    };

    const report = await analyzeDepsGraph(manifest);
    assert.equal(report.ok, true);
    assert.equal(report.islands.length, 1);
    assert.equal(report.islands[0].name, 'cap-island');

    const depsFile = join(dir, 'DEPS.json');
    writeFileSync(depsFile, JSON.stringify(manifest, null, 2));

    const warnRun = spawnSync(process.execPath, [TOOL_PATH, '--deps', depsFile], { encoding: 'utf8' });
    assert.equal(warnRun.status, 0);
    assert.match(warnRun.stdout, /WARN: cap-island/);

    const strictRun = spawnSync(process.execPath, [TOOL_PATH, '--deps', depsFile, '--strict-islands'], { encoding: 'utf8' });
    assert.equal(strictRun.status, 1);
  });
});

test('exempts explicitly marked standalone, spec, mirror, and archive repos from island warnings', async () => {
  const manifest: DepsManifest = {
    org: 'awesome-os',
    repos: [
      { name: '.github', repo: 'awesome-os/.github', layer: 'org', dependsOn: [] },
      { name: 'buildchain', repo: 'awesome-os/buildchain', layer: 'toolchain', dependsOn: ['.github'] },
      { name: 'spec-repo', repo: 'awesome-os/spec-repo', layer: 'capability', graphRole: 'spec', dependsOn: ['.github', 'buildchain'] },
      { name: 'mirror-repo', repo: 'awesome-os/mirror-repo', layer: 'toolchain', graphRole: 'mirror', dependsOn: ['.github', 'buildchain'] },
      { name: 'standalone-tool', repo: 'awesome-os/standalone-tool', layer: 'toolchain', graphRole: 'standalone', dependsOn: ['.github', 'buildchain'] },
      { name: 'archive-repo', repo: 'awesome-os/archive-repo', layer: 'service', graphRole: 'archive', dependsOn: ['.github', 'buildchain'] },
      { name: 'flag-repo', repo: 'awesome-os/flag-repo', layer: 'capability', standalone: true, dependsOn: ['.github', 'buildchain'] },
      { name: 'layer-spec', repo: 'awesome-os/layer-spec', layer: 'spec', dependsOn: ['.github', 'buildchain'] },
      { name: 'status-spec', repo: 'awesome-os/status-spec', layer: 'capability', status: 'spec-placeholder', dependsOn: ['.github', 'buildchain'] },
      { name: 'real-island', repo: 'awesome-os/real-island', layer: 'capability', dependsOn: ['.github', 'buildchain'] },
    ],
  };

  const report = await analyzeDepsGraph(manifest);
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.islands.map((i) => i.name),
    ['real-island'],
  );
});

test('counts cross-org coverage and warns when stealify/* or dockerimages/* are missing', async () => {
  const missingManifest: DepsManifest = {
    org: 'awesome-os',
    repos: [
      { name: '.github', repo: 'awesome-os/.github', dependsOn: [] },
      { name: 'buildchain', repo: 'awesome-os/buildchain', dependsOn: ['.github'] },
    ],
  };
  const missingReport = await analyzeDepsGraph(missingManifest);
  assert.equal(missingReport.ok, true);
  assert.deepEqual(missingReport.crossOrg.orgCounts, { 'awesome-os': 2 });
  assert.deepEqual(missingReport.crossOrg.missingOrgs, ['stealify', 'dockerimages']);
  assert.ok(missingReport.warnings.some((w) => w.includes('stealify/*')));
  assert.ok(missingReport.warnings.some((w) => w.includes('dockerimages/*')));

  const fullManifest: DepsManifest = {
    org: 'awesome-os',
    repos: [
      { name: '.github', repo: 'awesome-os/.github', dependsOn: [] },
      { name: 'stealify-ci', repo: 'stealify/stealify-ci', dependsOn: ['.github'] },
      { name: 'docker-base', repo: 'dockerimages/awesome-os', dependsOn: ['.github'] },
    ],
  };
  const fullReport = await analyzeDepsGraph(fullManifest);
  assert.equal(fullReport.ok, true);
  assert.deepEqual(fullReport.crossOrg.orgCounts, {
    'awesome-os': 1,
    stealify: 1,
    dockerimages: 1,
  });
  assert.deepEqual(fullReport.crossOrg.missingOrgs, []);
});

test('audits manifest.json and .desktop URL references for malformed URLs', async () => {
  await withTempDir(async (dir) => {
    const manifestFile = join(dir, 'manifest.json');
    const desktopFile = join(dir, 'app.desktop');
    writeFileSync(
      manifestFile,
      JSON.stringify({
        homepage: 'https://awesome-os.github.io/',
        broken: 'http://[invalid-host',
      }),
    );
    writeFileSync(
      desktopFile,
      [
        '[Desktop Entry]',
        'Name=Demo',
        'URL=https://github.com/awesome-os/infra',
      ].join('\n'),
    );

    const audit = await auditUrlsInTargets([dir]);
    assert.equal(audit.scannedFiles.length, 2);
    assert.equal(audit.checkedCount, 3);
    assert.equal(audit.broken.length, 1);
    assert.equal(audit.broken[0].url, 'http://[invalid-host');
  });
});
