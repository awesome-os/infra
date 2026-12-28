/**
 * @file src/stealify-nb.mts
 * @description Single-file Sovereign Notebook format (`*.stealify.ts`) engine:
 *   - `defineStealifyNotebook()` + `cell.md()` / `cell.run()`
 *   - Static ES `import`/`export` graph extractor across `*.{stealify.ts,ts,mts}`
 *   - Compiler to `*.stealify.md` (Jupyter-like Markdown with per-cell kernel/hash)
 *   - Depth-1 content-addressed modlet emitter (`<slug>.stealify.<abi8>.<sig8>.<impl8>.*`)
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { createHash } from 'node:crypto';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseTriplet } from './deps.mts';
import {
  posixExistsSync,
  posixIsDirectorySync,
  posixMkdirSync,
  posixReadDirSync,
  posixReadTextSync,
  posixWriteTextSync,
} from './storage-adapter-posix.mts';

export type StealifyKernel =
  | 'md'
  | 'node'
  | 'wasi'
  | 'b8g-web'
  | 'c11'
  | 'sh'
  | 'ugdf-react';

export interface StealifyForkRef {
  readonly urn: string;
  readonly commit: string;
  readonly hash: string;
}

export interface StealifyCell {
  readonly id: string;
  readonly kernel: StealifyKernel;
  readonly source: string;
  readonly hash: string;
  readonly target?: string;
  readonly capabilities?: readonly string[];
  readonly output?: string;
  readonly elapsedMs?: number;
}

export interface StealifyNotebookSpec {
  readonly urn: string;
  readonly title: string;
  readonly triplet: string;
  readonly git: { readonly repo: string; readonly commit: string };
  readonly forkedFrom?: StealifyForkRef | null;
  readonly cells: readonly StealifyCell[];
}

export interface StealifyNotebook extends StealifyNotebookSpec {
  readonly hash: string;
  readonly abi: string;
  readonly signature: string;
  readonly impl: string;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export const cell = {
  md(id: string, markdown: string): StealifyCell {
    const source = markdown.trim();
    return { id, kernel: 'md', source, hash: sha256Hex(source) };
  },
  run(
    id: string,
    opts: {
      kernel: Exclude<StealifyKernel, 'md'>;
      source: string;
      target?: string;
      capabilities?: readonly string[];
      output?: string;
      elapsedMs?: number;
    },
  ): StealifyCell {
    const source = opts.source.trim();
    return {
      id,
      kernel: opts.kernel,
      source,
      hash: sha256Hex(source),
      target: opts.target,
      capabilities: opts.capabilities,
      output: opts.output,
      elapsedMs: opts.elapsedMs,
    };
  },
};

export function defineStealifyNotebook(spec: StealifyNotebookSpec): StealifyNotebook {
  const triplet = parseTriplet(spec.triplet);
  if (!triplet) {
    throw new Error(`Invalid notebook SemVer-Triplet: "${spec.triplet}"`);
  }
  const combined = spec.cells.map((c) => `${c.id}:${c.kernel}:${c.hash}`).join('\n');
  return {
    ...spec,
    hash: sha256Hex(combined),
    abi: triplet.abi,
    signature: triplet.signature,
    impl: triplet.impl,
  };
}

export function compileNotebookToMarkdown(nb: StealifyNotebook): string {
  const lines: string[] = [
    '---',
    `urn: ${nb.urn}`,
    `title: ${nb.title}`,
    `triplet: ${nb.triplet}`,
    `git: ${nb.git.repo}@${nb.git.commit}`,
    `hash: sha256:${nb.hash}`,
    `forkedFrom: ${nb.forkedFrom ? `${nb.forkedFrom.urn}@${nb.forkedFrom.commit}#${nb.forkedFrom.hash.slice(0, 12)}` : 'null'}`,
    '---',
    '',
    `# ${nb.title}`,
    '',
    `> **Triplet:** \`${nb.triplet}\` · **Git:** \`${nb.git.repo}@${nb.git.commit}\` · **Hash:** \`${nb.hash.slice(0, 12)}\``,
    '',
  ];

  for (const c of nb.cells) {
    if (c.kernel === 'md') {
      lines.push(c.source, '');
      continue;
    }
    const meta = [
      `cell=${c.id}`,
      `kernel=${c.kernel}`,
      `hash=${c.hash.slice(0, 12)}`,
      c.target ? `target=${c.target}` : null,
      c.capabilities?.length ? `caps=${c.capabilities.join(',')}` : null,
      c.elapsedMs !== undefined ? `ms=${c.elapsedMs}` : null,
    ]
      .filter(Boolean)
      .join(' ');
    const lang =
      c.kernel === 'node' || c.kernel === 'b8g-web' || c.kernel === 'ugdf-react'
        ? 'ts'
        : c.kernel === 'c11'
          ? 'c'
          : c.kernel === 'sh'
            ? 'bash'
            : 'wat';
    lines.push(`<!-- stealify ${meta} -->`);
    lines.push(`\`\`\`${lang} ${meta}`);
    lines.push(c.source);
    lines.push('```');
    if (c.output !== undefined) {
      lines.push('', '<details><summary>Output</summary>', '', '```text', c.output, '```', '', '</details>');
    }
    lines.push('');
  }

  return lines.join('\n');
}

export interface ModletEmitResult {
  readonly baseName: string;
  readonly files: readonly string[];
}

/**
 * Emits a Rollup-style flat (depth-1) content-addressed modlet bundle:
 *   `<slug>.stealify.<abi8>.<sig8>.<impl8>.md`
 *   `<slug>.stealify.<abi8>.<sig8>.<impl8>.manifest.json`
 */
