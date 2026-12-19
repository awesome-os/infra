#!/usr/bin/env node
/**
 * @file tools/crawl-puppeteer-404.mts
 * @description Full headless Chromium (Puppeteer) 404 & broken-asset crawler
 * for `https://awesome-os.github.io/` designed to run directly on GitHub
 * Actions runners (`ubuntu-latest` with system Chrome/Chromium + `puppeteer-core`).
 *
 * Intercepts EVERY network response (`page.on('response')` & `page.on('requestfailed')`)
 * across HTML documents, JS, CSS, images, fonts, `.glb`/`.wasm` assets, iframes,
 * and XHR/fetch requests.
 */
import { existsSync } from 'node:fs';
import {
  formatBrokenLinksIssueBody,
  type ConsoleErrorEntry,
  type FunctionalCheckResult,
  type LinkCheckResult,
  type WatchdogReport,
} from './check-pages-404.mts';

function resolveChromeBinary(): string {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium binary not found (set CHROME_PATH or install chromium).');
}

const puppeteerMod = await import('puppeteer-core');
const puppeteer = puppeteerMod.default ?? puppeteerMod;

const baseUrl = (process.env.WATCHDOG_BASE_URL || 'https://awesome-os.github.io/').replace(/\/?$/, '/');
const maxPages = Number(process.env.WATCHDOG_MAX_PAGES || 50);

const seedUrls = [
  baseUrl,
  'https://awesome-os.github.io/infra/',
  'https://awesome-os.github.io/capability-registry/',
  'https://awesome-os.github.io/cap-oversight/',
  'https://awesome-os.github.io/cap-notebook/',
  'https://awesome-os.github.io/cap-studio-3d/',
  'https://awesome-os.github.io/cap-showcase-games/',
  'https://awesome-os.github.io/cap-game-dna/',
  'https://awesome-os.github.io/cap-desktop/',
  'https://awesome-os.github.io/installer/',
  'https://awesome-os.github.io/holo-v11/oversight.html',
];

const browser = await puppeteer.launch({
  executablePath: resolveChromeBinary(),
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});

const visitedPages = new Set<string>();
const queue: string[] = [...seedUrls];
const brokenMap = new Map<string, LinkCheckResult>();
const consoleErrors: ConsoleErrorEntry[] = [];
const functionalChecks: FunctionalCheckResult[] = [];
let totalRequestsChecked = 0;

