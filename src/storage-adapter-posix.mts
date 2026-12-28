/**
 * @file src/storage-adapter-posix.mts
 * @description Node/POSIX filesystem adapter for StoragePort.
 *
 * Isolates all `node:fs` / `node:path` coupling behind the portable StoragePort
 * interface, with strict path-traversal rejection and deterministic sorted listing.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { StoragePort } from './storage-port.mts';

/**
 * Synchronous POSIX helpers isolated inside `storage-adapter-posix.mts` so
 * runtime modules keep zero direct `node:fs` imports while preserving
 * backwards-compatible synchronous APIs.
 */
export function posixExistsSync(filePath: string): boolean {
  return existsSync(filePath);
}

export function posixReadTextSync(filePath: string): string {
  return readFileSync(filePath, 'utf8');
}

export function posixWriteTextSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

export function posixMkdirSync(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}

export function posixReadDirSync(dirPath: string): string[] {
  return readdirSync(dirPath);
}

export function posixIsDirectorySync(filePath: string): boolean {
  return statSync(filePath).isDirectory();
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

function normalizeAndResolveKey(resolvedRoot: string, key: string): string {
  if (key.length === 0 || key.includes('\0')) {
    throw new Error(`Invalid storage key: '${key}'`);
  }
  if (key.startsWith('/') || key.startsWith('\\') || isAbsolute(key)) {
    throw new Error(`Absolute storage key rejected: '${key}'`);
  }
  const normalizedSlashes = key.replace(/\\/g, '/');
  const segments = normalizedSlashes.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Path traversal rejected in storage key: '${key}'`);
  }
  const target = resolve(resolvedRoot, ...segments);
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  if (target !== resolvedRoot && !target.startsWith(rootPrefix)) {
    throw new Error(`Storage key escapes root directory: '${key}'`);
  }
  return target;
}

async function collectFiles(dir: string, root: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(full, root, out);
    } else if (entry.isFile()) {
      const rel = relative(root, full).split(sep).join('/');
      out.push(rel);
    }
  }
}

/**
 * POSIX filesystem StoragePort adapter rooted at `rootDir`.
 */
export function createPosixStorageAdapter(rootDir: string): StoragePort {
  const resolvedRoot = resolve(rootDir);

  return {
    scheme: 'posix',
    async get(key: string): Promise<Uint8Array | null> {
      const filePath = normalizeAndResolveKey(resolvedRoot, key);
      try {
        const buf = await readFile(filePath);
        return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
      } catch (err) {
        if (isEnoent(err)) return null;
        throw err;
      }
    },
    async put(key: string, bytes: Uint8Array): Promise<string> {
      const filePath = normalizeAndResolveKey(resolvedRoot, key);
      await mkdir(dirname(filePath), { recursive: true });
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await writeFile(filePath, copy);
      return key.replace(/\\/g, '/');
    },
    async has(key: string): Promise<boolean> {
      const filePath = normalizeAndResolveKey(resolvedRoot, key);
      try {
        await readFile(filePath);
        return true;
      } catch (err) {
        if (isEnoent(err)) return false;
        throw err;
      }
    },
    async delete(key: string): Promise<boolean> {
      const filePath = normalizeAndResolveKey(resolvedRoot, key);
      try {
        await unlink(filePath);
        return true;
      } catch (err) {
        if (isEnoent(err)) return false;
        throw err;
      }
    },
    async list(prefix?: string): Promise<string[]> {
      const files: string[] = [];
      await collectFiles(resolvedRoot, resolvedRoot, files);
      const unique = Array.from(new Set(files));
      const filtered =
        prefix !== undefined && prefix.length > 0
          ? unique.filter((k) => k.startsWith(prefix))
          : unique;
      return filtered.sort();
    },
  };
}
