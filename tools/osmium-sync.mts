#!/usr/bin/env node
/**
 * @file tools/osmium-sync.mts
 * @description Chromium `gclient`-style CLI for the **Awesome-OS Org Control Plane**:
 *   - `graph` — Validates DAG acyclicity and writes `org-graph.json`
 *   - `audit` — Audits local capability checkouts for Apache 2.0 (2027), manifests & drift
 *   - `roll`  — Rolls `DEPS.json` from local sibling checkouts (or GitHub API with `--remote`)
 *   - `sync`  — Clones or fast-forwards all repos in `DEPS.json` into a workspace directory
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditLocalWorkspace,
  buildOrgGraph,
  classifyTripletDrift,
  findDownstreamImpact,
  loadDeps,
} from '../src/deps.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [cmd, ...rest] = process.argv.slice(2);
const defaultWorkspace = resolve(root, '..');

if (!cmd || cmd === 'help' || cmd === '--help') {
  console.log([
    'Awesome-OS Infra CLI (osmium-sync)',
    '  graph                  Validate DEPS.json DAG and write org-graph.json',
    '  audit [workspaceDir]   Audit all repos for Apache 2.0 (2027), manifests & triplet drift',
    '  roll  [workspaceDir]   Roll DEPS.json commits/triplets & report ABI/signature impact',
    '  sync  [workspaceDir]   Clone or fast-forward all repos in DEPS.json',
  ].join('\n'));
  process.exit(0);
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
  const ws = rest[0] ? resolve(rest[0]) : defaultWorkspace;
  const results = auditLocalWorkspace(deps, ws);
  console.log(JSON.stringify({ ok: true, workspace: ws, total: results.length, results }, null, 2));
} else if (cmd === 'roll') {
  const ws = rest[0] ? resolve(rest[0]) : defaultWorkspace;
  const changes: Array<{ name: string; oldVersion: string; newVersion: string; drift: string; impacted: string[] }> = [];
  for (const r of deps.repos) {
    const dir = join(ws, r.name);
    if (!existsSync(join(dir, '.git'))) continue;
    try {
      const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      r.commit = sha;
    } catch {}
    const mPath = join(dir, 'manifest.json');
    if (existsSync(mPath)) {
      const m = JSON.parse(readFileSync(mPath, 'utf8')) as { version?: string };
      if (m.version && m.version !== r.version) {
        const drift = classifyTripletDrift(r.version, m.version);
        changes.push({
          name: r.name,
          oldVersion: r.version,
          newVersion: m.version,
          drift,
          impacted: drift === 'abi-breaking' || drift === 'signature-change' ? findDownstreamImpact(graph, r.name) : [],
        });
        r.version = m.version;
      }
    }
  }
  deps.updatedAt = new Date().toISOString();
  writeFileSync(join(root, 'DEPS.json'), JSON.stringify(deps, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: true, updatedRepos: changes.length, changes }, null, 2));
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
