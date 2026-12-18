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

## License

Copyright 2027 AwesomeOs contributors — Licensed under the **Apache License 2.0** (`LICENSE`).
