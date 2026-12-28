/**
 * @file scripts/sync-releases.mts
 * @description Unified zero-dependency `RELEASES.md` + `manifests/releases.json`
 * generator and validator for the `awesome-os` org.
 *
 * Self-contained release ledger designed to list every GitHub Release with exact
 * asset byte sizes, SHA-256 digests (when reported by the GitHub API), direct
 * download links, and extensible mirror slots.
 *
 * Usage:
 *   node scripts/sync-releases.mts --repo awesome-os/<name> --write RELEASES.md
 *   node scripts/sync-releases.mts --org awesome-os --out-dir .
 *   node scripts/sync-releases.mts --check RELEASES.md
 *   node scripts/sync-releases.mts --json
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface MirrorEntry {
  id: string;
  label: string;
  baseUrl: string;
  status: 'primary' | 'mirror' | 'planned';
}

export interface ReleaseAssetRecord {
  name: string;
  sizeBytes: number;
  sha256: string | null;
  downloadUrl: string;
  contentType: string;
}

export interface ReleaseRecord {
  tagName: string;
  triplet: string;
  name: string;
  publishedAt: string | null;
  prerelease: boolean;
  draft: boolean;
  htmlUrl: string;
  assets: ReleaseAssetRecord[];
}

export interface RepoReleasesIndex {
  repo: string;
  fullName: string;
  releaseCount: number;
  latestTag: string | null;
  latestTriplet: string | null;
  latestPublishedAt: string | null;
  releasesMdUrl: string;
  releases: ReleaseRecord[];
}

export interface OrgReleasesManifest {
  schemaVersion: 1;
  org: string;
  updatedAt: string;
  mirrors: MirrorEntry[];
  repoCount: number;
  totalReleases: number;
  totalAssets: number;
  repos: RepoReleasesIndex[];
}

export const DEFAULT_MIRRORS: MirrorEntry[] = [
  {
    id: 'github',
    label: 'GitHub Releases (Primary)',
    baseUrl: 'https://github.com',
    status: 'primary',
  },
  {
    id: 'gh-pages-registry',
    label: 'Awesome-OS Pages Index',
    baseUrl: 'https://awesome-os.github.io',
    status: 'mirror',
  },
  {
    id: 'oci-cas-mirror',
    label: 'Future OCI/CAS Mirror',
    baseUrl: 'TBD',
    status: 'planned',
  },
];

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const TRACKED_ORGS = ['awesome-os', 'stealify', 'dockerimages'] as const;
export type TrackedOrg = (typeof TRACKED_ORGS)[number];
const REPO_FULL_NAME_RE = /^[^/\s]+\/[^/\s]+$/;
const VALID_MIRROR_STATUSES = new Set(['primary', 'mirror', 'planned']);
const SEMVER_TRIPLET_RE = /^0\.0\.0-t[0-9a-f]{8}\.[0-9a-f]{8}\.[0-9a-f]{8}\.0$/i;
const RAW_TRIPLET_RE = /^([0-9a-f]{8,16})\.([0-9a-f]{8,16})\.([0-9a-f]{8,16})$/i;

export interface BuildManifestOptions {
  includeCrossOrgFromDeps?: boolean;
  depsPath?: string;
  trackedOrgs?: readonly string[];
  fetchReposForOrg?: (org: string) => Promise<string[]>;
  fetchReleases?: (fullName: string) => Promise<ReleaseRecord[]>;
  log?: (line: string) => void;
}

export function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; message?: string; stderr?: string | Buffer };
  if (e.status === 404) return true;
  const msg = `${e.message ?? ''} ${e.stderr ? String(e.stderr) : ''}`;
  return /\b404\b|Not Found/i.test(msg);
}

/**
 * Reads `DEPS.json` and returns sorted unique `owner/name` repo identifiers
 * belonging to `trackedOrgs` (defaults to `awesome-os`, `stealify`, `dockerimages`).
 */
