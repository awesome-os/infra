#!/usr/bin/env node
/**
 * @file scripts/build-pages.mts
 * @description Exports the static GitHub Pages bundle for
 * `https://awesome-os.github.io/infra/` (`index.html`, `DEPS.json`, `org-graph.json`,
 * `identity.json`, `history.json`, `examples/org-health.stealify.md`).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOrgGraph, loadDeps } from '../src/deps.mts';
import { renderOrgDashboardHtml } from '../services/org-dashboard/server.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'dist', 'pages');
mkdirSync(outDir, { recursive: true });

const deps = loadDeps(root);
const graph = buildOrgGraph(deps);

writeFileSync(join(outDir, '.nojekyll'), '', 'utf8');
writeFileSync(join(outDir, 'index.html'), renderOrgDashboardHtml(deps, graph), 'utf8');
writeFileSync(join(outDir, 'DEPS.json'), readFileSync(join(root, 'DEPS.json'), 'utf8'), 'utf8');
writeFileSync(
  join(outDir, 'org-graph.json'),
  JSON.stringify({ org: deps.org, repoCount: deps.repos.length, buildOrder: graph.order, edges: graph.edges, dependents: graph.dependents, mermaid: graph.mermaid }, null, 2) + '\n',
  'utf8',
);

const staticManifests: Array<[string, string]> = [
  ['manifests/identity-registry.json', 'identity.json'],
  ['manifests/org-history-graph.json', 'history.json'],
];
for (const [srcRel, destRel] of staticManifests) {
  const srcPath = join(root, srcRel);
  if (existsSync(srcPath)) {
    writeFileSync(join(outDir, destRel), readFileSync(srcPath, 'utf8'), 'utf8');
  }
}

const notebookSrc = join(root, 'examples', 'org-health.stealify.md');
if (existsSync(notebookSrc)) {
  const examplesOut = join(outDir, 'examples');
  mkdirSync(examplesOut, { recursive: true });
  writeFileSync(join(examplesOut, 'org-health.stealify.md'), readFileSync(notebookSrc, 'utf8'), 'utf8');
}

console.log(JSON.stringify({ ok: true, outDir, repos: deps.repos.length }));
