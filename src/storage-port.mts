/**
 * @file src/storage-port.mts
 * @description Universal, zero-dependency, zero-`node:*` StoragePort abstraction
 * and core portable adapters (`mem`, `cas`, `http`).
 *
 * `erasableSyntaxOnly: true`.
 */

export type StorageScheme =
  | 'mem'
  | 'cas'
  | 'http'
  | 'posix'
  | 'git'
  | 'opfs'
  | 'sqlite'
  | string;

export interface StoragePort {
  readonly scheme: StorageScheme;
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<string>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
}

function copyBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}

function toHex(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < view.length; i += 1) {
    out += view[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return toHex(digest);
}

/**
 * In-memory StoragePort adapter with defensive copies on read and write.
 */
export function createMemoryStorageAdapter(
  initial?: Record<string, Uint8Array>,
): StoragePort {
  const store = new Map<string, Uint8Array>();
  if (initial) {
    for (const [key, value] of Object.entries(initial)) {
      store.set(key, copyBytes(value));
    }
  }

  return {
    scheme: 'mem',
    async get(key: string): Promise<Uint8Array | null> {
      const value = store.get(key);
      return value ? copyBytes(value) : null;
    },
    async put(key: string, bytes: Uint8Array): Promise<string> {
      store.set(key, copyBytes(bytes));
      return key;
    },
    async has(key: string): Promise<boolean> {
      return store.has(key);
    },
    async delete(key: string): Promise<boolean> {
      return store.delete(key);
    },
    async list(prefix?: string): Promise<string[]> {
      const keys = Array.from(store.keys());
      const filtered =
        prefix !== undefined && prefix.length > 0
          ? keys.filter((k) => k.startsWith(prefix))
          : keys;
      return filtered.sort();
    },
  };
}

/**
 * Content-addressed StoragePort wrapper. Computes SHA-256 via Web Crypto
 * (`crypto.subtle.digest('SHA-256', ...)`) and stores blobs under `sha256:<hex>`.
 */
export function createCasStorageAdapter(backing: StoragePort): StoragePort {
  return {
    scheme: 'cas',
    async get(key: string): Promise<Uint8Array | null> {
      return backing.get(key);
    },
    async put(_key: string, bytes: Uint8Array): Promise<string> {
      const hex = await sha256Hex(bytes);
      const casKey = `sha256:${hex}`;
      await backing.put(casKey, copyBytes(bytes));
      return casKey;
    },
    async has(key: string): Promise<boolean> {
      return backing.has(key);
    },
    async delete(key: string): Promise<boolean> {
      return backing.delete(key);
    },
    async list(prefix?: string): Promise<string[]> {
      return backing.list(prefix);
    },
  };
}

function buildHttpUrl(baseUrl: string, key: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const encodedKey = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${normalizedBase}/${encodedKey}`;
}

/**
 * HTTP StoragePort adapter using GET/HEAD/PUT/DELETE.
 * `list()` returns `[]` cleanly when directory listing is unsupported.
 */
export function createHttpStorageAdapter(
  baseUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): StoragePort {
  return {
    scheme: 'http',
    async get(key: string): Promise<Uint8Array | null> {
      const url = buildHttpUrl(baseUrl, key);
      const res = await fetchImpl(url, { method: 'GET' });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`HTTP storage GET failed for '${key}': ${res.status}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    async put(key: string, bytes: Uint8Array): Promise<string> {
      const url = buildHttpUrl(baseUrl, key);
      const body = new Uint8Array(bytes.byteLength);
      body.set(bytes);
      const res = await fetchImpl(url, { method: 'PUT', body });
      if (!res.ok) {
        throw new Error(`HTTP storage PUT failed for '${key}': ${res.status}`);
      }
      return key;
    },
    async has(key: string): Promise<boolean> {
      const url = buildHttpUrl(baseUrl, key);
      const res = await fetchImpl(url, { method: 'HEAD' });
      if (res.status === 404) return false;
      if (!res.ok) {
        throw new Error(`HTTP storage HEAD failed for '${key}': ${res.status}`);
      }
      return true;
    },
    async delete(key: string): Promise<boolean> {
      const url = buildHttpUrl(baseUrl, key);
      const res = await fetchImpl(url, { method: 'DELETE' });
      if (res.status === 404) return false;
      if (!res.ok) {
        throw new Error(`HTTP storage DELETE failed for '${key}': ${res.status}`);
      }
      return true;
    },
    async list(_prefix?: string): Promise<string[]> {
      return [];
    },
  };
}
