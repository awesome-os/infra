#!/usr/bin/env node
/**
 * @file tools/osmium-sync.mts
 * @description Chromium `gclient`-style CLI for the **Awesome-OS Org Control Plane**:
 *   - `graph` — Validates DAG acyclicity and writes `org-graph.json`
 *   - `audit` — Audits local capability checkouts for Apache 2.0 (2027), manifests & drift
 *   - `roll`  — Rolls `DEPS.json` from local sibling checkouts (or GitHub API with `--remote`)
 *   - `sync`  — Clones or fast-forwards all repos in `DEPS.json` into a workspace directory
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildOrgGraph,
  classifyTripletDrift,
  findDownstreamImpact,
  loadDeps,
  type DepsManifest,
  type OrgGraph,
  type TripletDriftKind,
} from '../src/deps.mts';

const execFileAsync = promisify(execFile);

export type RollDriftKind = TripletDriftKind | 'commit-only';

export interface RepoSnapshot {
  name: string;
  defaultBranch?: string;
  commit: string | null;
  version: string | null;
  hasPrebuiltManifest?: boolean;
  prebuiltVersion?: string | null;
  error?: string;
}

export interface RollChange {
  name: string;
  oldCommit: string;
  newCommit: string;
  oldVersion: string;
  newVersion: string;
  drift: RollDriftKind;
  impacted: string[];
  hasPrebuiltManifest?: boolean;
  prebuiltVersion?: string | null;
}

export interface RollOptions {
  workspaceDir?: string;
  remote?: boolean;
  dryRun?: boolean;
  token?: string;
  concurrency?: number;
  fetchSnapshot?: (repo: { name: string; repo: string }) => Promise<RepoSnapshot | null>;
}

export interface RollResult {
  ok: true;
  mode: 'local' | 'remote';
  dryRun: boolean;
  updatedRepos: number;
  changes: RollChange[];
  table: string;
  errors: Array<{ name: string; error: string }>;
}

export function parseRollArgs(args: string[]): { workspaceDir?: string; remote: boolean; dryRun: boolean } {
  let remote = false;
  let dryRun = false;
  let workspaceDir: string | undefined;

  for (const arg of args) {
    if (arg === '--remote') {
      remote = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (!arg.startsWith('-') && workspaceDir === undefined) {
      workspaceDir = arg;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown roll flag: ${arg}`);
    }
  }

  return { workspaceDir, remote, dryRun };
}

function commitsMatch(oldCommit: string, newCommit: string): boolean {
  if (oldCommit === newCommit) return true;
  if (oldCommit.length >= 7 && newCommit.length >= 7) {
    return newCommit.startsWith(oldCommit) || oldCommit.startsWith(newCommit);
  }
  return false;
}

export function computeRollChanges(
  deps: DepsManifest,
  graph: OrgGraph,
  snapshots: Array<RepoSnapshot | null>,
): { changes: RollChange[]; updatedDeps: DepsManifest; errors: Array<{ name: string; error: string }> } {
  const byName = new Map<string, RepoSnapshot>();
  const errors: Array<{ name: string; error: string }> = [];

  for (const snap of snapshots) {
    if (!snap) continue;
    if (snap.error) {
      errors.push({ name: snap.name, error: snap.error });
      continue;
    }
    byName.set(snap.name, snap);
  }

  const changes: RollChange[] = [];
  const updatedRepos = deps.repos.map((r) => {
    const snap = byName.get(r.name);
    if (!snap) return { ...r };

    const oldCommit = r.commit;
    const oldVersion = r.version;
    const commitChanged = Boolean(snap.commit && !commitsMatch(oldCommit, snap.commit));
    const newCommit = commitChanged && snap.commit ? snap.commit.slice(0, 7) : oldCommit;
    const newVersion = snap.version ?? oldVersion;
    const versionChanged = newVersion !== oldVersion;

    if (commitChanged || versionChanged) {
      const tripletDrift = versionChanged ? classifyTripletDrift(oldVersion, newVersion) : 'none';
      const drift: RollDriftKind = versionChanged ? tripletDrift : 'commit-only';
      const impacted =
        drift === 'abi-breaking' || drift === 'signature-change'
          ? findDownstreamImpact(graph, r.name)
          : [];

      changes.push({
        name: r.name,
        oldCommit,
        newCommit,
        oldVersion,
        newVersion,
        drift,
        impacted,
        ...(snap.hasPrebuiltManifest !== undefined ? { hasPrebuiltManifest: snap.hasPrebuiltManifest } : {}),
        ...(snap.prebuiltVersion !== undefined ? { prebuiltVersion: snap.prebuiltVersion } : {}),
      });
    }

    return {
      ...r,
      commit: newCommit,
      version: newVersion,
    };
  });

  const updatedDeps: DepsManifest = {
    ...deps,
    updatedAt: new Date().toISOString(),
    repos: updatedRepos,
  };

  return { changes, updatedDeps, errors };
}

export function formatDriftTable(changes: RollChange[]): string {
  const header = 'repo | old -> new | driftKind';
  const separator = '--- | --- | ---';
  if (changes.length === 0) {
    return [header, separator, '(no drift detected)'].join('\n');
  }

  const rows = changes.map((c) => {
    const oldParts: string[] = [];
    const newParts: string[] = [];
    if (c.oldVersion !== c.newVersion) {
      oldParts.push(c.oldVersion);
      newParts.push(c.newVersion);
    }
    if (c.oldCommit !== c.newCommit) {
      oldParts.push(c.oldCommit);
      newParts.push(c.newCommit);
    }
    const oldLabel = oldParts.join(' @ ');
    const newLabel = newParts.join(' @ ');
    const impactedSuffix = c.impacted.length > 0 ? ` (impacts: ${c.impacted.join(', ')})` : '';
    return `${c.name} | ${oldLabel} -> ${newLabel} | ${c.drift}${impactedSuffix}`;
  });

  return [header, separator, ...rows].join('\n');
}

export async function fetchGitHubJson<T>(
  endpoint: string,
  token?: string,
): Promise<{ status: number; data: T | null }> {
  const resolvedToken = token ?? (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '');
  const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;

  if (resolvedToken) {
    const url = `https://api.github.com${normalizedEndpoint}`;
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${resolvedToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'awesome-os-osmium-sync',
      },
    });
    if (res.status === 404) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GitHub API ${res.status} for ${normalizedEndpoint}: ${body.slice(0, 200)}`);
    }
    return { status: res.status, data: (await res.json()) as T };
  }

  try {
    const { stdout } = await execFileAsync('gh', ['api', normalizedEndpoint], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    return { status: 200, data: JSON.parse(stdout) as T };
  } catch (err: unknown) {
    const message = err instanceof Error ? `${err.message} ${(err as { stderr?: string }).stderr ?? ''}` : String(err);
    if (message.includes('HTTP 404') || message.includes('Not Found') || message.includes('status 404')) {
      return { status: 404, data: null };
    }
    throw new Error(`gh api failed for ${normalizedEndpoint}: ${message.trim()}`);
  }
}

interface GitHubContentResponse {
  type?: string;
  content?: string;
  encoding?: string;
}

function decodeBase64Content(payload: GitHubContentResponse): string | null {
  if (!payload.content || payload.encoding !== 'base64') return null;
  return Buffer.from(payload.content.replace(/\s+/g, ''), 'base64').toString('utf8');
}

export async function fetchRemoteRepoSnapshot(
  repoEntry: { name: string; repo: string },
  token?: string,
): Promise<RepoSnapshot> {
  try {
    const repoMeta = await fetchGitHubJson<{ default_branch?: string }>(`/repos/${repoEntry.repo}`, token);
    if (repoMeta.status === 404 || !repoMeta.data) {
      return {
        name: repoEntry.name,
        commit: null,
        version: null,
        error: `Repository not found: ${repoEntry.repo}`,
      };
    }

    const defaultBranch = repoMeta.data.default_branch ?? 'main';

    const [commitRes, manifestRes, prebuiltRes] = await Promise.all([
      fetchGitHubJson<{ sha?: string }>(
        `/repos/${repoEntry.repo}/commits/${encodeURIComponent(defaultBranch)}`,
        token,
      ),
      fetchGitHubJson<GitHubContentResponse>(
        `/repos/${repoEntry.repo}/contents/manifest.json?ref=${encodeURIComponent(defaultBranch)}`,
        token,
      ),
      fetchGitHubJson<GitHubContentResponse | unknown[]>(
        `/repos/${repoEntry.repo}/contents/prebuilt/manifest?ref=${encodeURIComponent(defaultBranch)}`,
        token,
      ),
    ]);

    const commit = commitRes.data?.sha ?? null;

    let version: string | null = null;
    if (manifestRes.status === 200 && manifestRes.data && !Array.isArray(manifestRes.data)) {
      const text = decodeBase64Content(manifestRes.data);
      if (text) {
        try {
          const parsed = JSON.parse(text) as { version?: string };
          if (typeof parsed.version === 'string') version = parsed.version;
        } catch {}
      }
    }

    let hasPrebuiltManifest = false;
    let prebuiltVersion: string | null = null;
    if (prebuiltRes.status === 200 && prebuiltRes.data) {
      hasPrebuiltManifest = true;
      if (!Array.isArray(prebuiltRes.data)) {
        const text = decodeBase64Content(prebuiltRes.data);
        if (text) {
          try {
            const parsed = JSON.parse(text) as { version?: string };
            if (typeof parsed.version === 'string') prebuiltVersion = parsed.version;
          } catch {}
        }
      }
    }

    return {
      name: repoEntry.name,
      defaultBranch,
      commit,
      version,
      hasPrebuiltManifest,
      prebuiltVersion,
    };
  } catch (err: unknown) {
    return {
      name: repoEntry.name,
      commit: null,
      version: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function readLocalRepoSnapshot(repoName: string, workspaceDir: string): RepoSnapshot | null {
  const dir = join(workspaceDir, repoName);
  if (!existsSync(join(dir, '.git'))) return null;

  let commit: string | null = null;
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  } catch {}

  let version: string | null = null;
  const mPath = join(dir, 'manifest.json');
  if (existsSync(mPath)) {
    const m = JSON.parse(readFileSync(mPath, 'utf8')) as { version?: string };
    version = m.version ?? null;
  }

  const prebuiltPath = join(dir, 'prebuilt', 'manifest');
  const hasPrebuiltManifest = existsSync(prebuiltPath);

  return { name: repoName, commit, version, hasPrebuiltManifest };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;

  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]);
    }
  });

  await Promise.all(workers);
  return results;
}

export async function runRoll(rootDir: string, options: RollOptions = {}): Promise<RollResult> {
  const deps = loadDeps(rootDir);
  const graph = buildOrgGraph(deps);
  const remote = Boolean(options.remote);
  const dryRun = Boolean(options.dryRun);
  const workspaceDir = options.workspaceDir ? resolve(options.workspaceDir) : resolve(rootDir, '..');
  const concurrency = options.concurrency ?? 6;

  let snapshots: Array<RepoSnapshot | null>;
  if (options.fetchSnapshot) {
    snapshots = await mapWithConcurrency(deps.repos, concurrency, (r) => options.fetchSnapshot!(r));
  } else if (remote) {
    snapshots = await mapWithConcurrency(deps.repos, concurrency, (r) =>
      fetchRemoteRepoSnapshot(r, options.token),
    );
  } else {
    snapshots = deps.repos.map((r) => readLocalRepoSnapshot(r.name, workspaceDir));
  }

  const { changes, updatedDeps, errors } = computeRollChanges(deps, graph, snapshots);
  const table = formatDriftTable(changes);

  if (!dryRun) {
    writeFileSync(join(rootDir, 'DEPS.json'), JSON.stringify(updatedDeps, null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    mode: remote ? 'remote' : 'local',
    dryRun,
    updatedRepos: changes.length,
    changes,
    table,
    errors,
  };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const [cmd, ...rest] = process.argv.slice(2);
  const defaultWorkspace = resolve(root, '..');

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log([
      'Awesome-OS Infra CLI (osmium-sync)',
      '  graph                                  Validate DEPS.json DAG and write org-graph.json',
      '  audit [workspaceDir]                   Audit all repos for Apache 2.0 (2027), manifests & triplet drift',
      '  roll  [workspaceDir] [--remote] [--dry-run]',
      '                                         Roll DEPS.json commits/triplets & report ABI/signature impact',
      '  sync  [workspaceDir]                   Clone or fast-forward all repos in DEPS.json',
    ].join('\n'));
    return;
  }

  const deps = loadDeps(root);
  const graph = buildOrgGraph(deps);

  if (cmd === 'graph') {
    const out = {
      org: deps.org,
      repoCount: deps.repos.length,
      buildOrder: graph.order,
      edges: graph.edges,
      dependents: graph.dependents,
      mermaid: graph.mermaid,
    };
    writeFileSync(join(root, 'org-graph.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ ok: true, repoCount: deps.repos.length, edges: graph.edges.length, buildOrder: graph.order }, null, 2));
  } else if (cmd === 'audit') {
    const { auditLocalWorkspace } = await import('../src/deps.mts');
    const ws = rest[0] ? resolve(rest[0]) : defaultWorkspace;
    const results = auditLocalWorkspace(deps, ws);
    console.log(JSON.stringify({ ok: true, workspace: ws, total: results.length, results }, null, 2));
  } else if (cmd === 'roll') {
    const opts = parseRollArgs(rest);
    const result = await runRoll(root, opts);
    if (opts.dryRun) {
      console.log(result.table);
      console.log(`\n[dry-run] mode=${result.mode} driftedRepos=${result.updatedRepos} errors=${result.errors.length}`);
      if (result.errors.length > 0) {
        console.error(JSON.stringify({ errors: result.errors }, null, 2));
      }
    } else {
      console.log(
        JSON.stringify(
          {
            ok: result.ok,
            mode: result.mode,
            dryRun: result.dryRun,
            updatedRepos: result.updatedRepos,
            changes: result.changes,
            ...(result.errors.length > 0 ? { errors: result.errors } : {}),
          },
          null,
          2,
        ),
      );
    }
  } else if (cmd === 'sync') {
    const ws = rest[0] ? resolve(rest[0]) : defaultWorkspace;
    mkdirSync(ws, { recursive: true });
    for (const r of deps.repos) {
      const dir = join(ws, r.name);
      if (existsSync(join(dir, '.git'))) {
        execFileSync('git', ['pull', '--ff-only'], { cwd: dir, stdio: 'inherit' });
      } else {
        execFileSync('gh', ['repo', 'clone', r.repo, dir], { stdio: 'inherit' });
      }
    }
    console.log(JSON.stringify({ ok: true, synced: deps.repos.length, workspace: ws }));
  } else {
    console.error('Unknown command:', cmd);
    process.exit(1);
  }
}

if (isMainModule()) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
