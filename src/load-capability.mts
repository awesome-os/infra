/**
 * @file src/load-capability.mts
 * @description Universal, browser- and Node-portable `loadCapability()` loader
 * with strict priority resolution, Web Crypto SHA-256 verification, fail-closed
 * policy checks, and CAS write-back.
 *
 * Resolution order:
 *   1. `adapters.readCas` (local disk / B8P1 CAS)
 *   2. `adapters.readLocalPrebuilt` (local `prebuilt/` directory)
 *   3. `adapters.fetchRegistryIndex` -> matching descriptor's `artifact.urls`
 *   4. `spec.urls`
 *
 * Zero npm dependencies, zero `node:*` imports, `erasableSyntaxOnly: true`.
 */
import {
  PREBUILT_MEDIA_TYPE_V3,
  normalizeToPrebuiltV3,
  type PrebuiltArtifactEntry,
  type PrebuiltDescriptorV3,
} from './prebuilt-descriptor.mts';
import type { StoragePort } from './storage-port.mts';

export type CapabilityLoadSource = 'cas' | 'local-prebuilt' | 'registry' | 'url';

export interface CapabilitySpec {
  readonly id: string;
  readonly abi?: string;
  readonly target?: string;
  readonly urls?: string[];
  readonly requiredCaps?: string[];
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface CapabilityReadResult {
  readonly descriptor: PrebuiltDescriptorV3 | Record<string, unknown>;
  readonly artifact?: PrebuiltArtifactEntry;
  readonly bytes: Uint8Array;
}

export interface CapabilityCasWriteEntry {
  readonly descriptor: PrebuiltDescriptorV3;
  readonly artifact: PrebuiltArtifactEntry;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export interface CapabilityPolicyContext {
  readonly spec: CapabilitySpec;
  readonly descriptor: PrebuiltDescriptorV3;
  readonly artifact: PrebuiltArtifactEntry;
  readonly source: CapabilityLoadSource;
}

export interface CapabilityLoaderAdapters {
  readonly cas?: StoragePort;
  readonly localPrebuilt?: StoragePort;
  readonly readCas?: (
    spec: CapabilitySpec,
  ) => Promise<CapabilityReadResult | null | undefined>;
  readonly writeCas?: (entry: CapabilityCasWriteEntry) => Promise<void>;
  readonly readLocalPrebuilt?: (
    spec: CapabilitySpec,
  ) => Promise<CapabilityReadResult | null | undefined>;
  readonly fetchRegistryIndex?: (
    spec: CapabilitySpec,
  ) => Promise<
    | Array<PrebuiltDescriptorV3 | Record<string, unknown>>
    | PrebuiltDescriptorV3
    | Record<string, unknown>
    | null
    | undefined
  >;
  readonly fetchBytes?: (
    url: string,
    spec: CapabilitySpec,
    descriptor?: PrebuiltDescriptorV3,
    artifact?: PrebuiltArtifactEntry,
  ) => Promise<Uint8Array>;
  readonly checkPolicy?: (
    ctx: CapabilityPolicyContext,
  ) => Promise<boolean | PolicyDecision> | boolean | PolicyDecision;
}

export interface LoadedCapability {
  readonly descriptor: PrebuiltDescriptorV3;
  readonly artifact: PrebuiltArtifactEntry;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly source: CapabilityLoadSource;
}

function toHex(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < view.length; i += 1) {
    out += view[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return toHex(digest);
}

function selectArtifact(
  descriptor: PrebuiltDescriptorV3,
  spec: CapabilitySpec,
  preferred?: PrebuiltArtifactEntry,
): PrebuiltArtifactEntry | undefined {
  if (preferred) return preferred;
  if (descriptor.artifacts.length === 0) return undefined;
  if (spec.target) {
    const exact = descriptor.artifacts.find((a) => a.target === spec.target);
    if (exact) return exact;
  }
  return descriptor.artifacts[0];
}

function descriptorMatches(descriptor: PrebuiltDescriptorV3, spec: CapabilitySpec): boolean {
  if (descriptor.id !== spec.id) return false;
  if (spec.abi && descriptor.triplet.abi.toLowerCase() !== spec.abi.toLowerCase()) {
    return false;
  }
  if (spec.target && !descriptor.artifacts.some((a) => a.target === spec.target)) {
    return false;
  }
  return true;
}

async function enforcePolicy(
  adapters: CapabilityLoaderAdapters,
  ctx: CapabilityPolicyContext,
): Promise<void> {
  if (!adapters.checkPolicy) return;
  const decision = await adapters.checkPolicy(ctx);
  if (decision === false) {
    throw new Error(`Capability policy denied '${ctx.spec.id}' from source '${ctx.source}'`);
  }
  if (typeof decision === 'object' && decision !== null && !decision.allowed) {
    const reason = decision.reason ? `: ${decision.reason}` : '';
    throw new Error(
      `Capability policy denied '${ctx.spec.id}' from source '${ctx.source}'${reason}`,
    );
  }
}

async function verifyBytes(
  artifact: PrebuiltArtifactEntry,
  bytes: Uint8Array,
  specId: string,
  source: CapabilityLoadSource,
): Promise<string> {
  const actualSha256 = await sha256Hex(bytes);
  const expected = artifact.sha256.trim().toLowerCase();
  if (expected.length > 0 && actualSha256 !== expected) {
    throw new Error(
      `SHA-256 mismatch for capability '${specId}' (${source}): expected ${expected}, got ${actualSha256}`,
    );
  }
  return actualSha256;
}

async function defaultFetchBytes(url: string): Promise<Uint8Array> {
  const response = await globalThis.fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch capability artifact from ${url}: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function readFromStoragePort(
  port: StoragePort,
  spec: CapabilitySpec,
): Promise<CapabilityReadResult | null> {
  const descCandidates = [`${spec.id}.json`, `descriptors/${spec.id}.json`];
  let rawDescriptor: Record<string, unknown> | null = null;
  for (const key of descCandidates) {
    const descBytes = await port.get(key);
    if (descBytes) {
      rawDescriptor = JSON.parse(new TextDecoder().decode(descBytes)) as Record<string, unknown>;
      break;
    }
  }
  if (!rawDescriptor) return null;

  const descriptor = normalizeToPrebuiltV3(rawDescriptor, spec.id);
  const artifact = selectArtifact(descriptor, spec);
  if (!artifact) return null;

  const byteCandidates: string[] = [];
  if (artifact.sha256) {
    byteCandidates.push(`sha256:${artifact.sha256.trim().toLowerCase()}`);
  }
  if (artifact.file) {
    byteCandidates.push(artifact.file, `${spec.id}/${artifact.file}`);
  }

  for (const key of byteCandidates) {
    const bytes = await port.get(key);
    if (bytes) {
      return { descriptor, artifact, bytes };
    }
  }
  return null;
}

async function finalizeResult(
  adapters: CapabilityLoaderAdapters,
  spec: CapabilitySpec,
  descriptor: PrebuiltDescriptorV3,
  artifact: PrebuiltArtifactEntry,
  bytes: Uint8Array,
  source: CapabilityLoadSource,
): Promise<LoadedCapability> {
  await enforcePolicy(adapters, { spec, descriptor, artifact, source });
  const sha256 = await verifyBytes(artifact, bytes, spec.id, source);
  const resolvedArtifact: PrebuiltArtifactEntry =
    artifact.sha256 === sha256 && artifact.bytes === bytes.byteLength
      ? artifact
      : { ...artifact, sha256, bytes: bytes.byteLength };

  if (source !== 'cas') {
    if (adapters.writeCas) {
      await adapters.writeCas({
        descriptor,
        artifact: resolvedArtifact,
        bytes,
        sha256,
      });
    }
    if (adapters.cas) {
      await adapters.cas.put(`sha256:${sha256}`, bytes);
      if (adapters.cas.scheme !== 'cas') {
        const descBytes = new TextEncoder().encode(JSON.stringify(descriptor));
        await adapters.cas.put(`${spec.id}.json`, descBytes);
      }
    }
  }

  return {
    descriptor,
    artifact: resolvedArtifact,
    bytes,
    sha256,
    source,
  };
}

/**
 * Loads a capability artifact in strict priority order:
 *   1. `readCas`
 *   2. `readLocalPrebuilt`
 *   3. `fetchRegistryIndex` -> matching descriptor's `artifact.urls`
 *   4. `spec.urls`
 *
 * Verifies SHA-256 via Web Crypto (`crypto.subtle.digest('SHA-256', ...)`) and
 * enforces `adapters.checkPolicy`, failing closed on mismatch or denial.
 */
export async function loadCapability(
  spec: CapabilitySpec,
  adapters: CapabilityLoaderAdapters = {},
): Promise<LoadedCapability> {
  const fetchBytes = adapters.fetchBytes ?? defaultFetchBytes;

  // 1. CAS (local disk / B8P1 CAS)
  if (adapters.readCas || adapters.cas) {
    const casHit = adapters.readCas
      ? await adapters.readCas(spec)
      : await readFromStoragePort(adapters.cas!, spec);
    if (casHit) {
      const descriptor = normalizeToPrebuiltV3(
        casHit.descriptor as Record<string, unknown>,
        spec.id,
      );
      const artifact = selectArtifact(descriptor, spec, casHit.artifact);
      if (!artifact) {
        throw new Error(`No artifact found in CAS descriptor for '${spec.id}'`);
      }
      return finalizeResult(adapters, spec, descriptor, artifact, casHit.bytes, 'cas');
    }
  }

  // 2. Local prebuilt/ folder
  if (adapters.readLocalPrebuilt || adapters.localPrebuilt) {
    const localHit = adapters.readLocalPrebuilt
      ? await adapters.readLocalPrebuilt(spec)
      : await readFromStoragePort(adapters.localPrebuilt!, spec);
    if (localHit) {
      const descriptor = normalizeToPrebuiltV3(
        localHit.descriptor as Record<string, unknown>,
        spec.id,
      );
      const artifact = selectArtifact(descriptor, spec, localHit.artifact);
      if (!artifact) {
        throw new Error(`No artifact found in local prebuilt descriptor for '${spec.id}'`);
      }
      return finalizeResult(
        adapters,
        spec,
        descriptor,
        artifact,
        localHit.bytes,
        'local-prebuilt',
      );
    }
  }

  // 3. Registry index -> matching descriptor's artifact.urls
  if (adapters.fetchRegistryIndex) {
    const indexResult = await adapters.fetchRegistryIndex(spec);
    const rawEntries = Array.isArray(indexResult)
      ? indexResult
      : indexResult
        ? [indexResult]
        : [];
    const normalized = rawEntries.map((entry) =>
      normalizeToPrebuiltV3(entry as Record<string, unknown>, spec.id),
    );
    const match = normalized.find((desc) => descriptorMatches(desc, spec));
    if (match) {
      const artifact = selectArtifact(match, spec);
      if (artifact && artifact.urls.length > 0) {
        let lastError: unknown;
        for (const url of artifact.urls) {
          try {
            const bytes = await fetchBytes(url, spec, match, artifact);
            return await finalizeResult(adapters, spec, match, artifact, bytes, 'registry');
          } catch (err) {
            // Policy denial and SHA-256 mismatch must fail closed immediately.
            if (
              err instanceof Error &&
              (err.message.startsWith('Capability policy denied') ||
                err.message.startsWith('SHA-256 mismatch'))
            ) {
              throw err;
            }
            lastError = err;
          }
        }
        if (lastError !== undefined) {
          throw lastError;
        }
      }
    }
  }

  // 4. Direct spec.urls fallback
  if (spec.urls && spec.urls.length > 0) {
    let lastError: unknown;
    for (const url of spec.urls) {
      try {
        const bytes = await fetchBytes(url, spec);
        const sha256 = await sha256Hex(bytes);
        const fileName = url.split('/').pop() || `${spec.id}.bin`;
        const artifact: PrebuiltArtifactEntry = {
          target: spec.target ?? 'any',
          format: 'source-bundle',
          file: fileName,
          sha256,
          bytes: bytes.byteLength,
          urls: [url],
        };
        const descriptor: PrebuiltDescriptorV3 = {
          schemaVersion: 3,
          mediaType: PREBUILT_MEDIA_TYPE_V3,
          id: spec.id,
          version: '0.0.0',
          triplet: { abi: spec.abi ?? 'unknown' },
          artifacts: [artifact],
          sealed: false,
          ...(spec.requiredCaps ? { requiredCaps: spec.requiredCaps } : {}),
        };
        return await finalizeResult(adapters, spec, descriptor, artifact, bytes, 'url');
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message.startsWith('Capability policy denied') ||
            err.message.startsWith('SHA-256 mismatch'))
        ) {
          throw err;
        }
        lastError = err;
      }
    }
    if (lastError !== undefined) {
      throw lastError;
    }
  }

  throw new Error(`Unable to resolve capability '${spec.id}' from any configured source`);
}