export function loadCrossOrgReposFromDeps(
  depsPath: string = join(REPO_ROOT, 'DEPS.json'),
  trackedOrgs: readonly string[] = TRACKED_ORGS,
): string[] {
  const target = resolve(depsPath);
  if (!existsSync(target)) return [];
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as {
      repos?: Array<{ repo?: unknown }>;
    };
    if (!Array.isArray(parsed.repos)) return [];
    const allowed = new Set(trackedOrgs);
    const result = new Set<string>();
    for (const entry of parsed.repos) {
      if (typeof entry?.repo !== 'string') continue;
      const fullName = entry.repo.trim();
      if (!REPO_FULL_NAME_RE.test(fullName)) continue;
      const org = fullName.split('/')[0];
      if (allowed.has(org)) result.add(fullName);
    }
    return [...result].sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function groupReposByOrg(fullNames: Iterable<string>): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const fullName of fullNames) {
    if (!REPO_FULL_NAME_RE.test(fullName)) continue;
    const org = fullName.split('/')[0];
    let list = grouped.get(org);
    if (!list) {
      list = [];
      grouped.set(org, list);
    }
    list.push(fullName);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => a.localeCompare(b));
  }
  return grouped;
}

function sha256Hex8(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 8);
}

/**
 * Computes the canonical SemVer-Triplet (`0.0.0-t<abi8>.<sig8>.<impl8>.0`)
 * for a release record:
 * 1. Existing SemVer-Triplet tags (with optional leading `v`) are preserved lowercase.
 * 2. Raw 3-part hex triplets (e.g. `win-omarchy`) are normalized to 8 hex chars per segment.
 * 3. Legacy tags are deterministically mapped via SHA-256 over repo and asset metadata.
 */
export function computeReleaseTriplet(
  repo: string,
  release: Pick<ReleaseRecord, 'tagName' | 'assets'>,
): string {
  const tagWithoutV =
    release.tagName.startsWith('v') || release.tagName.startsWith('V')
      ? release.tagName.slice(1)
      : release.tagName;

  if (SEMVER_TRIPLET_RE.test(tagWithoutV)) {
    return tagWithoutV.toLowerCase();
  }

  const rawMatch = RAW_TRIPLET_RE.exec(release.tagName);
  if (rawMatch) {
    return `0.0.0-t${rawMatch[1].slice(0, 8).toLowerCase()}.${rawMatch[2].slice(0, 8).toLowerCase()}.${rawMatch[3].slice(0, 8).toLowerCase()}.0`;
  }

  const sortedAssets = [...release.assets].sort((a, b) => a.name.localeCompare(b.name));
  const sortedAssetExtensionsOrNames = sortedAssets
    .map((a) => {
      const dot = a.name.lastIndexOf('.');
      return dot > 0 ? a.name.slice(dot).toLowerCase() : a.name.toLowerCase();
    })
    .sort()
    .join('\n');
  const assetNamesAndSizes = sortedAssets.map((a) => `${a.name}:${a.sizeBytes}`).join('\n');
  const assetSha256sOrSizes = sortedAssets.map((a) => a.sha256 ?? String(a.sizeBytes)).join('\n');

  const abi = sha256Hex8(`${repo}\n${sortedAssetExtensionsOrNames}`);
  const sig = sha256Hex8(`${repo}\n${assetNamesAndSizes}`);
  const impl = sha256Hex8(`${release.tagName}\n${assetSha256sOrSizes}`);
  return `0.0.0-t${abi}.${sig}.${impl}.0`;
}

function isValidMirrorEntry(value: unknown): value is MirrorEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.label === 'string' &&
    v.label.length > 0 &&
    typeof v.baseUrl === 'string' &&
    v.baseUrl.length > 0 &&
    typeof v.status === 'string' &&
    VALID_MIRROR_STATUSES.has(v.status)
  );
}

