/**
 * @file scripts/track-dlls.mts
 * @description Zero-dependency DLL / shared-library / shard version ledger CLI
 * for the `awesome-os` org.
 *
 * Usage:
 *   node scripts/track-dlls.mts --check [--ledger manifests/dll-versions.json] [--scan <dir>]
 *   node scripts/track-dlls.mts --diff [--ledger manifests/dll-versions.json] [--scan <dir> | <other.json>]
 *   node scripts/track-dlls.mts --scan <dir> --source <label> [--platform <plat>] [--update]
 *   node scripts/track-dlls.mts --merge-prebuilt <capabilities-dir> [--update]
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type BinaryPlatform =
  | 'win32-x64'
  | 'win32-x86'
  | 'win32-arm64'
  | 'linux-x64'
  | 'linux-arm64'
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'elf-x64'
  | 'unknown';

export interface DllLedgerEntry {
  abi?: string;
  name: string;
  peVersion?: string;
  platform: string;
  sha256: string;
  sizeBytes: number;
  source: string;
}

export interface DllSourceSummary {
  commit?: string;
  entryCount: number;
  kind: 'directory-scan' | 'prebuilt-manifest';
  triplet?: string;
}

export interface DllLedger {
  entries: DllLedgerEntry[];
  org: string;
  schemaVersion: 1;
  sources: Record<string, DllSourceSummary>;
  updatedAt: string;
}

export interface EntryChange {
  after: DllLedgerEntry;
  before: DllLedgerEntry;
  fields: Array<'abi' | 'peVersion' | 'sha256' | 'sizeBytes'>;
}

export interface LedgerDiff {
  added: DllLedgerEntry[];
  changed: EntryChange[];
  removed: DllLedgerEntry[];
  unchangedCount: number;
}

const DEFAULT_LEDGER_PATH = 'manifests/dll-versions.json';
const TRACKED_EXTENSIONS = new Set(['.dll', '.exe', '.so', '.dylib']);
const SHA256_RE = /^[a-f0-9]{64}$/;
const TRIPLET_RE = /^0\.0\.0-t[a-f0-9]{8}\.[a-f0-9]{8}\.[a-f0-9]{8}\.0$/;

/**
 * Returns the canonical sort key for a ledger entry.
 */
export function entryKey(entry: Pick<DllLedgerEntry, 'platform' | 'name' | 'source'>): string {
  return `${entry.platform}\0${entry.name}\0${entry.source}`;
}

function compareEntries(a: DllLedgerEntry, b: DllLedgerEntry): number {
  if (a.platform !== b.platform) return a.platform < b.platform ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.source !== b.source) return a.source < b.source ? -1 : 1;
  return 0;
}

function canonicalizeEntry(entry: DllLedgerEntry): DllLedgerEntry {
  const out: Record<string, string | number> = {};
  if (entry.abi !== undefined && entry.abi !== '') out.abi = entry.abi;
  out.name = entry.name;
  if (entry.peVersion !== undefined && entry.peVersion !== '') out.peVersion = entry.peVersion;
  out.platform = entry.platform;
  out.sha256 = entry.sha256.toLowerCase();
  out.sizeBytes = entry.sizeBytes;
  out.source = entry.source;
  return out as unknown as DllLedgerEntry;
}

/**
 * Deterministically sorts entries and object keys and serializes the ledger to JSON.
 */
export function sortAndSerializeLedger(ledger: DllLedger): string {
  const sortedEntries = ledger.entries.map(canonicalizeEntry).sort(compareEntries);
  const sortedSources: Record<string, DllSourceSummary> = {};
  for (const key of Object.keys(ledger.sources).sort()) {
    const src = ledger.sources[key];
    const s: Record<string, string | number> = {};
    if (src.commit !== undefined && src.commit !== '') s.commit = src.commit;
    s.entryCount = src.entryCount;
    s.kind = src.kind;
    if (src.triplet !== undefined && src.triplet !== '') s.triplet = src.triplet;
    sortedSources[key] = s as unknown as DllSourceSummary;
  }

  const ordered = {
    entries: sortedEntries,
    org: ledger.org,
    schemaVersion: 1 as const,
    sources: sortedSources,
    updatedAt: ledger.updatedAt,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * Computes a streaming SHA-256 hex digest for a file.
 */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((res, rej) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rej);
    stream.on('end', () => res(hash.digest('hex')));
  });
}

