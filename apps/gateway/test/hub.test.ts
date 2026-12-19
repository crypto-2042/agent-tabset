import { randomUUID } from 'node:crypto';
import { createServer, connect as tcpConnect } from 'node:net';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_SWITCH_CLOSE_CODE,
  ConnectionIdSchema,
  SESSION_PROTOCOL,
  parse,
  RpcRequestSchema,
  safeParse,
} from '@agent-tabset/protocol';
import type { ConnectionId } from '@agent-tabset/protocol';
import { connectAndAuth } from '../src/transport/hub-socket.js';
import { proof } from '../src/transport/websocket.js';
import { hubDescriptorPath, startGatewayHub } from '../src/transport/hub.js';
import type { GatewayHub } from '../src/transport/hub.js';
import {
  connectHubSession,
  HubClientTransport,
  rebindGateway,
} from '../src/transport/hub-client.js';
import {
  computeGatewayBuildId,
  formatVersionMismatchNotice,
  GATEWAY_VERSION,
} from '../src/version.js';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

const extensionA = 'a'.repeat(32);
const extensionB = 'b'.repeat(32);

interface MockExtension {
  readonly hellos: { connectionId: string; clientType: string }[];
  readonly closeCodes: number[];
  holding(): boolean;
  holdNextCall(): () => void;
  close(): void;
}

async function connectMockExtension(options: {
  port: number;
  extensionId: string;
  secret: string;
  extensionVersion?: string;
  autoReconnectOnSwitch?: boolean;
  multiplexed?: boolean;
}): Promise<MockExtension> {
  const hellos: { connectionId: string; clientType: string }[] = [];
  const closeCodes: number[] = [];
  let closed = false;
  let currentSocket: WebSocket | undefined;
  let holdRelease: (() => void) | undefined;
  let holdPromise: Promise<void> | undefined;

  const openSocket = (): Promise<void> =>
    new Promise((resolveOpen, rejectOpen) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${options.port}`,
        options.multiplexed ? [SESSION_PROTOCOL] : [],
        {
          origin: `chrome-extension://${options.extensionId}`,
        },
      );
      currentSocket = socket;
      socket.once('error', rejectOpen);
      socket.once('open', () => {
        socket.off('error', rejectOpen);
        socket.on('error', () => {});
        socket.send(
          JSON.stringify({
            protocolVersion: 2,
            type: 'challenge',
            nonce: randomUUID().replaceAll('-', '').repeat(2),
          }),
        );
        resolveOpen();
      });
      socket.on('message', (data) => {
        const text = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : data instanceof ArrayBuffer
            ? Buffer.from(data).toString('utf8')
            : Buffer.concat(data).toString('utf8');
        const parsed = safeParse(RpcRequestSchema, JSON.parse(text));
        if (!parsed.success) return;
        const req = parsed.output;
        const respond = () => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (req.method === 'bridge.hello') {
            hellos.push({
              connectionId: req.connectionId,
              clientType: req.params.client.type,
            });
            socket.send(
              JSON.stringify({
                protocolVersion: 2,
                id: req.id,
                connectionId: req.connectionId,
                method: req.method,
                status: 'success',
                result: {
                  nonce: req.params.nonce,
                  proof: proof(
                    options.secret,
                    'extension',
                    req.connectionId,
                    req.params.nonce,
                  ),
                  extensionId: options.extensionId,
                  extensionVersion: options.extensionVersion ?? GATEWAY_VERSION,
                  capabilities: {
                    tasks: true,
                    webmcp: true,
                    adapters: false,
                    approvals: true,
                  },
                },
              }),
            );
            return;
          }
          socket.send(
            JSON.stringify({
              protocolVersion: 2,
              id: req.id,
              connectionId: req.connectionId,
              method: req.method,
              status: 'success',
              result: { tasks: [] },
            }),
          );
        };
        if (req.method !== 'bridge.hello' && holdPromise) {
          const wait = holdPromise;
          holdPromise = undefined;
          void wait.then(respond);
        } else {
          respond();
        }
      });
      socket.on('close', (code) => {
        closeCodes.push(code);
        if (
          !closed &&
          options.autoReconnectOnSwitch &&
          code === AGENT_SWITCH_CLOSE_CODE
        ) {
          const retry = () => {
            if (closed) return;
            void openSocket().catch(() => {
              if (!closed) setTimeout(retry, 30);
            });
          };
          setTimeout(retry, 20);
        }
      });
    });

  await openSocket();

  return {
    hellos,
    closeCodes,
    holding: () => !!holdRelease && !holdPromise,
    holdNextCall: () => {
      holdPromise = new Promise<void>((resolveHold) => {
        holdRelease = resolveHold;
      });
      return () => {
        holdRelease?.();
        holdRelease = undefined;
      };
    },
    close: () => {
      closed = true;
      currentSocket?.terminate();
    },
  };
}

