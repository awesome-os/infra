/**
 * @file src/agent-cap.mts
 * @description Agent-first 4-verb capability plane (`agent-cap/v1`) sitting on
 * top of `awesome-os/infra`'s `DEPS.json` and `manifests/hw-matrix.json`.
 *
 * Strictly zero npm dependencies, `erasableSyntaxOnly: true`.
 */
import os from 'node:os';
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

const VALID_EVIDENCE_STATUSES = new Set(['verified', 'partial', 'failed']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates an untrusted hardware evidence record and returns a normalized copy.
 */
export function validateEvidenceRecord(raw: unknown): HardwareEvidence {
  if (!isPlainObject(raw)) {
    throw new Error('Evidence record must be a JSON object');
  }

  const target = raw.target;
  if (typeof target !== 'string' || target.trim().length === 0) {
    throw new Error('Evidence record requires a non-empty string "target"');
  }

  const triplet = raw.triplet;
  if (typeof triplet !== 'string' || triplet.trim().length === 0) {
    throw new Error('Evidence record requires a non-empty string "triplet"');
  }

  const poolId = raw.poolId;
  if (typeof poolId !== 'string' || poolId.trim().length === 0) {
    throw new Error('Evidence record requires a non-empty string "poolId"');
  }

  const status = raw.status;
  if (typeof status !== 'string' || !VALID_EVIDENCE_STATUSES.has(status)) {
    throw new Error('Evidence record "status" must be one of: verified, partial, failed');
  }

  const rawFlags = raw.flags;
  if (!isPlainObject(rawFlags)) {
    throw new Error('Evidence record "flags" must be a JSON object');
  }
  const flags: Record<string, boolean | number | string> = {};
  for (const [key, value] of Object.entries(rawFlags)) {
    const valid =
      typeof value === 'boolean' ||
      typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (!valid) {
      throw new Error(`Evidence record flag "${key}" must be a boolean, finite number, or string`);
    }
    flags[key] = value;
  }

  const runUrl = raw.runUrl;
  if (typeof runUrl !== 'string' || runUrl.trim().length === 0) {
    throw new Error('Evidence record requires a non-empty string "runUrl"');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(runUrl);
  } catch {
    throw new Error('Evidence record "runUrl" must be a valid URL');
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error('Evidence record "runUrl" must use http: or https: protocol');
  }

  const notes = raw.notes;
  if (typeof notes !== 'string') {
    throw new Error('Evidence record "notes" must be a string');
  }

  return {
    target,
    triplet,
    poolId,
    status: status as HardwareEvidence['status'],
    flags,
    runUrl,
    notes,
  };
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Pure, immutable upsert of a validated HardwareEvidence record into a matrix.
 * Replaces any existing record matching `(target, poolId)` (case-insensitive on
 * target) and returns evidence sorted deterministically by `target`, then `poolId`.
 */
export function upsertHardwareEvidence(
  matrix: HardwareMatrix,
  entry: HardwareEvidence,
  updatedAt?: string,
): HardwareMatrix {
  const validated = validateEvidenceRecord(entry);
  const targetLower = validated.target.toLowerCase();

  const remaining = matrix.evidence.filter(
    (e) => !(e.target.toLowerCase() === targetLower && e.poolId === validated.poolId),
  );
  const evidence = [...remaining, validated].sort((a, b) => {
    const byTargetLower = compareStrings(a.target.toLowerCase(), b.target.toLowerCase());
    if (byTargetLower !== 0) return byTargetLower;
    const byTargetExact = compareStrings(a.target, b.target);
    if (byTargetExact !== 0) return byTargetExact;
    return compareStrings(a.poolId, b.poolId);
  });

  return {
    schemaVersion: 1,
    kind: 'awesome-os/hw-matrix',
    updatedAt: updatedAt ?? new Date().toISOString(),
    pools: [...matrix.pools],
    evidence,
  };
}

export function parseHardwareMatrix(raw: string): HardwareMatrix {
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