/**
 * Extracts lightweight PE/ELF platform and ABI hints without external tools.
 * For PE binaries (.dll/.exe), also scans the file tail/resource region for
 * VS_FIXEDFILEINFO (0xFEEF04BD) to recover a dotted FileVersion string.
 */
export function detectBinaryMetadata(filePath: string): {
  abi?: string;
  peVersion?: string;
  platform: BinaryPlatform;
} {
  const ext = extname(filePath).toLowerCase();
  const header = Buffer.alloc(4096);
  let bytesRead = 0;
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    bytesRead = readSync(fd, header, 0, header.length, 0);
  } catch {
    return { platform: fallbackPlatform(ext) };
  } finally {
    if (fd >= 0) closeSync(fd);
  }

  if (bytesRead >= 2 && header[0] === 0x4d && header[1] === 0x5a && bytesRead >= 64) {
    // PE/COFF header
    const peOffset = header.readUInt32LE(0x3c);
    if (peOffset + 24 <= bytesRead && header.readUInt32LE(peOffset) === 0x00004550) {
      const machine = header.readUInt16LE(peOffset + 4);
      const platform: BinaryPlatform =
        machine === 0x8664
          ? 'win32-x64'
          : machine === 0x014c
            ? 'win32-x86'
            : machine === 0xaa64
              ? 'win32-arm64'
              : 'unknown';
      const abi =
        machine === 0x8664
          ? 'pe-x64'
          : machine === 0x014c
            ? 'pe-x86'
            : machine === 0xaa64
              ? 'pe-arm64'
              : undefined;
      const peVersion = extractPeFileVersion(filePath);
      return { abi, peVersion, platform };
    }
  }

  if (
    bytesRead >= 20 &&
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  ) {
    // ELF header
    const eMachine = header.readUInt16LE(18);
    const platform: BinaryPlatform =
      eMachine === 62 ? 'linux-x64' : eMachine === 183 ? 'linux-arm64' : 'unknown';
    const abi =
      eMachine === 62 ? 'elf-x64' : eMachine === 183 ? 'elf-arm64' : 'elf';
    return { abi, platform };
  }

  if (bytesRead >= 4) {
    const magicBE = header.readUInt32BE(0);
    if (magicBE === 0xfeedfacf || magicBE === 0xcffaedfe) {
      const cpuType = header.readUInt32LE(4);
      const platform: BinaryPlatform = cpuType === 0x0100000c ? 'darwin-arm64' : 'darwin-x64';
      const abi = cpuType === 0x0100000c ? 'macho-arm64' : 'macho-x64';
      return { abi, platform };
    }
  }

  return { platform: fallbackPlatform(ext) };
}

function fallbackPlatform(ext: string): BinaryPlatform {
  if (ext === '.dll' || ext === '.exe') return 'win32-x64';
  if (ext === '.so') return 'linux-x64';
  if (ext === '.dylib') return 'darwin-arm64';
  return 'unknown';
}

const VS_FIXEDFILEINFO_SIG = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);

/**
 * Safely scans a PE file for a valid VS_FIXEDFILEINFO record (signature 0xFEEF04BD)
 * without parsing the full resource directory tree.
 */
