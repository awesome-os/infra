/**
 * @file src/identity.mts
 * @description Canonical **Unified Capability Identity & Quality Registry**
 * across `awesome-os/*`, `stealify/*`, and `dockerimages/*`.
 *
 * Gives every repository one deterministic identity (`urn`, `capabilityId`,
 * `triplet`, `targetTuple`, `kind`, `labels`) and an objective `qualityScore`
 * (`0..100`, grade `S`/`A`/`B`/`C`/`F`) so graphs, releases, and capability
 * reuse stay mathematically aligned with zero drift.
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { buildOrgGraph, parseTriplet, type DepRepoEntry, type DepsManifest } from './deps.mts';

export type QualityGrade = 'S' | 'A' | 'B' | 'C' | 'F';

export type IdentityKind =
  | 'org'
  | 'spec-placeholder'
  | 'mirror'
  | 'upstream-fork'
  | 'toolchain'
  | 'boot'
  | 'kernel'
  | 'capability'
  | 'service'
  | 'edition'
  | 'distro';

export interface UnifiedCapabilityIdentity {
  readonly name: string;
  readonly repo: string;
  readonly org: string;
  readonly urn: string;
  readonly capabilityId: string;
  readonly kind: IdentityKind;
  readonly status: string;
  readonly commit: string;
  readonly version: string;
  readonly hasTriplet: boolean;
  readonly abi: string | null;
  readonly targetTuple: string | null;
  readonly dependsOnCount: number;
  readonly downstreamCount: number;
  readonly labels: readonly string[];
  readonly qualityScore: number;
  readonly grade: QualityGrade;
  readonly gaps: readonly string[];
}

export interface IdentityRegistry {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly totals: {
    readonly repos: number;
    readonly averageScore: number;
    readonly byOrg: Readonly<Record<string, number>>;
    readonly byGrade: Readonly<Record<QualityGrade, number>>;
    readonly byKind: Readonly<Record<string, number>>;
  };
  readonly entries: readonly UnifiedCapabilityIdentity[];
}

const EXEMPT_TRIPLET_KINDS = new Set<IdentityKind>([
  'org',
  'spec-placeholder',
  'mirror',
  'upstream-fork',
]);

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function repoOrg(repo: string): string {
  const idx = repo.indexOf('/');
  return idx === -1 ? 'awesome-os' : repo.slice(0, idx);
}

function classifyKind(entry: DepRepoEntry): IdentityKind {
  if (entry.status === 'spec-placeholder') return 'spec-placeholder';
  if (entry.status === 'mirror') return 'mirror';
  if (entry.status === 'upstream-fork') return 'upstream-fork';
  return entry.layer as IdentityKind;
}

function scoreToGrade(score: number): QualityGrade {
  if (score >= 95) return 'S';
  if (score >= 85) return 'A';
  if (score >= 70) return 'B';
  if (score >= 50) return 'C';
  return 'F';
}

export function buildUnifiedIdentityRegistry(
  deps: DepsManifest,
  nowIso = new Date().toISOString(),
): IdentityRegistry {
  const graph = buildOrgGraph(deps);
  const byOrg: Record<string, number> = {};
  const byGrade: Record<QualityGrade, number> = { S: 0, A: 0, B: 0, C: 0, F: 0 };
  const byKind: Record<string, number> = {};
  let scoreSum = 0;

  const entries: UnifiedCapabilityIdentity[] = deps.repos
    .map((r) => {
      const ext = r as DepRepoEntry & {
        zone?: string;
        plane?: string;
        defaultProfile?: string;
      };
      const org = repoOrg(r.repo);
      const kind = classifyKind(r);
      const status = r.status ?? 'active';
      const triplet = parseTriplet(r.version);
      const hasTriplet = triplet !== null;
      const abi = triplet?.abi ?? null;
      const urn = `urn:b8g:cap:${r.repo}${abi ? `@t${abi}` : `@${r.commit.slice(0, 7)}`}`;
      const dependsOnCount = r.dependsOn.length;
      const downstreamCount = (graph.dependents[r.name] ?? []).length;
      const isIsland =
        downstreamCount === 0 &&
        !EXEMPT_TRIPLET_KINDS.has(kind) &&
        kind !== 'distro' &&
        kind !== 'edition' &&
        r.dependsOn.length <= 2 &&
        r.dependsOn.every((d) => d === '.github' || d === 'buildchain' || d === 'stealify/.github');

      let score = 0;
      const gaps: string[] = [];

      // 1. Valid capabilityId & URN (+15)
      if (r.capabilityId && r.capabilityId.includes('.')) score += 15;
      else gaps.push('missing-capability-id');

      // 2. Pinned commit SHA (+15)
      if (HEX_SHA_RE.test(r.commit)) score += 15;
      else gaps.push('unpinned-commit');

      // 3. SemVer-Triplet or exempt kind (+20)
      if (hasTriplet || EXEMPT_TRIPLET_KINDS.has(kind)) score += 20;
      else gaps.push('missing-semver-triplet');

      // 4. Explicit status label (+10)
      if (r.status) score += 10;
      else gaps.push('missing-status');

      // 5. Connected in DAG (+20)
      if (!isIsland) score += 20;
      else gaps.push('graph-island');

      // 6. Target tuple profile or documented notes (+10)
      if (ext.defaultProfile || r.notes) score += 10;
      else gaps.push('missing-profile-or-notes');

      // 7. Explicit org/repo format (+10)
      if (r.repo.includes('/')) score += 10;
      else gaps.push('missing-org-prefix');

      const grade = scoreToGrade(score);
      const labels: string[] = [
        `org:${org}`,
        `kind:${kind}`,
        `status:${status}`,
        `grade:${grade}`,
        hasTriplet ? 'release:triplet' : 'release:legacy',
        isIsland ? 'graph:island' : 'graph:connected',
      ];
      if (ext.zone) labels.push(`zone:${ext.zone}`);
      if (ext.plane) labels.push(`plane:${ext.plane}`);
      if (ext.defaultProfile) labels.push(`profile:${ext.defaultProfile}`);

      byOrg[org] = (byOrg[org] ?? 0) + 1;
      byGrade[grade] += 1;
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      scoreSum += score;

      return {
        name: r.name,
        repo: r.repo,
        org,
        urn,
        capabilityId: r.capabilityId,
        kind,
        status,
        commit: r.commit,
        version: r.version,
        hasTriplet,
        abi,
        targetTuple: ext.defaultProfile ?? null,
        dependsOnCount,
        downstreamCount,
        labels,
        qualityScore: score,
        grade,
        gaps,
      };
    })
    .sort((a, b) => a.repo.localeCompare(b.repo));

  return {
    schemaVersion: 1,
    generatedAt: nowIso,
    totals: {
      repos: entries.length,
      averageScore: entries.length === 0 ? 0 : Math.round((scoreSum / entries.length) * 10) / 10,
      byOrg,
      byGrade,
      byKind,
    },
    entries,
  };
}