function listRequest(connectionId: ConnectionId) {
  return parse(RpcRequestSchema, {
    protocolVersion: 2,
    id: randomUUID(),
    connectionId,
    method: 'browser_task_list',
    params: {},
  });
}

const cleanupDirs: string[] = [];
const cleanupHubs: GatewayHub[] = [];
const cleanupClients: HubClientTransport[] = [];
const cleanupExtensions: MockExtension[] = [];

afterEach(async () => {
  for (const ext of cleanupExtensions.splice(0)) ext.close();
  await Promise.all(cleanupClients.splice(0).map((client) => client.close()));
  await Promise.all(cleanupHubs.splice(0).map((hub) => hub.close()));
  await Promise.all(
    cleanupDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('shared Gateway Hub', () => {
  it('does not dispatch a request canceled while waiting for the Hub connection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-cancel-connect-'));
    cleanupDirs.push(dir);
    const configPath = join(dir, 'gateway.json');
    const controller = new AbortController();
    const sent: string[] = [];
    const fake = createServer((socket) => {
      socket.once('data', () => {
        controller.abort();
        socket.on('data', (chunk) => {
          sent.push(chunk.toString());
          if (chunk.toString().includes('"bye"'))
            socket.end('{"type":"bye_ok"}\n');
          else socket.destroy();
        });
        socket.write('{"type":"auth_ok","callScopes":true}\n');
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    const address = fake.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const client = new HubClientTransport(configPath, {
      cliPath: '',
      allowSpawn: false,
    });
    try {
      await writeFile(
        hubDescriptorPath(configPath),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port: address.port,
          token: 'a'.repeat(64),
          configPath,
          buildId: 'b'.repeat(64),
        }),
      );
      await expect(
        client.request(listRequest(client.connectionId), controller.signal),
      ).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
      expect(sent.join('')).not.toContain('"request"');
    } finally {
      await client.close();
      await new Promise<void>((resolve) => fake.close(() => resolve()));
    }
  });

  it('accepts parallel call scopes and correlates identical request IDs by owner', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-multi-'));
    cleanupDirs.push(dir);
    const configPath = join(dir, 'gateway.json');
    const settings = {
      extensionId: extensionA,
      port: await freePort(),
      secret: '2'.repeat(64),
    };
    await writeFile(configPath, JSON.stringify(settings), { mode: 0o600 });
    const hub = await startGatewayHub(configPath, {
      discoveryPort: await freePort(),
      startupGraceMs: 0,
    });
    cleanupHubs.push(hub);
    const [alpha, beta] = await Promise.all(
      [0, 1].map(() =>
        connectHubSession(configPath, { cliPath: '', allowSpawn: false }),
      ),
    );
    if (!alpha || !beta) throw new Error('Missing clients');
    cleanupClients.push(alpha, beta);
    const ext = await connectMockExtension({ ...settings, multiplexed: true });
    cleanupExtensions.push(ext);
    await Promise.all([
      alpha.connect({ type: 'codex' }),
      beta.connect({ type: 'workbuddy' }),
    ]);
    await expect(
      connectAndAuth(hub.descriptor, {
        role: 'session',
        connectionId: alpha.connectionId,
      }),
    ).rejects.toThrow();
    // Frames already buffered when a session exits must not reopen that owner.
    const connectionId = parse(ConnectionIdSchema, randomUUID());
    const transient = await connectAndAuth(hub.descriptor, {
      role: 'session',
      connectionId,
    });
    const trailing = listRequest(connectionId);
    const closed = new Promise<void>((resolve) => transient.onClose(resolve));
    transient.socket.write(
      '{"type":"bye"}\n' +
        JSON.stringify({
          type: 'request',
          id: trailing.id,
          client: { type: 'unknown' },
          request: trailing,
        }) +
        '\n',
    );
    await closed;
    await alpha.request(listRequest(alpha.connectionId));
    expect(ext.hellos.map((hello) => hello.connectionId)).toEqual([
      alpha.connectionId,
    ]);
    const signal = new AbortController().signal;
    const a = await alpha.beginCall(signal);
    const b = await beta.beginCall(signal);
    const request = listRequest(alpha.connectionId);
    const release = ext.holdNextCall();
    const first = a.request(request, signal);
    await expect.poll(() => ext.hellos.length).toBe(1);
    // Wait for A's request to reach the held callback before issuing B.
    await expect.poll(() => ext.holding()).toBe(true);
    const second = await b.request(
      { ...request, connectionId: beta.connectionId },
      signal,
    );
    expect(second.connectionId).toBe(beta.connectionId);
    b.close();
    await beta.close();
    release();
    expect((await first).connectionId).toBe(alpha.connectionId);
    a.close();
    expect(ext.closeCodes).toEqual([]);
    expect(ext.hellos.map((item) => item.clientType)).toEqual([
      'codex',
      'workbuddy',
    ]);
  });

  it('switches on demand for legacy extensions and cleans up on last exit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-hub-'));
    cleanupDirs.push(dir);
    const configPath = join(dir, 'gateway.json');
    const wsPort = await freePort();
    const discoveryPort = await freePort();
    const secret = '1'.repeat(64);
    await writeFile(
      configPath,
      JSON.stringify({ extensionId: extensionA, port: wsPort, secret }),
      { mode: 0o600 },
    );

    const hub = await startGatewayHub(configPath, {
      discoveryPort,
      startupGraceMs: 0,
    });
    cleanupHubs.push(hub);

    // Hub descriptor is private (0600).
    const descPath = hubDescriptorPath(configPath);
    expect((await stat(descPath)).mode & 0o777).toBe(0o600);

    // Unauthenticated or wrong-token IPC connections are rejected immediately.
    await new Promise<void>((resolveRejected) => {
      const rogue = tcpConnect({
        host: '127.0.0.1',
        port: hub.descriptor.port,
      });
      rogue.once('connect', () => {
        rogue.write(
          `${JSON.stringify({
            type: 'auth',
            version: 1,
            token: '0'.repeat(64),
            configPath: hub.descriptor.configPath,
            role: 'admin',
          })}\n`,
        );
      });
      rogue.once('close', () => resolveRejected());
    });

    // A pre-scope stdio shim may ask to upgrade on reconnect. Its admin
    // request must leave this Hub running and allow the old shim to reattach.
    const legacyUpgrade = await new Promise<string>(
      (resolveReply, rejectReply) => {
        const admin = tcpConnect({
          host: '127.0.0.1',
          port: hub.descriptor.port,
        });
        let received = '';
        admin.once('error', rejectReply);
        admin.on('data', (data) => {
          received += data.toString();
        });
        admin.once('end', () => resolveReply(received));
        admin.once('connect', () => {
          const { token, configPath } = hub.descriptor;
          admin.write(
            `${JSON.stringify({ type: 'auth', version: 1, token, configPath, role: 'admin' })}\n{"type":"upgrade"}\n`,
          );
        });
      },
    );
    expect(legacyUpgrade).toContain(
      '"type":"upgrade_error","code":"RESOURCE_LIMIT"',
    );

    const claude = await connectHubSession(configPath, {
      cliPath: '',
      allowSpawn: false,
    });
    const codex = await connectHubSession(configPath, {
      cliPath: '',
      allowSpawn: false,
    });
    cleanupClients.push(claude, codex);

    const ext = await connectMockExtension({
      port: wsPort,
      extensionId: extensionA,
      secret,
      autoReconnectOnSwitch: true,
    });
    cleanupExtensions.push(ext);

    await claude.connect({ type: 'claude-code', name: 'claude-code' });
    await codex.connect({ type: 'codex', name: 'codex' });

    await expect(codex.status()).resolves.toMatchObject({
      state: 'waiting_for_task',
    });
    expect(ext.hellos).toHaveLength(0);
    // Session A cannot forge Session B's connectionId.
    await expect(
      claude.request(listRequest(codex.connectionId)),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // Agent A activates the extension bridge.
    await expect(
      claude.request(listRequest(claude.connectionId)),
    ).resolves.toMatchObject({ status: 'success', result: { tasks: [] } });
    expect(ext.hellos).toEqual([
      { connectionId: claude.connectionId, clientType: 'claude-code' },
    ]);

    await expect(codex.status()).resolves.toEqual({
      state: 'authenticated',
      gatewayVersion: GATEWAY_VERSION,
      extensionVersion: GATEWAY_VERSION,
      userScriptsAvailable: false,
    });
    expect(ext.hellos).toHaveLength(1);
    // While Agent A has an in-flight call, Agent B is rejected with RESOURCE_LIMIT
    // rather than interrupting Agent A.
    const release = ext.holdNextCall();
    const inFlightA = claude.request(listRequest(claude.connectionId));
    await expect(
      codex.request(listRequest(codex.connectionId)),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    release();
    await expect(inFlightA).resolves.toMatchObject({ status: 'success' });

    // A composite MCP call still owns the browser while it has no pending RPC.
    const scope = await claude.beginCall(new AbortController().signal);
    await expect(
      scope.request(listRequest(claude.connectionId)),
    ).resolves.toMatchObject({ status: 'success' });
    await expect(
      codex.beginCall(new AbortController().signal),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    await expect(
      codex.request(listRequest(codex.connectionId)),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    expect(ext.closeCodes).not.toContain(AGENT_SWITCH_CLOSE_CODE);
    scope.close();

    // Once Agent A is idle, Agent B switches smoothly via close code 4001 (even with
    // two parallel requests from Agent B).
    const [b1, b2] = await Promise.all([
      codex.request(listRequest(codex.connectionId)),
      codex.request(listRequest(codex.connectionId)),
    ]);
    expect(b1).toMatchObject({ status: 'success', result: { tasks: [] } });
    expect(b2).toMatchObject({ status: 'success', result: { tasks: [] } });
    expect(ext.closeCodes).toContain(AGENT_SWITCH_CLOSE_CODE);
    expect(ext.hellos).toEqual([
      { connectionId: claude.connectionId, clientType: 'claude-code' },
      { connectionId: codex.connectionId, clientType: 'codex' },
    ]);

    // Closing Agent A while Agent B is still connected leaves the Hub alive for Agent B.
    await claude.close();
    await expect(
      codex.request(listRequest(codex.connectionId)),
    ).resolves.toMatchObject({ status: 'success' });

    // Closing the last session (Agent B) shuts down the Hub and removes the descriptor.
    await codex.close();
    await hub.closed;
    await expect(readFile(descPath, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rebinds live via CLI without restarting connected MCP sessions and supports offline rebind', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-rebind-'));
    cleanupDirs.push(dir);
    const configPath = join(dir, 'gateway.json');
    const wsPort = await freePort();
    const discoveryPort = await freePort();
    const originalSecret = '2'.repeat(64);
    await writeFile(
      configPath,
      JSON.stringify({
        extensionId: extensionA,
        port: wsPort,
        secret: originalSecret,
      }),
      { mode: 0o600 },
    );

    const hub = await startGatewayHub(configPath, {
      discoveryPort,
      startupGraceMs: 0,
    });
    cleanupHubs.push(hub);

    const session = await connectHubSession(configPath, {
      cliPath: '',
      allowSpawn: false,
    });
    cleanupClients.push(session);

    const ext1 = await connectMockExtension({
      port: wsPort,
      extensionId: extensionA,
      secret: originalSecret,
    });
    cleanupExtensions.push(ext1);

    await session.connect({ type: 'claude-code', name: 'claude-code' });
    await expect(
      session.request(listRequest(session.connectionId)),
    ).resolves.toMatchObject({ status: 'success' });

    // Browser pairing from a different extension ID is still refused before CLI rebind.
    const refused = await fetch(`http://127.0.0.1:${discoveryPort}/pairing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: extensionB }),
    });
    expect(refused.status).toBe(409);

    // Explicit CLI rebind updates the live Hub without dropping the MCP session.
    const originalConfig = await readFile(configPath, 'utf8');
    await writeFile(configPath, '{broken');
    await expect(rebindGateway(configPath)).rejects.toThrow();
    expect(await readFile(configPath, 'utf8')).toBe('{broken');
    await writeFile(configPath, originalConfig);
    const liveRebind = await rebindGateway(configPath);
    expect(liveRebind).toEqual({ live: true, port: wsPort });

    // Old extension is unbound; session sees GATEWAY_REVIEW_REQUIRED instead of crashing.
    await expect(
      session.connect({ type: 'claude-code', name: 'claude-code' }),
    ).rejects.toMatchObject({ code: 'GATEWAY_REVIEW_REQUIRED' });

    // Disk config now has no extensionId and a freshly rotated secret.
    const unboundConfig = JSON.parse(await readFile(configPath, 'utf8')) as {
      extensionId?: string;
      port: number;
      secret: string;
    };
    expect(unboundConfig.extensionId).toBeUndefined();
    expect(unboundConfig.port).toBe(wsPort);
    expect(unboundConfig.secret).not.toBe(originalSecret);

    // Extension B pairs live via discovery -> Hub binds WebSocket live for Extension B.
    const answerRes = await fetch(`http://127.0.0.1:${discoveryPort}/pairing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: extensionB }),
    });
    expect(answerRes.status).toBe(200);
    const answer = (await answerRes.json()) as {
      port: number;
      token: string;
      configured: boolean;
    };
    expect(answer.configured).toBe(false);
    const offerRes = await fetch(
      `http://127.0.0.1:${answer.port}/pair/${answer.token}`,
    );
    expect(offerRes.status).toBe(200);
    const offer = (await offerRes.json()) as {
      settings: { extensionId: string; port: number; secret: string };
    };
    expect(offer.settings).toEqual({
      extensionId: extensionB,
      port: wsPort,
      secret: unboundConfig.secret,
    });

    // Wait briefly for Hub's async bridge.bind(bound) to listen, then verify old extension
    // cannot connect and new extension serves the EXACT SAME MCP session with zero restart.
    await expect
      .poll(async () => {
        try {
          await session.connect({ type: 'claude-code', name: 'claude-code' });
          return 'bound';
        } catch {
          return 'unbound';
        }
      })
      .toBe('bound');

    const rejectedOld = new WebSocket(`ws://127.0.0.1:${wsPort}`, {
      origin: `chrome-extension://${extensionA}`,
    });
    await new Promise<void>((resolveRejected) =>
      rejectedOld.once('error', () => resolveRejected()),
    );
    expect(rejectedOld.readyState).not.toBe(WebSocket.OPEN);

    const ext2 = await connectMockExtension({
      port: wsPort,
      extensionId: extensionB,
      secret: unboundConfig.secret,
    });
    cleanupExtensions.push(ext2);

    await expect(
      session.request(listRequest(session.connectionId)),
    ).resolves.toMatchObject({ status: 'success', result: { tasks: [] } });

    // Shut down Hub, then verify offline rebind resets config on disk cleanly.
    await session.close();
    await hub.closed;
    const offlineRebind = await rebindGateway(configPath);
    expect(offlineRebind).toEqual({ live: false, port: wsPort });
    const afterOffline = JSON.parse(await readFile(configPath, 'utf8')) as {
      extensionId?: string;
      port: number;
      secret: string;
    };
    expect(afterOffline.extensionId).toBeUndefined();
    expect(afterOffline.port).toBe(wsPort);
    expect(afterOffline.secret).not.toBe(unboundConfig.secret);
  });

  it('auto-spawns one detached Hub across concurrent CLI shims, rebinds live, and shuts down cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-spawn-hub-'));
    cleanupDirs.push(dir);
    const configPath = join(dir, 'gateway.json');
    const wsPort = await freePort();
    const secret = '9'.repeat(64);
    await writeFile(
      configPath,
      JSON.stringify({ extensionId: extensionA, port: wsPort, secret }),
      { mode: 0o600 },
    );

    const cliPath = resolve('apps/gateway/dist/cli.js');
    // Launch two shims concurrently against the same config: lockfile mediation must
    // converge on a single detached Hub with zero EADDRINUSE errors.
    const [shimA, shimB] = await Promise.all([
      connectHubSession(configPath, { cliPath }),
      connectHubSession(configPath, { cliPath }),
    ]);
    cleanupClients.push(shimA, shimB);

    const descPath = hubDescriptorPath(configPath);
    const descriptor = JSON.parse(await readFile(descPath, 'utf8')) as {
      pid: number;
      port: number;
    };
    expect(descriptor.pid).toBeGreaterThan(0);

    const ext = await connectMockExtension({
      port: wsPort,
      extensionId: extensionA,
      secret,
      autoReconnectOnSwitch: true,
    });
    cleanupExtensions.push(ext);

    await shimA.connect({ type: 'claude-code', name: 'claude-code' });
    await shimB.connect({ type: 'codex', name: 'codex' });
    await expect(
      shimA.request(listRequest(shimA.connectionId)),
    ).resolves.toMatchObject({ status: 'success', result: { tasks: [] } });
    await expect(
      shimB.request(listRequest(shimB.connectionId)),
    ).resolves.toMatchObject({ status: 'success', result: { tasks: [] } });

    // Live rebind against the real detached Hub process.
    const rebound = await rebindGateway(configPath);
    expect(rebound).toEqual({ live: true, port: wsPort });
    await expect(
      shimA.connect({ type: 'claude-code', name: 'claude-code' }),
    ).rejects.toMatchObject({ code: 'GATEWAY_REVIEW_REQUIRED' });

    // Closing both shims cleanly tears down the detached Hub and removes its descriptor.
    await shimA.close();
    await shimB.close();
    await expect(readFile(descPath, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each([GATEWAY_VERSION, '99.0.0'])(
    'reuses a different build of Hub %s without downgrade',
    async (gatewayVersion) => {
      const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-version-'));
      cleanupDirs.push(dir);
      const configPath = join(dir, 'gateway.json');
      const hub = await startGatewayHub(configPath, {
        discoveryPort: await freePort(),
        startupGraceMs: 0,
        buildId: '0'.repeat(64),
        gatewayVersion,
      });
      cleanupHubs.push(hub);
      const client = await connectHubSession(configPath, {
        cliPath: resolve('apps/gateway/dist/cli.js'),
      });
      cleanupClients.push(client);
      await expect(client.status()).resolves.toEqual({
        state: 'unpaired',
        gatewayVersion,
      });
      expect(
        JSON.parse(await readFile(hubDescriptorPath(configPath), 'utf8')),
      ).toMatchObject({ pid: process.pid });
    },
  );

  it('auto-upgrades a stale idle Hub on MCP launch and reconnects existing sessions transparently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-upgrade-hub-'));
    cleanupDirs.push(dir);
    const configPath = join(dir, 'gateway.json');
    const wsPort = await freePort();
    const discoveryPort = await freePort();
    const secret = '7'.repeat(64);
    await writeFile(
      configPath,
      JSON.stringify({ extensionId: extensionA, port: wsPort, secret }),
      { mode: 0o600 },
    );

    const cliPath = resolve('apps/gateway/dist/cli.js');
    const diskBuildId = await computeGatewayBuildId(cliPath);
    const staleBuildId = '0'.repeat(64);
    expect(diskBuildId).not.toBe(staleBuildId);

    // Start an older Hub with a stale buildId.
    const oldHub = await startGatewayHub(configPath, {
      discoveryPort,
      startupGraceMs: 0,
      buildId: staleBuildId,
      gatewayVersion: '0.0.9',
    });
    cleanupHubs.push(oldHub);

    // An existing AI agent (Claude Code) is already attached to the old Hub.
    const oldCliPath = join(dir, 'old-build', 'cli.js');
    await mkdir(join(dir, 'old-build'));
    await writeFile(oldCliPath, '// Older shim installation.');
    const existingClient = await connectHubSession(configPath, {
      cliPath: oldCliPath,
      expectedBuildId: staleBuildId,
      onNotice: () => {},
    });
    cleanupClients.push(existingClient);

    const ext = await connectMockExtension({
      port: wsPort,
      extensionId: extensionA,
      secret,
      autoReconnectOnSwitch: true,
    });
    cleanupExtensions.push(ext);

    await existingClient.connect({ type: 'claude-code', name: 'claude-code' });
    await expect(
      existingClient.request(listRequest(existingClient.connectionId)),
    ).resolves.toMatchObject({ status: 'success', result: { tasks: [] } });

    // A newly started AI agent (Codex) detects the newer buildId on disk, drains the
    // old Hub cleanly, and spawns the new detached Hub automatically.
    const notices: string[] = [];
    const newClient = await connectHubSession(configPath, {
      cliPath,
      onNotice: (message) => notices.push(message),
    });
    cleanupClients.push(newClient);

    await oldHub.closed;
    expect(
      notices.some((line) =>
        line.includes('Upgraded local AgentTabset Gateway Hub'),
      ),
    ).toBe(true);

    const descPath = hubDescriptorPath(configPath);
    const upgraded = JSON.parse(await readFile(descPath, 'utf8')) as {
      pid: number;
      buildId: string;
    };
    expect(upgraded.buildId).toBe(diskBuildId);
    expect(upgraded.pid).not.toBe(process.pid);

    // Wait briefly for the mock extension's fast reconnect (triggered by close 4001),
    // then verify BOTH the new client AND the never-restarted existing client succeed!
    await newClient.connect({ type: 'codex', name: 'codex' });
    await expect
      .poll(async () => {
        try {
          const reply = await newClient.request(
            listRequest(newClient.connectionId),
          );
          return reply.status;
        } catch {
          return 'retry';
        }
      })
      .toBe('success');

    await existingClient.connect({ type: 'claude-code', name: 'claude-code' });
    await expect(
      existingClient.request(listRequest(existingClient.connectionId)),
    ).resolves.toMatchObject({ status: 'success', result: { tasks: [] } });

    await newClient.close();
    await existingClient.close();
    await expect(readFile(descPath, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('defers Hub hot-upgrade without interrupting an in-flight call and reports extension version mismatch once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-busy-upgrade-'));
    cleanupDirs.push(dir);
    const configPath = join(dir, 'gateway.json');
    const wsPort = await freePort();
    const discoveryPort = await freePort();
    const secret = '8'.repeat(64);
    await writeFile(
      configPath,
      JSON.stringify({ extensionId: extensionA, port: wsPort, secret }),
      { mode: 0o600 },
    );

    const cliPath = resolve('apps/gateway/dist/cli.js');
    const staleBuildId = '0'.repeat(64);
    const oldHub = await startGatewayHub(configPath, {
      discoveryPort,
      startupGraceMs: 0,
      buildId: staleBuildId,
      gatewayVersion: '0.0.9',
      drainTimeoutMs: 120,
    });
    cleanupHubs.push(oldHub);

    const busyNotices: string[] = [];
    const busyClient = await connectHubSession(configPath, {
      cliPath,
      allowSpawn: false,
      gatewayVersion: '0.0.8',
      onNotice: (message) => busyNotices.push(message),
    });
    cleanupClients.push(busyClient);

    const ext = await connectMockExtension({
      port: wsPort,
      extensionId: extensionA,
      secret,
      extensionVersion: '0.0.7',
    });
    cleanupExtensions.push(ext);

    await busyClient.connect({ type: 'claude-code', name: 'claude-code' });
    // First call triggers handshake and observes extension v0.0.7 vs gateway v0.0.8.
    await expect(
      busyClient.request(listRequest(busyClient.connectionId)),
    ).resolves.toMatchObject({ status: 'success' });
    // Second call must not emit a duplicate mismatch notice.
    await expect(
      busyClient.request(listRequest(busyClient.connectionId)),
    ).resolves.toMatchObject({ status: 'success' });
    expect(busyNotices).toEqual([
      'AgentTabset version mismatch: Chrome extension is v0.0.7, Gateway is v0.0.8. Reload the updated extension in chrome://extensions.',
    ]);

    // Hold a live call in flight while a newer client connects: upgrade must defer cleanly
    // instead of terminating the active call.
    const release = ext.holdNextCall();
    const inFlight = busyClient.request(listRequest(busyClient.connectionId));
    const upgradeNotices: string[] = [];
    const newcomer = await connectHubSession(configPath, {
      cliPath,
      onNotice: (message) => upgradeNotices.push(message),
    });
    cleanupClients.push(newcomer);

    expect(
      upgradeNotices.some((line) =>
        line.includes(
          'Skipped Gateway Hub hot-upgrade while another agent call is in flight',
        ),
      ),
    ).toBe(true);
    release();
    await expect(inFlight).resolves.toMatchObject({ status: 'success' });

    await newcomer.close();
    await busyClient.close();
    await oldHub.closed;
  });

  it('hashes compiled Gateway files deterministically and formats version mismatch guidance', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-tabset-buildid-'));
    cleanupDirs.push(dir);
    const cliFile = join(dir, 'cli.js');
    await writeFile(cliFile, 'console.log(1);\n', 'utf8');
    const first = await computeGatewayBuildId(cliFile);
    const repeat = await computeGatewayBuildId(cliFile);
    expect(first).toBe(repeat);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(cliFile, 'console.log(2);\n', 'utf8');
    const changed = await computeGatewayBuildId(cliFile);
    expect(changed).not.toBe(first);

    expect(formatVersionMismatchNotice('0.7.0', '0.7.0')).toBeUndefined();
    expect(formatVersionMismatchNotice('0.6.9', '0.7.0')).toContain(
      'Reload the updated extension',
    );
    expect(formatVersionMismatchNotice('0.8.0', '0.7.0')).toContain(
      'Rebuild or update the Gateway',
    );
  });
});