function extractPeFileVersion(filePath: string): string | undefined {
  let statSize = 0;
  try {
    statSize = statSync(filePath).size;
  } catch {
    return undefined;
  }
  // Skip huge binaries (> 128 MB) to keep inventory fast; fall back to no peVersion.
  if (statSize === 0 || statSize > 128 * 1024 * 1024) return undefined;

  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    // Most PE .rsrc sections sit near the end of the file; inspect up to the last 2 MB first.
    const windowSize = Math.min(statSize, 2 * 1024 * 1024);
    const startOffset = statSize - windowSize;
    const buf = Buffer.alloc(windowSize);
    const n = readSync(fd, buf, 0, windowSize, startOffset);
    let idx = buf.subarray(0, n).indexOf(VS_FIXEDFILEINFO_SIG);
    while (idx !== -1 && idx + 24 <= n) {
      const strucVer = buf.readUInt32LE(idx + 4);
      const ms = buf.readUInt32LE(idx + 8);
      const ls = buf.readUInt32LE(idx + 12);
      const major = (ms >>> 16) & 0xffff;
      const minor = ms & 0xffff;
      const build = (ls >>> 16) & 0xffff;
      const rev = ls & 0xffff;
      if (strucVer === 0x00010000 && major > 0 && major < 1000) {
        return `${major}.${minor}.${build}.${rev}`;
      }
      idx = buf.subarray(0, n).indexOf(VS_FIXEDFILEINFO_SIG, idx + 4);
    }
  } catch {
    return undefined;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  return undefined;
}

export interface ScanOptions {
  platform?: string;
  source: string;
}

/**
 * Scans a directory (non-recursive) for `.dll`, `.exe`, `.so`, `.dylib` files
 * and builds sorted ledger entries with streaming SHA-256 digests.
 */
export async function scanBinaryDirectory(
  dir: string,
  options: ScanOptions,
): Promise<DllLedgerEntry[]> {
  const names = readdirSync(dir)
    .filter((name) => {
      const ext = extname(name).toLowerCase();
      if (!TRACKED_EXTENSIONS.has(ext) && name !== 'sectium') return false;
      try {
        return statSync(join(dir, name)).isFile();
      } catch {
        return false;
      }
    })
    .sort();

  const entries: DllLedgerEntry[] = [];
  for (const name of names) {
    const fullPath = join(dir, name);
    const sizeBytes = statSync(fullPath).size;
    const sha256 = await sha256File(fullPath);
    const meta = detectBinaryMetadata(fullPath);
    const entry: DllLedgerEntry = {
      name,
      platform: options.platform ?? meta.platform,
      sha256,
      sizeBytes,
      source: options.source,
    };
    if (meta.abi) entry.abi = meta.abi;
    if (meta.peVersion) entry.peVersion = meta.peVersion;
    entries.push(canonicalizeEntry(entry));
  }
  return entries.sort(compareEntries);
}

const PREBUILT_PLATFORM_MAP: Record<string, string> = {
  darwin_arm64: 'darwin-arm64',
  elf_x86_64: 'elf-x64',
  linux_aarch64: 'linux-arm64',
  linux_x86_64: 'linux-x64',
  win32_x86_64: 'win32-x64',
};

/**
 * Parses an Awesome-OS `prebuilt/manifest` key=value file into ledger entries.
 */
export function parsePrebuiltManifest(
  content: string,
  repoName: string,
): { entries: DllLedgerEntry[]; sourceKey: string; summary: DllSourceSummary } {
  const kv: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    kv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }

  const version = kv.version ?? 'unknown';
  const sourceKey = `${repoName}@${version}`;
  const commit = kv.source_commit && kv.source_commit !== '0'.repeat(40)
    ? kv.source_commit.slice(0, 7)
    : undefined;
  const entries: DllLedgerEntry[] = [];

  const hostEntries: Array<{ plat: string; hash: string }> = [];
  for (const [k, plat] of Object.entries(PREBUILT_PLATFORM_MAP)) {
    const hash = kv[k];
    if (!hash || !SHA256_RE.test(hash.toLowerCase())) continue;
    const normalized = hash.toLowerCase();
    if (k === 'elf_x86_64') {
      entries.push(
        canonicalizeEntry({
          abi: TRIPLET_RE.test(version) ? version : kv.abi,
          name: `${repoName}.oci-layer`,
          platform: plat,
          sha256: normalized,
          sizeBytes: 0,
          source: sourceKey,
        }),
      );
    } else {
      hostEntries.push({ plat, hash: normalized });
    }
  }

  // Collapse identical cross-platform metadata digests into one truthful `noarch` entry
  const uniqueHostHashes = new Set(hostEntries.map((h) => h.hash));
  if (hostEntries.length > 1 && uniqueHostHashes.size === 1) {
    entries.push(
      canonicalizeEntry({
        abi: TRIPLET_RE.test(version) ? version : kv.abi,
        name: `${repoName}.oci-meta`,
        platform: 'noarch',
        sha256: hostEntries[0].hash,
        sizeBytes: 0,
        source: sourceKey,
      }),
    );
  } else {
    for (const h of hostEntries) {
      entries.push(
        canonicalizeEntry({
          abi: TRIPLET_RE.test(version) ? version : kv.abi,
          name: `${repoName}.oci-layer`,
          platform: h.plat,
          sha256: h.hash,
          sizeBytes: 0,
          source: sourceKey,
        }),
      );
    }
  }

  const summary: DllSourceSummary = {
    entryCount: entries.length,
    kind: 'prebuilt-manifest',
  };
  if (commit) summary.commit = commit;
  if (TRIPLET_RE.test(version)) summary.triplet = version;

  return { entries: entries.sort(compareEntries), sourceKey, summary };
}

