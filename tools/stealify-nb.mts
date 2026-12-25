/**
 * @file tools/stealify-nb.mts
 * @description Zero-dependency CLI for `*.stealify.ts` sovereign notebooks
 * and static ES import/export code graph extraction.
 *
 * Usage:
 *   node tools/stealify-nb.mts graph <dir> [--write <out.json>] [--json]
 *   node tools/stealify-nb.mts emit <file.stealify.ts> [--md] [--modlet <outDir>]
 */
import { writeFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  compileNotebookToMarkdown,
  emitDepth1Modlet,
  extractStaticGraph,
  type StealifyNotebook,
} from '../src/stealify-nb.mts';

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const start = performance.now();
  const [cmd, target, ...rest] = process.argv.slice(2);

  if (cmd === 'graph') {
    const dir = target ?? '.';
    const graph = extractStaticGraph(dir);
    const writeIdx = rest.indexOf('--write');
    if (writeIdx !== -1 && rest[writeIdx + 1]) {
      writeFileSync(resolve(rest[writeIdx + 1]), JSON.stringify(graph, null, 2) + '\n', 'utf8');
    }
    const ms = (performance.now() - start).toFixed(2);
    if (rest.includes('--json')) {
      console.log(JSON.stringify({ elapsedMs: Number(ms), ...graph }, null, 2));
    } else {
      console.log(`[timing] stealify-nb graph -> ${ms} ms`);
      console.log(`Files: ${graph.fileCount} | Edges: ${graph.edgeCount} | Exports: ${graph.symbolCount} | Unresolved: ${graph.unresolved.length}`);
    }
    return;
  }

  if (cmd === 'emit' && target) {
    const absFile = resolve(target);
    const mod = (await import(pathToFileURL(absFile).href)) as { notebook?: StealifyNotebook };
    if (!mod.notebook) {
      throw new Error(`Notebook file "${target}" must export "const notebook".`);
    }
    if (rest.includes('--md')) {
      const mdPath = absFile.replace(/\.stealify\.ts$/, '.stealify.md');
      writeFileSync(mdPath, compileNotebookToMarkdown(mod.notebook), 'utf8');
      console.log(`Wrote Markdown: ${mdPath}`);
    }
    const modletIdx = rest.indexOf('--modlet');
    if (modletIdx !== -1 && rest[modletIdx + 1]) {
      const res = emitDepth1Modlet(mod.notebook, resolve(rest[modletIdx + 1]));
      console.log(`Emitted depth-1 modlet: ${res.baseName} (${res.files.length} files)`);
    }
    const ms = (performance.now() - start).toFixed(2);
    console.log(`[timing] stealify-nb emit -> ${ms} ms`);
    return;
  }

  console.error('Usage: node tools/stealify-nb.mts <graph <dir> | emit <file.stealify.ts>>');
  process.exit(1);
}

if (isEntrypoint()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
