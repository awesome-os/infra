import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeDllLedger,
  runComplianceCheck,
} from '../scripts/check-release-compliance.mts';
import {
  DEFAULT_MIRRORS,
  loadMirrors,
  renderOrgReleasesMarkdown,
  type OrgReleasesManifest,
} from '../scripts/sync-releases.mts';
import type { DllLedger } from '../scripts/track-dlls.mts';
import { OrgDashboardServer } from '../services/org-dashboard/server.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'awesome-os-infra-test-'));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test('loadMirrors reads manifests/mirrors.json relative to baseDir', async () => {
  await withTempDir((dir) => {
    const custom = [
      {
        id: 'primary-test',
        label: 'Primary Test',
        baseUrl: 'https://example.com',
        status: 'primary' as const,
      },
      {
        id: 'future-oci',
        label: 'Future OCI',
        baseUrl: 'TBD',
        status: 'planned' as const,
      },
    ];
    mkdirSync(join(dir, 'manifests'), { recursive: true });
    writeFileSync(
      join(dir, 'manifests', 'mirrors.json'),
      JSON.stringify({ schemaVersion: 1, org: 'awesome-os', mirrors: custom }),
      'utf8',
    );
    assert.deepEqual(loadMirrors(dir, false), custom);
  });
});

test('loadMirrors falls back to DEFAULT_MIRRORS when missing or invalid', async () => {
  await withTempDir((dir) => {
    assert.deepEqual(loadMirrors(dir, false), DEFAULT_MIRRORS);

    mkdirSync(join(dir, 'manifests'), { recursive: true });
    writeFileSync(join(dir, 'manifests', 'mirrors.json'), '{not-json', 'utf8');
    assert.deepEqual(loadMirrors(dir, false), DEFAULT_MIRRORS);
  });
});

test('analyzeDllLedger detects duplicate placeholder hashes and ABI mismatches', () => {
  const dupHash = 'a'.repeat(64);
  const ledger: DllLedger = {
    schemaVersion: 1,
    org: 'awesome-os',
    updatedAt: '2026-12-20T00:00:00Z',
    sources: { 'repo-a@1': { kind: 'prebuilt-manifest', entryCount: 3 } },
    entries: [
      { name: 'cap-a.oci-layer', platform: 'linux-x64', sha256: dupHash, sizeBytes: 0, source: 'repo-a@1', abi: 'abi-1' },
      { name: 'cap-a.oci-layer', platform: 'win32-x64', sha256: dupHash, sizeBytes: 0, source: 'repo-a@1', abi: 'abi-1' },
      { name: 'cap-b.dll', platform: 'win32-x64', sha256: 'b'.repeat(64), sizeBytes: 128, source: 'repo-a@1', abi: 'abi-1' },
      { name: 'cap-b.dll', platform: 'linux-x64', sha256: 'c'.repeat(64), sizeBytes: 128, source: 'repo-a@1', abi: 'abi-2' },
    ],
  };

  const summary = analyzeDllLedger(ledger);
  assert.equal(summary.present, true);
  assert.equal(summary.entryCount, 4);
  assert.equal(summary.sourceCount, 1);
  assert.equal(summary.duplicatePlaceholderHashes.length, 1);
  assert.equal(summary.duplicatePlaceholderHashes[0].sha256, dupHash);
  assert.equal(summary.duplicatePlaceholderHashes[0].count, 2);
  assert.equal(summary.abiMismatches.length, 1);
  assert.equal(summary.abiMismatches[0].name, 'cap-b.dll');
  assert.deepEqual(summary.abiMismatches[0].abis, ['abi-1', 'abi-2']);
});