/**
 * Computes added, removed, changed, and unchanged entries between two ledgers.
 */
export function diffLedgers(baseline: DllLedger, current: DllLedger): LedgerDiff {
  const baseMap = new Map<string, DllLedgerEntry>();
  for (const e of baseline.entries) baseMap.set(entryKey(e), e);

  const curMap = new Map<string, DllLedgerEntry>();
  for (const e of current.entries) curMap.set(entryKey(e), e);

  const added: DllLedgerEntry[] = [];
  const removed: DllLedgerEntry[] = [];
  const changed: EntryChange[] = [];
  let unchangedCount = 0;

  for (const [k, cur] of curMap) {
    const prev = baseMap.get(k);
    if (!prev) {
      added.push(cur);
      continue;
    }
    const fields: Array<'abi' | 'peVersion' | 'sha256' | 'sizeBytes'> = [];
    if (prev.sha256 !== cur.sha256) fields.push('sha256');
    if (prev.sizeBytes !== cur.sizeBytes) fields.push('sizeBytes');
    if ((prev.peVersion ?? '') !== (cur.peVersion ?? '')) fields.push('peVersion');
    if ((prev.abi ?? '') !== (cur.abi ?? '')) fields.push('abi');
    if (fields.length > 0) {
      changed.push({ after: cur, before: prev, fields });
    } else {
      unchangedCount++;
    }
  }

  for (const [k, prev] of baseMap) {
    if (!curMap.has(k)) removed.push(prev);
  }

  added.sort(compareEntries);
  removed.sort(compareEntries);
  changed.sort((a, b) => compareEntries(a.after, b.after));

  return { added, changed, removed, unchangedCount };
}

/**
 * Validates structural integrity, SHA-256 format, and deterministic sorting of a ledger file.
 */
export function validateLedgerText(raw: string): { errors: string[]; ledger?: DllLedger } {
  const errors: string[] = [];
  let parsed: DllLedger;
  try {
    parsed = JSON.parse(raw) as DllLedger;
  } catch (err) {
    return { errors: [`Invalid JSON: ${(err as Error).message}`] };
  }
  if (parsed.schemaVersion !== 1) errors.push(`Expected schemaVersion 1, got ${String(parsed.schemaVersion)}`);
  if (parsed.org !== 'awesome-os') errors.push(`Expected org "awesome-os", got ${String(parsed.org)}`);
  if (!Array.isArray(parsed.entries)) {
    errors.push('Missing or non-array "entries"');
    return { errors };
  }

  const seen = new Set<string>();
  for (let i = 0; i < parsed.entries.length; i++) {
    const e = parsed.entries[i];
    if (!e.name || !e.platform || !e.source) {
      errors.push(`Entry #${i} missing name/platform/source`);
      continue;
    }
    if (!SHA256_RE.test(e.sha256)) {
      errors.push(`Entry ${e.platform}/${e.name} has invalid sha256: ${e.sha256}`);
    }
    if (typeof e.sizeBytes !== 'number' || e.sizeBytes < 0) {
      errors.push(`Entry ${e.platform}/${e.name} has invalid sizeBytes: ${String(e.sizeBytes)}`);
    }
    const k = entryKey(e);
    if (seen.has(k)) {
      errors.push(`Duplicate entry: ${e.platform}/${e.name} (${e.source})`);
    }
    seen.add(k);
  }

  const canonical = sortAndSerializeLedger(parsed);
  if (canonical !== raw.replace(/\r\n/g, '\n')) {
    errors.push('Ledger is not deterministically sorted (run --update to canonicalize)');
  }

  return { errors, ledger: parsed };
}

