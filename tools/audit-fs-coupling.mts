/**
 * @file tools/audit-fs-coupling.mts
 * @description Lightweight CLI scanning a target directory for `node:fs` / `'fs'`
 * imports and classifying them as `allowed` vs runtime `coupled`.
 *
 * Usage:
 *   node tools/audit-fs-coupling.mts [dir] [--strict]
 */
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_EXTENSIONS = new Set(['.mts', '.ts', '.mjs', '.js', '.cts', '.cjs']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build']);
const FS_IMPORT_RE =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:node:fs(?:\/promises)?|fs(?:\/promises)?)['"]/g;

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

function hasCodeExtension(fileName: string): boolean {
  for (const ext of CODE_EXTENSIONS) {
    if (fileName.endsWith(ext)) return true;
  }
  return false;
}

function walk(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile() && hasCodeExtension(entry.name)) {
      out.push(full);
    }
  }
}

function isAllowedFsPath(relPath: string): boolean {
  const posixRel = relPath.split(sep).join('/');
  const base = basename(posixRel);
  if (base.startsWith('storage-adapter-posix')) return true;
  if (
    posixRel.startsWith('tools/') ||
    posixRel.startsWith('tests/') ||
    posixRel.startsWith('scripts/')
  ) {
    return true;
  }
  return false;
}

if (isEntrypoint()) {
  const start = performance.now();
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const positional = args.filter((a) => !a.startsWith('--'));
  const targetDir = resolve(positional[0] ?? '.');

  const files: string[] = [];
  walk(targetDir, files);
  files.sort();

  const allowed: string[] = [];
  const coupled: string[] = [];

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    FS_IMPORT_RE.lastIndex = 0;
    if (!FS_IMPORT_RE.test(text)) continue;
    const rel = relative(targetDir, file).split(sep).join('/');
    if (isAllowedFsPath(rel)) {
      allowed.push(rel);
    } else {
      coupled.push(rel);
    }
  }

  const elapsed = (performance.now() - start).toFixed(2);
  console.log(`[timing] audit-fs-coupling -> ${elapsed} ms`);
  console.log(
    `audit-fs-coupling: scanned=${files.length} allowed=${allowed.length} coupled=${coupled.length}`,
  );
  if (allowed.length > 0) {
    console.log(`  allowed (${allowed.length}): ${allowed.join(', ')}`);
  }
  if (coupled.length > 0) {
    console.log(`  coupled (${coupled.length}):`);
    for (const file of coupled) {
      console.log(`    - ${file}`);
    }
  }

  if (strict && coupled.length > 0) {
    process.exitCode = 1;
  }
}
