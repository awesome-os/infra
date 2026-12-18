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
import { OrgDashboardServer } from '../services/org-dashboard/server.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('DEPS.json forms a valid acyclic DAG across all 16 awesome-os repos', () => {
  const deps = loadDeps(root);
  assert.equal(deps.org, 'awesome-os');
  assert.equal(deps.repos.length, 16);

  const graph = buildOrgGraph(deps);
  assert.equal(graph.order.length, 16);
  assert.equal(graph.order[0], '.github');
  assert.equal(graph.order[graph.order.length - 1], 'distro');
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

    const depsJson = (await (await fetch(`${url}/api/deps`)).json()) as { repos: unknown[] };
    assert.equal(depsJson.repos.length, 16);

    const graphJson = (await (await fetch(`${url}/api/graph`)).json()) as { order: string[] };
    assert.equal(graphJson.order.length, 16);
  } finally {
    await srv.close();
  }
});