try {
  const page = await browser.newPage();
  let currentPageUrl = baseUrl;

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push({ pageUrl: currentPageUrl, text: msg.text() });
    }
  });

  page.on('pageerror', (err) => {
    consoleErrors.push({
      pageUrl: currentPageUrl,
      text: err instanceof Error ? err.message : String(err),
    });
  });

  page.on('response', (res) => {
    totalRequestsChecked++;
    const status = res.status();
    if (status >= 400) {
      const url = res.url();
      const rtype = res.request().resourceType();
      const key = `${status}:${url}`;
      if (!brokenMap.has(key)) {
        brokenMap.set(key, {
          url,
          status,
          ok: false,
          source: currentPageUrl,
          error: `asset:${rtype}`,
        });
      }
    }
  });

  page.on('requestfailed', (req) => {
    const url = req.url();
    const errText = req.failure()?.errorText ?? 'requestfailed';
    if (errText === 'net::ERR_ABORTED') return;
    totalRequestsChecked++;
    const key = `0:${url}`;
    if (!brokenMap.has(key)) {
      brokenMap.set(key, {
        url,
        status: 0,
        ok: false,
        source: currentPageUrl,
        error: `${req.resourceType()}: ${errText}`,
      });
    }
  });

  while (queue.length > 0 && visitedPages.size < maxPages) {
    const nextUrl = queue.shift()!;
    const cleanUrl = nextUrl.split('#')[0];
    if (visitedPages.has(cleanUrl)) continue;
    visitedPages.add(cleanUrl);
    currentPageUrl = cleanUrl;

    try {
      const resp = await page.goto(cleanUrl, { waitUntil: 'networkidle2', timeout: 15000 });
      if (resp && resp.status() >= 400) {
        const key = `${resp.status()}:${cleanUrl}`;
        brokenMap.set(key, {
          url: cleanUrl,
          status: resp.status(),
          ok: false,
          source: 'navigation',
          error: 'document',
        });
        continue;
      }

      // Discover same-origin internal HTML links for BFS crawling
      const links: string[] = await page.evaluate(() =>
        Array.from(document.querySelectorAll('a[href]'))
          .map((a) => (a as HTMLAnchorElement).href)
          .filter(Boolean),
      );
      for (const href of links) {
        const noHash = href.split('#')[0];
        if (
          noHash.startsWith(baseUrl) &&
          !visitedPages.has(noHash) &&
          !/\.(png|jpe?g|gif|svg|webp|glb|gltf|wasm|zip|tar|gz|json|xml|txt|css|js|mts|pdf)$/i.test(noHash)
        ) {
          queue.push(noHash);
        }
      }
    } catch (err) {
      const key = `0:${cleanUrl}`;
      brokenMap.set(key, {
        url: cleanUrl,
        status: 0,
        ok: false,
        source: 'navigation',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Functional E2E UI Assertions on capability-registry
  const registryUrl = 'https://awesome-os.github.io/capability-registry/';
  const mirrorsUrl = 'https://awesome-os.github.io/capability-registry/mirrors.html';

  try {
    currentPageUrl = registryUrl;
    await page.goto(registryUrl, { waitUntil: 'networkidle2', timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#rows tr').length > 0, { timeout: 10000 });

    // 1. Type "skia" into #q and verify rendered #rows tr contains cap-skia
    await page.click('#q', { clickCount: 3 });
    await page.type('#q', 'skia');
    const skiaRows: string[] = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#rows tr')).map((tr) => (tr.textContent || '').trim()),
    );
    const hasSkia = skiaRows.length > 0 && skiaRows.some((r) => r.includes('cap-skia'));
    functionalChecks.push({
      name: 'capability-registry:search-skia',
      ok: hasSkia,
      detail: hasSkia
        ? `Matched ${skiaRows.length} row(s) including cap-skia`
        : `Expected cap-skia in #rows tr, got ${skiaRows.length} row(s)`,
    });

    // 2. Reset, select "znver4" in #arch, verify every rendered row shows znver4
    await page.click('#reset');
    await page.select('#arch', 'znver4');
    const znver4Rows: string[] = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#rows tr')).map((tr) => (tr.textContent || '').trim()),
    );
    const allZnver4 = znver4Rows.length > 0 && znver4Rows.every((r) => r.includes('znver4'));
    functionalChecks.push({
      name: 'capability-registry:filter-arch-znver4',
      ok: allZnver4,
      detail: allZnver4
        ? `All ${znver4Rows.length} rendered row(s) show znver4`
        : `Expected all rows to show znver4, got ${znver4Rows.length} row(s)`,
    });
  } catch (err) {
    functionalChecks.push({
      name: 'capability-registry:interactive-filters',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 3. Visit mirrors.html and verify github.com/awesome-os and HEALTHY are rendered
  try {
    currentPageUrl = mirrorsUrl;
    await page.goto(mirrorsUrl, { waitUntil: 'networkidle2', timeout: 15000 });
    const bodyText: string = await page.evaluate(() => document.body.innerText || '');
    const hasOrg = bodyText.includes('github.com/awesome-os');
    const hasHealthy = bodyText.includes('HEALTHY');
    functionalChecks.push({
      name: 'capability-registry:mirrors-healthy',
      ok: hasOrg && hasHealthy,
      detail:
        hasOrg && hasHealthy
          ? 'Rendered github.com/awesome-os and HEALTHY status'
          : `Missing expected text (github.com/awesome-os=${hasOrg}, HEALTHY=${hasHealthy})`,
    });
  } catch (err) {
    functionalChecks.push({
      name: 'capability-registry:mirrors-healthy',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // Functional E2E UI Assertions on cap-desktop
  const desktopBaseUrl = 'https://awesome-os.github.io/cap-desktop/';
  const desktopChecks = [
    {
      name: 'cap-desktop:win311-program-manager',
      url: desktopBaseUrl,
      verify: async () =>
        page.evaluate(() => {
          const text = document.body.innerText || '';
          const hasProgramManager = text.includes('Program Manager');
          const hasPmGrid = Boolean(document.querySelector('.pm-grid'));
          return {
            ok: hasProgramManager && hasPmGrid,
            detail:
              hasProgramManager && hasPmGrid
                ? 'Program Manager rendered (.pm-grid present)'
                : `Program Manager check failed (text=${hasProgramManager}, pmGrid=${hasPmGrid})`,
          };
        }),
    },
    {
      name: 'cap-desktop:classic95-taskbar',
      url: `${desktopBaseUrl}?mode=classic95`,
      verify: async () =>
        page.evaluate(() => {
          const mode = document.body.getAttribute('data-mode');
          const taskbar = document.querySelector('#classic95-taskbar');
          const startBtn = document.querySelector('#start-btn');
          const taskbarVisible = Boolean(taskbar && getComputedStyle(taskbar).display !== 'none');
          const startVisible = Boolean(
            startBtn && getComputedStyle(startBtn).display !== 'none' && (startBtn.textContent || '').includes('Start'),
          );
          return {
            ok: mode === 'classic95' && taskbarVisible && startVisible,
            detail:
              mode === 'classic95' && taskbarVisible && startVisible
                ? 'classic95 taskbar and Start button visible'
                : `classic95 check failed (mode=${mode}, taskbarVisible=${taskbarVisible}, startVisible=${startVisible})`,
          };
        }),
    },
    {
      name: 'cap-desktop:modern-glass-chrome',
      url: `${desktopBaseUrl}?mode=modern-glass`,
      verify: async () =>
        page.evaluate(() => {
          const mode = document.body.getAttribute('data-mode');
          const topbar = document.querySelector('#glass-topbar');
          const dock = document.querySelector('#glass-dock');
          const topbarVisible = Boolean(topbar && getComputedStyle(topbar).display !== 'none');
          const dockVisible = Boolean(dock && getComputedStyle(dock).display !== 'none');
          return {
            ok: mode === 'modern-glass' && topbarVisible && dockVisible,
            detail:
              mode === 'modern-glass' && topbarVisible && dockVisible
                ? 'modern-glass Liquid Glass topbar and dock visible'
                : `modern-glass check failed (mode=${mode}, topbarVisible=${topbarVisible}, dockVisible=${dockVisible})`,
          };
        }),
    },
  ];

  for (const check of desktopChecks) {
    const errorsBefore = consoleErrors.length;
    const brokenBefore = brokenMap.size;
    try {
      currentPageUrl = check.url;
      await page.goto(check.url, { waitUntil: 'networkidle2', timeout: 15000 });
      const res = await check.verify();
      const newConsoleErrors = consoleErrors.length - errorsBefore;
      const newBrokenAssets = brokenMap.size - brokenBefore;
      const clean = newConsoleErrors === 0 && newBrokenAssets === 0;
      functionalChecks.push({
        name: check.name,
        ok: res.ok && clean,
        detail: clean
          ? res.detail
          : `${res.detail}; consoleErrors=${newConsoleErrors}, brokenAssets=${newBrokenAssets}`,
      });
    } catch (err) {
      functionalChecks.push({
        name: check.name,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
} finally {
  await browser.close();
}

const broken = Array.from(brokenMap.values());
const report: WatchdogReport = {
  baseUrl,
  checkedAt: new Date().toISOString(),
  checkedCount: totalRequestsChecked,
  okCount: Math.max(0, totalRequestsChecked - broken.length),
  broken,
  consoleErrors,
  functionalChecks,
};

console.log(JSON.stringify(report, null, 2));
void formatBrokenLinksIssueBody;
if (process.argv.includes('--fail-on-404') && broken.length > 0) {
  process.exit(1);
}
