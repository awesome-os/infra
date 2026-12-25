import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  cell,
  compileNotebookToMarkdown,
  defineStealifyNotebook,
  emitDepth1Modlet,
  extractStaticGraph,
} from '../src/stealify-nb.mts';

test('defineStealifyNotebook computes deterministic hashes and compiles to .stealify.md + depth-1 modlet', () => {
  const nb = defineStealifyNotebook({
    urn: 'urn:b8g:nb:awesome-os/org-health',
    title: 'Awesome-OS Live Org Graph',
    triplet: '0.0.0-t83251743.3d690ff6.517cde99.0',
    git: { repo: 'awesome-os/infra', commit: '98a51f4' },
    forkedFrom: {
      urn: 'urn:b8g:nb:awesome-os/base',
      commit: '1111111',
      hash: 'abcdef0123456789',
    },
    cells: [
      cell.md('intro', 'One sovereign source for docs, code, and verification.'),
      cell.run('check', {
        kernel: 'wasi',
        target: 'web(wasm32-simd)-wasi-wasm32',
        capabilities: ['clock', 'fs'],
        source: 'console.log("hi");',
        output: 'hi',
        elapsedMs: 1.2,
      }),
    ],
  });

  assert.equal(nb.abi, '83251743');
  assert.equal(nb.hash.length, 64);

  const md = compileNotebookToMarkdown(nb);
  assert.ok(md.includes('urn: urn:b8g:nb:awesome-os/org-health'));
  assert.ok(md.includes('kernel=wasi'));
  assert.ok(md.includes('forkedFrom: urn:b8g:nb:awesome-os/base@1111111#abcdef012345'));
  assert.ok(md.includes('hi'));

  const dir = mkdtempSync(join(tmpdir(), 'stealify-modlet-'));
  try {
    const res = emitDepth1Modlet(nb, dir);
    assert.equal(res.baseName, 'org-health.stealify.83251743.3d690ff6.517cde99');
    assert.equal(res.files.length, 2);
    for (const f of res.files) assert.ok(existsSync(f));
    const manifest = JSON.parse(readFileSync(res.files[1], 'utf8')) as { depth: number; cells: unknown[] };
    assert.equal(manifest.depth, 1);
    assert.equal(manifest.cells.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractStaticGraph resolves real ES imports, exports, and flags unresolved specifiers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stealify-graph-'));
  try {
    writeFileSync(join(dir, 'core.mts'), 'export function ping() { return 1; }\nexport const VERSION = 1;\n');
    writeFileSync(
      join(dir, 'demo.stealify.ts'),
      "import { ping } from './core.mts';\nimport { ghost } from './missing.mts';\nexport const out = ping();\n",
    );
    const graph = extractStaticGraph(dir);
    assert.equal(graph.fileCount, 2);
    assert.equal(graph.edgeCount, 1);
    assert.equal(graph.symbolCount, 3);
    assert.equal(graph.edges[0].from, 'demo.stealify.ts');
    assert.equal(graph.edges[0].to, 'core.mts');
    assert.equal(graph.unresolved.length, 1);
    assert.equal(graph.unresolved[0].specifier, './missing.mts');
    const nbNode = graph.files.find((f) => f.path === 'demo.stealify.ts');
    assert.equal(nbNode?.isNotebook, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractStaticGraph ignores comments and template literals and resolves .json imports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stealify-graph-fp-'));
  try {
    writeFileSync(join(dir, 'meta.json'), '{"ok":true}\n');
    writeFileSync(
      join(dir, 'sample.mts'),
      [
        "import data from './meta.json' with { type: 'json' };",
        "// import { fake } from './nope.mts'",
        "/* export { fake } from './nope-block.mts' */",
        'const tpl = `import { fake } from \'./nope.mts\'`;',
        'export const result = { data, tpl };',
        '',
      ].join('\n'),
    );
    const graph = extractStaticGraph(dir);
    assert.equal(graph.fileCount, 1);
    assert.equal(graph.edgeCount, 1);
    assert.equal(graph.edges[0].from, 'sample.mts');
    assert.equal(graph.edges[0].to, 'meta.json');
    assert.equal(graph.edges[0].specifier, './meta.json');
    assert.equal(graph.unresolved.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
