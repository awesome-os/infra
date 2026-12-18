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
import { formatBrokenLinksIssueBody, type LinkCheckResult, type WatchdogReport } from './check-pages-404.mts';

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
  'https://awesome-os.github.io/holo-v11/oversight.html',
];

const browser = await puppeteer.launch({
  executablePath: resolveChromeBinary(),
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
});

const visitedPages = new Set<string>();
const queue: string[] = [...seedUrls];
const brokenMap = new Map<string, LinkCheckResult>();
let totalRequestsChecked = 0;

try {
  const page = await browser.newPage();
  let currentPageUrl = baseUrl;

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
};

console.log(JSON.stringify(report, null, 2));
void formatBrokenLinksIssueBody;
if (process.argv.includes('--fail-on-404') && broken.length > 0) {
  process.exit(1);
}
