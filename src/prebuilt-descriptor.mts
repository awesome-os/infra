/**
 * @file src/prebuilt-descriptor.mts
 * @description Canonical `schemaVersion: 3` Prebuilt Descriptor types,
 * normalizer (v1/v2/v3 -> v3), and validator.
 *
 * Zero npm dependencies, zero `node:*` imports, `erasableSyntaxOnly: true`.
 * Safe in Node 24+, browsers, and Web Workers.
 */

export const PREBUILT_MEDIA_TYPE_V3 =
  'application/vnd.awesome-os.capability.prebuilt.v3+json' as const;

export type PrebuiltArtifactFormat =
  | 'elf'
  | 'pe'
  | 'macho'
  | 'wasm'
  | 'node'
  | 'mts'
  | 'mjs'
  | 'source-bundle';

export interface PrebuiltArtifactEntry {
  readonly target: string;
  readonly format: PrebuiltArtifactFormat;
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly urls: string[];
  readonly backend?: string;
  readonly nativeKernelQueue?: boolean;
  readonly abiMagic?: string;
}

export interface PrebuiltTripletV3 {
  readonly abi: string;
  readonly signature?: string;
  readonly impl?: string;
}

export interface PrebuiltDescriptorV3 {
  readonly schemaVersion: 3;
  readonly mediaType: typeof PREBUILT_MEDIA_TYPE_V3;
  readonly id: string;
  readonly version: string;
  readonly triplet: PrebuiltTripletV3;
  readonly artifacts: PrebuiltArtifactEntry[];
  readonly sealed: boolean;
  readonly requiredCaps?: string[];
  readonly sourceFiles?: string[];
}

export interface PrebuiltValidationResult {
  readonly ok: boolean;
  readonly errors: string[];
}

const VALID_FORMATS: ReadonlySet<string> = new Set<PrebuiltArtifactFormat>([
  'elf',
  'pe',
  'macho',
  'wasm',
  'node',
  'mts',
  'mjs',
  'source-bundle',
]);

const SHA256_RE = /^[a-f0-9]{64}$/i;
const UTF8_ENCODER = new TextEncoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function normalizeTriplet(raw: unknown): PrebuiltTripletV3 {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return { abi: trimmed || 'unknown' };
  }
  if (isPlainRecord(raw)) {
    const abi = asNonEmptyString(raw.abi) ?? asNonEmptyString(raw.target) ?? 'unknown';
    const signature = asNonEmptyString(raw.signature);
    const impl = asNonEmptyString(raw.impl);
    const triplet: PrebuiltTripletV3 = {
      abi,
      ...(signature !== undefined ? { signature } : {}),
      ...(impl !== undefined ? { impl } : {}),
    };
    return triplet;
  }
  return { abi: 'unknown' };
}

function inferArtifactFormat(file: string, target: string): PrebuiltArtifactFormat {
  const lowerFile = file.toLowerCase();
  if (lowerFile.endsWith('.wasm')) return 'wasm';
  if (lowerFile.endsWith('.node')) return 'node';
  if (lowerFile.endsWith('.dll') || lowerFile.endsWith('.exe')) return 'pe';
  if (lowerFile.endsWith('.dylib')) return 'macho';
  if (lowerFile.endsWith('.so') || lowerFile.includes('.so.')) return 'elf';
  if (lowerFile.endsWith('.mts')) return 'mts';
  if (lowerFile.endsWith('.mjs')) return 'mjs';
  if (lowerFile.endsWith('.oci.json') || lowerFile.endsWith('.bundle.json')) {
    return 'source-bundle';
  }

  const lowerTarget = target.toLowerCase();
  if (lowerTarget.includes('win32') || lowerTarget.includes('windows')) return 'pe';
  if (lowerTarget.includes('darwin') || lowerTarget.includes('macos')) return 'macho';
  if (lowerTarget.includes('wasm')) return 'wasm';
  return 'elf';
}

function normalizeArtifactEntry(
  raw: Record<string, unknown>,
  fallbackTarget = 'unknown',
): PrebuiltArtifactEntry {
  const target = asNonEmptyString(raw.target) ?? fallbackTarget;
  const file = asNonEmptyString(raw.file) ?? '';
  const rawFormat = asNonEmptyString(raw.format);
  const format: PrebuiltArtifactFormat =
    rawFormat && VALID_FORMATS.has(rawFormat)
      ? (rawFormat as PrebuiltArtifactFormat)
      : inferArtifactFormat(file, target);
  const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
  const bytes =
    typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes >= 0
      ? Math.trunc(raw.bytes)
      : 0;
  const urls = asStringArray(raw.urls);
  const backend = asNonEmptyString(raw.backend);
  const abiMagic = asNonEmptyString(raw.abiMagic);
  const nativeKernelQueue =
    typeof raw.nativeKernelQueue === 'boolean' ? raw.nativeKernelQueue : undefined;

  return {
    target,
    format,
    file,
    sha256,
    bytes,
    urls,
    ...(backend !== undefined ? { backend } : {}),
    ...(nativeKernelQueue !== undefined ? { nativeKernelQueue } : {}),
    ...(abiMagic !== undefined ? { abiMagic } : {}),
  };
}