export function formatDriftReport(diff: LedgerDiff): string {
  const lines: string[] = [];
  lines.push(
    `DLL Drift Report: ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed, ${diff.unchangedCount} unchanged`,
  );
  for (const e of diff.added) {
    lines.push(`  + [${e.platform}] ${e.name} (${e.source}) ${e.sizeBytes}B ${e.sha256.slice(0, 12)}`);
  }
  for (const e of diff.removed) {
    lines.push(`  - [${e.platform}] ${e.name} (${e.source}) ${e.sizeBytes}B ${e.sha256.slice(0, 12)}`);
  }
  for (const c of diff.changed) {
    const details: string[] = [];
    if (c.fields.includes('sha256')) {
      details.push(`sha256 ${c.before.sha256.slice(0, 12)} -> ${c.after.sha256.slice(0, 12)}`);
    }
    if (c.fields.includes('sizeBytes')) {
      details.push(`size ${c.before.sizeBytes}B -> ${c.after.sizeBytes}B`);
    }
    if (c.fields.includes('peVersion')) {
      details.push(`ver ${c.before.peVersion ?? 'none'} -> ${c.after.peVersion ?? 'none'}`);
    }
    if (c.fields.includes('abi')) {
      details.push(`abi ${c.before.abi ?? 'none'} -> ${c.after.abi ?? 'none'}`);
    }
    lines.push(`  ~ [${c.after.platform}] ${c.after.name} (${c.after.source}) ${details.join(', ')}`);
  }
  return lines.join('\n');
}

export function loadLedger(ledgerPath: string): DllLedger {
  if (!existsSync(ledgerPath)) {
    return {
      entries: [],
      org: 'awesome-os',
      schemaVersion: 1,
      sources: {},
      updatedAt: new Date().toISOString(),
    };
  }
  return JSON.parse(readFileSync(ledgerPath, 'utf8')) as DllLedger;
}

function mergeEntries(
  existing: DllLedger,
  sourceKey: string,
  newEntries: DllLedgerEntry[],
  summary: DllSourceSummary,
): DllLedger {
  const kept = existing.entries.filter((e) => e.source !== sourceKey);
  const sources = { ...existing.sources, [sourceKey]: summary };
  return {
    entries: [...kept, ...newEntries].sort(compareEntries),
    org: 'awesome-os',
    schemaVersion: 1,
    sources,
    updatedAt: new Date().toISOString(),
  };
}

