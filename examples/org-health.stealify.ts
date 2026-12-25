/**
 * @file examples/org-health.stealify.ts
 * @description Live self-versioned Sovereign Notebook referencing the real
 * Awesome-OS + Stealify + Dockerimages unified capability graph.
 */
import { cell, defineStealifyNotebook } from '../src/stealify-nb.mts';

export const notebook = defineStealifyNotebook({
  urn: 'urn:b8g:nb:awesome-os/org-health',
  title: 'Awesome-OS Unified Org & Capability Graph',
  triplet: '0.0.0-t83251743.3d690ff6.517cde99.0',
  git: { repo: 'awesome-os/infra', commit: '98a51f4' },
  forkedFrom: null,
  cells: [
    cell.md(
      'overview',
      [
        '## One Sovereign Source',
        '',
        'This `*.stealify.ts` file is valid TypeScript, compiles to `*.stealify.md`,',
        'emits flat depth-1 CAS modlets, and feeds the static ES `import`/`export` org graph.',
      ].join('\n'),
    ),
    cell.run('audit-identity', {
      kernel: 'node',
      capabilities: ['fs', 'clock'],
      source: 'node tools/audit-identity.mts --write',
      output: 'Repos: 80 | Avg Quality Score: 83.8/100 | By Grade: {"S":9,"A":40,"B":28,"C":3,"F":0}',
      elapsedMs: 8.04,
    }),
    cell.run('graph-integrity', {
      kernel: 'node',
      capabilities: ['fs'],
      source: 'node tools/check-graph-integrity.mts',
      output: 'Repos: 80 | Edges: 213 | Dangling: 0 | Cycles: 0 | Column inversions: 0 | Missing cross-orgs: 0',
      elapsedMs: 5.89,
    }),
    cell.run('wasi-web-parity', {
      kernel: 'b8g-web',
      target: 'web(wasm32-simd)-wasi-wasm32',
      capabilities: ['clock', 'fs', 'arena'],
      source: `// Shared zero-node:* WASI Preview 1 entrypoint\n// Node: awesome-os/cap-uv-arena | Web: awesome-os/cap-b8g-wasi-web`,
    }),
  ],
});
