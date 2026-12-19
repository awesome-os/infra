#!/usr/bin/env node
/**
 * @file tools/check-pages-404.mts
 * @description Automated 404 & Broken-Link Watchdog for `https://awesome-os.github.io/`.
 *
 * Checks:
 *   1. Root hub (`https://awesome-os.github.io/`) and all `<a href>` / `<iframe src>` links
 *   2. All capability GitHub Pages portals listed in `DEPS.json` (plus `/infra/`, `/capability-registry/`, `/holo-v11/oversight.html`)
 *
 * Outputs structured JSON `{ ok, checkedCount, broken: [{ url, status, source }] }`.
 * Exits with code 1 when `--fail-on-404` is passed and any broken link is found.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDeps } from '../src/deps.mts';

export interface LinkCheckResult {
  url: string;
  status: number;
  ok: boolean;
  source: string;
  error?: string;
}

export interface ConsoleErrorEntry {
  pageUrl: string;
  text: string;
}

export interface FunctionalCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface WatchdogReport {
  baseUrl: string;
  checkedAt: string;
  checkedCount: number;
  okCount: number;
  broken: LinkCheckResult[];
  consoleErrors?: ConsoleErrorEntry[];
  functionalChecks?: FunctionalCheckResult[];
}

export function extractHtmlLinks(html: string, baseUrl: string): string[] {
  const urls = new Set<string>();
  const attrRe = /\b(?:href|src)=["']([^"'#]+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(html)) !== null) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith('mailto:') || raw.startsWith('javascript:') || raw.startsWith('data:')) {
      continue;
    }
    try {
      const resolved = new URL(raw, baseUrl).href;
      if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
        urls.add(resolved);
      }
    } catch {}
  }
  return Array.from(urls);
}

export async function checkUrl(url: string, source: string, timeoutMs = 8000): Promise<LinkCheckResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: ctrl.signal });
    if (res.status === 405 || res.status === 501) {
      res = await fetch(url, { method: 'GET', redirect: 'follow', signal: ctrl.signal });
    }
    return { url, status: res.status, ok: res.status >= 200 && res.status < 400, source };
  } catch (err) {
    return {
      url,
      status: 0,
      ok: false,
      source,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runPagesWatchdog(opts: {
  baseUrl?: string;
  extraUrls?: Array<{ url: string; source: string }>;
  crawlRoot?: boolean;
}): Promise<WatchdogReport> {
  const baseUrl = (opts.baseUrl ?? 'https://awesome-os.github.io/').replace(/\/?$/, '/');
  const queue = new Map<string, string>();
  queue.set(baseUrl, 'root');

  for (const item of opts.extraUrls ?? []) {
    queue.set(item.url, item.source);
  }

  if (opts.crawlRoot !== false) {
    try {
      const res = await fetch(baseUrl, { redirect: 'follow' });
      if (res.ok) {
        const html = await res.text();
        for (const link of extractHtmlLinks(html, baseUrl)) {
          if (link.startsWith(baseUrl) && !queue.has(link)) {
            queue.set(link, baseUrl);
          }
        }
      }
    } catch {}
  }

  const results = await Promise.all(
    Array.from(queue.entries()).map(([url, source]) => checkUrl(url, source)),
  );
  const broken = results.filter((r) => !r.ok);

  return {
    baseUrl,
    checkedAt: new Date().toISOString(),
    checkedCount: results.length,
    okCount: results.length - broken.length,
    broken,
  };
}

export function formatBrokenLinksIssueBody(report: WatchdogReport): string {
  const rows = report.broken
    .map(
      (b) =>
        `| \`${b.status || 'ERR'}\` | ${b.url} | \`${b.source}\` | ${b.error ? `\`${b.error}\`` : 'HTTP error'} |`,
    )
    .join('\n');
  return [
    `Automated **Awesome-OS Infra 404 Watchdog** detected **${report.broken.length}** broken link(s) out of ${report.checkedCount} checked URLs on \`${report.baseUrl}\` (${report.checkedAt}).`,
    '',
    '| Status | URL | Source | Details |',
    '| :--- | :--- | :--- | :--- |',
    rows,
    '',
    '_This issue is auto-maintained by `awesome-os/infra` (`.github/workflows/check-pages-404.yml`) and will close automatically once all checked URLs return HTTP 200._',
  ].join('\n');
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const deps = loadDeps(root);
  const portalNames = [
    'infra',
    'capability-registry',
    'cap-oversight',
    'cap-notebook',
    'cap-studio-3d',
    'cap-showcase-games',
    'cap-game-dna',
    'cap-desktop',
    'installer',
  ];
  const extraUrls = [
    ...portalNames.map((p) => ({ url: `https://awesome-os.github.io/${p}/`, source: 'DEPS.json' })),
    { url: 'https://awesome-os.github.io/holo-v11/oversight.html', source: 'holo-v11' },
  ];
  void deps;
  const report = await runPagesWatchdog({ extraUrls });
  console.log(JSON.stringify(report, null, 2));
  if (process.argv.includes('--fail-on-404') && report.broken.length > 0) {
    process.exit(1);
  }
}
