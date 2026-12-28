/**
 * @file src/deps.mts
 * @description Core **Awesome-OS Org Control Plane** (`DEPS.json`, DAG builder,
 * SemVer-Triplet ABI/signature/impl drift detector, downstream impact analyzer,
 * and local workspace org auditor).
 */
import { join } from 'node:path';
import { posixExistsSync, posixReadTextSync } from './storage-adapter-posix.mts';

export type OrgLayer =
  | 'org'
  | 'toolchain'
  | 'boot'
  | 'kernel'
  | 'capability'
  | 'edition'
  | 'distro';

export interface DepRepoEntry {
  name: string;
  repo: string;
  capabilityId: string;
  layer: OrgLayer;
  dependsOn: string[];
  commit: string;
  version: string;
  status?: string;
  notes?: string;
  plannedDependents?: string[];
}

export interface DepsManifest {
  schemaVersion: 1;
  org: string;
  license: string;
  updatedAt: string;
  repos: DepRepoEntry[];
}

export interface OrgGraph {
  order: string[];
  edges: Array<{ from: string; to: string }>;
  dependents: Record<string, string[]>;
  mermaid: string;
}

export type TripletDriftKind = 'none' | 'impl-only' | 'signature-change' | 'abi-breaking' | 'non-triplet';

const TRIPLET_RE = /^0\.0\.0-t([a-f0-9]{8})\.([a-f0-9]{8})\.([a-f0-9]{8})\.0$/;

export function parseTriplet(version: string): { abi: string; signature: string; impl: string } | null {
  const m = version.match(TRIPLET_RE);
  if (!m) return null;
  return { abi: m[1], signature: m[2], impl: m[3] };
}

export function classifyTripletDrift(oldVersion: string, newVersion: string): TripletDriftKind {
  if (oldVersion === newVersion) return 'none';
  const a = parseTriplet(oldVersion);
  const b = parseTriplet(newVersion);
  if (!a || !b) return 'non-triplet';
  if (a.abi !== b.abi) return 'abi-breaking';
  if (a.signature !== b.signature) return 'signature-change';
  if (a.impl !== b.impl) return 'impl-only';
  return 'none';
}

export function loadDeps(rootDir: string): DepsManifest {
  return JSON.parse(posixReadTextSync(join(rootDir, 'DEPS.json'))) as DepsManifest;
}

/**
 * Validates that `DEPS.json` is an acyclic DAG, computes topological build order,
 * builds reverse-dependent maps, and renders a Mermaid dependency diagram.
 */
export function buildOrgGraph(deps: DepsManifest): OrgGraph {
  const byName = new Map<string, DepRepoEntry>();
  for (const r of deps.repos) byName.set(r.name, r);

  const dependents: Record<string, string[]> = {};
  const edges: Array<{ from: string; to: string }> = [];
  for (const r of deps.repos) dependents[r.name] = [];

  for (const r of deps.repos) {
    for (const up of r.dependsOn) {
      if (!byName.has(up)) {
        throw new Error(`Repo "${r.name}" depends on unknown repo "${up}"`);
      }
      edges.push({ from: up, to: r.name });
      dependents[up].push(r.name);
    }
  }

  // Kahn's topological sort + cycle check
  const inDegree = new Map<string, number>();
  for (const r of deps.repos) inDegree.set(r.name, r.dependsOn.length);

  const queue: string[] = [];
  for (const [name, deg] of inDegree) {
    if (deg === 0) queue.push(name);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of dependents[cur]) {
      const d = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, d);
      if (d === 0) queue.push(next);
    }
  }

  if (order.length !== deps.repos.length) {
    throw new Error('Circular dependency detected in DEPS.json');
  }

  const mermaidLines = ['flowchart LR'];
  for (const e of edges) {
    const fromId = e.from.replace(/[^a-zA-Z0-9]/g, '_');
    const toId = e.to.replace(/[^a-zA-Z0-9]/g, '_');
    mermaidLines.push(`  ${fromId}["${e.from}"] --> ${toId}["${e.to}"]`);
  }

  return { order, edges, dependents, mermaid: mermaidLines.join('\n') };
}

export function findDownstreamImpact(graph: OrgGraph, repoName: string): string[] {
  const visited = new Set<string>();
  const stack = [...(graph.dependents[repoName] ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of graph.dependents[cur] ?? []) {
      stack.push(nxt);
    }
  }
  return Array.from(visited).sort();
}

export interface RepoAuditResult {
  name: string;
  present: boolean;
  hasApacheLicense2027: boolean;
  hasManifest: boolean;
  hasPrebuilt: boolean;
  localVersion: string | null;
  drift: TripletDriftKind;
}

export function auditLocalWorkspace(deps: DepsManifest, capabilitiesRoot: string): RepoAuditResult[] {
  return deps.repos.map((r) => {
    const dir = join(capabilitiesRoot, r.name);
    if (!posixExistsSync(dir)) {
      return {
        name: r.name,
        present: false,
        hasApacheLicense2027: false,
        hasManifest: false,
        hasPrebuilt: false,
        localVersion: null,
        drift: 'none',
      };
    }
    const licPath = join(dir, 'LICENSE');
    const licText = posixExistsSync(licPath) ? posixReadTextSync(licPath) : '';
    const hasApacheLicense2027 =
      licText.includes('Apache License') && licText.includes('2027 AwesomeOs contributors');
    const manifestPath = join(dir, 'manifest.json');
    const hasManifest = posixExistsSync(manifestPath);
    const hasPrebuilt = posixExistsSync(join(dir, 'prebuilt', 'manifest'));
    let localVersion: string | null = null;
    if (hasManifest) {
      const m = JSON.parse(posixReadTextSync(manifestPath)) as { version?: string };
      localVersion = m.version ?? null;
    }
    const drift = localVersion ? classifyTripletDrift(r.version, localVersion) : 'none';
    return {
      name: r.name,
      present: true,
      hasApacheLicense2027,
      hasManifest,
      hasPrebuilt,
      localVersion,
      drift,
    };
  });
}