test('runComplianceCheck passes with warnings for duplicate hashes and flags missing repo files', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'manifests'), { recursive: true });
    const manifest: OrgReleasesManifest = {
      schemaVersion: 1,
      org: 'awesome-os',
      updatedAt: '2026-12-20T00:00:00Z',
      mirrors: DEFAULT_MIRRORS,
      repoCount: 2,
      totalReleases: 0,
      totalAssets: 0,
      repos: [
        {
          repo: 'repo-ok',
          fullName: 'awesome-os/repo-ok',
          releaseCount: 0,
          latestTag: null,
          latestPublishedAt: null,
          releasesMdUrl: 'https://github.com/awesome-os/repo-ok/blob/main/RELEASES.md',
          releases: [],
        },
        {
          repo: 'repo-missing',
          fullName: 'awesome-os/repo-missing',
          releaseCount: 0,
          latestTag: null,
          latestPublishedAt: null,
          releasesMdUrl: 'https://github.com/awesome-os/repo-missing/blob/main/RELEASES.md',
          releases: [],
        },
      ],
    };
    writeFileSync(join(dir, 'manifests', 'releases.json'), JSON.stringify(manifest), 'utf8');
    writeFileSync(join(dir, 'RELEASES.md'), renderOrgReleasesMarkdown(manifest), 'utf8');
    writeFileSync(
      join(dir, 'manifests', 'dll-versions.json'),
      JSON.stringify({
        schemaVersion: 1,
        org: 'awesome-os',
        updatedAt: '2026-12-20T00:00:00Z',
        sources: {},
        entries: [
          { name: 'dup.oci-layer', platform: 'linux-x64', sha256: 'd'.repeat(64), sizeBytes: 0, source: 's' },
          { name: 'dup.oci-layer', platform: 'win32-x64', sha256: 'd'.repeat(64), sizeBytes: 0, source: 's' },
        ],
      }),
      'utf8',
    );

    const passReport = await runComplianceCheck({
      rootDir: dir,
      fileExists: async () => true,
    });
    assert.equal(passReport.ok, true);
    assert.equal(passReport.errors.length, 0);
    assert.equal(passReport.warnings.length, 1);

    const failReport = await runComplianceCheck({
      rootDir: dir,
      fileExists: async (fullName, path) =>
        !(fullName === 'awesome-os/repo-missing' && path === '.github/workflows/sync-releases.yml'),
    });
    assert.equal(failReport.ok, false);
    assert.ok(failReport.errors.some((e) => e.includes('awesome-os/repo-missing: missing .github/workflows/sync-releases.yml')));
  });
});

test('OrgDashboardServer serves /api/releases, /api/dlls, /api/mirrors and ledger summary panel', async () => {
  const srv = new OrgDashboardServer(root);
  const { url } = await srv.listen(0);
  try {
    const html = await (await fetch(url)).text();
    assert.ok(html.includes('Release Ledger'));
    assert.ok(html.includes('DLL &amp; Layer Ledger'));
    assert.ok(html.includes('Mirror Registry'));
    assert.ok(html.includes('/api/releases'));
    assert.ok(html.includes('/api/dlls'));
    assert.ok(html.includes('/api/mirrors'));

    const releasesRes = await fetch(`${url}/api/releases`);
    assert.equal(releasesRes.status, 200);
    const releasesJson = (await releasesRes.json()) as { org: string; repos: unknown[] };
    assert.equal(releasesJson.org, 'awesome-os');
    assert.ok(Array.isArray(releasesJson.repos));

    const dllsRes = await fetch(`${url}/api/dlls`);
    assert.equal(dllsRes.status, 200);
    const dllsJson = (await dllsRes.json()) as { entries: unknown[] };
    assert.ok(Array.isArray(dllsJson.entries));

    const mirrorsRes = await fetch(`${url}/api/mirrors`);
    assert.equal(mirrorsRes.status, 200);
    const mirrorsJson = (await mirrorsRes.json()) as { mirrors: Array<{ id: string }> };
    assert.deepEqual(
      mirrorsJson.mirrors.map((m) => m.id),
      ['github', 'gh-pages-registry', 'oci-cas-mirror'],
    );
  } finally {
    await srv.close();
  }
});