function estimateFilesBundleBytes(files: Record<string, unknown>): number {
  let total = 0;
  for (const key of Object.keys(files)) {
    const val = files[key];
    if (typeof val === 'string') {
      total += UTF8_ENCODER.encode(val).byteLength;
    } else if (isPlainRecord(val) && typeof val.bytes === 'number' && Number.isFinite(val.bytes)) {
      total += Math.max(0, Math.trunc(val.bytes));
    }
  }
  return total;
}

/**
 * Normalizes a legacy `schemaVersion: 1` or `schemaVersion: 2` descriptor
 * (or an existing `schemaVersion: 3` descriptor) into the canonical
 * `PrebuiltDescriptorV3` shape.
 *
 * - `v1` (`cap-uv-arena/release-native.yml`): `{ schemaVersion: 1, triplet, target, file, sha256, bytes, backend, abiMagic, nativeKernelQueue }`
 * - `v2` (`cap-skia` OCI bundle): `{ schemaVersion: 2, mediaType, id, version, triplet, files }`
 *   Records only `sourceFiles` key names so giant inline source strings are never
 *   duplicated inside the artifact index.
 * - `v3`: passes through and normalizes optional fields.
 */
export function normalizeToPrebuiltV3(
  raw: Record<string, unknown>,
  fallbackId = 'unknown',
): PrebuiltDescriptorV3 {
  if (!isPlainRecord(raw)) {
    throw new TypeError('Prebuilt descriptor must be a plain object');
  }

  const schemaVersion = raw.schemaVersion;

  if (schemaVersion === 3) {
    const id = asNonEmptyString(raw.id) ?? fallbackId;
    const version = asNonEmptyString(raw.version) ?? '0.0.0';
    const triplet = normalizeTriplet(raw.triplet);
    const artifacts = Array.isArray(raw.artifacts)
      ? raw.artifacts
          .filter(isPlainRecord)
          .map((entry) => normalizeArtifactEntry(entry))
      : [];
    const sealed = typeof raw.sealed === 'boolean' ? raw.sealed : false;
    const requiredCaps = Array.isArray(raw.requiredCaps)
      ? asStringArray(raw.requiredCaps)
      : undefined;
    const sourceFiles = Array.isArray(raw.sourceFiles)
      ? asStringArray(raw.sourceFiles)
      : undefined;

    return {
      schemaVersion: 3,
      mediaType: PREBUILT_MEDIA_TYPE_V3,
      id,
      version,
      triplet,
      artifacts,
      sealed,
      ...(requiredCaps !== undefined ? { requiredCaps } : {}),
      ...(sourceFiles !== undefined ? { sourceFiles } : {}),
    };
  }

  if (schemaVersion === 1) {
    const id = asNonEmptyString(raw.id) ?? fallbackId;
    const rawTriplet = raw.triplet;
    const version =
      asNonEmptyString(raw.version) ??
      (typeof rawTriplet === 'string' && rawTriplet.trim() ? rawTriplet.trim() : '0.0.0');
    const triplet = normalizeTriplet(rawTriplet);
    const artifact = normalizeArtifactEntry(raw);
    const sealed = typeof raw.sealed === 'boolean' ? raw.sealed : false;
    const requiredCaps = Array.isArray(raw.requiredCaps)
      ? asStringArray(raw.requiredCaps)
      : undefined;

    return {
      schemaVersion: 3,
      mediaType: PREBUILT_MEDIA_TYPE_V3,
      id,
      version,
      triplet,
      artifacts: [artifact],
      sealed,
      ...(requiredCaps !== undefined ? { requiredCaps } : {}),
    };
  }

  if (schemaVersion === 2) {
    const id = asNonEmptyString(raw.id) ?? fallbackId;
    const version = asNonEmptyString(raw.version) ?? '0.0.0';
    const triplet = normalizeTriplet(raw.triplet);
    const sealed = typeof raw.sealed === 'boolean' ? raw.sealed : false;
    const requiredCaps = Array.isArray(raw.requiredCaps)
      ? asStringArray(raw.requiredCaps)
      : undefined;

    let sourceFiles: string[] = [];
    let bundledBytes = 0;
    if (isPlainRecord(raw.files)) {
      sourceFiles = Object.keys(raw.files).sort();
      bundledBytes = estimateFilesBundleBytes(raw.files);
    } else if (Array.isArray(raw.files)) {
      sourceFiles = asStringArray(raw.files);
    } else if (Array.isArray(raw.sourceFiles)) {
      sourceFiles = asStringArray(raw.sourceFiles);
    }

    const artifacts: PrebuiltArtifactEntry[] = Array.isArray(raw.artifacts)
      ? raw.artifacts
          .filter(isPlainRecord)
          .map((entry) => normalizeArtifactEntry(entry))
      : [
          {
            target: asNonEmptyString(raw.target) ?? 'any',
            format: 'source-bundle',
            file: asNonEmptyString(raw.file) ?? `${id}.oci.json`,
            sha256: typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '',
            bytes:
              typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes >= 0
                ? Math.trunc(raw.bytes)
                : bundledBytes,
            urls: asStringArray(raw.urls),
          },
        ];

    return {
      schemaVersion: 3,
      mediaType: PREBUILT_MEDIA_TYPE_V3,
      id,
      version,
      triplet,
      artifacts,
      sealed,
      ...(requiredCaps !== undefined ? { requiredCaps } : {}),
      ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
    };
  }

  throw new TypeError(
    `Unsupported prebuilt descriptor schemaVersion: ${String(schemaVersion)}`,
  );
}

