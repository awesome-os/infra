/**
 * @file tools/ecosystem-radar.mts
 * @description Zero-dependency CLI polling GitHub via `gh api --paginate` to build
 * `manifests/ecosystem-radar.json`, `manifests/radar-history.ndjson`, and `ECOSYSTEM.md`.
 *
 * Usage:
 *   node tools/ecosystem-radar.mts [--dry-run]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildRadarSnapshot,
  formatHistoryRow,
  parseWatchlist,
  renderRadarMarkdown,
  upsertHistoryNdjson,
  type OrgRadarSummary,
  type UpstreamRadarEntry,
} from '../src/ecosystem-radar.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dryRun = process.argv.includes('--dry-run');

function ghJson<T>(endpoint: string): T | null {
  try {
    const out = execFileSync('gh', ['api', endpoint], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(out) as T;
  } catch {
    return null;
  }
}

function ghPaginatedOrgStats(org: string): OrgRadarSummary | null {
  try {
    const out = execFileSync(
      'gh',
      [
        'api',
        '--paginate',
        `orgs/${org}/repos?per_page=100`,
        '--jq',
        '.[] | "\\(.stargazers_count) \\(.open_issues_count)"',
      ],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let repoCount = 0;
    let totalStars = 0;
    let openIssues = 0;
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [s, i] = trimmed.split(/\s+/).map(Number);
      repoCount += 1;
      totalStars += Number.isFinite(s) ? s : 0;
      openIssues += Number.isFinite(i) ? i : 0;
    }
    return { org, repoCount, totalStars, openIssues };
  } catch {
    return null;
  }
}

const watchlist = parseWatchlist(
  fs.readFileSync(join(root, 'manifests', 'ecosystem-watchlist.json'), 'utf8'),
);

const orgs: OrgRadarSummary[] = [];
for (const org of watchlist.orgs) {
  const summary = ghPaginatedOrgStats(org);
  if (summary) orgs.push(summary);
}

const upstreams: UpstreamRadarEntry[] = [];
for (const item of watchlist.upstreams) {
  const meta = ghJson<{
    default_branch?: string;
    pushed_at?: string;
    stargazers_count?: number;
    open_issues_count?: number;
  }>(`repos/${item.repo}`);
  const branch = item.branch ?? meta?.default_branch ?? 'main';
  const commit = ghJson<{ sha?: string }>(`repos/${item.repo}/commits/${encodeURIComponent(branch)}`);
  const rel = ghJson<{ tag_name?: string }>(`repos/${item.repo}/releases/latest`);
  const releases = ghJson<Array<{ assets?: Array<{ download_count?: number }> }>>(
    `repos/${item.repo}/releases?per_page=50`,
  );
  const releaseDownloads = Array.isArray(releases)
    ? releases.reduce(
        (sum, r) => sum + (r.assets ?? []).reduce((a, x) => a + (x.download_count ?? 0), 0),
        0,
      )
    : 0;
  upstreams.push({
    repo: item.repo,
    category: item.category,
    relatesTo: item.relatesTo,
    branch,
    sha: commit?.sha ?? null,
    pushedAt: meta?.pushed_at ?? null,
    stars: meta?.stargazers_count ?? 0,
    openIssues: meta?.open_issues_count ?? 0,
    latestTag: rel?.tag_name ?? null,
    releaseDownloads,
  });
}

const snapshot = buildRadarSnapshot(orgs, upstreams);
const markdown = renderRadarMarkdown(snapshot);

if (!dryRun) {
  fs.writeFileSync(
    join(root, 'manifests', 'ecosystem-radar.json'),
    JSON.stringify(snapshot, null, 2) + '\n',
    'utf8',
  );
  const historyPath = join(root, 'manifests', 'radar-history.ndjson');
  const existingHistory = fs.existsSync(historyPath) ? fs.readFileSync(historyPath, 'utf8') : '';
  const updatedHistory = upsertHistoryNdjson(existingHistory, formatHistoryRow(snapshot));
  fs.writeFileSync(historyPath, updatedHistory, 'utf8');
  fs.writeFileSync(join(root, 'ECOSYSTEM.md'), markdown, 'utf8');
}

console.log(markdown);
