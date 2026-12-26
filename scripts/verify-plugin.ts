import assert from 'node:assert/strict';
import { verifyDsh } from './verify-dsh.ts';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { JsonObjectSchema, parse } from '../packages/protocol/dist/index.js';

const root = resolve(process.argv[2] ?? '.');
const plugin = join(root, 'plugins/agent-tabset');
const entry = './runtime/gateway.js';
const version = parse(
  JsonObjectSchema,
  JSON.parse(readFileSync('package.json', 'utf8')),
)['version'];
assert(typeof version === 'string');
await verifyDsh(plugin, version);
for (const file of ['fixture.js', 'index.html']) {
  assert.deepEqual(
    readFileSync(join(plugin, 'playground', file)),
    readFileSync(join('apps/gateway/playground', file)),
    'Packaged Playground differs from the Gateway build: ' + file,
  );
}
assert.deepEqual(
  JSON.parse(readFileSync(join(plugin, 'codex-mcp.json'), 'utf8')),
  {
    mcpServers: {
      'agent-tabset': { command: 'node', cwd: '.', args: [entry] },
    },
  },
);
const home = mkdtempSync(join(tmpdir(), 'agent-tabset-smoke-'));
const proc = spawn(process.execPath, [entry], {
  cwd: plugin,
  env: {
    HOME: home,
    PATH: '',
    AGENT_TABSET_CONFIG: join(home, 'gateway.json'),
  },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const done = once(proc, 'close');
const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
const deadline = setTimeout(() => proc.kill(), 20000);
async function rpc(id: number, method: string, params: object) {
  proc.stdin.write(
    JSON.stringify({ id, method, params, jsonrpc: '2.0' }) + '\n',
  );
  const line = await lines.next();
  if (line.done) throw new Error('Gateway exited before responding');
  const response = parse(JsonObjectSchema, JSON.parse(line.value));
  assert.equal(response['id'], id);
  return parse(JsonObjectSchema, response['result']);
}
try {
  await rpc(1, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '1' },
  });
  proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const tools = (await rpc(2, 'tools/list', {}))['tools'];
  assert(Array.isArray(tools));
  assert.equal(tools.length, 15);
  const content = (
    await rpc(3, 'tools/call', { name: 'browser_status', arguments: {} })
  )['content'];
  assert(Array.isArray(content));
  const text = parse(JsonObjectSchema, content[0])['text'];
  assert(typeof text === 'string');
  const status = parse(JsonObjectSchema, JSON.parse(text));
  assert.equal(status['pluginVersion'], version);
  assert.equal(status['gatewayVersion'], version);
  assert.equal(status['state'], 'unpaired');
  assert.equal(status['ready'], false);
  assert.equal(status['nextAction'], 'CONNECT_IN_SETTINGS');
  const listing = await rpc(4, 'tools/call', {
    name: 'browser_adapter_list',
    arguments: {},
  });
  assert.equal(listing['isError'], true);
  assert.match(JSON.stringify(listing), /GATEWAY_REVIEW_REQUIRED/);
  console.log('Plugin stdio OK, 15 tools, fresh profile awaiting connection');
} finally {
  proc.stdin.end();
  await done;
  clearTimeout(deadline);
  rmSync(home, { recursive: true, force: true });
}
