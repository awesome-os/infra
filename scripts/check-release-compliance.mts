/**
 * @file scripts/check-release-compliance.mts
 * @description Zero-dependency release & DLL ledger compliance checker for
 * `awesome-os/infra`.
 *
 * Validates:
 *   1. `manifests/releases.json` and `RELEASES.md` exist and pass
 *      `validateReleasesMarkdown`.
 *   2. Every repo listed in `manifests/releases.json` has `RELEASES.md` and
 *      `.github/workflows/sync-releases.yml` on GitHub (via `GITHUB_TOKEN`/`GH_TOKEN`
 *      + `fetch`, falling back to `gh api`).
 *   3. Flags duplicate placeholder hashes in `manifests/dll-versions.json`
 *      (informational warning, not a hard failure) and reports ABI mismatch count.
 *
 * Usage:
 *   node scripts/check-release-compliance.mts [--root .] [--offline]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateReleasesMarkdown,
  type OrgReleasesManifest,
} from './sync-releases.mts';
import type { DllLedger } from './track-dlls.mts';

export interface DuplicateHashWarning {
  sha256: string;
  count: number;
  entries: string[];
}

export interface AbiMismatch {
  name: string;
  abis: string[];
}

export interface DllComplianceSummary {
  present: boolean;
  entryCount: number;
  sourceCount: number;
  duplicatePlaceholderHashes: DuplicateHashWarning[];
  abiMismatches: AbiMismatch[];
}

export interface RepoComplianceResult {
  fullName: string;
  hasReleasesMd: boolean;
  hasSyncWorkflow: boolean;
}

export interface ComplianceReport {
  errors: string[];
  warnings: string[];
  repoCount: number;
  repos: RepoComplianceResult[];
  dll: DllComplianceSummary;
  ok: boolean;
}

export type RepoFileChecker = (fullName: string, path: string) => Promise<boolean>;

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED_REPO_FILES = ['RELEASES.md', '.github/workflows/sync-releases.yml'] as const;

export function analyzeDllLedger(ledger: DllLedger): DllComplianceSummary {
  const byHash = new Map<string, Set<string>>();
  const byNameAbi = new Map<string, Set<string>>();

  for (const e of ledger.entries) {
    const label = `${e.name}@${e.platform}`;
    let hashSet = byHash.get(e.sha256);
    if (!hashSet) {
      hashSet = new Set<string>();
      byHash.set(e.sha256, hashSet);
    }
    hashSet.add(label);

    if (e.abi && e.abi.trim().length > 0) {
      let abiSet = byNameAbi.get(e.name);
      if (!abiSet) {
        abiSet = new Set<string>();
        byNameAbi.set(e.name, abiSet);
      }
      abiSet.add(e.abi);
    }
  }

  const duplicatePlaceholderHashes: DuplicateHashWarning[] = [];
  for (const [sha256, entries] of byHash.entries()) {
    if (entries.size > 1) {
      const sorted = [...entries].sort();
      duplicatePlaceholderHashes.push({
        sha256,
        count: sorted.length,
        entries: sorted,
      });
    }
  }
  duplicatePlaceholderHashes.sort((a, b) => b.count - a.count || a.sha256.localeCompare(b.sha256));

  const abiMismatches: AbiMismatch[] = [];
  for (const [name, abis] of byNameAbi.entries()) {
    if (abis.size > 1) {
      abiMismatches.push({ name, abis: [...abis].sort() });
    }
  }
  abiMismatches.sort((a, b) => a.name.localeCompare(b.name));

  return {
    present: true,
    entryCount: ledger.entries.length,
    sourceCount: Object.keys(ledger.sources ?? {}).length,
    duplicatePlaceholderHashes,
    abiMismatches,
  };
}

export function checkLocalReleaseArtifacts(rootDir: string): {
  errors: string[];
  manifest: OrgReleasesManifest | null;
} {
  const errors: string[] = [];
  const manifestPath = join(rootDir, 'manifests', 'releases.json');
  const releasesMdPath = join(rootDir, 'RELEASES.md');

  let manifest: OrgReleasesManifest | null = null;
  if (!existsSync(manifestPath)) {
    errors.push(`Missing manifests/releases.json at ${manifestPath}`);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as OrgReleasesManifest;
      if (!Array.isArray(parsed.repos)) {
        errors.push('manifests/releases.json is missing a valid "repos" array');
      } else {
        manifest = parsed;
      }
    } catch (err) {
      errors.push(`Invalid JSON in manifests/releases.json: ${(err as Error).message}`);
    }
  }

  if (!existsSync(releasesMdPath)) {
    errors.push(`Missing RELEASES.md at ${releasesMdPath}`);
  } else {
    const mdErrors = validateReleasesMarkdown(readFileSync(releasesMdPath, 'utf8'));
    for (const e of mdErrors) errors.push(`RELEASES.md: ${e}`);
  }

  return { errors, manifest };
}

/**
 * Checks whether a file exists in a GitHub repo via `GITHUB_TOKEN`/`GH_TOKEN`
 * (`fetch`), falling back to `gh api` locally.
 */
