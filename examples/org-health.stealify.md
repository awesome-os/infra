---
urn: urn:b8g:nb:awesome-os/org-health
title: Awesome-OS Unified Org & Capability Graph
triplet: 0.0.0-t83251743.3d690ff6.517cde99.0
git: awesome-os/infra@98a51f4
hash: sha256:987881a8860f0e4c7b8c10973767b0d8a96565e289d936c223575cee98d4a572
forkedFrom: null
---

# Awesome-OS Unified Org & Capability Graph

> **Triplet:** `0.0.0-t83251743.3d690ff6.517cde99.0` · **Git:** `awesome-os/infra@98a51f4` · **Hash:** `987881a8860f`

## One Sovereign Source

This `*.stealify.ts` file is valid TypeScript, compiles to `*.stealify.md`,
emits flat depth-1 CAS modlets, and feeds the static ES `import`/`export` org graph.

<!-- stealify cell=audit-identity kernel=node hash=906b2606d7e8 caps=fs,clock ms=8.04 -->
```ts cell=audit-identity kernel=node hash=906b2606d7e8 caps=fs,clock ms=8.04
node tools/audit-identity.mts --write
```

<details><summary>Output</summary>

```text
Repos: 80 | Avg Quality Score: 83.8/100 | By Grade: {"S":9,"A":40,"B":28,"C":3,"F":0}
```

</details>

<!-- stealify cell=graph-integrity kernel=node hash=c5adf052c8f0 caps=fs ms=5.89 -->
```ts cell=graph-integrity kernel=node hash=c5adf052c8f0 caps=fs ms=5.89
node tools/check-graph-integrity.mts
```

<details><summary>Output</summary>

```text
Repos: 80 | Edges: 213 | Dangling: 0 | Cycles: 0 | Column inversions: 0 | Missing cross-orgs: 0
```

</details>

<!-- stealify cell=wasi-web-parity kernel=b8g-web hash=e6e79b498e73 target=web(wasm32-simd)-wasi-wasm32 caps=clock,fs,arena -->
```ts cell=wasi-web-parity kernel=b8g-web hash=e6e79b498e73 target=web(wasm32-simd)-wasi-wasm32 caps=clock,fs,arena
// Shared zero-node:* WASI Preview 1 entrypoint
// Node: awesome-os/cap-uv-arena | Web: awesome-os/cap-b8g-wasi-web
```
