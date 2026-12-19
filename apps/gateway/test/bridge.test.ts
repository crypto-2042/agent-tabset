import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import {
  parse,
  safeParse,
  parseBoundBridgeSettings,
  RpcRequestSchema,
  REQUEST_TIMEOUT_MS,
  SESSION_PROTOCOL,
} from '@agent-tabset/protocol';
import type { BridgeSettings } from '@agent-tabset/protocol';
import { DeferredBridgeTransport } from '../src/transport/deferred.js';
import { LocalWebSocketTransport, proof } from '../src/transport/websocket.js';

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
const extensionId = 'a'.repeat(32);
const request = () =>
  parse(RpcRequestSchema, {
    protocolVersion: 2,
    id: randomUUID(),
    connectionId: '11111111-1111-4111-8111-111111111111',
    method: 'browser_task_list',
    params: {},
  });

describe('loopback bridge', () => {
  it('withholds the session list from an unverified subscriber', async () => {
    const settings = {
      extensionId,
      secret: 'b'.repeat(64),
      port: await freePort(),
    };
    const bridge = new LocalWebSocketTransport(settings, {
      allowAgentSwitch: true,
    });
    await bridge.start();
    const socket = new WebSocket(
      'ws://127.0.0.1:' + settings.port,
      SESSION_PROTOCOL,
      { origin: 'chrome-extension://' + extensionId },
    );
    const frames: string[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.once('open', () =>
          socket.send(
            JSON.stringify({
              type: 'challenge',
              protocolVersion: 2,
              nonce: 'c'.repeat(64),
            }),
          ),
        );
        socket.on('message', (data) => {
          if (!Buffer.isBuffer(data)) throw new Error('Expected a text frame');
          frames.push(data.toString('utf8'));
          if (frames.length === 1) {
            bridge.updateSessions([]);
            socket.send(
              JSON.stringify({ type: 'sessions.proof', proof: '0'.repeat(64) }),
            );
          }
        });
        socket.once('close', () => resolve());
      });
      expect(frames).toEqual([expect.stringContaining('sessions.challenge')]);
    } finally {
      socket.terminate();
      await bridge.close();
    }
  });

  it('authenticates with HMAC, correlates replies, and honors cancellation', async () => {
    const settings: BridgeSettings = {
      extensionId,
      secret: 'b'.repeat(64),
      port: await freePort(),
    };
    const bridge = new LocalWebSocketTransport(settings);
    await bridge.start();
    const socket = new WebSocket(`ws://127.0.0.1:${settings.port}`, {
      origin: `chrome-extension://${extensionId}`,
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send(
      JSON.stringify({
        protocolVersion: 2,
        type: 'challenge',
        nonce: 'c'.repeat(64),
      }),
    );
    let ignore = false;
    socket.on('message', (data) => {
      const raw: unknown = JSON.parse(
        Buffer.isBuffer(data)
          ? data.toString('utf8')
          : data instanceof ArrayBuffer
            ? Buffer.from(data).toString('utf8')
            : Buffer.concat(data).toString('utf8'),
      );
      const parsed = safeParse(RpcRequestSchema, raw);
      if (!parsed.success) return;
      const req = parsed.output;
      if (req.method !== 'bridge.hello' && ignore) return;
      const result =
        req.method === 'bridge.hello'
          ? {
              nonce: req.params.nonce,
              proof: proof(
                settings.secret,
                'extension',
                req.connectionId,
                req.params.nonce,
              ),
              extensionId,
              extensionVersion: '0.1.0',
              capabilities: {
                tasks: true,
                webmcp: true,
                adapters: false,
              },
            }
          : { tasks: [] };
      socket.send(
        JSON.stringify({
          protocolVersion: 2,
          id: req.id,
          connectionId: req.connectionId,
          method: req.method,
          status: 'success',
          result,
        }),
      );
    });
    try {
      await expect(bridge.request(request())).resolves.toMatchObject({
        status: 'success',
        result: { tasks: [] },
      });
      ignore = true;
      const saturated = new AbortController();
      const waiting = Array.from({ length: 128 }, () =>
        bridge
          .request(request(), saturated.signal)
          .catch((error: unknown) => error),
      );
      await expect(bridge.request(request())).rejects.toMatchObject({
        code: 'RESOURCE_LIMIT',
      });
      saturated.abort();
      expect((await Promise.all(waiting)).length).toBe(128);
      const controller = new AbortController();
      const pending = bridge.request(request(), controller.signal);
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        code: 'REQUEST_CANCELLED',
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const timeout = expect(bridge.request(request())).rejects.toMatchObject({
        code: 'REQUEST_TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      await timeout;
      vi.useRealTimers();
    } finally {
      vi.useRealTimers();
      socket.terminate();
      await bridge.close();
    }
  });

  it('rejects foreign origins and invalid handshake proof', async () => {
    const settings: BridgeSettings = {
      extensionId,
      secret: 'b'.repeat(64),
      port: await freePort(),
    };
    const bridge = new LocalWebSocketTransport(settings);
    await bridge.start();
    try {
      const foreign = new WebSocket(`ws://127.0.0.1:${settings.port}`, {
        origin: 'https://evil.test',
      });
      await new Promise<void>((resolve) =>
        foreign.once('error', () => resolve()),
      );
      expect(foreign.readyState).not.toBe(WebSocket.OPEN);
      const socket = new WebSocket(`ws://127.0.0.1:${settings.port}`, {
        origin: `chrome-extension://${extensionId}`,
      });
      await new Promise<void>((resolve) => socket.once('open', resolve));
      socket.send(
        JSON.stringify({
          protocolVersion: 2,
          type: 'challenge',
          nonce: 'd'.repeat(64),
        }),
      );
      socket.on('message', (data) => {
        const req = parse(
          RpcRequestSchema,
          JSON.parse(
            Buffer.isBuffer(data)
              ? data.toString('utf8')
              : data instanceof ArrayBuffer
                ? Buffer.from(data).toString('utf8')
                : Buffer.concat(data).toString('utf8'),
          ),
        );
        if (req.method !== 'bridge.hello') return;
        socket.send(
          JSON.stringify({
            protocolVersion: 2,
            id: req.id,
            connectionId: req.connectionId,
            method: req.method,
            status: 'success',
            result: {
              nonce: req.params.nonce,
              proof: '0'.repeat(64),
              extensionId,
              extensionVersion: '1',
              capabilities: {
                tasks: true,
                webmcp: false,
                adapters: false,
              },
            },
          }),
        );
      });
      await expect(bridge.request(request())).rejects.toMatchObject({
        code: 'INVALID_HANDSHAKE',
      });
      socket.terminate();
    } finally {
      await bridge.close();
    }
  });
});

it('disconnects malformed bridge replies before admitting any operation', async () => {
  const settings: BridgeSettings = {
    extensionId,
    secret: 'b'.repeat(64),
    port: await freePort(),
  };
  const bridge = new LocalWebSocketTransport(settings);
  await bridge.start();
  const socket = new WebSocket(`ws://127.0.0.1:${settings.port}`, {
    origin: `chrome-extension://${extensionId}`,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send(
      JSON.stringify({
        protocolVersion: 2,
        type: 'challenge',
        nonce: 'c'.repeat(64),
      }),
    );
    socket.on('message', () => socket.send('{ malformed'));
    await expect(bridge.request(request())).rejects.toMatchObject({
      code: 'GATEWAY_DISCONNECTED',
    });
  } finally {
    socket.terminate();
    await bridge.close();
  }
});

it('binds handshake proofs to the role, connection, and fresh challenge', () => {
  const signature = proof(
    'a'.repeat(64),
    'gateway',
    ownerForProof,
    'b'.repeat(64),
  );
  expect(signature).not.toBe(
    proof('a'.repeat(64), 'extension', ownerForProof, 'b'.repeat(64)),
  );
  expect(signature).not.toBe(
    proof('a'.repeat(64), 'gateway', ownerForProof, 'c'.repeat(64)),
  );
  expect(signature).not.toBe(
    proof('a'.repeat(64), 'gateway', 'other-connection', 'b'.repeat(64)),
  );
});
const ownerForProof = '11111111-1111-4111-8111-111111111111';

it('fails fast with GATEWAY_REVIEW_REQUIRED before pairing binds and connects live afterward', async () => {
  const transport = new DeferredBridgeTransport();
  try {
    await expect(transport.connect({ type: 'unknown' })).rejects.toMatchObject({
      code: 'GATEWAY_REVIEW_REQUIRED',
    });
    await expect(transport.request(request())).rejects.toMatchObject({
      code: 'GATEWAY_REVIEW_REQUIRED',
    });
    const settings = parseBoundBridgeSettings({
      extensionId,
      secret: 'b'.repeat(64),
      port: await freePort(),
    });
    await transport.bind(settings);
    // Bound but no extension connected yet -> connect succeeds, request fails with GATEWAY_DISCONNECTED.
    await transport.connect({ type: 'unknown' });
    await expect(transport.request(request())).rejects.toMatchObject({
      code: 'GATEWAY_DISCONNECTED',
    });
  } finally {
    await transport.close();
  }
});
