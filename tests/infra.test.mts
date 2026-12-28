import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
import { formatDriftTable, parseRollArgs, runRoll } from '../tools/osmium-sync.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('DEPS.json forms a valid acyclic DAG across all 81 repos (awesome-os + stealify + dockerimages)', () => {
  const deps = loadDeps(root);
  assert.equal(deps.org, 'awesome-os');
  assert.equal(deps.repos.length, 81);

  const graph = buildOrgGraph(deps);
  assert.equal(graph.order.length, 81);
  assert.ok(graph.order.includes('cap-uv-arena'));
  assert.ok(graph.order.includes('cap-b8g-wasi-web'));
  assert.ok(graph.order.includes('stealify/b8g'));
  assert.ok(graph.order.includes('stealify/node'));
  assert.ok(graph.order.includes('dockerimages/awesome-os'));
  assert.ok(graph.order.includes('agent-platform'));
  assert.ok(graph.order.includes('osmium-browser'));
  assert.ok(graph.order.includes('rolling-base'));
  assert.ok(graph.order.includes('cas-netboot'));
  assert.ok(graph.order.includes('t2linux-baseline'));
  assert.ok(graph.order.includes('cap-interactiv-presentation-stream-integration'));
  assert.ok(graph.order.includes('cap-stealify-lint'));
  assert.ok(graph.order.includes('cap-holo-compiler'));
  assert.ok(graph.order.includes('cap-vm-primitives'));
  assert.ok(graph.order.includes('cap-npm-debloat'));
  assert.ok(graph.order.includes('cap-stealify-rings'));
  assert.ok(graph.order.includes('cap-nt'));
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
    assert.equal(depsJson.repos.length, 81);

    const graphJson = (await (await fetch(`${url}/api/graph`)).json()) as { order: string[] };
    assert.equal(graphJson.order.length, 81);

    const identityJson = (await (await fetch(`${url}/api/identity`)).json()) as {
      totals: { repos: number; averageScore: number; byGrade: Record<string, number>; byOrg: Record<string, number> };
      entries: Array<{ urn: string; grade: string }>;
    };
    assert.equal(identityJson.totals.repos, 81);
    assert.equal(identityJson.entries.length, 81);

    const historyJson = (await (await fetch(`${url}/api/history`)).json()) as {
      totals: { awesomeOs: { total: number; active: number; archived: number }; stealify: { sampled: number; active2026: number; legacyPre2026: number } };
    };
    assert.equal(historyJson.totals.awesomeOs.total, 223);
    assert.equal(historyJson.totals.stealify.sampled, 200);

    const nbRes = await fetch(`${url}/examples/org-health.stealify.md`);
    assert.equal(nbRes.status, 200);

    assert.ok(html.includes('Unified Identity &amp; Quality Registry'));
    assert.ok(html.includes('Org History &amp; Sovereign Notebooks'));
    assert.ok(html.includes('/api/identity'));
    assert.ok(html.includes('/api/history'));
    assert.ok(html.includes('grade-badge'));
    assert.ok(html.includes('urn:b8g:cap:awesome-os/'));
    assert.ok(html.includes('<osmium-metric-card'));
    assert.ok(html.includes('<osmium-status-badge'));
    assert.ok(html.includes('<osmium-target-chip'));
    assert.ok(html.includes('data-urn="urn:b8g:ui:metric-card"'));
    assert.ok(html.includes('data-urn="urn:b8g:ui:status-badge"'));
    assert.ok(html.includes('data-urn="urn:b8g:ui:target-chip"'));
    assert.ok(html.includes("customElements.define('osmium-metric-card'"));
    assert.ok(html.includes("customElements.define('osmium-status-badge'"));
    assert.ok(html.includes("customElements.define('osmium-target-chip'"));
    assert.ok(html.includes('--osm-surface:'));
    assert.ok(html.includes('./examples/org-health.stealify.md'));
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

test('osmium-sync roll --dry-run reports drift table without modifying DEPS.json', async () => {
  assert.deepEqual(parseRollArgs(['--remote', '--dry-run']), {
    workspaceDir: undefined,
    remote: true,
    dryRun: true,
  });
  assert.deepEqual(parseRollArgs(['./ws', '--dry-run']), {
    workspaceDir: './ws',
    remote: false,
    dryRun: true,
  });

  const tempDir = mkdtempSync(join(tmpdir(), 'osmium-sync-dry-run-'));
  try {
    const initialDeps = {
      schemaVersion: 1 as const,
      org: 'awesome-os',
      license: 'Apache-2.0',
      updatedAt: '2026-12-19T00:00:00.000Z',
      repos: [
        {
          name: 'buildchain',
          repo: 'awesome-os/buildchain',
          capabilityId: 'io.github.awesome-os.buildchain',
          layer: 'toolchain' as const,
          dependsOn: [],
          commit: '1111111',
          version: '0.0.0-t11111111.22222222.33333333.0',
        },
        {
          name: 'cap-skia',
          repo: 'awesome-os/cap-skia',
          capabilityId: 'io.github.awesome-os.cap-skia',
          layer: 'capability' as const,
          dependsOn: ['buildchain'],
          commit: '2222222',
          version: '0.0.0-taaaaaaaa.bbbbbbbb.cccccccc.0',
        },
        {
          name: 'cap-dawn',
          repo: 'awesome-os/cap-dawn',
          capabilityId: 'io.github.awesome-os.cap-dawn',
          layer: 'capability' as const,
          dependsOn: ['buildchain'],
          commit: '3333333',
          version: '0.0.0-t12345678.87654321.11112222.0',
        },
      ],
    };
    const depsPath = join(tempDir, 'DEPS.json');
    const originalRaw = JSON.stringify(initialDeps, null, 2) + '\n';
    writeFileSync(depsPath, originalRaw, 'utf8');

    const result = await runRoll(tempDir, {
      remote: true,
      dryRun: true,
      fetchSnapshot: async (r) => {
        if (r.name === 'buildchain') {
          return {
            name: r.name,
            commit: 'aaaaaaa999999999999999999999999999999999',
            version: '0.0.0-t99999999.22222222.33333333.0',
          };
        }
        if (r.name === 'cap-skia') {
          return {
            name: r.name,
            commit: 'bbbbbbb999999999999999999999999999999999',
            version: '0.0.0-taaaaaaaa.bbbbbbbb.cccccccc.0',
          };
        }
        // Prefix match against existing short SHA should report no drift
        return {
          name: r.name,
          commit: '3333333fffffffffffffffffffffffffffffffff',
          version: '0.0.0-t12345678.87654321.11112222.0',
        };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'remote');
    assert.equal(result.dryRun, true);
    assert.equal(result.updatedRepos, 2);
    assert.equal(result.errors.length, 0);
    assert.equal(result.changes[0].name, 'buildchain');
    assert.equal(result.changes[0].drift, 'abi-breaking');
    assert.deepEqual(result.changes[0].impacted, ['cap-dawn', 'cap-skia']);
    assert.equal(result.changes[1].name, 'cap-skia');
    assert.equal(result.changes[1].drift, 'commit-only');

    const table = formatDriftTable(result.changes);
    assert.ok(table.includes('repo | old -> new | driftKind'));
    assert.ok(table.includes('buildchain |'));
    assert.ok(table.includes('abi-breaking'));
    assert.ok(table.includes('cap-skia | 2222222 -> bbbbbbb | commit-only'));

    // DEPS.json must remain byte-for-byte unchanged
    assert.equal(readFileSync(depsPath, 'utf8'), originalRaw);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
