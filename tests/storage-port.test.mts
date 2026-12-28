import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadCapability } from '../src/load-capability.mts';
import {
  PREBUILT_MEDIA_TYPE_V3,
  type PrebuiltDescriptorV3,
} from '../src/prebuilt-descriptor.mts';
import { createPosixStorageAdapter } from '../src/storage-adapter-posix.mts';
import {
  createCasStorageAdapter,
  createHttpStorageAdapter,
  createMemoryStorageAdapter,
  type StoragePort,
} from '../src/storage-port.mts';

async function digestSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const buf = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function runStoragePortConformance(
  name: string,
  factory: () => Promise<{ port: StoragePort; cleanup?: () => Promise<void> | void }>,
  options: { prefix?: string } = {},
): Promise<void> {
  const { port, cleanup } = await factory();
  try {
    // Missing key behavior
    assert.equal(await port.get('missing/key'), null, `${name}: missing get should be null`);
    assert.equal(await port.has('missing/key'), false, `${name}: missing has should be false`);
    assert.equal(await port.delete('missing/key'), false, `${name}: missing delete should be false`);

    // Put, defensive copy on write, get, defensive copy on read, has
    const payloadA = new Uint8Array([1, 2, 3, 4]);
    const originalA = new Uint8Array(payloadA);
    const keyA = await port.put('alpha/one.bin', payloadA);
    payloadA[0] = 99;

    assert.equal(await port.has(keyA), true, `${name}: has after put should be true`);
    const readA = await port.get(keyA);
    assert.ok(readA, `${name}: get after put should return bytes`);
    assert.deepEqual(readA, originalA, `${name}: defensive copy on put`);
    readA[1] = 88;
    const readA2 = await port.get(keyA);
    assert.deepEqual(readA2, originalA, `${name}: defensive copy on get`);

    // Put second key & overwrite
    const keyB = await port.put('beta/two.bin', new Uint8Array([5, 6]));
    const payloadA2 = new Uint8Array([7, 8, 9]);
    const keyA2 = await port.put(keyA, payloadA2);
    assert.deepEqual(await port.get(keyA2), payloadA2, `${name}: overwrite`);

    // List all & list with prefix (sorted unique)
    const allKeys = await port.list();
    assert.deepEqual(allKeys, [...new Set(allKeys)].sort(), `${name}: list must be sorted unique`);
    assert.ok(allKeys.includes(keyA2), `${name}: list includes keyA2`);
    assert.ok(allKeys.includes(keyB), `${name}: list includes keyB`);

    const prefix = options.prefix ?? 'alpha/';
    const prefixed = await port.list(prefix);
    assert.deepEqual(
      prefixed,
      allKeys.filter((k) => k.startsWith(prefix)),
      `${name}: list(prefix) matches filter`,
    );

    // Delete
    assert.equal(await port.delete(keyA2), true, `${name}: delete existing key returns true`);
    assert.equal(await port.has(keyA2), false, `${name}: has after delete returns false`);
    assert.equal(await port.get(keyA2), null, `${name}: get after delete returns null`);
  } finally {
    if (cleanup) await cleanup();
  }
}

test('StoragePort conformance: mem', async () => {
  await runStoragePortConformance('mem', async () => ({
    port: createMemoryStorageAdapter(),
  }));
});

test('StoragePort conformance: cas over mem', async () => {
  await runStoragePortConformance(
    'cas',
    async () => ({
      port: createCasStorageAdapter(createMemoryStorageAdapter()),
    }),
    { prefix: 'sha256:' },
  );
});

test('StoragePort conformance: posix (temp dir)', async () => {
  await runStoragePortConformance('posix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awesome-os-storage-'));
    return {
      port: createPosixStorageAdapter(dir),
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  });
});

test('posix adapter rejects path traversal and absolute paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'awesome-os-storage-sec-'));
  try {
    const port = createPosixStorageAdapter(dir);
    await assert.rejects(() => port.get('../escape'), /Path traversal rejected/);
    await assert.rejects(() => port.put('a/../../escape', new Uint8Array([1])), /Path traversal/);
    await assert.rejects(() => port.has('/etc/passwd'), /Absolute storage key rejected/);
    await assert.rejects(() => port.delete('\\abs\\path'), /Absolute storage key rejected/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('http adapter supports GET, HEAD, PUT, DELETE and returns [] on list()', async () => {
  const store = new Map<string, Uint8Array>();
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'PUT') {
      const body = init?.body as Uint8Array;
      const copy = new Uint8Array(body.byteLength);
      copy.set(body);
      store.set(url, copy);
      return new Response(null, { status: 201 });
    }
    if (method === 'HEAD') {
      return new Response(null, { status: store.has(url) ? 200 : 404 });
    }
    if (method === 'GET') {
      const hit = store.get(url);
      if (!hit) return new Response(null, { status: 404 });
      return new Response(hit, { status: 200 });
    }
    if (method === 'DELETE') {
      const deleted = store.delete(url);
      return new Response(null, { status: deleted ? 204 : 404 });
    }
    return new Response(null, { status: 405 });
  };

  const http = createHttpStorageAdapter('https://storage.example/v1/', mockFetch);
  assert.equal(http.scheme, 'http');
  assert.equal(await http.get('blobs/missing'), null);
  assert.equal(await http.has('blobs/missing'), false);

  const bytes = new TextEncoder().encode('http-payload');
  assert.equal(await http.put('blobs/item.bin', bytes), 'blobs/item.bin');
  assert.equal(await http.has('blobs/item.bin'), true);
  assert.deepEqual(await http.get('blobs/item.bin'), bytes);
  assert.deepEqual(await http.list('blobs/'), []);
  assert.equal(await http.delete('blobs/item.bin'), true);
  assert.equal(await http.delete('blobs/item.bin'), false);
});

test('loadCapability integrates with StoragePort (localPrebuilt -> cas write-back -> cas hit)', async () => {
  const payload = new TextEncoder().encode('storage-port-capability');
  const sha = await digestSha256(payload);
  const descriptor: PrebuiltDescriptorV3 = {
    schemaVersion: 3,
    mediaType: PREBUILT_MEDIA_TYPE_V3,
    id: 'cap-storage',
    version: '1.0.0',
    triplet: { abi: 'feedface' },
    artifacts: [
      {
        target: 'linux-x64',
        format: 'wasm',
        file: 'cap-storage.wasm',
        sha256: sha,
        bytes: payload.byteLength,
        urls: [],
      },
    ],
    sealed: true,
  };

  const cas = createMemoryStorageAdapter();
  const localPrebuilt = createMemoryStorageAdapter({
    'cap-storage.json': new TextEncoder().encode(JSON.stringify(descriptor)),
    [`sha256:${sha}`]: payload,
  });

  // First load resolves from localPrebuilt and writes back to cas
  const first = await loadCapability(
    { id: 'cap-storage', target: 'linux-x64' },
    { cas, localPrebuilt },
  );
  assert.equal(first.source, 'local-prebuilt');
  assert.equal(first.sha256, sha);
  assert.equal(await cas.has(`sha256:${sha}`), true);
  assert.equal(await cas.has('cap-storage.json'), true);

  // Second load hits cas directly (even without localPrebuilt)
  const second = await loadCapability(
    { id: 'cap-storage', target: 'linux-x64' },
    { cas },
  );
  assert.equal(second.source, 'cas');
  assert.equal(second.sha256, sha);
  assert.deepEqual(second.bytes, payload);
});