export async function githubRepoFileExists(fullName: string, filePath: string): Promise<boolean> {
  const endpoint = `/repos/${fullName}/contents/${filePath}`;
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token) {
    const res = await fetch(`https://api.github.com${endpoint}`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'awesome-os-compliance-check/1.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`GitHub API ${res.status} for ${endpoint}: ${await res.text()}`);
    }
    return true;
  }

  try {
    execFileSync('gh', ['api', '--silent', endpoint], {
      stdio: 'ignore',
    });
    return true;
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 1) return false;
    throw err;
  }
}

export async function checkRepoCompliance(
  fullNames: string[],
  fileExists: RepoFileChecker = githubRepoFileExists,
): Promise<RepoComplianceResult[]> {
  const results: RepoComplianceResult[] = [];
  for (const fullName of fullNames) {
    const [hasReleasesMd, hasSyncWorkflow] = await Promise.all([
      fileExists(fullName, REQUIRED_REPO_FILES[0]),
      fileExists(fullName, REQUIRED_REPO_FILES[1]),
    ]);
    results.push({ fullName, hasReleasesMd, hasSyncWorkflow });
  }
  return results;
}

export async function runComplianceCheck(options?: {
  rootDir?: string;
  fileExists?: RepoFileChecker;
  skipRemote?: boolean;
}): Promise<ComplianceReport> {
  const rootDir = resolve(options?.rootDir ?? DEFAULT_ROOT);
  const { errors, manifest } = checkLocalReleaseArtifacts(rootDir);
  const warnings: string[] = [];

  const dllPath = join(rootDir, 'manifests', 'dll-versions.json');
  let dll: DllComplianceSummary = {
    present: false,
    entryCount: 0,
    sourceCount: 0,
    duplicatePlaceholderHashes: [],
    abiMismatches: [],
  };

  if (existsSync(dllPath)) {
    try {
      const ledger = JSON.parse(readFileSync(dllPath, 'utf8')) as DllLedger;
      if (Array.isArray(ledger.entries)) {
        dll = analyzeDllLedger(ledger);
        if (dll.duplicatePlaceholderHashes.length > 0) {
          warnings.push(
            `${dll.duplicatePlaceholderHashes.length} duplicate placeholder SHA-256 hash(es) detected in manifests/dll-versions.json (informational)`,
          );
        }
        if (dll.abiMismatches.length > 0) {
          warnings.push(
            `${dll.abiMismatches.length} ABI mismatch(es) detected across entries sharing the same name in manifests/dll-versions.json`,
          );
        }
      }
    } catch (err) {
      errors.push(`Invalid JSON in manifests/dll-versions.json: ${(err as Error).message}`);
    }
  } else {
    warnings.push('manifests/dll-versions.json not found');
  }

  let repos: RepoComplianceResult[] = [];
  const repoNames = manifest ? manifest.repos.map((r) => r.fullName) : [];

  if (!options?.skipRemote && repoNames.length > 0) {
    repos = await checkRepoCompliance(repoNames, options?.fileExists ?? githubRepoFileExists);
    for (const r of repos) {
      if (!r.hasReleasesMd) errors.push(`${r.fullName}: missing RELEASES.md`);
      if (!r.hasSyncWorkflow) {
        errors.push(`${r.fullName}: missing .github/workflows/sync-releases.yml`);
      }
    }
  }

  return {
    errors,
    warnings,
    repoCount: repoNames.length,
    repos,
    dll,
    ok: errors.length === 0,
  };
}

function parseArgs(argv: string[]) {
  const opts = {
    root: DEFAULT_ROOT,
    offline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.root = resolve(argv[++i]);
    else if (a === '--offline') opts.offline = true;
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runComplianceCheck({
    rootDir: opts.root,
    skipRemote: opts.offline,
  });

  if (report.dll.present) {
    console.log(
      `DLL ledger: ${report.dll.entryCount} entries across ${report.dll.sourceCount} sources | ABI mismatches: ${report.dll.abiMismatches.length} | duplicate placeholder hashes: ${report.dll.duplicatePlaceholderHashes.length}`,
    );
  }
  for (const w of report.warnings) {
    console.warn(`WARN: ${w}`);
  }
  if (!report.ok) {
    for (const e of report.errors) {
      console.error(`ERROR: ${e}`);
    }
    process.exitCode = 1;
    return;
  }
  const checkedScope = opts.offline
    ? 'local artifacts only (--offline)'
    : `${report.repos.length} GitHub repos verified`;
  console.log(`OK: release compliance passed (${checkedScope})`);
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
