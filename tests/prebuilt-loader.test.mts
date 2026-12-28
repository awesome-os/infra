import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PREBUILT_MEDIA_TYPE_V3,
  normalizeToPrebuiltV3,
  validatePrebuiltV3,
  type PrebuiltDescriptorV3,
} from '../src/prebuilt-descriptor.mts';
import {
  loadCapability,
  type CapabilityCasWriteEntry,
} from '../src/load-capability.mts';

async function digestSha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const buf = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

test('normalizeToPrebuiltV3 upgrades schemaVersion 1 (cap-uv-arena shape)', () => {
  const sha = 'a'.repeat(64);
  const v1 = {
    schemaVersion: 1,
    triplet: '0.0.0-t4a13c4fe.3313f482.d7740035.0',
    target: 'linux-x64',
    file: 'libuv_arena.so',
    sha256: sha,
    bytes: 4096,
    backend: 'io_uring',
    abiMagic: 'UVAR1',
    nativeKernelQueue: true,
  };

  const v3 = normalizeToPrebuiltV3(v1, 'cap-uv-arena');
  assert.equal(v3.schemaVersion, 3);
  assert.equal(v3.mediaType, PREBUILT_MEDIA_TYPE_V3);
  assert.equal(v3.id, 'cap-uv-arena');
  assert.equal(v3.version, v1.triplet);
  assert.equal(v3.triplet.abi, v1.triplet);
  assert.equal(v3.artifacts.length, 1);
  assert.deepEqual(v3.artifacts[0], {
    target: 'linux-x64',
    format: 'elf',
    file: 'libuv_arena.so',
    sha256: sha,
    bytes: 4096,
    urls: [],
    backend: 'io_uring',
    nativeKernelQueue: true,
    abiMagic: 'UVAR1',
  });
  assert.equal(v3.sealed, false);

  const validation = validatePrebuiltV3(v3);
  assert.equal(validation.ok, true);
  assert.deepEqual(validation.errors, []);
});

test('normalizeToPrebuiltV3 upgrades schemaVersion 2 (cap-skia OCI shape) without duplicating inline strings', () => {
  const largeSource = 'export const x = 1;\n'.repeat(500);
  const v2 = {
    schemaVersion: 2,
    mediaType: 'application/vnd.awesome-os.capability.oci.v2+json',
    id: 'cap-skia',
    version: '1.2.3',
    triplet: { abi: '4beeec2f', signature: 'sig-abc', impl: 'impl-def' },
    files: {
      'src/canvas.mts': largeSource,
      'src/index.mts': 'export * from "./canvas.mts";',
    },
  };

  const v3 = normalizeToPrebuiltV3(v2);
  assert.equal(v3.schemaVersion, 3);
  assert.equal(v3.mediaType, PREBUILT_MEDIA_TYPE_V3);
  assert.equal(v3.id, 'cap-skia');
  assert.equal(v3.version, '1.2.3');
  assert.deepEqual(v3.triplet, {
    abi: '4beeec2f',
    signature: 'sig-abc',
    impl: 'impl-def',
  });
  assert.deepEqual(v3.sourceFiles, ['src/canvas.mts', 'src/index.mts']);
  assert.equal(v3.artifacts.length, 1);
  assert.equal(v3.artifacts[0].format, 'source-bundle');
  assert.ok(v3.artifacts[0].bytes > largeSource.length);
  const serialized = JSON.stringify(v3);
  assert.equal(serialized.includes('export const x = 1;'), false);
});

test('validatePrebuiltV3 reports errors for malformed descriptors', () => {
  const bad = {
    schemaVersion: 2,
    mediaType: 'wrong/type',
    id: '',
    version: '',
    triplet: { abi: '' },
    artifacts: [
      {
        target: '',
        format: 'invalid-format',
        file: '',
        sha256: 'not-a-sha256',
        bytes: -5,
        urls: 'not-an-array',
      },
    ],
    sealed: 'yes',
  } as unknown as PrebuiltDescriptorV3;

  const result = validatePrebuiltV3(bad);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length >= 8);
});

test('loadCapability resolves from CAS first without calling lower-priority adapters', async () => {
  const payload = new TextEncoder().encode('cas-binary-payload');
  const sha = await digestSha256(payload);
  const descriptor: PrebuiltDescriptorV3 = {
    schemaVersion: 3,
    mediaType: PREBUILT_MEDIA_TYPE_V3,
    id: 'cap-demo',
    version: '1.0.0',
    triplet: { abi: 'deadbeef' },
    artifacts: [
      {
        target: 'win32-x64',
        format: 'pe',
        file: 'demo.dll',
        sha256: sha,
        bytes: payload.byteLength,
        urls: ['https://example.com/demo.dll'],
      },
    ],
    sealed: true,
  };

  let localCalled = false;
  let registryCalled = false;
  let writeCasCalled = false;

  const loaded = await loadCapability(
    { id: 'cap-demo', target: 'win32-x64' },
    {
      readCas: async () => ({ descriptor, bytes: payload }),
      readLocalPrebuilt: async () => {
        localCalled = true;
        return null;
      },
      fetchRegistryIndex: async () => {
        registryCalled = true;
        return [];
      },
      writeCas: async () => {
        writeCasCalled = true;
      },
    },
  );

  assert.equal(loaded.source, 'cas');
  assert.equal(loaded.sha256, sha);
  assert.deepEqual(loaded.bytes, payload);
  assert.equal(localCalled, false);
  assert.equal(registryCalled, false);
  assert.equal(writeCasCalled, false);
});