/**
 * Loads mirror entries from `manifests/mirrors.json` relative to `baseDir`
 * (or the repo root when omitted), falling back to `DEFAULT_MIRRORS`.
 */
export function loadMirrors(baseDir?: string, fallbackToRepoRoot = true): MirrorEntry[] {
  const candidates: string[] = [];
  if (baseDir) {
    candidates.push(join(resolve(baseDir), 'manifests', 'mirrors.json'));
  }
  if (fallbackToRepoRoot) {
    const rootCandidate = join(REPO_ROOT, 'manifests', 'mirrors.json');
    if (!candidates.includes(rootCandidate)) candidates.push(rootCandidate);
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as unknown;
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { mirrors?: unknown }).mirrors)
          ? (parsed as { mirrors: unknown[] }).mirrors
          : null;
      if (!rawList || rawList.length === 0) continue;
      const valid = rawList.filter(isValidMirrorEntry);
      if (valid.length === rawList.length) return valid;
    } catch {
      // Fall through to next candidate or DEFAULT_MIRRORS
    }
  }

  return DEFAULT_MIRRORS;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function normalizeDigest(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  return raw.startsWith('sha256:') ? raw.slice(7) : raw;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  return iso.slice(0, 10);
}

/**
 * Fetches JSON from the GitHub REST API using GITHUB_TOKEN/GH_TOKEN if set,
 * falling back to `gh api` when running locally.
 */
