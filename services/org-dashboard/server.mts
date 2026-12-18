#!/usr/bin/env node
/**
 * @file services/org-dashboard/server.mts
 * @description Zero-dependency **Awesome-OS Org Control Plane** web UI showing
 * all 16+ capability repos, topological layers, SemVer-Triplet versions, and
 * dependency relations (`/`, `/api/deps`, `/api/graph`).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOrgGraph, loadDeps, type DepsManifest, type OrgGraph } from '../../src/deps.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function renderOrgDashboardHtml(deps: DepsManifest, graph: OrgGraph): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rows = deps.repos
    .map(
      (r) => `<tr>
        <td><a href="https://github.com/${esc(r.repo)}" target="_blank">${esc(r.name)}</a></td>
        <td><span class="badge layer-${esc(r.layer)}">${esc(r.layer)}</span></td>
        <td class="mono">${esc(r.version)}</td>
        <td class="mono">${esc(r.commit)}</td>
        <td class="mono">${esc(r.dependsOn.join(', ') || '—')}</td>
        <td class="mono">${esc((graph.dependents[r.name] ?? []).join(', ') || '—')}</td>
      </tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Awesome-OS Infra — Org Control Plane</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0f172a; color: #e2e8f0; font-family: system-ui, -apple-system, sans-serif; padding: 28px; }
  h1 { font-size: 22px; margin-bottom: 6px; color: #38bdf8; }
  .sub { color: #94a3b8; font-size: 13px; margin-bottom: 20px; }
  table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #334155; font-size: 13px; }
  th { background: #0b1220; color: #94a3b8; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
  a { color: #38bdf8; text-decoration: none; font-weight: 700; }
  a:hover { text-decoration: underline; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #cbd5e1; }
  .badge { padding: 2px 8px; border-radius: 99px; font-size: 11px; font-weight: 700; background: #334155; color: #f8fafc; }
  .layer-org { background: #475569; }
  .layer-toolchain { background: #7c3aed; }
  .layer-boot { background: #d97706; }
  .layer-kernel { background: #dc2626; }
  .layer-capability { background: #0284c7; }
  .layer-edition { background: #059669; }
  .layer-distro { background: #db2777; }
</style>
</head>
<body>
  <h1>Awesome-OS Infra — Org Control Plane</h1>
  <div class="sub">${deps.repos.length} tracked capability repositories · ${graph.edges.length} DAG dependency edges · SemVer-Triplet Algebra</div>
  <table>
    <thead>
      <tr><th>Repository</th><th>Layer</th><th>SemVer-Triplet</th><th>Commit</th><th>Depends On</th><th>Downstream Consumers</th></tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
}

export class OrgDashboardServer {
  readonly #rootDir: string;
  readonly #server: http.Server;

  constructor(rootDir = root) {
    this.#rootDir = rootDir;
    this.#server = http.createServer((req, res) => {
      const deps = loadDeps(this.#rootDir);
      const graph = buildOrgGraph(deps);
      if (req.url === '/api/deps') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(deps));
        return;
      }
      if (req.url === '/api/graph') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(graph));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderOrgDashboardHtml(deps, graph));
    });
  }

  async listen(port = 4860, host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(port, host, () => resolve());
    });
    const addr = this.#server.address() as AddressInfo;
    return { url: `http://${host}:${addr.port}`, port: addr.port };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const port = Number(process.env.INFRA_PORT ?? 4860);
  const srv = new OrgDashboardServer();
  const { url } = await srv.listen(port);
  console.log(`Awesome-OS Org Control Plane running at ${url}`);
}