/**
 * Validates a `PrebuiltDescriptorV3` object and returns all schema violations.
 */
export function validatePrebuiltV3(desc: PrebuiltDescriptorV3): PrebuiltValidationResult {
  const errors: string[] = [];

  if (!isPlainRecord(desc)) {
    return { ok: false, errors: ['descriptor must be a plain object'] };
  }

  if (desc.schemaVersion !== 3) {
    errors.push(`schemaVersion must be 3 (got ${String(desc.schemaVersion)})`);
  }

  if (desc.mediaType !== PREBUILT_MEDIA_TYPE_V3) {
    errors.push(`mediaType must be '${PREBUILT_MEDIA_TYPE_V3}'`);
  }

  if (!asNonEmptyString(desc.id)) {
    errors.push('id must be a non-empty string');
  }

  if (!asNonEmptyString(desc.version)) {
    errors.push('version must be a non-empty string');
  }

  if (!isPlainRecord(desc.triplet)) {
    errors.push('triplet must be an object');
  } else {
    if (!asNonEmptyString(desc.triplet.abi)) {
      errors.push('triplet.abi must be a non-empty string');
    }
    if (desc.triplet.signature !== undefined && typeof desc.triplet.signature !== 'string') {
      errors.push('triplet.signature must be a string when provided');
    }
    if (desc.triplet.impl !== undefined && typeof desc.triplet.impl !== 'string') {
      errors.push('triplet.impl must be a string when provided');
    }
  }

  if (typeof desc.sealed !== 'boolean') {
    errors.push('sealed must be a boolean');
  }

  if (desc.requiredCaps !== undefined) {
    if (!Array.isArray(desc.requiredCaps) || !desc.requiredCaps.every((c) => typeof c === 'string')) {
      errors.push('requiredCaps must be an array of strings when provided');
    }
  }

  if (desc.sourceFiles !== undefined) {
    if (!Array.isArray(desc.sourceFiles) || !desc.sourceFiles.every((f) => typeof f === 'string')) {
      errors.push('sourceFiles must be an array of strings when provided');
    }
  }

  if (!Array.isArray(desc.artifacts) || desc.artifacts.length === 0) {
    errors.push('artifacts must be a non-empty array');
  } else {
    for (let i = 0; i < desc.artifacts.length; i += 1) {
      const entry = desc.artifacts[i];
      const prefix = `artifacts[${i}]`;
      if (!isPlainRecord(entry)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }
      if (!asNonEmptyString(entry.target)) {
        errors.push(`${prefix}.target must be a non-empty string`);
      }
      if (typeof entry.format !== 'string' || !VALID_FORMATS.has(entry.format)) {
        errors.push(`${prefix}.format must be one of ${Array.from(VALID_FORMATS).join(', ')}`);
      }
      if (!asNonEmptyString(entry.file)) {
        errors.push(`${prefix}.file must be a non-empty string`);
      }
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
        errors.push(`${prefix}.sha256 must be a 64-character hex SHA-256 digest`);
      }
      if (
        typeof entry.bytes !== 'number' ||
        !Number.isInteger(entry.bytes) ||
        entry.bytes < 0
      ) {
        errors.push(`${prefix}.bytes must be a non-negative integer`);
      }
      if (!Array.isArray(entry.urls) || !entry.urls.every((u) => typeof u === 'string')) {
        errors.push(`${prefix}.urls must be an array of strings`);
      }
      if (entry.backend !== undefined && typeof entry.backend !== 'string') {
        errors.push(`${prefix}.backend must be a string when provided`);
      }
      if (
        entry.nativeKernelQueue !== undefined &&
        typeof entry.nativeKernelQueue !== 'boolean'
      ) {
        errors.push(`${prefix}.nativeKernelQueue must be a boolean when provided`);
      }
      if (entry.abiMagic !== undefined && typeof entry.abiMagic !== 'string') {
        errors.push(`${prefix}.abiMagic must be a string when provided`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
