import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBytes,
  renderOrgReleasesMarkdown,
  renderRepoReleasesMarkdown,
  validateReleasesMarkdown,
  DEFAULT_MIRRORS,
  type OrgReleasesManifest,
  type ReleaseRecord,
} from '../scripts/sync-releases.mts';

const sampleReleases: ReleaseRecord[] = [
  {
    tagName: 'v0.4.0-runtime',
    name: 'v0.4.0-runtime',
    publishedAt: '2026-12-20T16:00:34Z',
    prerelease: false,
    draft: false,
    htmlUrl: 'https://github.com/awesome-os/osmium-browser/releases/tag/v0.4.0-runtime',
    assets: [
      {
        name: 'sectium-runtime-win32-x64.tar.gz',
        sizeBytes: 521433587,
        sha256: 'b595f4b71770c86877d1aa988448d638ddfd59dcb6701c032c9fe1b35a2fbf4e',
        downloadUrl:
          'https://github.com/awesome-os/osmium-browser/releases/download/v0.4.0-runtime/sectium-runtime-win32-x64.tar.gz',
        contentType: 'application/gzip',
      },
    ],
  },
];

test('formatBytes formats B, KB, MB, and GB cleanly', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(521433587), '497.28 MB');
});

test('renderRepoReleasesMarkdown produces valid self-contained RELEASES.md', () => {
  const md = renderRepoReleasesMarkdown('awesome-os/osmium-browser', sampleReleases);
  assert.deepEqual(validateReleasesMarkdown(md), []);
  assert.ok(md.includes('`v0.4.0-runtime`'));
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
        latestPublishedAt: '2026-12-20T16:00:34Z',
        releasesMdUrl: 'https://github.com/awesome-os/osmium-browser/blob/main/RELEASES.md',
        releases: sampleReleases,
      },
    ],
  };
  const md = renderOrgReleasesMarkdown(manifest);
  assert.deepEqual(validateReleasesMarkdown(md), []);
  assert.ok(md.includes('manifests/releases.json'));
  assert.ok(md.includes('[`RELEASES.md`](https://github.com/awesome-os/osmium-browser/blob/main/RELEASES.md)'));
});
