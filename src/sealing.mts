/**
 * @file src/sealing.mts
 * @description Automated **ABI Sealing Gate** (analog of Theorem 2.29 Sealing
 * from CanonicalModel.pdf) for `awesome-os/infra`.
 *
 * Ensures that once a capability/repository version has a ratified canonical
 * ABI hash in a SemVer-Triplet (`<major>.<minor>.<patch>-t<target>.<abi>.<impl>.<rev>`),
 * implementation-only or revision bumps (keeping the same `major.minor.patch`)
 * cannot silently mutate or strip the sealed ABI hash, and adding new backend
 * entries for the same repo/capability must preserve all previously ratified
 * ABI hashes.
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */

export interface ParsedTriplet {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly baseVersion: string;
  readonly isTriplet: boolean;
  readonly target: string | null;
  readonly abi: string | null;
  readonly impl: string | null;
  readonly rev: number | null;
  readonly prerelease: string | null;
  readonly build: string | null;
  readonly raw: string;
}

export interface AbiSealRecord {
  readonly name?: string;
  readonly repo: string;
  readonly capabilityId?: string;
  readonly version: string;
  readonly abi?: string | null;
  readonly targetTuple?: string | null;
  readonly hasTriplet?: boolean;
  readonly status?: string;
}

export type AbiSealingViolationKind =
  | 'abi-mutated-on-impl-bump'
  | 'abi-removed'
  | 'sealed-entry-missing';

export interface AbiSealingViolation {
  readonly kind: AbiSealingViolationKind;
  readonly repo: string;
  readonly capabilityId: string | null;
  readonly targetTuple: string | null;
  readonly prevVersion: string;
  readonly nextVersion: string | null;
  readonly prevAbi: string;
  readonly nextAbi: string | null;
  readonly message: string;
}

export interface AbiSealingReport {
  readonly ok: boolean;
  readonly sealedCount: number;
  readonly checkedCount: number;
  readonly preservedAbis: number;
  readonly newEntries: number;
  readonly violations: readonly AbiSealingViolation[];
  readonly warnings: readonly string[];
}

const TRIPLET_RE = /^(\d+)\.(\d+)\.(\d+)-t([a-f0-9]{8})\.([a-f0-9]{8})\.([a-f0-9]{8})\.(\d+)$/i;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/**
 * Safely parses a SemVer-Triplet (`0.0.0-t<target>.<abi>.<impl>.<rev>`) or a
 * standard SemVer version string. Returns `null` for malformed inputs.
 */
export function parseTriplet(version: string): ParsedTriplet | null {
  if (typeof version !== 'string') return null;
  const raw = version.trim();
  if (!raw) return null;

  const tm = raw.match(TRIPLET_RE);
  if (tm) {
    const major = Number(tm[1]);
    const minor = Number(tm[2]);
    const patch = Number(tm[3]);
    const target = tm[4].toLowerCase();
    const abi = tm[5].toLowerCase();
    const impl = tm[6].toLowerCase();
    const rev = Number(tm[7]);
    return {
      major,
      minor,
      patch,
      baseVersion: `${major}.${minor}.${patch}`,
      isTriplet: true,
      target,
      abi,
      impl,
      rev,
      prerelease: `t${target}.${abi}.${impl}.${rev}`,
      build: null,
      raw,
    };
  }

  const sm = raw.match(SEMVER_RE);
  if (sm) {
    const major = Number(sm[1]);
    const minor = Number(sm[2]);
    const patch = Number(sm[3]);
    return {
      major,
      minor,
      patch,
      baseVersion: `${major}.${minor}.${patch}`,
      isTriplet: false,
      target: null,
      abi: null,
      impl: null,
      rev: null,
      prerelease: sm[4] ?? null,
      build: sm[5] ?? null,
      raw,
    };
  }

  return null;
}

