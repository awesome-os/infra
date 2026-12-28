#!/usr/bin/env node
/**
 * @file tools/check-graph-integrity.mts
 * @description Zero-dependency, erasableSyntaxOnly CLI for Awesome-OS DEPS.json graph integrity auditing.
 *
 * Checks:
 *   1. Missing/dangling `dependsOn` edges and cycles in `DEPS.json`
 *   2. Topological column inversions (node display depth <= upstream dependency depth)
 *   3. Unreferenced / "island" core repos (dependsOn === [".github", "buildchain"] with 0 downstream consumers)
 *   4. Missing cross-org coverage warnings (`stealify/*` and `dockerimages/*`)
 *   5. Broken/unresolvable URLs in `manifest.json` / `.desktop` reference files (when `--scan-urls` is given)
 *
 * Exit codes:
 *   0 — no cycles or dangling edges (and no islands if `--strict-islands` is set; no broken URLs if `--scan-urls` is set)
 *   1 — cycles, dangling edges, explicit inversions, broken URLs, or islands under `--strict-islands`
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { checkAbiSealing, type AbiSealRecord, type AbiSealingReport } from '../src/sealing.mts';

export type GraphRole = 'standalone' | 'mirror' | 'spec' | 'archive';

export interface DepRepoEntry {
  name: string;
  repo?: string;
  capabilityId?: string;
  layer?: string;
  zone?: string;
  plane?: string | null;
  dependsOn?: string[];
  depth?: number;
  column?: number;
  displayDepth?: number;
  status?: string;
  graphRole?: GraphRole;
  standalone?: boolean;
}

export interface DepsManifest {
  schemaVersion?: number;
  org?: string;
  license?: string;
  updatedAt?: string;
  repos: DepRepoEntry[];
}

export interface DanglingEdge {
  repo: string;
  missingDep: string;
}

export interface ColumnInversion {
  repo: string;
  dep: string;
  repoDepth: number;
  depDepth: number;
  source: 'computed' | 'explicit';
}

export interface IslandRepo {
  name: string;
  repo: string;
  layer: string;
  zone: string;
  plane: string | null;
}

export interface CrossOrgReport {
  orgCounts: Record<string, number>;
  requiredOrgs: string[];
  missingOrgs: string[];
}

export interface UrlFinding {
  source: string;
  url: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface UrlAuditReport {
  scannedFiles: string[];
  checkedCount: number;
  broken: UrlFinding[];
}

export interface IntegrityReport {
  ok: boolean;
  depsPath: string;
  timingMs: number;
  summary: {
    repoCount: number;
    edgeCount: number;
    maxDepth: number;
    danglingCount: number;
    cycleCount: number;
    inversionCount: number;
    islandCount: number;
    missingOrgCount: number;
    brokenUrlCount: number;
  };
  depths: Record<string, number>;
  danglingEdges: DanglingEdge[];
  cycles: string[][];
  inversions: ColumnInversion[];
  islands: IslandRepo[];
  crossOrg: CrossOrgReport;
  urlAudit?: UrlAuditReport;
  sealCheck?: AbiSealingReport;
  warnings: string[];
  errors: string[];
}

const REQUIRED_CROSS_ORGS = ['stealify', 'dockerimages'] as const;
const ISLAND_BASE_DEPS = ['.github', 'buildchain'] as const;
const ISLAND_EXEMPT_ROLES = new Set<string>(['standalone', 'mirror', 'spec', 'archive']);
const ISLAND_EXEMPT_STATUSES = new Set<string>(['spec-placeholder', 'mirror', 'upstream-fork', 'archived']);

export function isIslandExempt(entry: DepRepoEntry): boolean {
  if (entry.standalone === true) return true;
  if (entry.graphRole && ISLAND_EXEMPT_ROLES.has(entry.graphRole)) return true;
  if (entry.status && ISLAND_EXEMPT_STATUSES.has(entry.status)) return true;
  if (entry.layer === 'spec') return true;
  return false;
}

export function detectDanglingEdges(repos: DepRepoEntry[]): DanglingEdge[] {
  const names = new Set(repos.map((r) => r.name));
  const dangling: DanglingEdge[] = [];
  for (const r of repos) {
    for (const dep of r.dependsOn ?? []) {
      if (!names.has(dep)) {
        dangling.push({ repo: r.name, missingDep: dep });
      }
    }
  }
  return dangling;
}

export function detectCycles(repos: DepRepoEntry[]): string[][] {
  const adj = new Map<string, string[]>();
  const names = new Set(repos.map((r) => r.name));
  for (const r of repos) {
    adj.set(
      r.name,
      (r.dependsOn ?? []).filter((d) => names.has(d)),
    );
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();

  function dfs(node: string): void {
    state.set(node, 1);
    stack.push(node);

    for (const dep of adj.get(node) ?? []) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const idx = stack.indexOf(dep);
        const cycle = [...stack.slice(idx), dep];
        const body = cycle.slice(0, -1);
        const minNode = [...body].sort()[0];
        const rotIdx = body.indexOf(minNode);
        const canonical = [...body.slice(rotIdx), ...body.slice(0, rotIdx), minNode].join('->');
        if (!seenKeys.has(canonical)) {
          seenKeys.add(canonical);
          cycles.push(cycle);
        }
      } else if (depState === 0) {
        dfs(dep);
      }
    }

    stack.pop();
    state.set(node, 2);
  }

  for (const r of repos) {
    if ((state.get(r.name) ?? 0) === 0) {
      dfs(r.name);
    }
  }

  return cycles;
}

export function computeTopologicalDepths(repos: DepRepoEntry[]): Record<string, number> {
  const byName = new Map<string, DepRepoEntry>();
  for (const r of repos) byName.set(r.name, r);

  const memo = new Map<string, number>();
  const active = new Set<string>();

  function depthOf(name: string): number {
    if (memo.has(name)) return memo.get(name)!;
    if (active.has(name)) return 0; // guard for cycles
    active.add(name);
    const entry = byName.get(name);
    let maxParent = -1;
    for (const dep of entry?.dependsOn ?? []) {
      if (byName.has(dep)) {
        const d = depthOf(dep);
        if (d > maxParent) maxParent = d;
      }
    }
    active.delete(name);
    const result = maxParent + 1;
    memo.set(name, result);
    return result;
  }

  const depths: Record<string, number> = {};
  for (const r of repos) {
    depths[r.name] = depthOf(r.name);
  }
  return depths;
}

export function detectColumnInversions(
  repos: DepRepoEntry[],
  computedDepths: Record<string, number>,
): ColumnInversion[] {
  const names = new Set(repos.map((r) => r.name));
  const inversions: ColumnInversion[] = [];

  for (const r of repos) {
    const validDeps = (r.dependsOn ?? []).filter((d) => names.has(d));
    const explicitDepth =
      typeof r.displayDepth === 'number'
        ? r.displayDepth
        : typeof r.column === 'number'
          ? r.column
          : typeof r.depth === 'number'
            ? r.depth
            : undefined;

    for (const dep of validDeps) {
      // Check computed depth ordering
      if (computedDepths[r.name] <= computedDepths[dep]) {
        inversions.push({
          repo: r.name,
          dep,
          repoDepth: computedDepths[r.name],
          depDepth: computedDepths[dep],
          source: 'computed',
        });
      }

      // Check explicit display depth / column metadata if present
      if (explicitDepth !== undefined) {
        const depEntry = repos.find((x) => x.name === dep);
        const depExplicit =
          typeof depEntry?.displayDepth === 'number'
            ? depEntry.displayDepth
            : typeof depEntry?.column === 'number'
              ? depEntry.column
              : typeof depEntry?.depth === 'number'
                ? depEntry.depth
                : computedDepths[dep];

        if (explicitDepth <= depExplicit) {
          inversions.push({
            repo: r.name,
            dep,
            repoDepth: explicitDepth,
            depDepth: depExplicit,
            source: 'explicit',
          });
        }
      }
    }
  }

  return inversions;
}

export function detectIslandRepos(repos: DepRepoEntry[]): IslandRepo[] {
  const consumers = new Map<string, number>();
  for (const r of repos) consumers.set(r.name, 0);

  for (const r of repos) {
    for (const dep of r.dependsOn ?? []) {
      if (consumers.has(dep)) {
        consumers.set(dep, (consumers.get(dep) ?? 0) + 1);
      }
    }
  }

  const baseKey = [...ISLAND_BASE_DEPS].sort().join(',');
  const islands: IslandRepo[] = [];

  for (const r of repos) {
    if (isIslandExempt(r)) continue;
    const uniqueDeps = [...new Set(r.dependsOn ?? [])].sort();
    const isBaseOnly = uniqueDeps.join(',') === baseKey;
    if (isBaseOnly && (consumers.get(r.name) ?? 0) === 0) {
      islands.push({
        name: r.name,
        repo: r.repo ?? r.name,
        layer: r.layer ?? 'unknown',
        zone: r.zone ?? 'unknown',
        plane: r.plane ?? null,
      });
    }
  }

  return islands.sort((a, b) => a.name.localeCompare(b.name));
}

export function checkCrossOrgCoverage(manifest: DepsManifest): CrossOrgReport {
  const orgCounts: Record<string, number> = {};
  const fallbackOrg = manifest.org ?? 'unknown';

  for (const r of manifest.repos) {
    const org = r.repo && r.repo.includes('/') ? r.repo.split('/')[0] : fallbackOrg;
    orgCounts[org] = (orgCounts[org] ?? 0) + 1;
  }

  const requiredOrgs = [...REQUIRED_CROSS_ORGS];
  const missingOrgs = requiredOrgs.filter((org) => (orgCounts[org] ?? 0) === 0);

  return {
    orgCounts,
    requiredOrgs,
    missingOrgs,
  };
}

function collectScannableFiles(targets: string[]): string[] {
  const files: string[] = [];

  function walk(target: string): void {
    const full = resolve(target);
    if (!existsSync(full)) return;
    const st = statSync(full);
    if (st.isFile()) {
      files.push(full);
      return;
    }
    if (!st.isDirectory()) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const child = join(full, entry.name);
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.name === 'manifest.json' || extname(entry.name) === '.desktop') {
        files.push(child);
      }
    }
  }

  for (const t of targets) walk(t);
  return [...new Set(files)].sort();
}

export function extractUrlsFromContent(content: string, filePath: string): string[] {
  const urls: string[] = [];
  if (filePath.endsWith('.json')) {
    try {
      const parsed = JSON.parse(content) as unknown;
      const visit = (val: unknown): void => {
        if (typeof val === 'string') {
          if (/^https?:\/\//i.test(val.trim()) || /^http:\/\/|^https:\/\//i.test(val.trim())) {
            urls.push(val.trim());
          } else {
            const matches = val.match(/https?:\/\/[^\s"'<>]+/gi);
            if (matches) urls.push(...matches);
          }
        } else if (Array.isArray(val)) {
          for (const item of val) visit(item);
        } else if (val && typeof val === 'object') {
          for (const v of Object.values(val as Record<string, unknown>)) visit(v);
        }
      };
      visit(parsed);
    } catch {
      const matches = content.match(/https?:\/\/[^\s"'<>]+/gi);
      if (matches) urls.push(...matches);
    }
  } else {
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const matches = trimmed.match(/https?:\/\/[^\s"'<>]+/gi);
      if (matches) urls.push(...matches);
    }
  }
  return [...new Set(urls)];
}

async function probeRemoteUrl(url: string, timeoutMs = 8000): Promise<{ ok: boolean; status?: number; error?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: ctrl.signal });
    if (res.status === 405 || res.status === 501) {
      res = await fetch(url, { method: 'GET', redirect: 'follow', signal: ctrl.signal });
    }
    return { ok: res.status >= 200 && res.status < 400, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function auditUrlsInTargets(
  targets: string[],
  opts: { checkRemote?: boolean } = {},
): Promise<UrlAuditReport> {
  const scannedFiles = collectScannableFiles(targets);
  const findings: UrlFinding[] = [];

  for (const file of scannedFiles) {
    const content = readFileSync(file, 'utf8');
    const urls = extractUrlsFromContent(content, file);
    for (const rawUrl of urls) {
      let validSyntax = true;
      let syntaxError: string | undefined;
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          validSyntax = false;
          syntaxError = `Unsupported protocol: ${parsed.protocol}`;
        } else if (!parsed.hostname || parsed.hostname.endsWith('.')) {
          validSyntax = false;
          syntaxError = `Invalid hostname: ${parsed.hostname}`;
        }
      } catch (err) {
        validSyntax = false;
        syntaxError = err instanceof Error ? err.message : String(err);
      }

      if (!validSyntax) {
        findings.push({ source: file, url: rawUrl, ok: false, error: syntaxError });
        continue;
      }

      if (opts.checkRemote) {
        const probe = await probeRemoteUrl(rawUrl);
        findings.push({ source: file, url: rawUrl, ok: probe.ok, status: probe.status, error: probe.error });
      } else {
        findings.push({ source: file, url: rawUrl, ok: true });
      }
    }
  }

  return {
    scannedFiles,
    checkedCount: findings.length,
    broken: findings.filter((f) => !f.ok),
  };
}

export async function analyzeDepsGraph(
  manifest: DepsManifest,
  opts: {
    depsPath?: string;
    strictIslands?: boolean;
    scanUrls?: string[];
    checkRemote?: boolean;
  } = {},
): Promise<IntegrityReport> {
  const start = performance.now();
  const repos = manifest.repos ?? [];
  const edgeCount = repos.reduce((sum, r) => sum + (r.dependsOn?.length ?? 0), 0);

  const danglingEdges = detectDanglingEdges(repos);
  const cycles = detectCycles(repos);
  const depths = computeTopologicalDepths(repos);
  const maxDepth = Object.values(depths).reduce((m, d) => (d > m ? d : m), 0);
  const inversions = detectColumnInversions(repos, depths);
  const islands = detectIslandRepos(repos);
  const crossOrg = checkCrossOrgCoverage(manifest);

  const urlAudit =
    opts.scanUrls && opts.scanUrls.length > 0
      ? await auditUrlsInTargets(opts.scanUrls, { checkRemote: opts.checkRemote })
      : undefined;

  const errors: string[] = [];
  const warnings: string[] = [];

  for (const d of danglingEdges) {
    errors.push(`Dangling dependsOn: ${d.repo} -> ${d.missingDep} (missing from DEPS.json)`);
  }
  for (const c of cycles) {
    errors.push(`Dependency cycle: ${c.join(' -> ')}`);
  }
  for (const inv of inversions) {
    const msg = `Topological column inversion (${inv.source}): ${inv.repo} (depth ${inv.repoDepth}) <= ${inv.dep} (depth ${inv.depDepth})`;
    if (inv.source === 'explicit') {
      errors.push(msg);
    } else if (cycles.length === 0) {
      errors.push(msg);
    }
  }

  if (islands.length > 0) {
    const msg = `Unreferenced island core repos (${islands.length}): ${islands.map((i) => i.name).join(', ')}`;
    if (opts.strictIslands) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  for (const org of crossOrg.missingOrgs) {
    warnings.push(`Missing cross-org coverage: no ${org}/* repositories represented in DEPS.json`);
  }

  if (urlAudit && urlAudit.broken.length > 0) {
    for (const b of urlAudit.broken) {
      errors.push(`Broken URL in ${b.source}: ${b.url}${b.status ? ` (HTTP ${b.status})` : ''}${b.error ? ` (${b.error})` : ''}`);
    }
  }

  const timingMs = Math.round((performance.now() - start) * 100) / 100;
  const ok = errors.length === 0;

  return {
    ok,
    depsPath: opts.depsPath ?? 'DEPS.json',
    timingMs,
    summary: {
      repoCount: repos.length,
      edgeCount,
      maxDepth,
      danglingCount: danglingEdges.length,
      cycleCount: cycles.length,
      inversionCount: inversions.length,
      islandCount: islands.length,
      missingOrgCount: crossOrg.missingOrgs.length,
      brokenUrlCount: urlAudit?.broken.length ?? 0,
    },
    depths,
    danglingEdges,
    cycles,
    inversions,
    islands,
    crossOrg,
    ...(urlAudit ? { urlAudit } : {}),
    warnings,
    errors,
  };
}

export function formatReportText(report: IntegrityReport): string {
  const lines: string[] = [];
  lines.push(`[timing] check-graph-integrity -> ${report.timingMs.toFixed(2)} ms`);
  lines.push('');
  lines.push('=== Graph Integrity Summary ===');
  lines.push('| Metric | Value |');
  lines.push('| :--- | ---: |');
  lines.push(`| Repos | ${report.summary.repoCount} |`);
  lines.push(`| Dependency edges | ${report.summary.edgeCount} |`);
  lines.push(`| Max topological depth | ${report.summary.maxDepth} |`);
  lines.push(`| Dangling dependsOn | ${report.summary.danglingCount} |`);
  lines.push(`| Cycles | ${report.summary.cycleCount} |`);
  lines.push(`| Column inversions | ${report.summary.inversionCount} |`);
  lines.push(`| Island core repos | ${report.summary.islandCount} |`);
  lines.push(`| Missing cross-orgs | ${report.summary.missingOrgCount} |`);
  if (report.urlAudit) {
    lines.push(`| URLs checked | ${report.urlAudit.checkedCount} |`);
    lines.push(`| Broken URLs | ${report.urlAudit.broken.length} |`);
  }

  lines.push('');
  lines.push('=== Cycle Check ===');
  if (report.cycles.length === 0) {
    lines.push('OK: No cycles detected.');
  } else {
    for (const c of report.cycles) lines.push(`ERROR: ${c.join(' -> ')}`);
  }

  if (report.danglingEdges.length > 0) {
    lines.push('');
    lines.push('=== Dangling Edges ===');
    for (const d of report.danglingEdges) lines.push(`ERROR: ${d.repo} -> ${d.missingDep}`);
  }

  if (report.inversions.length > 0) {
    lines.push('');
    lines.push('=== Topological Column Inversions ===');
    for (const inv of report.inversions) {
      lines.push(`ERROR (${inv.source}): ${inv.repo} (depth ${inv.repoDepth}) <= ${inv.dep} (depth ${inv.depDepth})`);
    }
  }

  lines.push('');
  lines.push(`=== Island Core Repos (${report.islands.length}) ===`);
  if (report.islands.length === 0) {
    lines.push('OK: No unreferenced island core repos.');
  } else {
    for (const island of report.islands) {
      lines.push(`WARN: ${island.name} (layer=${island.layer}, zone=${island.zone})`);
    }
  }

  lines.push('');
  lines.push('=== Cross-Org Coverage ===');
  const orgEntries = Object.entries(report.crossOrg.orgCounts).sort((a, b) => a[0].localeCompare(b[0]));
  for (const [org, count] of orgEntries) {
    lines.push(`- ${org}/*: ${count}`);
  }
  for (const missing of report.crossOrg.missingOrgs) {
    lines.push(`WARN: Missing org coverage for ${missing}/*`);
  }

  if (report.urlAudit) {
    lines.push('');
    lines.push(`=== URL Audit (${report.urlAudit.checkedCount} checked across ${report.urlAudit.scannedFiles.length} file(s)) ===`);
    if (report.urlAudit.broken.length === 0) {
      lines.push('OK: No broken URLs detected.');
    } else {
      for (const b of report.urlAudit.broken) {
        lines.push(`ERROR: ${b.source} -> ${b.url}${b.status ? ` [HTTP ${b.status}]` : ''}${b.error ? ` [${b.error}]` : ''}`);
      }
    }
  }

  if (report.sealCheck) {
    lines.push('');
    lines.push(
      `=== ABI Sealing Gate (${report.sealCheck.preservedAbis}/${report.sealCheck.sealedCount} sealed ABIs preserved) ===`,
    );
    if (report.sealCheck.violations.length === 0) {
      lines.push('OK: No ABI sealing violations detected.');
    } else {
      for (const v of report.sealCheck.violations) {
        lines.push(`ERROR (${v.kind}): ${v.message}`);
      }
    }
    for (const w of report.sealCheck.warnings) {
      lines.push(`WARN: ${w}`);
    }
  }

  lines.push('');
  const status = !report.ok ? 'FAIL' : report.warnings.length > 0 ? 'PASS (with warnings)' : 'PASS';
  lines.push(`Status: ${status}`);
  return lines.join('\n');
}

interface CliArgs {
  depsPath: string;
  strictIslands: boolean;
  json: boolean;
  scanUrls: string[];
  checkRemote: boolean;
  sealCheck: boolean;
  registryPath: string;
  baselineRegistryPath?: string;
}

function parseArgs(argv: string[]): CliArgs {
  let depsPath = 'DEPS.json';
  let strictIslands = false;
  let json = false;
  const scanUrls: string[] = [];
  let checkRemote = false;
  let sealCheck = false;
  let registryPath = 'manifests/identity-registry.json';
  let baselineRegistryPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--deps' && argv[i + 1]) {
      depsPath = argv[++i];
    } else if (arg.startsWith('--deps=')) {
      depsPath = arg.slice('--deps='.length);
    } else if (arg === '--strict-islands') {
      strictIslands = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--scan-urls' && argv[i + 1]) {
      scanUrls.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--scan-urls=')) {
      scanUrls.push(...arg.slice('--scan-urls='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--check-remote') {
      checkRemote = true;
    } else if (arg === '--seal-check') {
      sealCheck = true;
    } else if (arg === '--registry' && argv[i + 1]) {
      registryPath = argv[++i];
    } else if (arg.startsWith('--registry=')) {
      registryPath = arg.slice('--registry='.length);
    } else if (arg === '--baseline-registry' && argv[i + 1]) {
      baselineRegistryPath = argv[++i];
    } else if (arg.startsWith('--baseline-registry=')) {
      baselineRegistryPath = arg.slice('--baseline-registry='.length);
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        [
          'Usage: node tools/check-graph-integrity.mts [options]',
          '',
          'Options:',
          '  --deps <path>               Path to DEPS.json (default: DEPS.json)',
          '  --strict-islands            Exit 1 if any unreferenced island core repos exist',
          '  --json                      Output structured JSON report',
          '  --scan-urls <paths>         Comma-separated files/dirs to scan for manifest.json / .desktop URLs',
          '  --check-remote              Probe extracted URLs over HTTP(S) HEAD/GET',
          '  --seal-check                Run ABI Sealing Gate against manifests/identity-registry.json',
          '  --registry <path>           Path to candidate identity registry JSON',
          '  --baseline-registry <path>  Optional baseline identity registry JSON to compare against',
        ].join('\n'),
      );
      process.exit(0);
    }
  }

  return { depsPath, strictIslands, json, scanUrls, checkRemote, sealCheck, registryPath, baselineRegistryPath };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const resolvedDeps = resolve(args.depsPath);
  if (!existsSync(resolvedDeps)) {
    console.error(`ERROR: DEPS file not found: ${resolvedDeps}`);
    process.exit(1);
  }

  const raw = readFileSync(resolvedDeps, 'utf8');
  const manifest = JSON.parse(raw) as DepsManifest;
  const report = await analyzeDepsGraph(manifest, {
    depsPath: args.depsPath,
    strictIslands: args.strictIslands,
    scanUrls: args.scanUrls,
    checkRemote: args.checkRemote,
  });

  if (args.sealCheck) {
    const resolvedRegistry = resolve(args.registryPath);
    if (!existsSync(resolvedRegistry)) {
      console.error(`ERROR: Registry file not found: ${resolvedRegistry}`);
      process.exit(1);
    }
    const nextReg = JSON.parse(readFileSync(resolvedRegistry, 'utf8')) as { entries?: AbiSealRecord[] };
    const nextEntries = nextReg.entries ?? [];
    let prevEntries = nextEntries;
    if (args.baselineRegistryPath) {
      const resolvedBaseline = resolve(args.baselineRegistryPath);
      if (!existsSync(resolvedBaseline)) {
        console.error(`ERROR: Baseline registry file not found: ${resolvedBaseline}`);
        process.exit(1);
      }
      const prevReg = JSON.parse(readFileSync(resolvedBaseline, 'utf8')) as { entries?: AbiSealRecord[] };
      prevEntries = prevReg.entries ?? [];
    }
    const sealCheck = checkAbiSealing(prevEntries, nextEntries);
    report.sealCheck = sealCheck;
    if (!sealCheck.ok) {
      report.ok = false;
      for (const v of sealCheck.violations) {
        report.errors.push(`ABI Sealing (${v.kind}): ${v.message}`);
      }
    }
    for (const w of sealCheck.warnings) {
      report.warnings.push(`ABI Sealing: ${w}`);
    }
  }

  if (args.json) {
    console.error(`[timing] check-graph-integrity -> ${report.timingMs.toFixed(2)} ms`);
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportText(report));
  }

  process.exit(report.ok ? 0 : 1);
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    const argvPath = realpathSync(resolve(process.argv[1])).toLowerCase();
    const selfPath = realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
    return argvPath === selfPath;
  } catch {
    return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
}

if (isEntrypoint()) {
  main().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
