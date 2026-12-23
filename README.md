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

## License

Copyright 2027 AwesomeOs contributors — Licensed under the **Apache License 2.0** (`LICENSE`).
