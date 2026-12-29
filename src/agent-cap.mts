/**
 * @file src/agent-cap.mts
 * @description Agent-first 4-verb capability plane (`agent-cap/v1`) sitting on
 * top of `awesome-os/infra`'s `DEPS.json` and `manifests/hw-matrix.json`.
 *
 * Strictly zero npm dependencies, `erasableSyntaxOnly: true`.
 */
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import type { DepsManifest, RepoEntry } from './deps.mts';

export interface HardwarePool {
  readonly id: string;
  readonly os: string;
  readonly arch: string;
  readonly labels: readonly string[];
  readonly description: string;
}

export interface HardwareEvidence {
  readonly target: string;
  readonly triplet: string;
  readonly poolId: string;
  readonly status: 'verified' | 'partial' | 'failed';
  readonly flags: Readonly<Record<string, boolean | number | string>>;
  readonly runUrl: string;
  readonly notes: string;
}

export interface HardwareMatrix {
  readonly schemaVersion: 1;
  readonly kind: 'awesome-os/hw-matrix';
  readonly updatedAt: string;
  readonly pools: readonly HardwarePool[];
  readonly evidence: readonly HardwareEvidence[];
}

export interface HostProbeResult {
  readonly schemaVersion: 1;
  readonly os: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly cpuCount: number;
  /** Honesty flags: remain false until a real backend/session is verified. */
  readonly isUpstreamGpu: false;
  readonly isNativeBrowser: false;
  readonly isHardwareCodec: false;
}

export interface CapabilityRequest {
  readonly kind: 'hw-compat' | 'cap-build' | 'triplet-pin';
  readonly target: string;
  readonly os?: string;
  readonly arch?: string;
  readonly requireHardwareCodec?: boolean;
  readonly requireNativeBrowser?: boolean;
  readonly requireUpstreamGpu?: boolean;
}

export interface CraftBrief {
  readonly target: string;
  readonly repo: string | null;
  readonly recommendedPoolIds: readonly string[];
  readonly requiredFlags: readonly string[];
  readonly acceptanceCommand: string;
  readonly reason: string;
}

export interface CapabilityResolution {
  readonly status: 'hit' | 'partial' | 'miss';
  readonly target: string;
  readonly repo: string | null;
  readonly triplet: string | null;
  readonly commit: string | null;
  readonly evidence: HardwareEvidence | null;
  readonly gaps: readonly string[];
  readonly craftBrief: CraftBrief | null;
}

export function loadHardwareMatrix(rootDir: string): HardwareMatrix {
  const raw = fs.readFileSync(join(rootDir, 'manifests', 'hw-matrix.json'), 'utf8');
  const parsed = JSON.parse(raw) as HardwareMatrix;
  if (parsed.schemaVersion !== 1 || parsed.kind !== 'awesome-os/hw-matrix') {
    throw new Error('Invalid manifests/hw-matrix.json schema');
  }
  return parsed;
}

export function probeLocalHost(): HostProbeResult {
  const platform = os.platform();
  const mappedOs = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform;
  return {
    schemaVersion: 1,
    os: mappedOs,
    arch: os.arch(),
    nodeVersion: process.version,
    cpuCount: os.cpus().length,
    isUpstreamGpu: false,
    isNativeBrowser: false,
    isHardwareCodec: false,
  };
}

function matchPools(matrix: HardwareMatrix, req: CapabilityRequest): HardwarePool[] {
  return matrix.pools.filter((p) => {
    if (req.os && p.os !== req.os) return false;
    if (req.arch && p.arch !== req.arch) return false;
    return true;
  });
}

function findEntry(deps: DepsManifest, target: string): RepoEntry | undefined {
  const lower = target.toLowerCase();
  return deps.repos.find(
    (r) => r.name.toLowerCase() === lower || r.repo.toLowerCase() === lower,
  );
}

/**
 * Resolves an agent's capability/hardware compatibility request honestly
 * against `DEPS.json` and measured `manifests/hw-matrix.json` evidence.
 */
export function resolveCapabilityRequest(
  req: CapabilityRequest,
  deps: DepsManifest,
  matrix: HardwareMatrix,
): CapabilityResolution {
  const entry = findEntry(deps, req.target);
  const matchingPools = matchPools(matrix, req);
  const poolIds = new Set(matchingPools.map((p) => p.id));

  if (!entry) {
    return {
      status: 'miss',
      target: req.target,
      repo: null,
      triplet: null,
      commit: null,
      evidence: null,
      gaps: [`Target "${req.target}" is not registered in DEPS.json`],
      craftBrief: {
        target: req.target,
        repo: null,
        recommendedPoolIds: matchingPools.map((p) => p.id),
        requiredFlags: [],
        acceptanceCommand: `node tools/aos-cap.mts request --target=${req.target}`,
        reason: 'Register capability in awesome-os/infra DEPS.json with SemVer-Triplet and add hardware probe evidence.',
      },
    };
  }

  const candidates = matrix.evidence.filter(
    (e) =>
      e.target.toLowerCase() === entry.name.toLowerCase() &&
      (matchingPools.length === 0 || poolIds.has(e.poolId)),
  );
  const evidence =
    candidates.find((e) => e.status === 'verified') ??
    candidates[0] ??
    matrix.evidence.find((e) => e.target.toLowerCase() === entry.name.toLowerCase()) ??
    null;

  const gaps: string[] = [];
  const requiredFlags: string[] = [];

  if (req.requireHardwareCodec) {
    requiredFlags.push('isHardwareCodec=true');
    if (evidence?.flags.isHardwareCodec !== true) {
      gaps.push('isHardwareCodec is false (no verified live HW encode/decode session)');
    }
  }
  if (req.requireNativeBrowser) {
    requiredFlags.push('isNativeBrowser=true');
    if (evidence?.flags.isNativeBrowser !== true) {
      gaps.push('isNativeBrowser is false (no compiled native //content:content binary)');
    }
  }
  if (req.requireUpstreamGpu) {
    requiredFlags.push('isUpstreamGpu=true');
    if (evidence?.flags.isUpstreamGpu !== true) {
      gaps.push('isUpstreamGpu is false (no verified upstream GPU device session)');
    }
  }
  if (req.os && evidence && !poolIds.has(evidence.poolId)) {
    gaps.push(`No verified evidence for os=${req.os}${req.arch ? ` arch=${req.arch}` : ''} (available on pool ${evidence.poolId})`);
  }
  if (!evidence) {
    gaps.push('No hardware probe evidence recorded in manifests/hw-matrix.json yet');
  } else if (evidence.status === 'partial' && gaps.length === 0) {
    gaps.push(evidence.notes);
  }

  const status: 'hit' | 'partial' | 'miss' =
    !evidence ? 'miss' : gaps.length > 0 || evidence.status !== 'verified' ? 'partial' : 'hit';

  return {
    status,
    target: entry.name,
    repo: entry.repo,
    triplet: entry.version ?? null,
    commit: entry.commit ?? null,
    evidence,
    gaps,
    craftBrief:
      status === 'hit'
        ? null
        : {
            target: entry.name,
            repo: entry.repo,
            recommendedPoolIds: matchingPools.map((p) => p.id),
            requiredFlags,
            acceptanceCommand: `node tools/aos-cap.mts request --target=${entry.name}${req.os ? ` --os=${req.os}` : ''}`,
            reason: gaps.join('; '),
          },
  };
}