function parseArgs(argv: string[]) {
  const opts = {
    check: false,
    diff: false,
    json: false,
    ledgerPath: DEFAULT_LEDGER_PATH,
    mergePrebuilt: undefined as string | undefined,
    otherLedger: undefined as string | undefined,
    platform: undefined as string | undefined,
    scanDir: undefined as string | undefined,
    source: undefined as string | undefined,
    update: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--diff') opts.diff = true;
    else if (a === '--update') opts.update = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--ledger' && argv[i + 1]) opts.ledgerPath = argv[++i];
    else if (a === '--scan' && argv[i + 1]) opts.scanDir = argv[++i];
    else if (a === '--source' && argv[i + 1]) opts.source = argv[++i];
    else if (a === '--platform' && argv[i + 1]) opts.platform = argv[++i];
    else if (a === '--merge-prebuilt' && argv[i + 1]) opts.mergePrebuilt = argv[++i];
    else if (!a.startsWith('-') && !opts.otherLedger) opts.otherLedger = a;
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const ledgerPath = resolve(opts.ledgerPath);

  if (opts.update) {
    let ledger = loadLedger(ledgerPath);
    if (opts.scanDir) {
      const scanDir = resolve(opts.scanDir);
      const source = opts.source ?? `local@${scanDir.split(/[\\/]/).pop() ?? 'dir'}`;
      const scanned = await scanBinaryDirectory(scanDir, { platform: opts.platform, source });
      ledger = mergeEntries(ledger, source, scanned, {
        entryCount: scanned.length,
        kind: 'directory-scan',
      });
      console.log(`Scanned ${scanned.length} binaries from ${scanDir} as "${source}"`);
    }
    if (opts.mergePrebuilt) {
      const capsRoot = resolve(opts.mergePrebuilt);
      let repoCount = 0;
      let layerCount = 0;
      for (const name of readdirSync(capsRoot).sort()) {
        const mf = join(capsRoot, name, 'prebuilt', 'manifest');
        if (!existsSync(mf)) continue;
        const parsed = parsePrebuiltManifest(readFileSync(mf, 'utf8'), name);
        // Remove prior prebuilt entries for the same repo before adding updated triplet
        ledger = {
          ...ledger,
          entries: ledger.entries.filter(
            (e) =>
              !(
                (e.name === `${name}.oci-layer` || e.name === `${name}.oci-meta`) &&
                e.source.startsWith(`${name}@`)
              ),
          ),
          sources: Object.fromEntries(
            Object.entries(ledger.sources).filter(
              ([k, v]) => !(v.kind === 'prebuilt-manifest' && k.startsWith(`${name}@`)),
            ),
          ),
        };
        ledger = mergeEntries(ledger, parsed.sourceKey, parsed.entries, parsed.summary);
        repoCount++;
        layerCount += parsed.entries.length;
      }
      console.log(`Merged ${layerCount} prebuilt OCI layer digests from ${repoCount} repos`);
    }
    mkdirSync(dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, sortAndSerializeLedger(ledger), 'utf8');
    console.log(`Wrote ${ledger.entries.length} entries to ${ledgerPath}`);
    return;
  }

  if (opts.scanDir && (opts.check || opts.diff)) {
    const baseline = loadLedger(ledgerPath);
    const scanDir = resolve(opts.scanDir);
    const source = opts.source ?? baseline.entries[0]?.source ?? 'scan';
    const scanned = await scanBinaryDirectory(scanDir, { platform: opts.platform, source });
    const scopedBase: DllLedger = {
      ...baseline,
      entries: opts.source ? baseline.entries.filter((e) => e.source === source) : baseline.entries,
    };
    const current: DllLedger = {
      entries: scanned,
      org: 'awesome-os',
      schemaVersion: 1,
      sources: {},
      updatedAt: new Date().toISOString(),
    };
    const diff = diffLedgers(scopedBase, current);
    if (opts.json) {
      console.log(JSON.stringify(diff, null, 2));
    } else {
      console.log(formatDriftReport(diff));
    }
    if (opts.check && (diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0)) {
      process.exitCode = 1;
    }
    return;
  }

  if (opts.diff && opts.otherLedger) {
    const baseline = loadLedger(ledgerPath);
    const other = loadLedger(resolve(opts.otherLedger));
    const diff = diffLedgers(baseline, other);
    console.log(opts.json ? JSON.stringify(diff, null, 2) : formatDriftReport(diff));
    return;
  }

  if (opts.check || (!opts.diff && !opts.scanDir)) {
    if (!existsSync(ledgerPath)) {
      console.error(`Ledger not found: ${ledgerPath}`);
      process.exitCode = 1;
      return;
    }
    const raw = readFileSync(ledgerPath, 'utf8');
    const { errors, ledger } = validateLedgerText(raw);
    if (errors.length > 0) {
      for (const err of errors) console.error(`ERROR: ${err}`);
      process.exitCode = 1;
      return;
    }
    const byPlatform: Record<string, number> = {};
    for (const e of ledger!.entries) {
      byPlatform[e.platform] = (byPlatform[e.platform] ?? 0) + 1;
    }
    console.log(
      `OK: ${ledger!.entries.length} tracked DLLs/layers across ${Object.keys(ledger!.sources).length} sources (${JSON.stringify(byPlatform)})`,
    );
    return;
  }

  if (opts.diff) {
    const baseline = loadLedger(ledgerPath);
    console.log(formatDriftReport(diffLedgers(baseline, baseline)));
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
