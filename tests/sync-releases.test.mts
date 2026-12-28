import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildOrgManifest,
  computeReleaseTriplet,
  fetchRepoReleases,
  formatBytes,
  groupReposByOrg,
  loadCrossOrgReposFromDeps,
  renderOrgReleasesMarkdown,
  renderRepoReleasesMarkdown,
  validateReleasesMarkdown,
  DEFAULT_MIRRORS,
  TRACKED_ORGS,
  type OrgReleasesManifest,
  type ReleaseRecord,
} from '../scripts/sync-releases.mts';

const TRIPLET_RE = /^0\.0\.0-t[0-9a-f]{8}\.[0-9a-f]{8}\.[0-9a-f]{8}\.0$/;

const sampleAssets = [
  {
    name: 'sectium-runtime-win32-x64.tar.gz',
    sizeBytes: 521433587,
    sha256: 'b595f4b71770c86877d1aa988448d638ddfd59dcb6701c032c9fe1b35a2fbf4e',
    downloadUrl:
      'https://github.com/awesome-os/osmium-browser/releases/download/v0.4.0-runtime/sectium-runtime-win32-x64.tar.gz',
    contentType: 'application/gzip',
  },
];

const sampleTriplet = computeReleaseTriplet('awesome-os/osmium-browser', {
  tagName: 'v0.4.0-runtime',
  assets: sampleAssets,
});

const sampleReleases: ReleaseRecord[] = [
  {
    tagName: 'v0.4.0-runtime',
    triplet: sampleTriplet,
    name: 'v0.4.0-runtime',
    publishedAt: '2026-12-20T16:00:34Z',
    prerelease: false,
    draft: false,
    htmlUrl: 'https://github.com/awesome-os/osmium-browser/releases/tag/v0.4.0-runtime',
    assets: sampleAssets,
  },
];

test('formatBytes formats B, KB, MB, and GB cleanly', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(521433587), '497.28 MB');
});

test('computeReleaseTriplet preserves existing SemVer-Triplet tags verbatim (lowercased)', () => {
  const existing = '0.0.0-tDEADBEEF.12345678.ABCDEF01.0';
  const expected = '0.0.0-tdeadbeef.12345678.abcdef01.0';
  assert.equal(
    computeReleaseTriplet('awesome-os/demo', { tagName: existing, assets: [] }),
    expected,
  );
  assert.equal(
    computeReleaseTriplet('awesome-os/demo', { tagName: `v${existing}`, assets: [] }),
    expected,
  );
});

test('computeReleaseTriplet normalizes raw 3-part hex triplet (win-omarchy) to 0.0.0-t<8>.<8>.<8>.0', () => {
  const result = computeReleaseTriplet('awesome-os/win-omarchy', {
    tagName: 'b695c79c6fbc.8d5617aa68d7.76e8b25766b6',
    assets: [],
  });
  assert.equal(result, '0.0.0-tb695c79c.8d5617aa.76e8b257.0');
  assert.match(result, TRIPLET_RE);
});

test('computeReleaseTriplet deterministically maps legacy tags to valid SemVer-Triplet', () => {
  const cases = [
    { repo: 'awesome-os/osmium-browser', tagName: 'v0.4.0-runtime', assets: sampleAssets },
    { repo: 'awesome-os/demo', tagName: 'v1.0.0', assets: [] },
    { repo: 'awesome-os/cas', tagName: 'cas-a8', assets: [] },
  ];
  for (const c of cases) {
    const first = computeReleaseTriplet(c.repo, { tagName: c.tagName, assets: c.assets });
    const second = computeReleaseTriplet(c.repo, { tagName: c.tagName, assets: c.assets });
    assert.equal(first, second);
    assert.match(first, TRIPLET_RE);
  }
});

test('renderRepoReleasesMarkdown produces valid self-contained RELEASES.md', () => {
  const md = renderRepoReleasesMarkdown('awesome-os/osmium-browser', sampleReleases);
  assert.deepEqual(validateReleasesMarkdown(md), []);
  assert.ok(md.includes('`v0.4.0-runtime`'));
  assert.ok(md.includes('| Tag | Triplet | Date | Channel | Assets | Release |'));
  assert.ok(md.includes(`\`${sampleTriplet}\``));
  assert.ok(md.includes('sectium-runtime-win32-x64.tar.gz'));
  assert.ok(md.includes('497.28 MB'));
  assert.ok(md.includes('b595f4b71770c868'));
  assert.ok(md.includes('## Mirrors'));
});

test('renderOrgReleasesMarkdown links every repo RELEASES.md and manifest', () => {
  const manifest: OrgReleasesManifest = {
    schemaVersion: 1,
    org: 'awesome-os',
    updatedAt: '2026-12-20T16:45:00Z',
    mirrors: DEFAULT_MIRRORS,
    repoCount: 1,
    totalReleases: 1,
    totalAssets: 1,
    repos: [
      {
        repo: 'osmium-browser',
        fullName: 'awesome-os/osmium-browser',
        releaseCount: 1,
        latestTag: 'v0.4.0-runtime',
        latestTriplet: sampleTriplet,
        latestPublishedAt: '2026-12-20T16:00:34Z',
        releasesMdUrl: 'https://github.com/awesome-os/osmium-browser/blob/main/RELEASES.md',
        releases: sampleReleases,
      },
    ],
  };
  const md = renderOrgReleasesMarkdown(manifest);
  assert.deepEqual(validateReleasesMarkdown(md), []);
  assert.ok(md.includes('| Repository | Releases | Latest Tag | Triplet | Latest Date | Assets | Self-Contained Ledger |'));
  assert.ok(md.includes(`\`${sampleTriplet}\``));
  assert.ok(md.includes('manifests/releases.json'));
  assert.ok(md.includes('[`RELEASES.md`](https://github.com/awesome-os/osmium-browser/blob/main/RELEASES.md)'));
});

