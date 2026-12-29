/**
 * @file tools/aos-cap-mcp.mts
 * @description Zero-dependency stdio MCP server (JSON-RPC 2.0) exposing the
 * 4-verb `agent-cap/v1` capability plane for Antigravity, OpenCode, or any
 * MCP-compatible coding agent.
 *
 * Usage:
 *   node tools/aos-cap-mcp.mts
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadDeps } from '../src/deps.mts';
import {
  parseHardwareMatrix,
  probeLocalHost,
  resolveCapabilityRequest,
  type CapabilityRequest,
} from '../src/agent-cap.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const TOOLS = [
  {
    name: 'aos_cap_probe',
    description: 'Probe the local host OS/arch/CPU profile with honest hardware flags.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'aos_cap_matrix',
    description: 'Return supplied hardware pools and verified capability evidence from manifests/hw-matrix.json.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'aos_cap_request',
    description: 'Resolve a hardware/capability compatibility request into hit, partial (with honesty gaps), or miss + craftBrief.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string' },
        os: { type: 'string' },
        arch: { type: 'string' },
        requireHardwareCodec: { type: 'boolean' },
        requireNativeBrowser: { type: 'boolean' },
        requireUpstreamGpu: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'aos_cap_consume',
    description: 'Fail-closed capability resolution verifying DEPS.json registration, optional SemVer-Triplet pin, and measured hardware evidence.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string' },
        expectedTriplet: { type: 'string' },
        os: { type: 'string' },
        arch: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
];

function loadMatrix() {
  return parseHardwareMatrix(fs.readFileSync(join(root, 'manifests', 'hw-matrix.json'), 'utf8'));
}

function handleToolCall(name: string, args: Record<string, unknown>) {
  if (name === 'aos_cap_probe') {
    return probeLocalHost();
  }
  if (name === 'aos_cap_matrix') {
    return loadMatrix();
  }
  if (name === 'aos_cap_request') {
    const target = typeof args.target === 'string' ? args.target : '';
    if (!target) throw new Error('Missing required string argument: target');
    const req: CapabilityRequest = {
      kind: 'hw-compat',
      target,
      os: typeof args.os === 'string' ? args.os : undefined,
      arch: typeof args.arch === 'string' ? args.arch : undefined,
      requireHardwareCodec: Boolean(args.requireHardwareCodec),
      requireNativeBrowser: Boolean(args.requireNativeBrowser),
      requireUpstreamGpu: Boolean(args.requireUpstreamGpu),
    };
    return resolveCapabilityRequest(req, loadDeps(root), loadMatrix());
  }
  if (name === 'aos_cap_consume') {
    const target = typeof args.target === 'string' ? args.target : '';
    if (!target) throw new Error('Missing required string argument: target');
    const expectedTriplet =
      typeof args.expectedTriplet === 'string' ? args.expectedTriplet : undefined;
    const resolution = resolveCapabilityRequest(
      {
        kind: 'triplet-pin',
        target,
        os: typeof args.os === 'string' ? args.os : undefined,
        arch: typeof args.arch === 'string' ? args.arch : undefined,
      },
      loadDeps(root),
      loadMatrix(),
    );
    if (resolution.status !== 'hit') {
      return {
        allowed: false,
        reason: `status=${resolution.status}: ${resolution.gaps.join('; ')}`,
        resolution,
      };
    }
    if (expectedTriplet && resolution.triplet !== expectedTriplet) {
      return {
        allowed: false,
        reason: `SemVer-Triplet mismatch: expected=${expectedTriplet} actual=${resolution.triplet}`,
        resolution,
      };
    }
    return {
      allowed: true,
      repo: resolution.repo,
      triplet: resolution.triplet,
      commit: resolution.commit,
      evidence: resolution.evidence,
    };
  }
  throw new Error(`Unknown tool: ${name}`);
}

function send(msg: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  const { id, method, params = {} } = req;
  if (method === 'notifications/initialized') return;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'awesome-os-agent-cap', version: '1.0.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    const toolArgs =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    try {
      const data = handleToolCall(toolName, toolArgs);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        },
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