async function ghApiJson<T>(endpoint: string): Promise<T> {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token) {
    const res = await fetch(`https://api.github.com${endpoint}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'awesome-os-sync-releases/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!res.ok) {
      const err = new Error(`GitHub API ${res.status} for ${endpoint}: ${await res.text()}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as T;
  }
  const out = execFileSync('gh', ['api', endpoint], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(out) as T;
}

interface RawReleaseAsset {
  name: string;
  size: number;
  digest?: string | null;
  browser_download_url: string;
  content_type?: string;
}

interface RawRelease {
  tag_name: string;
  name?: string | null;
  published_at?: string | null;
  created_at?: string | null;
  prerelease?: boolean;
  draft?: boolean;
  html_url: string;
  assets?: RawReleaseAsset[];
}

export async function fetchRepoReleases(
  fullName: string,
  apiJson: <T>(endpoint: string) => Promise<T> = ghApiJson,
): Promise<ReleaseRecord[]> {
  let raw: RawRelease[];
  try {
    raw = await apiJson<RawRelease[]>(`/repos/${fullName}/releases?per_page=100`);
  } catch (err) {
    if (isNotFoundError(err)) return [];
    throw err;
  }
  return raw
    .filter((r) => !r.draft)
    .map((r) => {
      const assets = (r.assets ?? [])
        .map((a) => ({
          name: a.name,
          sizeBytes: a.size,
          sha256: normalizeDigest(a.digest),
          downloadUrl: a.browser_download_url,
          contentType: a.content_type ?? 'application/octet-stream',
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return {
        tagName: r.tag_name,
        triplet: computeReleaseTriplet(fullName, { tagName: r.tag_name, assets }),
        name: r.name && r.name.trim().length > 0 ? r.name.trim() : r.tag_name,
        publishedAt: r.published_at ?? r.created_at ?? null,
        prerelease: Boolean(r.prerelease),
        draft: Boolean(r.draft),
        htmlUrl: r.html_url,
        assets,
      };
    })
    .sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
}

export async function fetchOrgReposWithReleases(
  org: string,
  apiJson: <T>(endpoint: string) => Promise<T> = ghApiJson,
): Promise<string[]> {
  const candidates: string[] = [];
  for (let page = 1; page <= 20; page++) {
    let raw: Array<{ full_name: string; archived: boolean }>;
    try {
      raw = await apiJson<Array<{ full_name: string; archived: boolean }>>(
        `/orgs/${org}/repos?per_page=100&page=${page}&type=public&sort=full_name`,
      );
    } catch (err) {
      if (isNotFoundError(err)) break;
      throw err;
    }
    for (const r of raw) {
      if (!r.archived) candidates.push(r.full_name);
    }
    if (raw.length < 100) break;
  }
  return candidates.sort();
}

export async function buildOrgManifest(
  org: string,
  mirrors: MirrorEntry[] = DEFAULT_MIRRORS,
  options: BuildManifestOptions = {},
): Promise<OrgReleasesManifest> {
  const fetchReposForOrg = options.fetchReposForOrg ?? ((targetOrg: string) => fetchOrgReposWithReleases(targetOrg));
  const fetchReleases = options.fetchReleases ?? ((fullName: string) => fetchRepoReleases(fullName));
  const log = options.log ?? ((line: string) => console.log(line));
  const includeCrossOrg = options.includeCrossOrgFromDeps ?? (org === 'awesome-os' || Boolean(options.depsPath));

  const totalStart = Date.now();
  const candidates = new Set<string>();

  const primaryStart = Date.now();
  const primaryRepos = await fetchReposForOrg(org);
  for (const fullName of primaryRepos) candidates.add(fullName);
  log(`[timing] discover org=${org} repos=${primaryRepos.length} ${Date.now() - primaryStart}ms`);

  if (includeCrossOrg) {
    const depsStart = Date.now();
    const depsRepos = loadCrossOrgReposFromDeps(options.depsPath, options.trackedOrgs ?? TRACKED_ORGS);
    const depsByOrg = groupReposByOrg(depsRepos);
    let added = 0;
    for (const fullName of depsRepos) {
      if (!candidates.has(fullName)) {
        candidates.add(fullName);
        added++;
      }
    }
    const counts = [...depsByOrg.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([o, list]) => `${o}=${list.length}`)
      .join(' ');
    log(
      `[timing] discover deps repos=${depsRepos.length} added=${added}${counts ? ` (${counts})` : ''} ${Date.now() - depsStart}ms`,
    );
  }

  const grouped = groupReposByOrg(candidates);
  const orgOrder = [...grouped.keys()].sort((a, b) => {
    if (a === org && b !== org) return -1;
    if (b === org && a !== org) return 1;
    return a.localeCompare(b);
  });

  const repos: RepoReleasesIndex[] = [];
  let totalReleases = 0;
  let totalAssets = 0;

  for (const repoOrg of orgOrder) {
    const orgFullNames = grouped.get(repoOrg) ?? [];
    const orgStart = Date.now();
    let withReleases = 0;
    let skipped = 0;

    for (const fullName of orgFullNames) {
      let releases: ReleaseRecord[];
      try {
        releases = await fetchReleases(fullName);
      } catch (err) {
        if (isNotFoundError(err)) {
          releases = [];
        } else {
          throw err;
        }
      }
      if (releases.length === 0) {
        skipped++;
        continue;
      }
      withReleases++;
      const repo = fullName.split('/')[1] ?? fullName;
      totalReleases += releases.length;
      totalAssets += releases.reduce((sum, r) => sum + r.assets.length, 0);
      repos.push({
        repo,
        fullName,
        releaseCount: releases.length,
        latestTag: releases[0]?.tagName ?? null,
        latestTriplet: releases[0]?.triplet ?? null,
        latestPublishedAt: releases[0]?.publishedAt ?? null,
        releasesMdUrl: `https://github.com/${fullName}/blob/main/RELEASES.md`,
        releases,
      });
    }

    log(
      `[timing] org=${repoOrg} checked=${orgFullNames.length} withReleases=${withReleases} skipped=${skipped} ${Date.now() - orgStart}ms`,
    );
  }

  repos.sort((a, b) => a.repo.localeCompare(b.repo) || a.fullName.localeCompare(b.fullName));

  log(
    `[timing] total checked=${candidates.size} withReleases=${repos.length} releases=${totalReleases} assets=${totalAssets} ${Date.now() - totalStart}ms`,
  );

  return {
    schemaVersion: 1,
    org,
    updatedAt: new Date().toISOString(),
    mirrors,
    repoCount: repos.length,
    totalReleases,
    totalAssets,
    repos,
  };
}

function renderMirrorsSection(mirrors: MirrorEntry[]): string[] {
  return [
    '## Mirrors',
    '',
    '| ID | Label | Base URL | Status |',
    '| :--- | :--- | :--- | :--- |',
    ...mirrors.map((m) => `| \`${m.id}\` | ${m.label} | ${m.baseUrl} | \`${m.status}\` |`),
    '',
  ];
}

export function renderRepoReleasesMarkdown(
  fullName: string,
  releases: ReleaseRecord[],
  mirrors: MirrorEntry[] = DEFAULT_MIRRORS,
): string {
  const lines: string[] = [
    `# Releases — \`${fullName}\``,
    '',
    '<!-- AUTO-GENERATED by awesome-os/infra scripts/sync-releases.mts — do not edit manually -->',
    '',
    `Self-contained release ledger for [\`${fullName}\`](https://github.com/${fullName}). Auto-updated on every published release via the unified \`awesome-os/maintenance-workflows/.github/workflows/reusable-sync-releases.yml\` workflow.`,
    '',
    ...renderMirrorsSection(mirrors),
    '## Release Summary',
    '',
  ];

  if (releases.length === 0) {
    lines.push('_No published GitHub Releases yet._', '');
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    '| Tag | Triplet | Date | Channel | Assets | Release |',
    '| :--- | :--- | :--- | :--- | ---: | :--- |',
  );
  for (const r of releases) {
    const channel = r.prerelease ? 'prerelease' : 'stable';
    const triplet = r.triplet || computeReleaseTriplet(fullName, r);
    lines.push(
      `| [\`${r.tagName}\`](${r.htmlUrl}) | \`${triplet}\` | ${formatDate(r.publishedAt)} | \`${channel}\` | ${r.assets.length} | [View](${r.htmlUrl}) |`,
    );
  }
  lines.push('', '## Assets & Digests', '');

  for (const r of releases) {
    lines.push(`### [\`${r.tagName}\`](${r.htmlUrl}) (${formatDate(r.publishedAt)})`, '');
    if (r.assets.length === 0) {
      lines.push('_No binary assets attached (source archive only)._', '');
      continue;
    }
    lines.push(
      '| Asset | Size | SHA-256 | Download |',
      '| :--- | ---: | :--- | :--- |',
    );
    for (const a of r.assets) {
      const digest = a.sha256 ? `\`${a.sha256.slice(0, 16)}…\`` : '`—`';
      lines.push(
        `| \`${a.name}\` | ${formatBytes(a.sizeBytes)} | ${digest} | [GitHub](${a.downloadUrl}) |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function renderOrgReleasesMarkdown(manifest: OrgReleasesManifest): string {
  const lines: string[] = [
    `# Releases Index — \`${manifest.org}\``,
    '',
    '<!-- AUTO-GENERATED by awesome-os/infra scripts/sync-releases.mts — do not edit manually -->',
    '',
    `Central, self-contained index of all **${manifest.totalReleases}** published releases (**${manifest.totalAssets}** binary assets) across **${manifest.repoCount}** repositories in \`${manifest.org}\`.`,
    '',
    'Machine-readable mirror manifest: [`manifests/releases.json`](./manifests/releases.json)',
    '',
    ...renderMirrorsSection(manifest.mirrors),
    '## Repositories With Releases',
    '',
    '| Repository | Releases | Latest Tag | Triplet | Latest Date | Assets | Self-Contained Ledger |',
    '| :--- | ---: | :--- | :--- | :--- | ---: | :--- |',
  ];

  for (const r of manifest.repos) {
    const assetTotal = r.releases.reduce((sum, rel) => sum + rel.assets.length, 0);
    const latestUrl = r.releases[0]?.htmlUrl ?? `https://github.com/${r.fullName}/releases`;
    const latestTagCell = r.latestTag ? `[\`${r.latestTag}\`](${latestUrl})` : '—';
    const latestTriplet =
      r.latestTriplet ??
      (r.releases[0] ? r.releases[0].triplet || computeReleaseTriplet(r.fullName, r.releases[0]) : null);
    const tripletCell = latestTriplet ? `\`${latestTriplet}\`` : '—';
    const repoLabel = r.fullName.startsWith(`${manifest.org}/`) ? r.repo : r.fullName;
    lines.push(
      `| [\`${repoLabel}\`](https://github.com/${r.fullName}) | ${r.releaseCount} | ${latestTagCell} | ${tripletCell} | ${formatDate(r.latestPublishedAt)} | ${assetTotal} | [\`RELEASES.md\`](${r.releasesMdUrl}) |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}

export function validateReleasesMarkdown(raw: string): string[] {
  const errors: string[] = [];
  if (!raw.startsWith('# Releases')) {
    errors.push('Missing "# Releases" header');
  }
  if (!raw.includes('AUTO-GENERATED by awesome-os/infra scripts/sync-releases.mts')) {
    errors.push('Missing AUTO-GENERATED provenance marker');
  }
  if (!raw.includes('## Mirrors')) {
    errors.push('Missing "## Mirrors" section');
  }
  return errors;
}

function parseArgs(argv: string[]) {
  const opts = {
    check: undefined as string | undefined,
    org: undefined as string | undefined,
    outDir: undefined as string | undefined,
    repo: undefined as string | undefined,
    write: undefined as string | undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check' && argv[i + 1]) opts.check = argv[++i];
    else if (a === '--org' && argv[i + 1]) opts.org = argv[++i];
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (a === '--write' && argv[i + 1]) opts.write = argv[++i];
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.check) {
    const target = resolve(opts.check);
    if (!existsSync(target)) {
      console.error(`File not found: ${target}`);
      process.exitCode = 1;
      return;
    }
    const errors = validateReleasesMarkdown(readFileSync(target, 'utf8'));
    if (errors.length > 0) {
      for (const e of errors) console.error(`ERROR: ${e}`);
      process.exitCode = 1;
      return;
    }
    console.log(`OK: ${target} is valid`);
    return;
  }

  if (opts.repo) {
    const releases = await fetchRepoReleases(opts.repo);
    const mirrors = loadMirrors(opts.write ? dirname(resolve(opts.write)) : undefined);
    const md = renderRepoReleasesMarkdown(opts.repo, releases, mirrors);
    if (opts.write) {
      const out = resolve(opts.write);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, md, 'utf8');
      console.log(`Wrote ${out} (${releases.length} releases)`);
    } else {
      process.stdout.write(md);
    }
    return;
  }

  if (opts.org) {
    const outDir = resolve(opts.outDir ?? '.');
    const mirrors = loadMirrors(outDir);
    const manifest = await buildOrgManifest(opts.org, mirrors);
    const mdPath = join(outDir, 'RELEASES.md');
    const jsonPath = join(outDir, 'manifests', 'releases.json');
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(mdPath, renderOrgReleasesMarkdown(manifest), 'utf8');
    writeFileSync(jsonPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(
      `Wrote ${mdPath} and ${jsonPath} (${manifest.repoCount} repos, ${manifest.totalReleases} releases, ${manifest.totalAssets} assets)`,
    );
    return;
  }

  console.error('Usage: --repo <org/name> [--write RELEASES.md] | --org <org> [--out-dir .] | --check <RELEASES.md>');
  process.exitCode = 1;
}

const isMain =
  Boolean(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
