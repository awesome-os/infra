#!/usr/bin/env node
/**
 * @file services/org-dashboard/server.mts
 * @description Zero-dependency **Awesome-OS Org Control Plane** web UI showing
 * all 23 capability repos, interactive zoomable SVG dependency DAG, live search
 * & layer filtering, live GitHub Actions badge links, SemVer-Triplet versions,
 * and JSON endpoints (`/`, `/api/deps`, `/api/graph`).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOrgGraph, loadDeps, type DepRepoEntry, type DepsManifest, type OrgGraph, type OrgLayer } from '../../src/deps.mts';
import { createPosixStorageAdapter, posixExistsSync, posixReadTextSync } from '../../src/storage-adapter-posix.mts';
import type { StoragePort } from '../../src/storage-port.mts';

interface IdentityEntrySummary {
  name: string;
  repo: string;
  urn: string;
  grade: string;
  qualityScore: number;
}

interface LedgerSummary {
  releases: {
    present: boolean;
    repoCount: number;
    totalReleases: number;
    totalAssets: number;
    updatedAt: string | null;
  };
  dlls: {
    present: boolean;
    entryCount: number;
    sourceCount: number;
    platformCount: number;
    updatedAt: string | null;
  };
  mirrors: {
    present: boolean;
    items: Array<{ id: string; label: string; baseUrl: string; status: string }>;
  };
  identity: {
    present: boolean;
    repoCount: number;
    averageScore: number;
    byGrade: Record<string, number>;
    byOrg: Record<string, number>;
    byName: Record<string, IdentityEntrySummary>;
  };
  history: {
    present: boolean;
    awesomeOs: { total: number; active: number; archived: number };
    stealify: { sampled: number; active2026: number; legacyPre2026: number; archived: number };
    dockerimages: { tracked: number; baseImages: number; stacks: number };
  };
}

function readJsonFileSafe<T>(filePath: string): T | null {
  if (!posixExistsSync(filePath)) return null;
  try {
    return JSON.parse(posixReadTextSync(filePath)) as T;
  } catch {
    return null;
  }
}

function loadLedgerSummary(rootDir: string): LedgerSummary {
  const releasesRaw = readJsonFileSafe<{
    repoCount?: number;
    totalReleases?: number;
    totalAssets?: number;
    updatedAt?: string;
    repos?: unknown[];
  }>(join(rootDir, 'manifests', 'releases.json'));

  const dllsRaw = readJsonFileSafe<{
    entries?: Array<{ platform?: string }>;
    sources?: Record<string, unknown>;
    updatedAt?: string;
  }>(join(rootDir, 'manifests', 'dll-versions.json'));

  const mirrorsRaw = readJsonFileSafe<{
    mirrors?: Array<{ id: string; label: string; baseUrl: string; status: string }>;
  }>(join(rootDir, 'manifests', 'mirrors.json'));

  const identityRaw = readJsonFileSafe<{
    totals?: {
      repos?: number;
      averageScore?: number;
      byOrg?: Record<string, number>;
      byGrade?: Record<string, number>;
    };
    entries?: Array<{
      name?: string;
      repo?: string;
      urn?: string;
      grade?: string;
      qualityScore?: number;
    }>;
  }>(join(rootDir, 'manifests', 'identity-registry.json'));

  const historyRaw = readJsonFileSafe<{
    totals?: {
      awesomeOs?: { total?: number; active?: number; archived?: number };
      stealify?: { sampled?: number; active2026?: number; legacyPre2026?: number; archived?: number };
      dockerimages?: { tracked?: number; baseImages?: number; stacks?: number };
    };
  }>(join(rootDir, 'manifests', 'org-history-graph.json'));

  const platforms = new Set<string>();
  for (const e of dllsRaw?.entries ?? []) {
    if (e.platform) platforms.add(e.platform);
  }

  const identityByName: Record<string, IdentityEntrySummary> = {};
  for (const e of identityRaw?.entries ?? []) {
    if (!e.name || !e.urn) continue;
    const summary: IdentityEntrySummary = {
      name: e.name,
      repo: e.repo ?? e.name,
      urn: e.urn,
      grade: e.grade ?? '?',
      qualityScore: e.qualityScore ?? 0,
    };
    identityByName[e.name] = summary;
    if (e.repo) identityByName[e.repo] = summary;
  }

  return {
    releases: {
      present: Boolean(releasesRaw),
      repoCount: releasesRaw?.repoCount ?? releasesRaw?.repos?.length ?? 0,
      totalReleases: releasesRaw?.totalReleases ?? 0,
      totalAssets: releasesRaw?.totalAssets ?? 0,
      updatedAt: releasesRaw?.updatedAt ?? null,
    },
    dlls: {
      present: Boolean(dllsRaw),
      entryCount: dllsRaw?.entries?.length ?? 0,
      sourceCount: Object.keys(dllsRaw?.sources ?? {}).length,
      platformCount: platforms.size,
      updatedAt: dllsRaw?.updatedAt ?? null,
    },
    mirrors: {
      present: Boolean(mirrorsRaw?.mirrors?.length),
      items: mirrorsRaw?.mirrors ?? [],
    },
    identity: {
      present: Boolean(identityRaw),
      repoCount: identityRaw?.totals?.repos ?? identityRaw?.entries?.length ?? 0,
      averageScore: identityRaw?.totals?.averageScore ?? 0,
      byGrade: identityRaw?.totals?.byGrade ?? {},
      byOrg: identityRaw?.totals?.byOrg ?? {},
      byName: identityByName,
    },
    history: {
      present: Boolean(historyRaw),
      awesomeOs: {
        total: historyRaw?.totals?.awesomeOs?.total ?? 0,
        active: historyRaw?.totals?.awesomeOs?.active ?? 0,
        archived: historyRaw?.totals?.awesomeOs?.archived ?? 0,
      },
      stealify: {
        sampled: historyRaw?.totals?.stealify?.sampled ?? 0,
        active2026: historyRaw?.totals?.stealify?.active2026 ?? 0,
        legacyPre2026: historyRaw?.totals?.stealify?.legacyPre2026 ?? 0,
        archived: historyRaw?.totals?.stealify?.archived ?? 0,
      },
      dockerimages: {
        tracked: historyRaw?.totals?.dockerimages?.tracked ?? 0,
        baseImages: historyRaw?.totals?.dockerimages?.baseImages ?? 0,
        stacks: historyRaw?.totals?.dockerimages?.stacks ?? 0,
      },
    },
  };
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const LAYER_ORDER: OrgLayer[] = [
  'org',
  'toolchain',
  'boot',
  'kernel',
  'capability',
  'service',
  'edition',
  'distro',
];

const LAYER_COLORS: Record<OrgLayer, string> = {
  org: '#64748b',
  toolchain: '#8b5cf6',
  boot: '#f59e0b',
  kernel: '#ef4444',
  capability: '#0ea5e9',
  service: '#14b8a6',
  edition: '#10b981',
  distro: '#ec4899',
};

interface DagNodePos {
  repo: DepRepoEntry;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
}

function getRepoOrg(repo: DepRepoEntry, defaultOrg: string): string {
  return repo.repo.includes('/') ? repo.repo.split('/')[0] : defaultOrg;
}

function isExternalOrg(repo: DepRepoEntry, defaultOrg: string): boolean {
  const org = getRepoOrg(repo, defaultOrg);
  return org !== 'awesome-os' && org !== defaultOrg;
}

function computeLayeredDagLayout(deps: DepsManifest): {
  nodes: DagNodePos[];
  headers: Array<{ label: string; x: number; layer: OrgLayer }>;
  width: number;
  height: number;
} {
  const nodeW = 224;
  const nodeH = 44;
  const colGap = 58;
  const rowGap = 14;
  const padX = 36;
  const padTop = 60;
  const padBottom = 40;
  const maxNodesPerCol = 11;

  const byName = new Map(deps.repos.map((r) => [r.name, r]));
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();

  function getDepth(name: string): number {
    if (depthMemo.has(name)) return depthMemo.get(name)!;
    if (visiting.has(name)) return 0; // Cycle guard
    visiting.add(name);
    const repo = byName.get(name);
    const validDeps = repo ? repo.dependsOn.filter((d) => byName.has(d)) : [];
    const d = validDeps.length === 0 ? 0 : 1 + Math.max(...validDeps.map(getDepth));
    visiting.delete(name);
    depthMemo.set(name, d);
    return d;
  }

  const byDepth = new Map<number, DepRepoEntry[]>();
  for (const r of deps.repos) {
    const d = getDepth(r.name);
    let bucket = byDepth.get(d);
    if (!bucket) {
      bucket = [];
      byDepth.set(d, bucket);
    }
    bucket.push(r);
  }

  const layerRank = (l: OrgLayer) => {
    const idx = LAYER_ORDER.indexOf(l);
    return idx === -1 ? LAYER_ORDER.length : idx;
  };

  const dominantLayer = (items: DepRepoEntry[]): OrgLayer => {
    const counts = new Map<OrgLayer, number>();
    for (const r of items) counts.set(r.layer, (counts.get(r.layer) ?? 0) + 1);
    let best: OrgLayer = items[0]?.layer ?? 'capability';
    let bestCount = -1;
    for (const [l, c] of counts) {
      if (c > bestCount) {
        best = l;
        bestCount = c;
      }
    }
    return best;
  };

  // True left-to-right topological columns: every upstream dep strictly sits left of every dependent.
  // Large depth buckets are split into balanced consecutive sub-columns (no intra-depth edges exist).
  const sortedDepths = Array.from(byDepth.keys()).sort((a, b) => a - b);
  const columns: Array<{ depth: number; layer: OrgLayer; label: string; items: DepRepoEntry[] }> = [];

  for (const d of sortedDepths) {
    const items = (byDepth.get(d) ?? []).sort((a, b) => {
      const lr = layerRank(a.layer) - layerRank(b.layer);
      if (lr !== 0) return lr;
      const ea = isExternalOrg(a, deps.org) ? 1 : 0;
      const eb = isExternalOrg(b, deps.org) ? 1 : 0;
      if (ea !== eb) return ea - eb;
      return a.name.localeCompare(b.name);
    });
    if (items.length === 0) continue;

    if (items.length > maxNodesPerCol) {
      const numSubCols = Math.ceil(items.length / maxNodesPerCol);
      const chunkSize = Math.ceil(items.length / numSubCols);
      for (let si = 0; si < numSubCols; si++) {
        const chunk = items.slice(si * chunkSize, (si + 1) * chunkSize);
        if (chunk.length === 0) continue;
        columns.push({
          depth: d,
          layer: dominantLayer(chunk),
          label: `DEPTH ${d} (${si + 1}/${numSubCols})`,
          items: chunk,
        });
      }
    } else {
      columns.push({
        depth: d,
        layer: dominantLayer(items),
        label: `DEPTH ${d}`,
        items,
      });
    }
  }

  const maxRows = Math.max(1, ...columns.map((c) => c.items.length));
  const contentH = maxRows * nodeH + (maxRows - 1) * rowGap;
  const width = padX * 2 + columns.length * nodeW + Math.max(0, columns.length - 1) * colGap;
  const height = padTop + contentH + padBottom;

  const nodes: DagNodePos[] = [];
  const headers: Array<{ label: string; x: number; layer: OrgLayer }> = [];

  columns.forEach((col, ci) => {
    const x = padX + ci * (nodeW + colGap);
    headers.push({ label: col.label, x: x + nodeW / 2, layer: col.layer });
    const colH = col.items.length * nodeH + (col.items.length - 1) * rowGap;
    const startY = padTop + Math.round((contentH - colH) / 2);
    col.items.forEach((repo, ri) => {
      nodes.push({
        repo,
        x,
        y: startY + ri * (nodeH + rowGap),
        w: nodeW,
        h: nodeH,
        depth: col.depth,
      });
    });
  });

  return { nodes, headers, width, height };
}

export function renderOrgDashboardHtml(
  deps: DepsManifest,
  graph: OrgGraph,
  ledger: LedgerSummary = loadLedgerSummary(root),
): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const layout = computeLayeredDagLayout(deps);
  const posByName = new Map(layout.nodes.map((n) => [n.repo.name, n]));

  const svgHeaders = layout.headers
    .map(
      (h) =>
        `<text x="${h.x}" y="26" text-anchor="middle" class="dag-col-hdr" fill="${LAYER_COLORS[h.layer]}">${esc(h.label)}</text>`,
    )
    .join('\n      ');

  const svgEdges = graph.edges
    .map((e) => {
      const a = posByName.get(e.from);
      const b = posByName.get(e.to);
      if (!a || !b) return '';
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const dx = Math.max(24, (x2 - x1) * 0.45);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      return `<path class="dag-edge" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${d}" />`;
    })
    .filter(Boolean)
    .join('\n      ');

  const svgNodes = layout.nodes
    .map((n) => {
      const color = LAYER_COLORS[n.repo.layer];
      const org = getRepoOrg(n.repo, deps.org);
      const external = isExternalOrg(n.repo, deps.org);
      const orgPillLabel = org.length > 12 ? `${org.slice(0, 11)}…` : org;
      const pillW = Math.min(88, orgPillLabel.length * 5.6 + 12);
      const maxChars = external ? Math.max(12, Math.floor((n.w - pillW - 24) / 7.0)) : 28;
      const label = n.repo.name.length > maxChars ? `${n.repo.name.slice(0, maxChars - 1)}…` : n.repo.name;
      const orgPill = external
        ? `\n        <rect class="org-pill-bg" x="${n.w - pillW - 6}" y="6" width="${pillW}" height="15" rx="7" ry="7" />\n        <text x="${n.w - pillW / 2 - 6}" y="16.5" text-anchor="middle" class="org-pill-txt">${esc(orgPillLabel)}</text>`
        : '';
      const idEntry = ledger.identity.byName[n.repo.name] ?? ledger.identity.byName[n.repo.repo];
      const idTooltip = idEntry ? ` | grade ${idEntry.grade} (${idEntry.qualityScore}/100) | ${idEntry.urn}` : '';
      return `<g class="dag-node${external ? ' external-org' : ''}" data-repo="${esc(n.repo.name)}" data-layer="${esc(n.repo.layer)}" data-org="${esc(org)}" data-depth="${n.depth}" transform="translate(${n.x},${n.y})">
        <rect class="node-bg" width="${n.w}" height="${n.h}" rx="7" ry="7" />
        <rect class="node-accent" width="5" height="${n.h}" rx="2" fill="${color}" />${orgPill}
        <text x="13" y="18" class="node-title">${esc(label)}</text>
        <text x="13" y="34" class="node-sub">${esc(n.repo.layer)} · d${n.depth} · ${esc(n.repo.commit)}</text>
        <title>${esc(n.repo.repo)} (${esc(n.repo.layer)}, depth ${n.depth}) — ${esc(n.repo.version)}${esc(idTooltip)}${n.repo.notes ? ` | ${esc(n.repo.notes)}` : ''}</title>
      </g>`;
    })
    .join('\n      ');

  const rows = deps.repos
    .map((r) => {
      const downstream = graph.dependents[r.name] ?? [];
      const org = getRepoOrg(r, deps.org);
      const external = isExternalOrg(r, deps.org);
      const idEntry = ledger.identity.byName[r.name] ?? ledger.identity.byName[r.repo];
      const gradeBadge = idEntry
        ? ` <osmium-status-badge class="grade-badge grade-${esc(idEntry.grade)}" data-urn="urn:b8g:ui:status-badge" kind="grade" tone="${esc(idEntry.grade)}" title="Quality Score: ${idEntry.qualityScore}/100 · URN: ${esc(idEntry.urn)}">${esc(idEntry.grade)}</osmium-status-badge>`
        : '';
      const urnLine = idEntry
        ? `\n          <div class="urn-id" title="Unified Identity URN (Quality ${idEntry.qualityScore}/100)">${esc(idEntry.urn)}</div>`
        : '';
      const searchBlob = [
        r.name,
        r.repo,
        org,
        r.capabilityId,
        r.layer,
        r.commit,
        r.version,
        idEntry?.urn ?? '',
        idEntry ? `grade:${idEntry.grade}` : '',
        ...r.dependsOn,
        ...downstream,
      ]
        .join(' ')
        .toLowerCase();
      return `<tr data-name="${esc(r.name)}" data-layer="${esc(r.layer)}" data-org="${esc(org)}" data-search="${esc(searchBlob)}">
        <td>
          <a href="https://github.com/${esc(r.repo)}" target="_blank" rel="noopener">${esc(r.name)}</a>${external ? ` <osmium-status-badge class="org-badge" data-urn="urn:b8g:ui:status-badge" kind="org" tone="external" title="Cross-org repository: ${esc(org)}">${esc(org)}</osmium-status-badge>` : ''}${gradeBadge}
          <div class="cap-id">${esc(r.capabilityId)}</div>${urnLine}${r.notes ? `\n          <div class="cap-id" title="${esc(r.notes)}">${esc(r.notes)}</div>` : ''}
        </td>
        <td><osmium-status-badge class="badge layer-${esc(r.layer)}" data-urn="urn:b8g:ui:status-badge" kind="layer" tone="${esc(r.layer)}">${esc(r.layer)}</osmium-status-badge></td>
        <td>
          <a class="actions-badge" href="https://github.com/${esc(r.repo)}/actions" target="_blank" rel="noopener" title="View GitHub Actions workflows for ${esc(r.repo)}">
            <span class="ab-k">Actions</span><span class="ab-v">CI ↗</span>
          </a>
        </td>
        <td class="mono">${esc(r.version)}</td>
        <td class="mono"><a class="commit-link" href="https://github.com/${esc(r.repo)}/commit/${esc(r.commit)}" target="_blank" rel="noopener">${esc(r.commit)}</a></td>
        <td class="mono">${esc(r.dependsOn.join(', ') || '—')}</td>
        <td class="mono">${esc(downstream.join(', ') || '—')}</td>
      </tr>`;
    })
    .join('\n');

  const layerOptions = LAYER_ORDER.map((l) => `<option value="${l}">${l}</option>`).join('');

  const mirrorPills = ledger.mirrors.items.length
    ? ledger.mirrors.items
        .map(
          (m) =>
            `<osmium-status-badge class="mirror-pill status-${esc(m.status)}" data-urn="urn:b8g:ui:status-badge" kind="mirror" tone="${esc(m.status)}" title="${esc(m.label)} (${esc(m.baseUrl)})">${esc(m.id)} · ${esc(m.status)}</osmium-status-badge>`,
        )
        .join('')
    : '<span class="sub">No mirror registry loaded</span>';

  const releasesUpdated = ledger.releases.updatedAt ? ledger.releases.updatedAt.slice(0, 10) : '—';
  const dllsUpdated = ledger.dlls.updatedAt ? ledger.dlls.updatedAt.slice(0, 10) : '—';

  const gradeOrder = ['S', 'A', 'B', 'C', 'F'];
  const gradePills = ledger.identity.present
    ? gradeOrder
        .map(
          (g) =>
            `<osmium-status-badge class="grade-pill grade-${g}" data-urn="urn:b8g:ui:status-badge" kind="grade" tone="${g}" title="Repositories with grade ${g}">${g}:${ledger.identity.byGrade[g] ?? 0}</osmium-status-badge>`,
        )
        .join('')
    : '<span class="sub">No identity registry loaded</span>';
  const orgCountsText = ledger.identity.present
    ? Object.entries(ledger.identity.byOrg)
        .map(([org, count]) => `${org}: ${count}`)
        .join(' · ')
    : 'manifests/identity-registry.json not found';

  const graphClientData = JSON.stringify({
    edges: graph.edges,
    repos: deps.repos.map((r) => ({
      name: r.name,
      repo: r.repo,
      org: getRepoOrg(r, deps.org),
      external: isExternalOrg(r, deps.org),
      layer: r.layer,
      version: r.version,
      commit: r.commit,
      dependsOn: r.dependsOn,
      dependents: graph.dependents[r.name] ?? [],
    })),
  }).replace(/<\//g, '<\\/');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Awesome-OS Infra — Org Control Plane</title>
<style>
  :root {
    --osm-bg: #0f172a;
    --osm-surface: #1e293b;
    --osm-surface-deep: #0b1220;
    --osm-border: #334155;
    --osm-text: #e2e8f0;
    --osm-text-strong: #f8fafc;
    --osm-muted: #94a3b8;
    --osm-accent: #38bdf8;
    --osm-ok: #10b981;
    --osm-warn: #f59e0b;
    --osm-bad: #ef4444;
    --osm-purple: #a855f7;
    --osm-mono: ui-monospace, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--osm-bg); color: var(--osm-text); font-family: system-ui, -apple-system, sans-serif; padding: 24px 28px; }
  osmium-metric-card, osmium-status-badge, osmium-target-chip { box-sizing: border-box; }
  osmium-metric-card { display: block; background: var(--osm-surface); border: 1px solid var(--osm-border); border-radius: 10px; padding: 12px 16px; min-width: 0; }
  osmium-status-badge { display: inline-block; vertical-align: middle; }
  osmium-target-chip { display: inline-block; padding: 3px 9px; border-radius: 999px; font-family: var(--osm-mono); border: 1px solid var(--osm-border); color: var(--osm-text); background: rgba(148, 163, 184, 0.12); }
  osmium-target-chip[tone="sky"] { background: rgba(14, 165, 233, 0.16); border-color: rgba(14, 165, 233, 0.4); color: #7dd3fc; }
  osmium-target-chip[tone="violet"] { background: rgba(139, 92, 246, 0.16); border-color: rgba(139, 92, 246, 0.4); color: #c4b5fd; }
  osmium-target-chip[tone="emerald"] { background: rgba(16, 185, 129, 0.16); border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }
  osmium-target-chip[tone="amber"] { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.4); color: #fcd34d; }
  .arch-matrix { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 14px; margin-bottom: 10px; border: 1px solid rgba(148, 163, 184, 0.2); border-radius: 10px; background: rgba(15, 23, 42, 0.55); font-size: 12px; }
  .arch-matrix strong { color: var(--osm-text); margin-right: 4px; }
  .arch-matrix-tuple { margin-left: auto; color: var(--osm-muted); font-family: var(--osm-mono); font-size: 11px; }
  .wrap { max-width: 1440px; margin: 0 auto; }
  .hdr { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; margin-bottom: 18px; }
  h1 { font-size: 22px; margin-bottom: 4px; color: #38bdf8; }
  .sub { color: #94a3b8; font-size: 13px; }
  .nav a { color: #38bdf8; text-decoration: none; font-weight: 700; margin-left: 16px; font-size: 13px; }
  .nav a:hover { text-decoration: underline; }

  .dag-card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; margin-bottom: 20px; overflow: hidden; }
  .dag-toolbar {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px;
    padding: 10px 14px; background: #0b1220; border-bottom: 1px solid #334155;
  }
  .dag-title { font-size: 13px; font-weight: 700; color: #f8fafc; }
  .dag-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .dag-btn {
    padding: 5px 10px; border-radius: 6px; border: 1px solid #334155; background: #1e293b;
    color: #e2e8f0; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .dag-btn:hover { border-color: #38bdf8; color: #38bdf8; }
  .zoom-pill { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: #94a3b8; min-width: 44px; text-align: center; }
  .dag-info {
    padding: 8px 14px; background: #111c33; border-bottom: 1px solid #1e293b;
    font-size: 12px; color: #94a3b8; display: flex; flex-wrap: wrap; gap: 14px; align-items: center;
  }
  .dag-info strong { color: #f8fafc; }
  .legend-dot { display: inline-block; width: 9px; height: 9px; border-radius: 99px; margin-right: 4px; vertical-align: middle; }
  .dag-stage { position: relative; width: 100%; height: 540px; overflow: hidden; cursor: grab; background: radial-gradient(circle at 50% 0%, #162238 0%, #0b1220 100%); }
  .dag-stage.dragging { cursor: grabbing; }
  #dag-svg { width: 100%; height: 100%; display: block; user-select: none; }
  .dag-col-hdr { font-size: 10px; font-weight: 800; letter-spacing: 0.08em; }
  .dag-edge { fill: none; stroke: #475569; stroke-width: 1.3; stroke-opacity: 0.45; transition: stroke 0.15s, stroke-opacity 0.15s, stroke-width 0.15s; }
  .dag-edge.dim { stroke-opacity: 0.07; }
  .dag-edge.up { stroke: #f59e0b; stroke-width: 2.3; stroke-opacity: 0.95; }
  .dag-edge.down { stroke: #10b981; stroke-width: 2.3; stroke-opacity: 0.95; }
  .dag-node { cursor: pointer; transition: opacity 0.15s; }
  .dag-node .node-bg { fill: #1e293b; stroke: #334155; stroke-width: 1.2; }
  .dag-node.external-org .node-bg { stroke: #a78bfa; stroke-width: 1.5; stroke-dasharray: 4 2; }
  .dag-node:hover .node-bg { stroke: #38bdf8; fill: #24344d; }
  .dag-node.dim { opacity: 0.18; }
  .dag-node.selected .node-bg { stroke: #38bdf8; stroke-width: 2.4; fill: #16324f; stroke-dasharray: none; }
  .dag-node.up .node-bg { stroke: #f59e0b; stroke-width: 1.8; stroke-dasharray: none; }
  .dag-node.down .node-bg { stroke: #10b981; stroke-width: 1.8; stroke-dasharray: none; }
  .node-title { fill: #f8fafc; font-size: 11.5px; font-weight: 700; font-family: ui-monospace, Consolas, monospace; }
  .node-sub { fill: #94a3b8; font-size: 9.5px; font-family: ui-monospace, Consolas, monospace; }
  .org-pill-bg { fill: rgba(139, 92, 246, 0.22); stroke: #a78bfa; stroke-width: 0.8; }
  .org-pill-txt { fill: #ddd6fe; font-size: 8.5px; font-weight: 700; font-family: ui-monospace, Consolas, monospace; }
  .org-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 99px; font-size: 10px; font-weight: 700; font-family: ui-monospace, Consolas, monospace; background: rgba(139, 92, 246, 0.18); border: 1px solid #a78bfa; color: #ddd6fe; vertical-align: middle; }

  .filter-bar {
    display: grid; grid-template-columns: 1.6fr 200px auto auto; gap: 10px; align-items: center;
    margin-bottom: 12px;
  }
  .filter-bar input, .filter-bar select, .filter-bar button {
    padding: 9px 12px; border-radius: 8px; border: 1px solid #334155;
    background: #1e293b; color: #f8fafc; font-size: 13px; outline: none;
  }
  .filter-bar input:focus, .filter-bar select:focus { border-color: #38bdf8; }
  .filter-bar button { background: #0284c7; border-color: #38bdf8; font-weight: 700; cursor: pointer; }
  .repo-count { font-size: 12px; color: #94a3b8; text-align: right; white-space: nowrap; }

  .table-wrap { overflow-x: auto; border-radius: 10px; border: 1px solid #334155; }
  table { width: 100%; border-collapse: collapse; background: #1e293b; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #334155; font-size: 13px; vertical-align: top; }
  th { background: #0b1220; color: #94a3b8; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
  tr:hover td { background: #243247; }
  tr.selected-row td { background: #16324f; }
  a { color: #38bdf8; text-decoration: none; font-weight: 700; }
  a:hover { text-decoration: underline; }
  .cap-id { font-size: 11px; color: #64748b; font-family: ui-monospace, Consolas, monospace; margin-top: 2px; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #cbd5e1; }
  .commit-link { color: #cbd5e1; font-weight: 600; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 11px; font-weight: 700; background: #334155; color: #f8fafc; }
  .layer-org { background: #475569; }
  .layer-toolchain { background: #7c3aed; }
  .layer-boot { background: #d97706; }
  .layer-kernel { background: #dc2626; }
  .layer-capability { background: #0284c7; }
  .layer-edition { background: #059669; }
  .layer-distro { background: #db2777; }

  .actions-badge {
    display: inline-flex; align-items: center; border-radius: 5px; overflow: hidden;
    font-family: ui-monospace, Consolas, monospace; font-size: 11px; font-weight: 700;
    border: 1px solid #334155; text-decoration: none !important; white-space: nowrap;
  }
  .actions-badge .ab-k { background: #0b1220; color: #cbd5e1; padding: 2px 6px; }
  .actions-badge .ab-v { background: #15803d; color: #f0fdf4; padding: 2px 7px; }
  .actions-badge:hover .ab-v { background: #16a34a; }

  .ledger-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-bottom: 12px; }
  .ledger-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-bottom: 18px; }
  .ledger-card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 12px 16px; min-width: 0; }
  .ledger-card-hdr { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 6px; min-width: 0; flex-wrap: nowrap; }
  .ledger-card-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #94a3b8; font-weight: 700; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ledger-api-link { font-size: 11px; font-family: ui-monospace, Consolas, monospace; color: #38bdf8; flex-shrink: 0; white-space: nowrap; }
  .ledger-metric { font-size: 20px; font-weight: 800; color: #f8fafc; margin-bottom: 3px; }
  .ledger-meta { font-size: 12px; color: #94a3b8; }
  .mirror-pills, .grade-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; margin-bottom: 4px; }
  .mirror-pill, .grade-pill { font-family: ui-monospace, Consolas, monospace; font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 99px; border: 1px solid #334155; background: #0b1220; color: #e2e8f0; }
  .mirror-pill.status-primary { border-color: #10b981; color: #6ee7b7; }
  .mirror-pill.status-mirror { border-color: #0ea5e9; color: #7dd3fc; }
  .mirror-pill.status-planned { border-color: #64748b; color: #cbd5e1; }
  .grade-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 99px; font-size: 10px; font-weight: 800; font-family: ui-monospace, Consolas, monospace; border: 1px solid #334155; background: #0b1220; color: #e2e8f0; vertical-align: middle; }
  .grade-S { border-color: #a855f7; color: #e9d5ff; background: rgba(168, 85, 247, 0.18); }
  .grade-A { border-color: #10b981; color: #6ee7b7; background: rgba(16, 185, 129, 0.16); }
  .grade-B { border-color: #0ea5e9; color: #7dd3fc; background: rgba(14, 165, 233, 0.16); }
  .grade-C { border-color: #f59e0b; color: #fcd34d; background: rgba(245, 158, 11, 0.16); }
  .grade-F { border-color: #ef4444; color: #fca5a5; background: rgba(239, 68, 68, 0.16); }
  .urn-id { font-size: 10.5px; color: #7dd3fc; opacity: 0.8; font-family: ui-monospace, Consolas, monospace; margin-top: 2px; word-break: break-all; }

  @media (max-width: 820px) {
    .filter-bar { grid-template-columns: 1fr 1fr; }
    .ledger-grid, .ledger-grid-2 { grid-template-columns: 1fr; }
    .repo-count { text-align: left; }
  }
</style>
</head>
<body>
<awesome-os-nav active="engineering" src="https://awesome-os.github.io/nav.json"></awesome-os-nav>
<div class="wrap">
  <div class="hdr">
    <div>
      <h1>Awesome-OS Infra — Org Control Plane</h1>
      <div class="sub">${deps.repos.length} tracked capability repositories · ${graph.edges.length} DAG dependency edges · SemVer-Triplet Algebra</div>
    </div>
    <div class="nav">
      <a href="https://awesome-os.github.io/">Awesome-OS Hub</a>
      <a href="https://awesome-os.github.io/capability-registry/">Capability Registry</a>
      <a href="./DEPS.json">DEPS.json</a>
      <a href="./org-graph.json">org-graph.json</a>
    </div>
  </div>

  <section class="ledger-grid" aria-label="Release & DLL Ledger Summary">
    <osmium-metric-card class="ledger-card" data-urn="urn:b8g:ui:metric-card" label="Release Ledger" href="/api/releases">
      <div class="ledger-card-hdr">
        <span class="ledger-card-title">Release Ledger</span>
        <a class="ledger-api-link" href="/api/releases">/api/releases</a>
      </div>
      <div class="ledger-metric">${ledger.releases.present ? `${ledger.releases.totalReleases} releases` : 'Unavailable'}</div>
      <div class="ledger-meta">${ledger.releases.present ? `${ledger.releases.repoCount} repos · ${ledger.releases.totalAssets} assets · updated ${esc(releasesUpdated)}` : 'manifests/releases.json not found'}</div>
    </osmium-metric-card>
    <osmium-metric-card class="ledger-card" data-urn="urn:b8g:ui:metric-card" label="DLL &amp; Layer Ledger" href="/api/dlls">
      <div class="ledger-card-hdr">
        <span class="ledger-card-title">DLL &amp; Layer Ledger</span>
        <a class="ledger-api-link" href="/api/dlls">/api/dlls</a>
      </div>
      <div class="ledger-metric">${ledger.dlls.present ? `${ledger.dlls.entryCount} entries` : 'Unavailable'}</div>
      <div class="ledger-meta">${ledger.dlls.present ? `${ledger.dlls.sourceCount} sources · ${ledger.dlls.platformCount} platforms · updated ${esc(dllsUpdated)}` : 'manifests/dll-versions.json not found'}</div>
    </osmium-metric-card>
    <osmium-metric-card class="ledger-card" data-urn="urn:b8g:ui:metric-card" label="Mirror Registry" href="/api/mirrors">
      <div class="ledger-card-hdr">
        <span class="ledger-card-title">Mirror Registry</span>
        <a class="ledger-api-link" href="/api/mirrors">/api/mirrors</a>
      </div>
      <div class="ledger-metric">${ledger.mirrors.items.length} mirrors</div>
      <div class="mirror-pills">${mirrorPills}</div>
    </osmium-metric-card>
  </section>

  <section class="ledger-grid-2" aria-label="Unified Identity & Org History Summary">
    <osmium-metric-card class="ledger-card" data-urn="urn:b8g:ui:metric-card" label="Unified Identity &amp; Quality Registry" href="/api/identity">
      <div class="ledger-card-hdr">
        <span class="ledger-card-title">Unified Identity &amp; Quality Registry</span>
        <a class="ledger-api-link" href="/api/identity">/api/identity</a>
      </div>
      <div class="ledger-metric">${ledger.identity.present ? `${ledger.identity.repoCount} repos · Avg ${ledger.identity.averageScore}/100` : 'Unavailable'}</div>
      <div class="grade-pills">${gradePills}</div>
      <div class="ledger-meta">${esc(orgCountsText)}</div>
    </osmium-metric-card>
    <osmium-metric-card class="ledger-card" data-urn="urn:b8g:ui:metric-card" label="Org History &amp; Sovereign Notebooks" href="/api/history">
      <div class="ledger-card-hdr">
        <span class="ledger-card-title">Org History &amp; Sovereign Notebooks</span>
        <a class="ledger-api-link" href="/api/history">/api/history</a>
      </div>
      <div class="ledger-metric">${ledger.history.present ? `awesome-os: ${ledger.history.awesomeOs.total} (${ledger.history.awesomeOs.active} active / ${ledger.history.awesomeOs.archived} archived)` : 'Unavailable'}</div>
      <div class="ledger-meta">${ledger.history.present ? `stealify: ${ledger.history.stealify.sampled}+ (${ledger.history.stealify.active2026} active 2026 / ${ledger.history.stealify.legacyPre2026} legacy) · ` : 'manifests/org-history-graph.json not found · '}<a href="./examples/org-health.stealify.md">examples/org-health.stealify.md</a></div>
    </osmium-metric-card>
  </section>

  <section class="dag-card" aria-label="Interactive SVG Dependency Graph">
    <div class="arch-matrix">
      <strong>Target Matrix:</strong>
      <osmium-target-chip data-urn="urn:b8g:ui:target-chip" tone="sky">x86_64-v3-b8g_v1@dispatch</osmium-target-chip>
      <osmium-target-chip data-urn="urn:b8g:ui:target-chip" tone="violet">x86_64-znver4-b8g_v1@static</osmium-target-chip>
      <osmium-target-chip data-urn="urn:b8g:ui:target-chip" tone="violet">x86_64-znver5-b8g_v1@static</osmium-target-chip>
      <osmium-target-chip data-urn="urn:b8g:ui:target-chip" tone="emerald">aarch64-v9a-b8g_v1@dispatch</osmium-target-chip>
      <osmium-target-chip data-urn="urn:b8g:ui:target-chip" tone="amber">riscv64-rva23-b8g_v1@static</osmium-target-chip>
      <span class="arch-matrix-tuple">Tuple: platform(compileroptimizertarget)-os-arch</span>
    </div>
    <div class="dag-toolbar">
      <div class="dag-title">Interactive Layered SVG Dependency DAG (${deps.repos.length} repos · ${graph.edges.length} edges)</div>
      <div class="dag-controls">
        <button type="button" class="dag-btn" id="zoom-out" title="Zoom out">−</button>
        <span class="zoom-pill" id="zoom-pct">100%</span>
        <button type="button" class="dag-btn" id="zoom-in" title="Zoom in">+</button>
        <button type="button" class="dag-btn" id="zoom-reset">Reset View</button>
        <button type="button" class="dag-btn" id="dag-clear">Clear Selection</button>
      </div>
    </div>
    <div class="dag-info" id="dag-info">
      <span>Click any node to highlight <span class="legend-dot" style="background:#f59e0b"></span><strong>upstream dependencies</strong> &amp; <span class="legend-dot" style="background:#10b981"></span><strong>downstream consumers</strong>. Scroll to zoom, drag to pan.</span>
    </div>
    <div class="dag-stage" id="dag-stage">
      <svg id="dag-svg" viewBox="0 0 ${layout.width} ${layout.height}" preserveAspectRatio="xMidYMid meet">
        <g id="dag-viewport">
          ${svgHeaders}
          ${svgEdges}
          ${svgNodes}
        </g>
      </svg>
    </div>
  </section>

  <div class="filter-bar">
    <input id="repo-search" type="search" placeholder="Search ${deps.repos.length} repositories (name, capability ID, commit, dependency)..." />
    <select id="layer-filter" aria-label="Filter by layer">
      <option value="">All Layers</option>
      ${layerOptions}
    </select>
    <button type="button" id="filter-reset">Reset</button>
    <div class="repo-count" id="repo-count">Showing ${deps.repos.length} of ${deps.repos.length} repositories</div>
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Repository</th>
          <th>Layer</th>
          <th>GitHub Actions</th>
          <th>SemVer-Triplet</th>
          <th>Commit</th>
          <th>Depends On</th>
          <th>Downstream Consumers</th>
        </tr>
      </thead>
      <tbody id="repo-rows">${rows}</tbody>
    </table>
  </div>
</div>

<script>
(() => {
  // --- Zero-dep Osmium Custom Elements (Light-DOM progressive enhancement aligned with UI_ELEMENT_REGISTRY) ---
  if (typeof customElements !== 'undefined') {
    class OsmiumMetricCard extends HTMLElement {
      connectedCallback() {
        if (!this.hasAttribute('data-urn')) this.setAttribute('data-urn', 'urn:b8g:ui:metric-card');
        if (!this.hasAttribute('role')) this.setAttribute('role', 'region');
        const label = this.getAttribute('label');
        if (label && !this.hasAttribute('aria-label')) this.setAttribute('aria-label', label);
        this.dataset.osmiumUpgraded = 'true';
      }
    }
    class OsmiumStatusBadge extends HTMLElement {
      connectedCallback() {
        if (!this.hasAttribute('data-urn')) this.setAttribute('data-urn', 'urn:b8g:ui:status-badge');
        if (!this.hasAttribute('role')) this.setAttribute('role', 'status');
        this.dataset.osmiumUpgraded = 'true';
      }
    }
    class OsmiumTargetChip extends HTMLElement {
      connectedCallback() {
        if (!this.hasAttribute('data-urn')) this.setAttribute('data-urn', 'urn:b8g:ui:target-chip');
        this.dataset.osmiumUpgraded = 'true';
      }
    }
    if (!customElements.get('osmium-metric-card')) customElements.define('osmium-metric-card', OsmiumMetricCard);
    if (!customElements.get('osmium-status-badge')) customElements.define('osmium-status-badge', OsmiumStatusBadge);
    if (!customElements.get('osmium-target-chip')) customElements.define('osmium-target-chip', OsmiumTargetChip);
  }

  const DATA = ${graphClientData};
  const repoMap = new Map(DATA.repos.map((r) => [r.name, r]));

  // --- Interactive SVG Pan & Zoom ---
  const stage = document.getElementById('dag-stage');
  const svg = document.getElementById('dag-svg');
  const viewport = document.getElementById('dag-viewport');
  const zoomPct = document.getElementById('zoom-pct');
  const infoBar = document.getElementById('dag-info');

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let selectedRepo = null;

  function applyTransform() {
    viewport.setAttribute('transform', 'translate(' + tx.toFixed(1) + ',' + ty.toFixed(1) + ') scale(' + scale.toFixed(3) + ')');
    zoomPct.textContent = Math.round(scale * 100) + '%';
  }

  function setZoom(nextScale) {
    scale = Math.max(0.35, Math.min(2.6, nextScale));
    applyTransform();
  }

  document.getElementById('zoom-in').onclick = () => setZoom(scale * 1.2);
  document.getElementById('zoom-out').onclick = () => setZoom(scale / 1.2);
  document.getElementById('zoom-reset').onclick = () => { scale = 1; tx = 0; ty = 0; applyTransform(); };

  svg.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    setZoom(scale * factor);
  }, { passive: false });

  stage.addEventListener('mousedown', (ev) => {
    if (ev.target.closest('.dag-node')) return;
    dragging = true;
    stage.classList.add('dragging');
    dragStartX = ev.clientX - tx;
    dragStartY = ev.clientY - ty;
  });
  window.addEventListener('mousemove', (ev) => {
    if (!dragging) return;
    tx = ev.clientX - dragStartX;
    ty = ev.clientY - dragStartY;
    applyTransform();
  });
  window.addEventListener('mouseup', () => {
    dragging = false;
    stage.classList.remove('dragging');
  });

  // --- Upstream / Downstream Highlighting ---
  function collectTransitive(start, key) {
    const visited = new Set();
    const stack = [...(repoMap.get(start)?.[key] || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of repoMap.get(cur)?.[key] || []) stack.push(nxt);
    }
    return visited;
  }

  const nodeEls = Array.from(svg.querySelectorAll('.dag-node'));
  const edgeEls = Array.from(svg.querySelectorAll('.dag-edge'));
  const tableRows = Array.from(document.querySelectorAll('#repo-rows tr'));

  function selectNode(name) {
    selectedRepo = selectedRepo === name ? null : name;
    if (!selectedRepo) {
      nodeEls.forEach((n) => n.classList.remove('selected', 'up', 'down', 'dim'));
      edgeEls.forEach((e) => e.classList.remove('up', 'down', 'dim'));
      tableRows.forEach((tr) => tr.classList.remove('selected-row'));
      infoBar.innerHTML = '<span>Click any node to highlight <span class="legend-dot" style="background:#f59e0b"></span><strong>upstream dependencies</strong> &amp; <span class="legend-dot" style="background:#10b981"></span><strong>downstream consumers</strong>. Scroll to zoom, drag to pan.</span>';
      return;
    }

    const upSet = collectTransitive(selectedRepo, 'dependsOn');
    const downSet = collectTransitive(selectedRepo, 'dependents');
    const upAll = new Set([...upSet, selectedRepo]);
    const downAll = new Set([...downSet, selectedRepo]);

    nodeEls.forEach((n) => {
      const r = n.getAttribute('data-repo');
      n.classList.remove('selected', 'up', 'down', 'dim');
      if (r === selectedRepo) n.classList.add('selected');
      else if (upSet.has(r)) n.classList.add('up');
      else if (downSet.has(r)) n.classList.add('down');
      else n.classList.add('dim');
    });

    edgeEls.forEach((e) => {
      const from = e.getAttribute('data-from');
      const to = e.getAttribute('data-to');
      e.classList.remove('up', 'down', 'dim');
      if (upAll.has(from) && upAll.has(to) && (to === selectedRepo || upSet.has(to))) {
        e.classList.add('up');
      } else if (downAll.has(from) && downAll.has(to) && (from === selectedRepo || downSet.has(from))) {
        e.classList.add('down');
      } else {
        e.classList.add('dim');
      }
    });

    tableRows.forEach((tr) => {
      tr.classList.toggle('selected-row', tr.getAttribute('data-name') === selectedRepo);
    });

    const info = repoMap.get(selectedRepo);
    if (info) {
      infoBar.innerHTML =
        '<span><strong>' + info.name + '</strong>' + (info.external ? ' <osmium-status-badge class="org-badge" data-urn="urn:b8g:ui:status-badge" kind="org" tone="external">' + info.org + '</osmium-status-badge>' : '') + ' (' + info.layer + ')</span>' +
        '<span><span class="legend-dot" style="background:#f59e0b"></span>Upstream: <strong>' + upSet.size + '</strong></span>' +
        '<span><span class="legend-dot" style="background:#10b981"></span>Downstream: <strong>' + downSet.size + '</strong></span>' +
        '<a href="https://github.com/' + info.repo + '" target="_blank" rel="noopener">GitHub ↗</a>' +
        '<a href="https://github.com/' + info.repo + '/actions" target="_blank" rel="noopener">Actions ↗</a>';
    }
  }

  nodeEls.forEach((n) => {
    n.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectNode(n.getAttribute('data-repo'));
    });
  });
  document.getElementById('dag-clear').onclick = () => { if (selectedRepo) selectNode(selectedRepo); };

  // --- Live Search & Layer Filter ---
  const searchInput = document.getElementById('repo-search');
  const layerSelect = document.getElementById('layer-filter');
  const countEl = document.getElementById('repo-count');

  function applyTableFilter() {
    const q = searchInput.value.trim().toLowerCase();
    const layer = layerSelect.value;
    let visible = 0;
    tableRows.forEach((tr) => {
      const matchLayer = !layer || tr.getAttribute('data-layer') === layer;
      const matchQuery = !q || (tr.getAttribute('data-search') || '').includes(q);
      const show = matchLayer && matchQuery;
      tr.style.display = show ? '' : 'none';
      if (show) visible++;
    });
    countEl.textContent = 'Showing ' + visible + ' of ' + tableRows.length + ' repositories';
  }

  searchInput.addEventListener('input', applyTableFilter);
  layerSelect.addEventListener('change', applyTableFilter);
  document.getElementById('filter-reset').onclick = () => {
    searchInput.value = '';
    layerSelect.value = '';
    applyTableFilter();
  };
})();
</script>
<script src="https://awesome-os.github.io/nav.js" defer></script>
</body>
</html>`;
}

export class OrgDashboardServer {
  readonly #rootDir: string;
  readonly #storage: StoragePort;
  readonly #server: http.Server;

  constructor(rootDir = root, storage: StoragePort = createPosixStorageAdapter(rootDir)) {
    this.#rootDir = rootDir;
    this.#storage = storage;
    this.#server = http.createServer(async (req, res) => {
      try {
        if (
          req.url === '/api/releases' ||
          req.url === '/api/dlls' ||
          req.url === '/api/mirrors' ||
          req.url === '/api/identity' ||
          req.url === '/api/history'
        ) {
          const fileMap: Record<string, string> = {
            '/api/releases': 'releases.json',
            '/api/dlls': 'dll-versions.json',
            '/api/mirrors': 'mirrors.json',
            '/api/identity': 'identity-registry.json',
            '/api/history': 'org-history-graph.json',
          };
          const key = `manifests/${fileMap[req.url]}`;
          const bytes = await this.#storage.get(key);
          if (!bytes) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: `Not found: ${key}` }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(Buffer.from(bytes));
          return;
        }
        if (req.url === '/examples/org-health.stealify.md') {
          const key = 'examples/org-health.stealify.md';
          const bytes = await this.#storage.get(key);
          if (!bytes) {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end(`Not found: ${key}`);
            return;
          }
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
          res.end(Buffer.from(bytes));
          return;
        }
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
        res.end(renderOrgDashboardHtml(deps, graph, loadLedgerSummary(this.#rootDir)));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: message }));
      }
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
