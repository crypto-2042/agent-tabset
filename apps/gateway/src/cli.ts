#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { BridgeSettingsSchema, parse } from '@agent-tabset/protocol';
import { createGatewayServer } from './mcp/server.js';
import { startGatewayHub } from './transport/hub.js';
import { connectHubSession, rebindGateway } from './transport/hub-client.js';
import { computeGatewayBuildId } from './version.js';

async function main(): Promise<void> {
  const configPath =
    process.env['AGENT_TABSET_CONFIG'] ??
    join(homedir(), '.config/agent-tabset/gateway.json');
  const command = process.argv[2];
  if (process.argv.includes('--help')) {
    console.error(
      'AgentTabset MCP stdio gateway. Commands: agent-tabset init [extension-id] [port] | agent-tabset rebind. Config: AGENT_TABSET_CONFIG or ~/.config/agent-tabset/gateway.json',
    );
    return;
  }
  if (command === 'init') {
    // The extension ID is optional: when omitted, Settings supplies it during
    // pairing, so a user never has to copy it out of chrome://extensions.
    // Usage: init [extension-id] [port]
    const first = process.argv[3];
    const hasId = first !== undefined && first !== '' && !/^\d+$/.test(first);
    const port = Number((hasId ? process.argv[4] : first) ?? 17891);
    const settings = parse(BridgeSettingsSchema, {
      ...(hasId ? { extensionId: first } : {}),
      port,
      secret: randomBytes(32).toString('hex'),
    });
    await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
    await writeFile(configPath, JSON.stringify(settings, null, 2), {
      mode: 0o600,
      flag: 'wx',
    });
    console.error(
      [
        `Pairing config created at ${configPath}`,
        `  (port ${settings.port}${settings.extensionId ? `, extension ${settings.extensionId}` : ', extension learned during pairing'}).`,
        'Start the Gateway from your MCP client, then open Settings and click "Connect local Gateway".',
      ].join('\n'),
    );
    return;
  }
  if (command === 'rebind') {
    const result = await rebindGateway(configPath);
    console.error(
      result.live
        ? [
            `Gateway unbound and secret rotated in ${configPath} (port ${result.port}).`,
            'The running Gateway Hub was updated live — no MCP client restart needed.',
            'Open AgentTabset Settings and click "Connect local Gateway".',
          ].join('\n')
        : [
            `Gateway unbound and secret rotated in ${configPath} (port ${result.port}).`,
            'Start your MCP client, then open AgentTabset Settings and click "Connect local Gateway".',
          ].join('\n'),
    );
    return;
  }
  if (command === '--hub') {
    const buildId = await computeGatewayBuildId(fileURLToPath(import.meta.url));
    const hub = await startGatewayHub(configPath, { buildId });
    const closeHub = () => {
      void hub.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', closeHub);
    process.once('SIGTERM', closeHub);
    await hub.closed;
    return;
  }
  if (command !== undefined) throw new Error('Unknown command.');

  const cliPath = fileURLToPath(import.meta.url);
  const bridge = await connectHubSession(configPath, { cliPath });
  const handle = serveStdio(
    () => createGatewayServer(bridge, bridge.connectionId),
    {
      onerror: () => console.error('MCP connection error.'),
    },
  );
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void Promise.all([handle.close(), bridge.close()]).catch(() => {
      process.exitCode = 1;
    });
  };
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

main().catch(() => {
  console.error(
    'Gateway could not start. Check command, pairing config and loopback port.',
  );
  process.exitCode = 1;
});