test('loadCapability falls back to local-prebuilt and writes back to CAS', async () => {
  const payload = new TextEncoder().encode('local-prebuilt-bytes');
  const sha = await digestSha256(payload);
  const v1 = {
    schemaVersion: 1,
    triplet: '11223344',
    target: 'linux-x64',
    file: 'libdemo.so',
    sha256: sha,
    bytes: payload.byteLength,
  };
  const writes: CapabilityCasWriteEntry[] = [];

  const loaded = await loadCapability(
    { id: 'cap-local', target: 'linux-x64' },
    {
      readCas: async () => null,
      readLocalPrebuilt: async () => ({ descriptor: v1, bytes: payload }),
      writeCas: async (entry) => {
        writes.push(entry);
      },
    },
  );

  assert.equal(loaded.source, 'local-prebuilt');
  assert.equal(loaded.descriptor.schemaVersion, 3);
  assert.equal(loaded.sha256, sha);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].sha256, sha);
});

test('loadCapability resolves from registry index and writes back to CAS', async () => {
  const payload = new TextEncoder().encode('registry-artifact-bytes');
  const sha = await digestSha256(payload);
  const descriptor: PrebuiltDescriptorV3 = {
    schemaVersion: 3,
    mediaType: PREBUILT_MEDIA_TYPE_V3,
    id: 'cap-reg',
    version: '2.0.0',
    triplet: { abi: 'cafe0001' },
    artifacts: [
      {
        target: 'linux-x64',
        format: 'wasm',
        file: 'cap-reg.wasm',
        sha256: sha,
        bytes: payload.byteLength,
        urls: ['https://registry.example/cap-reg.wasm'],
      },
    ],
    sealed: true,
  };
  const writes: CapabilityCasWriteEntry[] = [];

  const loaded = await loadCapability(
    { id: 'cap-reg', abi: 'cafe0001', target: 'linux-x64' },
    {
      readCas: async () => null,
      readLocalPrebuilt: async () => null,
      fetchRegistryIndex: async () => [descriptor],
      fetchBytes: async (url) => {
        assert.equal(url, 'https://registry.example/cap-reg.wasm');
        return payload;
      },
      writeCas: async (entry) => {
        writes.push(entry);
      },
    },
  );

  assert.equal(loaded.source, 'registry');
  assert.equal(loaded.sha256, sha);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].descriptor.id, 'cap-reg');
});

test('loadCapability falls back to spec.urls and writes back to CAS', async () => {
  const payload = new TextEncoder().encode('direct-url-bytes');
  const sha = await digestSha256(payload);
  const writes: CapabilityCasWriteEntry[] = [];

  const loaded = await loadCapability(
    { id: 'cap-url', target: 'wasm32', urls: ['https://cdn.example/cap-url.wasm'] },
    {
      fetchRegistryIndex: async () => [],
      fetchBytes: async () => payload,
      writeCas: async (entry) => {
        writes.push(entry);
      },
    },
  );

  assert.equal(loaded.source, 'url');
  assert.equal(loaded.sha256, sha);
  assert.equal(loaded.descriptor.schemaVersion, 3);
  assert.equal(writes.length, 1);
});

test('loadCapability fails closed on SHA-256 mismatch', async () => {
  const payload = new TextEncoder().encode('tampered-bytes');
  const wrongSha = '0'.repeat(64);
  const descriptor: PrebuiltDescriptorV3 = {
    schemaVersion: 3,
    mediaType: PREBUILT_MEDIA_TYPE_V3,
    id: 'cap-tampered',
    version: '1.0.0',
    triplet: { abi: 'deadbeef' },
    artifacts: [
      {
        target: 'linux-x64',
        format: 'elf',
        file: 'libtampered.so',
        sha256: wrongSha,
        bytes: payload.byteLength,
        urls: ['https://registry.example/libtampered.so'],
      },
    ],
    sealed: true,
  };

  let writeCasCalled = false;
  await assert.rejects(
    () =>
      loadCapability(
        { id: 'cap-tampered', target: 'linux-x64', urls: ['https://fallback.example/ok.so'] },
        {
          fetchRegistryIndex: async () => [descriptor],
          fetchBytes: async () => payload,
          writeCas: async () => {
            writeCasCalled = true;
          },
        },
      ),
    /SHA-256 mismatch/,
  );
  assert.equal(writeCasCalled, false);
});

test('loadCapability fails closed when checkPolicy denies', async () => {
  const payload = new TextEncoder().encode('policy-blocked-bytes');
  const sha = await digestSha256(payload);
  const descriptor: PrebuiltDescriptorV3 = {
    schemaVersion: 3,
    mediaType: PREBUILT_MEDIA_TYPE_V3,
    id: 'cap-blocked',
    version: '1.0.0',
    triplet: { abi: 'deadbeef' },
    artifacts: [
      {
        target: 'win32-x64',
        format: 'pe',
        file: 'blocked.dll',
        sha256: sha,
        bytes: payload.byteLength,
        urls: [],
      },
    ],
    sealed: true,
    requiredCaps: ['fs:write'],
  };

  let writeCasCalled = false;
  await assert.rejects(
    () =>
      loadCapability(
        { id: 'cap-blocked', target: 'win32-x64', requiredCaps: ['fs:write'] },
        {
          readLocalPrebuilt: async () => ({ descriptor, bytes: payload }),
          checkPolicy: () => ({ allowed: false, reason: 'missing grant fs:write' }),
          writeCas: async () => {
            writeCasCalled = true;
          },
        },
      ),
    /Capability policy denied.*missing grant fs:write/,
  );
  assert.equal(writeCasCalled, false);
});
