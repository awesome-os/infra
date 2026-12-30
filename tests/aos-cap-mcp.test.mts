import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = join(root, 'tools', 'aos-cap-mcp.mts');

test('aos-cap-mcp serves MCP initialize, tools/list, and all 4 agent-cap tools over stdio', async () => {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();

  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const resolve = pending.get(msg.id)!;
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function call(id: number, method: string, params: Record<string, unknown> = {}) {
    return new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  try {
    const init = await call(1, 'initialize');
    const initRes = init.result as { serverInfo: { name: string } };
    assert.equal(initRes.serverInfo.name, 'awesome-os-agent-cap');

    const list = await call(2, 'tools/list');
    const tools = (list.result as { tools: Array<{ name: string }> }).tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ['aos_cap_probe', 'aos_cap_matrix', 'aos_cap_request', 'aos_cap_consume'],
    );

    const probe = await call(3, 'tools/call', { name: 'aos_cap_probe', arguments: {} });
    const probeData = (probe.result as { structuredContent: { isHardwareCodec: boolean } }).structuredContent;
    assert.equal(probeData.isHardwareCodec, false);

    const matrix = await call(4, 'tools/call', { name: 'aos_cap_matrix', arguments: {} });
    const matrixData = (matrix.result as { structuredContent: { pools: unknown[] } }).structuredContent;
    assert.ok(matrixData.pools.length >= 3);

    const req = await call(5, 'tools/call', {
      name: 'aos_cap_request',
      arguments: { target: 'UGDF', os: 'windows', requireHardwareCodec: true },
    });
    const reqData = (req.result as { structuredContent: { status: string } }).structuredContent;
    assert.equal(reqData.status, 'hit');

    const browserReq = await call(8, 'tools/call', {
      name: 'aos_cap_request',
      arguments: { target: 'cap-chromium-content', requireNativeBrowser: true },
    });
    const browserData = (browserReq.result as { structuredContent: { status: string } }).structuredContent;
    assert.equal(browserData.status, 'partial');

    const okConsume = await call(6, 'tools/call', {
      name: 'aos_cap_consume',
      arguments: {
        target: 'Osmium',
        os: 'linux',
        expectedTriplet: '0.0.0-tb51ed57c.d0dcda73.daa72092.0',
      },
    });
    const okData = (okConsume.result as { structuredContent: { allowed: boolean } }).structuredContent;
    assert.equal(okData.allowed, true);

    const badPin = await call(7, 'tools/call', {
      name: 'aos_cap_consume',
      arguments: {
        target: 'Osmium',
        os: 'linux',
        expectedTriplet: '0.0.0-t00000000.00000000.00000000.0',
      },
    });
    const badData = (badPin.result as { structuredContent: { allowed: boolean; reason: string } }).structuredContent;
    assert.equal(badData.allowed, false);
    assert.match(badData.reason, /mismatch/);
  } finally {
    rl.close();
    child.kill();
  }
});