function normalizeAbi(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveEffectiveAbi(record: AbiSealRecord, parsed: ParsedTriplet | null): string | null {
  const explicit = normalizeAbi(record.abi);
  if (explicit !== null) return explicit;
  if (parsed?.isTriplet) return parsed.abi;
  return null;
}

function capabilityKey(record: AbiSealRecord): string {
  return record.repo || record.capabilityId || record.name || 'unknown';
}

function backendKey(record: AbiSealRecord): string {
  const cap = capabilityKey(record);
  const tuple = record.targetTuple?.trim() || '*';
  return `${cap}::${tuple}`;
}

/**
 * Verifies ABI sealing invariants between a previous ratified set of records
 * and a candidate next set of records.
 */
export function checkAbiSealing(
  prevEntries: readonly AbiSealRecord[],
  nextEntries: readonly AbiSealRecord[],
): AbiSealingReport {
  const violations: AbiSealingViolation[] = [];
  const warnings: string[] = [];

  const nextByBackend = new Map<string, Array<{ entry: AbiSealRecord; parsed: ParsedTriplet | null; abi: string | null }>>();
  const nextByCapability = new Map<string, Array<{ entry: AbiSealRecord; parsed: ParsedTriplet | null; abi: string | null }>>();
  const nextSeenBackends = new Set<string>();

  for (const entry of nextEntries) {
    const parsed = parseTriplet(entry.version);
    const abi = resolveEffectiveAbi(entry, parsed);
    const wrapped = { entry, parsed, abi };

    const bKey = backendKey(entry);
    const bList = nextByBackend.get(bKey) ?? [];
    bList.push(wrapped);
    nextByBackend.set(bKey, bList);

    const cKey = capabilityKey(entry);
    const cList = nextByCapability.get(cKey) ?? [];
    cList.push(wrapped);
    nextByCapability.set(cKey, cList);
  }

  let sealedCount = 0;
  let preservedAbis = 0;
  const checkedBackends = new Set<string>();

  for (const prev of prevEntries) {
    const prevParsed = parseTriplet(prev.version);
    const prevAbi = resolveEffectiveAbi(prev, prevParsed);
    if (prevAbi === null) {
      continue;
    }

    sealedCount += 1;
    const bKey = backendKey(prev);
    const cKey = capabilityKey(prev);
    checkedBackends.add(bKey);
    nextSeenBackends.add(bKey);

    const exactCandidates = nextByBackend.get(bKey);
    const capCandidates = nextByCapability.get(cKey) ?? [];

    if (!exactCandidates || exactCandidates.length === 0) {
      // Check whether the capability still carries this ratified ABI under another entry.
      const stillPresentInCap = capCandidates.some(
        (c) => c.abi === prevAbi || (prevParsed?.isTriplet && c.parsed?.isTriplet && c.parsed.abi === prevParsed.abi),
      );
      if (stillPresentInCap) {
        preservedAbis += 1;
        warnings.push(
          `Backend tuple changed for ${cKey} (${prev.targetTuple ?? '*'}), but sealed ABI ${prevAbi} remains present.`,
        );
        continue;
      }

      if (capCandidates.length === 0) {
        violations.push({
          kind: 'sealed-entry-missing',
          repo: prev.repo,
          capabilityId: prev.capabilityId ?? null,
          targetTuple: prev.targetTuple ?? null,
          prevVersion: prev.version,
          nextVersion: null,
          prevAbi,
          nextAbi: null,
          message: `Sealed entry removed without replacement: ${prev.repo} (ABI ${prevAbi}, version ${prev.version}).`,
        });
      } else {
        const nextSample = capCandidates[0];
        if (nextSample.abi === null) {
          violations.push({
            kind: 'abi-removed',
            repo: prev.repo,
            capabilityId: prev.capabilityId ?? null,
            targetTuple: prev.targetTuple ?? null,
            prevVersion: prev.version,
            nextVersion: nextSample.entry.version,
            prevAbi,
            nextAbi: null,
            message: `Sealed ABI hash ${prevAbi} was stripped from ${prev.repo} (${prev.version} -> ${nextSample.entry.version}).`,
          });
        } else {
          violations.push({
            kind: 'abi-mutated-on-impl-bump',
            repo: prev.repo,
            capabilityId: prev.capabilityId ?? null,
            targetTuple: prev.targetTuple ?? null,
            prevVersion: prev.version,
            nextVersion: nextSample.entry.version,
            prevAbi,
            nextAbi: nextSample.abi,
            message: `Previously ratified ABI ${prevAbi} for ${prev.repo} is missing from replacement entries (found ${nextSample.abi}).`,
          });
        }
      }
      continue;
    }

    // Exact backend match exists (possibly multiple entries if a new backend/version was added alongside).
    const matchesPrevAbi = exactCandidates.some((c) => c.abi === prevAbi);
    if (matchesPrevAbi) {
      // Also guard against silent mutation of the triplet's <abi> segment on same major.minor.patch.
      const matched = exactCandidates.find((c) => c.abi === prevAbi)!;
      if (
        prevParsed?.isTriplet &&
        matched.parsed?.isTriplet &&
        prevParsed.baseVersion === matched.parsed.baseVersion &&
        prevParsed.abi !== matched.parsed.abi
      ) {
        violations.push({
          kind: 'abi-mutated-on-impl-bump',
          repo: prev.repo,
          capabilityId: prev.capabilityId ?? null,
          targetTuple: prev.targetTuple ?? null,
          prevVersion: prev.version,
          nextVersion: matched.entry.version,
          prevAbi: prevParsed.abi ?? prevAbi,
          nextAbi: matched.parsed.abi,
          message: `Triplet ABI hash mutated on same base version ${prevParsed.baseVersion} for ${prev.repo}: ${prevParsed.abi} -> ${matched.parsed.abi}.`,
        });
      } else {
        preservedAbis += 1;
      }
      continue;
    }

    const nextCandidate = exactCandidates[0];
    if (nextCandidate.abi === null) {
      violations.push({
        kind: 'abi-removed',
        repo: prev.repo,
        capabilityId: prev.capabilityId ?? null,
        targetTuple: prev.targetTuple ?? null,
        prevVersion: prev.version,
        nextVersion: nextCandidate.entry.version,
        prevAbi,
        nextAbi: null,
        message: `Sealed ABI hash ${prevAbi} was stripped from ${prev.repo} (${prev.version} -> ${nextCandidate.entry.version}).`,
      });
      continue;
    }

    const sameBase =
      prevParsed !== null &&
      nextCandidate.parsed !== null &&
      prevParsed.baseVersion === nextCandidate.parsed.baseVersion;

    if (sameBase) {
      violations.push({
        kind: 'abi-mutated-on-impl-bump',
        repo: prev.repo,
        capabilityId: prev.capabilityId ?? null,
        targetTuple: prev.targetTuple ?? null,
        prevVersion: prev.version,
        nextVersion: nextCandidate.entry.version,
        prevAbi,
        nextAbi: nextCandidate.abi,
        message: `ABI hash mutated on ${prevParsed.baseVersion} impl/rev bump for ${prev.repo}: ${prevAbi} -> ${nextCandidate.abi}.`,
      });
    } else {
      // Base major.minor.patch changed; still check if previously ratified ABI remains present somewhere in capCandidates.
      const capHasPrev = capCandidates.some((c) => c.abi === prevAbi);
      if (capHasPrev) {
        preservedAbis += 1;
      } else {
        violations.push({
          kind: 'abi-mutated-on-impl-bump',
          repo: prev.repo,
          capabilityId: prev.capabilityId ?? null,
          targetTuple: prev.targetTuple ?? null,
          prevVersion: prev.version,
          nextVersion: nextCandidate.entry.version,
          prevAbi,
          nextAbi: nextCandidate.abi,
          message: `Ratified ABI ${prevAbi} for ${prev.repo} is no longer preserved across version change (${prev.version} -> ${nextCandidate.entry.version}).`,
        });
      }
    }
  }

  let newEntries = 0;
  for (const [bKey, list] of nextByBackend) {
    if (!checkedBackends.has(bKey) && !nextSeenBackends.has(bKey)) {
      newEntries += list.length;
    }
  }

  return {
    ok: violations.length === 0,
    sealedCount,
    checkedCount: nextEntries.length,
    preservedAbis,
    newEntries,
    violations,
    warnings,
  };
}