export function emitDepth1Modlet(nb: StealifyNotebook, outDir: string): ModletEmitResult {
  posixMkdirSync(outDir);
  const slug = nb.urn.split('/').pop()?.replace(/[^a-z0-9_-]/gi, '-') || 'notebook';
  const baseName = `${slug}.stealify.${nb.abi}.${nb.signature}.${nb.impl}`;

  const mdPath = join(outDir, `${baseName}.md`);
  const manifestPath = join(outDir, `${baseName}.manifest.json`);

  posixWriteTextSync(mdPath, compileNotebookToMarkdown(nb));
  posixWriteTextSync(
    manifestPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        urn: nb.urn,
        title: nb.title,
        triplet: nb.triplet,
        git: nb.git,
        hash: `sha256:${nb.hash}`,
        forkedFrom: nb.forkedFrom ?? null,
        depth: 1,
        cells: nb.cells.map((c) => ({
          id: c.id,
          kernel: c.kernel,
          hash: `sha256:${c.hash}`,
          target: c.target ?? null,
          capabilities: c.capabilities ?? [],
          elapsedMs: c.elapsedMs ?? null,
        })),
        artifacts: [`${baseName}.md`, `${baseName}.manifest.json`],
      },
      null,
      2,
    ) + '\n',
  );

  return {
    baseName,
    files: [mdPath, manifestPath],
  };
}

export interface StaticFileNode {
  readonly path: string;
  readonly sha256: string;
  readonly isNotebook: boolean;
  readonly imports: readonly string[];
  readonly exports: readonly string[];
}

export interface StaticCodeGraph {
  readonly root: string;
  readonly fileCount: number;
  readonly edgeCount: number;
  readonly symbolCount: number;
  readonly files: readonly StaticFileNode[];
  readonly edges: readonly { readonly from: string; readonly to: string; readonly specifier: string }[];
  readonly unresolved: readonly { readonly from: string; readonly specifier: string }[];
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'coverage']);
const IMPORT_RE =
  /^[ \t]*(?:import|export)\s+(?:type\s+)?(?:(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"])/gm;
const EXPORT_SYM_RE =
  /^[ \t]*export\s+(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;

/**
 * Strips line comments (`//...`), block comments (`/*...*\/`), and template literal
 * bodies (`` `...` ``) while preserving single/double-quoted strings (needed for real
 * `import`/`export` specifiers) and newlines so statement anchors remain accurate.
 */
function stripCommentsAndTemplateBodies(src: string): string {
  let out = '';
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = src[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += src[i];
          i++;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '`') {
      out += '``';
      i++;
      let depth = 0;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) {
          if (src[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (depth === 0 && c === '`') {
          i++;
          break;
        }
        if (c === '$' && src[i + 1] === '{') {
          depth++;
          i += 2;
          continue;
        }
        if (depth > 0 && c === '{') {
          depth++;
          i++;
          continue;
        }
        if (depth > 0 && c === '}') {
          depth--;
          i++;
          continue;
        }
        if (c === '\n') out += '\n';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function walkTsFiles(dir: string, out: string[]): void {
  if (!posixExistsSync(dir)) return;
  for (const name of posixReadDirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (posixIsDirectorySync(full)) {
      walkTsFiles(full, out);
    } else if (/\.(?:stealify\.ts|mts|ts)$/.test(name) && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
}

export function extractStaticGraph(rootDir: string): StaticCodeGraph {
  const absRoot = resolve(rootDir);
  const absFiles: string[] = [];
  walkTsFiles(absRoot, absFiles);
  absFiles.sort();

  const fileSet = new Set(absFiles.map((f) => f.replace(/\\/g, '/')));
  const files: StaticFileNode[] = [];
  const edges: Array<{ from: string; to: string; specifier: string }> = [];
  const unresolved: Array<{ from: string; specifier: string }> = [];
  let symbolCount = 0;

  for (const absFile of absFiles) {
    const src = posixReadTextSync(absFile);
    const cleanSrc = stripCommentsAndTemplateBodies(src);
    const rel = relative(absRoot, absFile).replace(/\\/g, '/');
    const importSpecs = new Set<string>();
    const exportSyms = new Set<string>();

    IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IMPORT_RE.exec(cleanSrc)) !== null) {
      const spec = m[1];
      if (!spec) continue;
      importSpecs.add(spec);
      if (spec.startsWith('.')) {
        const candidate = resolve(dirname(absFile), spec).replace(/\\/g, '/');
        const resolvedTarget =
          [candidate, `${candidate}.mts`, `${candidate}.ts`, `${candidate}/index.mts`, `${candidate}/index.ts`].find(
            (c) => fileSet.has(c),
          );
        if (resolvedTarget) {
          edges.push({
            from: rel,
            to: relative(absRoot, resolvedTarget).replace(/\\/g, '/'),
            specifier: spec,
          });
        } else if (spec.endsWith('.json') && posixExistsSync(candidate)) {
          edges.push({
            from: rel,
            to: relative(absRoot, candidate).replace(/\\/g, '/'),
            specifier: spec,
          });
        } else {
          unresolved.push({ from: rel, specifier: spec });
        }
      }
    }

    EXPORT_SYM_RE.lastIndex = 0;
    while ((m = EXPORT_SYM_RE.exec(cleanSrc)) !== null) {
      exportSyms.add(m[1]);
    }
    symbolCount += exportSyms.size;

    files.push({
      path: rel,
      sha256: sha256Hex(src),
      isNotebook: basename(absFile).endsWith('.stealify.ts'),
      imports: Array.from(importSpecs).sort(),
      exports: Array.from(exportSyms).sort(),
    });
  }

  return {
    root: absRoot.replace(/\\/g, '/'),
    fileCount: files.length,
    edgeCount: edges.length,
    symbolCount,
    files,
    edges,
    unresolved,
  };
}
