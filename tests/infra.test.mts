import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildOrgGraph,
  classifyTripletDrift,
  findDownstreamImpact,
  loadDeps,
} from '../src/deps.mts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OrgDashboardServer } from '../services/org-dashboard/server.mts';
import { formatBrokenLinksIssueBody, runPagesWatchdog } from '../tools/check-pages-404.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('DEPS.json forms a valid acyclic DAG across all 37 awesome-os repos', () => {
  const deps = loadDeps(root);
  assert.equal(deps.org, 'awesome-os');
  assert.equal(deps.repos.length, 37);

  const graph = buildOrgGraph(deps);
  assert.equal(graph.order.length, 37);
  assert.equal(graph.order[0], '.github');
  assert.ok(graph.order.includes('distro'));
  assert.ok(graph.order.includes('cap-sectium-browser'));
  assert.ok(graph.order.includes('cap-oser-composer'));
  assert.ok(graph.order.includes('cap-electron'));
  assert.ok(graph.order.includes('cap-game-dna'));
  assert.ok(graph.order.includes('cap-noqtis'));
  assert.ok(graph.order.includes('cap-forensic'));
  assert.ok(graph.order.includes('cap-t2-rivr'));
  assert.ok(graph.order.includes('cap-rkanary'));
  assert.ok(graph.order.includes('cap-pacwiz'));
  assert.ok(graph.order.includes('cap-labels'));
  assert.ok(graph.order.includes('cap-wm'));
  assert.ok(graph.order.includes('cap-desktop'));
  assert.ok(graph.order.includes('edition-desktop'));
  assert.ok(graph.order.includes('edition-forensic-lab'));
  assert.ok(graph.mermaid.startsWith('flowchart LR'));

  // Impact analysis: a change in kernel-linux impacts distro, cap-installer, cap-recovery, editions
  const impacted = findDownstreamImpact(graph, 'kernel-linux');
  assert.ok(impacted.includes('distro'));
  assert.ok(impacted.includes('edition-server'));
  assert.ok(impacted.includes('edition-handheld'));
});

test('classifyTripletDrift distinguishes impl-only, signature-change, and abi-breaking updates', () => {
  assert.equal(
    classifyTripletDrift('0.0.0-t11111111.22222222.33333333.0', '0.0.0-t11111111.22222222.33333333.0'),
    'none',
  );
  assert.equal(
    classifyTripletDrift('0.0.0-t11111111.22222222.33333333.0', '0.0.0-t11111111.22222222.44444444.0'),
    'impl-only',
  );
  assert.equal(
    classifyTripletDrift('0.0.0-t11111111.22222222.33333333.0', '0.0.0-t11111111.aaaaaaaa.33333333.0'),
    'signature-change',
  );
  assert.equal(
    classifyTripletDrift('0.0.0-t11111111.22222222.33333333.0', '0.0.0-tffffffff.22222222.33333333.0'),
    'abi-breaking',
  );
});

test('OrgDashboardServer serves HTML dashboard and /api/deps + /api/graph JSON', async () => {
  const srv = new OrgDashboardServer(root);
  const { url } = await srv.listen(0);
  try {
    const html = await (await fetch(url)).text();
    assert.ok(html.includes('Awesome-OS Infra — Org Control Plane'));
    assert.ok(html.includes('ttfx-bootloader'));
    assert.ok(html.includes('id="dag-svg"'));
    assert.ok(html.includes('id="repo-search"'));
    assert.ok(html.includes('id="layer-filter"'));
    assert.ok(html.includes('https://github.com/awesome-os/ttfx-bootloader/actions'));
    assert.ok(html.includes('class="dag-node"'));
    assert.ok(html.includes('class="dag-edge"'));

    const depsJson = (await (await fetch(`${url}/api/deps`)).json()) as { repos: unknown[] };
    assert.equal(depsJson.repos.length, 37);

    const graphJson = (await (await fetch(`${url}/api/graph`)).json()) as { order: string[] };
    assert.equal(graphJson.order.length, 37);
  } finally {
    await srv.close();
  }
});

test('404 Watchdog crawls links, detects 404s, and formats GitHub issue body', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<a href="/ok">OK</a><a href="/missing-demo">Broken</a>');
    } else if (req.url === '/ok') {
      res.writeHead(200);
      res.end('ok');
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const { port } = srv.address() as AddressInfo;
  try {
    const report = await runPagesWatchdog({ baseUrl: `http://127.0.0.1:${port}/` });
    assert.equal(report.checkedCount, 3);
    assert.equal(report.okCount, 2);
    assert.equal(report.broken.length, 1);
    assert.equal(report.broken[0].status, 404);
    const md = formatBrokenLinksIssueBody(report);
    assert.ok(md.includes('404'));
    assert.ok(md.includes('/missing-demo'));
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