test('loadCrossOrgReposFromDeps resolves awesome-os, stealify, and dockerimages repos cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-releases-deps-'));
  try {
    const depsPath = join(dir, 'DEPS.json');
    writeFileSync(
      depsPath,
      JSON.stringify({
        repos: [
          { repo: 'awesome-os/buildchain' },
          { repo: 'stealify/b8g' },
          { repo: 'dockerimages/awesome-os' },
          { repo: 'stealify/b8g' },
          { repo: 'other-org/ignored' },
          { repo: 'invalid-format' },
        ],
      }),
      'utf8',
    );
    const resolved = loadCrossOrgReposFromDeps(depsPath);
    assert.deepEqual(resolved, [
      'awesome-os/buildchain',
      'dockerimages/awesome-os',
      'stealify/b8g',
    ]);
    assert.deepEqual(TRACKED_ORGS, ['awesome-os', 'stealify', 'dockerimages']);

    const grouped = groupReposByOrg(resolved);
    assert.deepEqual(grouped.get('awesome-os'), ['awesome-os/buildchain']);
    assert.deepEqual(grouped.get('stealify'), ['stealify/b8g']);
    assert.deepEqual(grouped.get('dockerimages'), ['dockerimages/awesome-os']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchRepoReleases returns empty array on 404 and rethrows other errors', async () => {
  const emptyOn404 = await fetchRepoReleases('stealify/missing', async () => {
    const err = new Error('GitHub API 404 for /repos/stealify/missing/releases: Not Found') as Error & {
      status?: number;
    };
    err.status = 404;
    throw err;
  });
  assert.deepEqual(emptyOn404, []);

  await assert.rejects(
    () =>
      fetchRepoReleases('stealify/error', async () => {
        const err = new Error('GitHub API 500 for /repos/stealify/error/releases') as Error & {
          status?: number;
        };
        err.status = 500;
        throw err;
      }),
    /500/,
  );
});

test('buildOrgManifest merges cross-org DEPS repos, skips empty/404, and logs per-org timing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-releases-manifest-'));
  try {
    const depsPath = join(dir, 'DEPS.json');
    writeFileSync(
      depsPath,
      JSON.stringify({
        repos: [
          { repo: 'awesome-os/osmium-browser' },
          { repo: 'stealify/b8g' },
          { repo: 'stealify/no-releases' },
          { repo: 'dockerimages/awesome-os' },
          { repo: 'ignored-org/skip-me' },
        ],
      }),
      'utf8',
    );

    const logs: string[] = [];
    const stealifyRelease: ReleaseRecord = {
      tagName: 'v1.0.0',
      triplet: computeReleaseTriplet('stealify/b8g', { tagName: 'v1.0.0', assets: [] }),
      name: 'v1.0.0',
      publishedAt: '2026-12-21T00:00:00Z',
      prerelease: false,
      draft: false,
      htmlUrl: 'https://github.com/stealify/b8g/releases/tag/v1.0.0',
      assets: [],
    };

    const manifest = await buildOrgManifest('awesome-os', DEFAULT_MIRRORS, {
      depsPath,
      includeCrossOrgFromDeps: true,
      fetchReposForOrg: async () => ['awesome-os/osmium-browser'],
      fetchReleases: async (fullName) => {
        if (fullName === 'awesome-os/osmium-browser') return sampleReleases;
        if (fullName === 'stealify/b8g') return [stealifyRelease];
        if (fullName === 'stealify/no-releases') return [];
        if (fullName === 'dockerimages/awesome-os') {
          const err = new Error('Not Found') as Error & { status?: number };
          err.status = 404;
          throw err;
        }
        return [];
      },
      log: (line) => logs.push(line),
    });

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.org, 'awesome-os');
    assert.equal(manifest.repoCount, 2);
    assert.equal(manifest.totalReleases, 2);
    assert.equal(manifest.totalAssets, 1);
    assert.deepEqual(
      manifest.repos.map((r) => r.fullName),
      ['stealify/b8g', 'awesome-os/osmium-browser'],
    );
    assert.ok(logs.some((l) => l.startsWith('[timing] org=awesome-os ') && l.endsWith('ms')));
    assert.ok(logs.some((l) => l.startsWith('[timing] org=stealify ') && l.endsWith('ms')));
    assert.ok(logs.some((l) => l.startsWith('[timing] org=dockerimages ') && l.endsWith('ms')));
    assert.ok(logs.some((l) => l.startsWith('[timing] total ') && l.endsWith('ms')));

    const md = renderOrgReleasesMarkdown(manifest);
    assert.deepEqual(validateReleasesMarkdown(md), []);
    assert.ok(md.includes('[`osmium-browser`](https://github.com/awesome-os/osmium-browser)'));
    assert.ok(md.includes('[`stealify/b8g`](https://github.com/stealify/b8g)'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
