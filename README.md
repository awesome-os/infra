# Awesome-OS Infra (`awesome-os/infra`)

Chromium-style **Org Control Plane** linking and tracking all **16+ Awesome-OS Capability repositories** via `DEPS.json`, **SemVer-Triplet** ABI/signature/impl drift detection, topological dependency DAG (`org-graph.json`), `osmium-sync` CLI, and a live visual Org Dashboard.

## Commands

```powershell
# Generate & verify org-graph.json DAG
npm run graph

# Audit all local capability repos (Apache 2.0 2027, manifests, triplet drift)
npm run audit

# Roll DEPS.json commits & triplets from local checkouts
npm run roll

# Sync / clone all 16 repos into a workspace
node tools/osmium-sync.mts sync

# Launch the interactive Org Control Plane UI (http://127.0.0.1:4860)
npm run dashboard

# Run tests
npm test
```

## Design Foundations: Minimalism (MDL) & Verifiable Swarms (SMAT)

Awesome-OS org control plane is grounded in two complementary principles: **Kolmogorov / Minimum Description Length (MDL)** (Shaw et al., Google DeepMind) and **Self-Recruiting Agent Collectives** (SMAT, Microsoft Research, SMT-COMP 2026).

- **Minimal state & drift encoding (MDL)** — `DEPS.json`, `manifests/dll-versions.json`, and **SemVer-Triplets** (`0.0.0-t<abi8>.<sig8>.<impl8>.0`) compress the ABI, signature, and implementation state of 85+ repositories into compact, deterministic digests with zero redundant metadata.
- **Decentralized, byte-for-byte verification (SMAT)** — `scripts/sync-releases.mts` and the topological DAG (`org-graph.json`) allow self-recruiting agents to independently resolve, sync, and verify binary releases and DLL versions byte-for-byte across the entire fleet with zero central bottleneck.

## Unified WASI / B8G Entrypoint Architecture

- **`cap-uv-arena`** (active, `773c409`) — Completed WASI Preview 1 unified entrypoint, standalone C11 shim, and capability-gated `stealify-b8g.node` loader interface (native OS `io_uring`/IOCP addon compilation is Phase 2).
- **`cap-b8g-wasi-web`** (planned downstream consumer of `cap-uv-arena`) — Not yet registered as a live `DEPS.json` `repos[]` node until the GitHub repository and Pages portal exist (to avoid breaking `check:404`, `osmium-sync roll/sync`, and dashboard GitHub links).
- **Target Tuple Schema** — `platform(compileroptimizertarget)-os-arch` (aligned with `defaultProfile` entries such as `x86_64-v3-b8g_v1@dispatch`).

## Osmium Content Shell Stack

Chromium-analog layering for rendering and hosting surfaces inside Awesome-OS:

| Layer | Awesome-OS Component | Chromium Analog |
| --- | --- | --- |
| Shell host | `Osmium` | `content_shell` |
| UI framework & registry | `react-native-ugdf` + `UI_ELEMENT_REGISTRY` + portable `customElements` | Views / Aura / React |
| Graphics & layout | `cap-skia` / `cap-dawn` / `dom-css` | Skia / Dawn / Viz |
| Embedded legacy browser | `sectium-shell` (`SectiumSurface`, `osmium-sectium-surface`, `urn:b8g:ui:sectium-surface`, `b8g-sectium-v1`) | Legacy browser mounted *as an Osmium element* |

## Continuous Alignment Loop

1. **Audit** — Inspect repo state, manifests, triplets, and live CI status across the fleet.
2. **Identify Honest Gaps** — Surface real drift, missing wiring, unverified claims, or broken links without padding.
3. **Execute Small Wave** — Land focused, minimal changes that close one coherent set of gaps.
4. **Verify Live CI & Static Graph** — Run tests, `check-graph-integrity.mts`, and confirm green checks after push.
5. **Self-Review & Tooling Optimization** — Review diffs and tighten scripts/checks so the next wave is faster and safer.

## License

Copyright 2027 AwesomeOs contributors — Licensed under the **Apache License 2.0** (`LICENSE`).
