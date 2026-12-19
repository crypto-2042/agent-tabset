import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExtensionBridge } from '../runtime/bridge.js';
import { BridgeManager } from '../runtime/bridges.js';
import type { BridgePeer } from '../runtime/bridges.js';
import { GatewayRepository } from '../runtime/gateways.js';
import {
  parse,
  GatewayProfileSchema,
  BridgeChallengeSchema,
  RpcResponseSchema,
  safeError,
  REQUEST_TIMEOUT_MS,
  ConnectionIdSchema,
  scopedConnectionId,
} from '@agent-tabset/protocol';
import type {
  RpcRequest,
  RpcResponse,
  GatewayProfile,
  ActiveConnection,
} from '@agent-tabset/protocol';

class Socket {
  static OPEN = 1;
  static CLOSING = 2;
  static instances: Socket[] = [];
  readyState = 0;
  frames: unknown[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly url: string) {
    Socket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  send(value: string) {
    const raw: unknown = JSON.parse(value);
    this.frames.push(raw);
  }
  receive(value: unknown) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}
const extensionId = 'a'.repeat(32);
const settings = { extensionId, port: 17891, secret: 'b'.repeat(64) };
const wireId = parse(
  ConnectionIdSchema,
  '11111111-1111-4111-8111-111111111111',
);
const activity = {
  append: () => Promise.resolve(),
  list: () => Promise.resolve([]),
};
function profile(port = 17891) {
  return parse(GatewayProfileSchema, {
    id: crypto.randomUUID(),
    settings: { ...settings, port },
  });
}
function reply(request: RpcRequest): RpcResponse {
  return parse(RpcResponseSchema, {
    protocolVersion: 2,
    id: request.id,
    connectionId: request.connectionId,
    method: request.method,
    status: 'success',
    result: { tasks: [] },
  });
}
async function connect(peer: ExtensionBridge, value: GatewayProfile) {
  await peer.reconnect();
  const socket = Socket.instances.at(-1);
  if (!socket) throw new Error('No socket');
  socket.open();
  const nonce = parse(BridgeChallengeSchema, socket.frames[0]).nonce;
  socket.receive({
    protocolVersion: 2,
    id: crypto.randomUUID(),
    connectionId: wireId,
    method: 'bridge.hello',
    params: {
      nonce,
      client: { type: 'unknown', name: 'Fixture peer' },
      proof: createHmac('sha256', Buffer.from(value.settings.secret, 'hex'))
        .update(`gateway:${wireId}:${nonce}`)
        .digest('hex'),
    },
  });
  await vi.waitFor(() => expect(socket.frames.length).toBe(2));
  expect(parse(RpcResponseSchema, socket.frames[1])).toMatchObject({
    method: 'bridge.hello',
    connectionId: wireId,
    status: 'success',
  });
  return socket;
}
function environment() {
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('chrome', {
    runtime: { id: extensionId, getManifest: () => ({ version: '0.3.0' }) },
    userScripts: { getScripts: () => Promise.resolve([]) },
  });
}
afterEach(() => vi.unstubAllGlobals());
describe('scoped live bridge routing', () => {
  it('isolates duplicate request IDs, cancellation and session exit on one socket', async () => {
    environment();
    const value = profile();
    const lost: string[] = [];
    const signals: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const peer = new ExtensionBridge(
      value,
      {
        handle: async (request, _client, signal) => {
          signals.push(signal);
          await gate;
          return reply(request);
        },
      },
      activity,
      (owner) => {
        lost.push(owner);
        return Promise.resolve();
      },
    );
    const socket = await connect(peer, value);
    const second = parse(ConnectionIdSchema, crypto.randomUUID());
    const nonce = parse(BridgeChallengeSchema, socket.frames[0]).nonce;
    socket.receive({
      protocolVersion: 2,
      id: crypto.randomUUID(),
      connectionId: second,
      method: 'bridge.hello',
      params: {
        nonce,
        client: { type: 'workbuddy' },
        proof: createHmac('sha256', Buffer.from(settings.secret, 'hex'))
          .update('gateway:' + second + ':' + nonce)
          .digest('hex'),
      },
    });
    await vi.waitFor(() => expect(peer.ownerIds).toHaveLength(2));
    expect(peer.identity()).toBeUndefined();
    const id = crypto.randomUUID();
    for (const connectionId of [wireId, second])
      socket.receive({
        protocolVersion: 2,
        id,
        connectionId,
        method: 'browser_task_list',
        params: {},
      });
    expect(signals).toHaveLength(2);
    socket.receive({
      protocolVersion: 2,
      type: 'cancel',
      connectionId: wireId,
      id,
    });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    socket.receive({ type: 'sessions.close', connectionId: wireId });
    expect(lost).toEqual([await scopedConnectionId(value.id, wireId)]);
    expect(peer.identity()?.client.type).toBe('workbuddy');
    release();
    await vi.waitFor(() => expect(socket.frames).toHaveLength(4));
    expect(parse(RpcResponseSchema, socket.frames[3]).connectionId).toBe(
      second,
    );
    expect(signals[1]?.aborted).toBe(false);
    await peer.close();
    expect(lost).toHaveLength(2);
  });

  it('keeps identical wire IDs isolated and restores response correlation IDs', async () => {
    environment();
    const a = profile();
    const b = profile(17892);
    const calls: RpcRequest[] = [];
    const handler = {
      handle: (request: RpcRequest) => {
        calls.push(request);
        return Promise.resolve(reply(request));
      },
    };
    const first = new ExtensionBridge(a, handler, activity, () =>
      Promise.resolve(),
    );
    const second = new ExtensionBridge(b, handler, activity, () =>
      Promise.resolve(),
    );
    const socketA = await connect(first, a);
    const socketB = await connect(second, b);
    const id = crypto.randomUUID();
    const input = {
      protocolVersion: 2,
      id,
      connectionId: wireId,
      method: 'browser_task_list',
      params: {},
    };
    socketA.receive(input);
    socketB.receive(input);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((call) => call.connectionId)).toEqual([
      await scopedConnectionId(a.id, wireId),
      await scopedConnectionId(b.id, wireId),
    ]);
    expect(first.identity()?.connectionId).not.toBe(
      second.identity()?.connectionId,
    );
    await vi.waitFor(() => expect(socketB.frames).toHaveLength(3));
    expect(parse(RpcResponseSchema, socketA.frames[2]).connectionId).toBe(
      wireId,
    );
    expect(parse(RpcResponseSchema, socketB.frames[2]).connectionId).toBe(
      wireId,
    );
    expect(first.identity()?.stats).toMatchObject({
      requests: 1,
      toolCalls: 0,
      errors: 0,
    });
    expect(first.identity()?.stats?.lastResponseAt).toBeGreaterThan(0);
    socketA.close();
    expect(first.retryState()).toMatchObject({ attempts: 1, cause: 'closed' });
    await connect(first, a);
    expect(first.retryState()).toBeUndefined();
    expect(first.identity()?.stats).toEqual({
      requests: 0,
      toolCalls: 0,
      errors: 0,
    });
    expect(second.identity()?.stats?.requests).toBe(1);
    await first.close();
    await second.close();
  });
  it('cancels and disconnects only one peer when request IDs collide', async () => {
    environment();
    const a = profile();
    const b = profile(17892);
    const signals: AbortSignal[] = [];
    const lost: string[] = [];
    const handler = {
      handle: (request: RpcRequest, _client: unknown, signal: AbortSignal) =>
        new Promise<RpcResponse>((resolve) => {
          signals.push(signal);
          signal.addEventListener('abort', () => resolve(reply(request)), {
            once: true,
          });
        }),
    };
    const first = new ExtensionBridge(a, handler, activity, (owner) => {
      lost.push(owner);
      return Promise.resolve();
    });
    const second = new ExtensionBridge(b, handler, activity, (owner) => {
      lost.push(owner);
      return Promise.resolve();
    });
    const socketA = await connect(first, a);
    const socketB = await connect(second, b);
    const id = crypto.randomUUID();
    const input = {
      protocolVersion: 2,
      id,
      connectionId: wireId,
      method: 'browser_task_list',
      params: {},
    };
    socketA.receive(input);
    socketB.receive(input);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    socketA.receive({
      protocolVersion: 2,
      type: 'cancel',
      id,
      connectionId: wireId,
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    await first.close();
    expect(second.identity()).toBeDefined();
    expect(lost).toEqual([await scopedConnectionId(a.id, wireId)]);
    await second.close();
  });
  it('returns RESOURCE_LIMIT for authenticated saturation without disconnecting the peer', async () => {
    environment();
    const value = profile();
    const signals: AbortSignal[] = [];
    const peer = new ExtensionBridge(
      value,
      {
        handle: (request, _client, signal) =>
          new Promise<RpcResponse>((resolve) => {
            signals.push(signal);
            signal.addEventListener('abort', () => resolve(reply(request)), {
              once: true,
            });
          }),
      },
      activity,
      () => Promise.resolve(),
    );
    const socket = await connect(peer, value);
    try {
      for (let index = 0; index < 129; index++)
        socket.receive({
          protocolVersion: 2,
          id: crypto.randomUUID(),
          connectionId: wireId,
          method: 'browser_task_list',
          params: {},
        });
      await vi.waitFor(() => expect(socket.frames).toHaveLength(3));
      expect(signals).toHaveLength(128);
      expect(parse(RpcResponseSchema, socket.frames[2])).toMatchObject({
        status: 'error',
        error: { code: 'RESOURCE_LIMIT' },
      });
      expect(peer.identity()).toBeDefined();
    } finally {
      await peer.close();
    }
  });
  it('propagates a deadline as REQUEST_TIMEOUT rather than a user cancellation', async () => {
    environment();
    const value = profile();
    const peer = new ExtensionBridge(
      value,
      {
        handle: (request, _client, signal) =>
          new Promise<RpcResponse>((resolve) => {
            signal.addEventListener(
              'abort',
              () =>
                resolve(
                  parse(RpcResponseSchema, {
                    protocolVersion: 2,
                    id: request.id,
                    connectionId: request.connectionId,
                    method: request.method,
                    status: 'error',
                    error: safeError(signal.reason),
                  }),
                ),
              { once: true },
            );
          }),
      },
      activity,
      () => Promise.resolve(),
    );
    const socket = await connect(peer, value);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      socket.receive({
        protocolVersion: 2,
        id: crypto.randomUUID(),
        connectionId: wireId,
        method: 'browser_task_list',
        params: {},
      });
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      expect(parse(RpcResponseSchema, socket.frames[2])).toMatchObject({
        status: 'error',
        error: { code: 'REQUEST_TIMEOUT' },
      });
      expect(peer.identity()?.stats).toMatchObject({
        requests: 1,
        errors: 1,
        toolCalls: 0,
      });
    } finally {
      vi.useRealTimers();
      await peer.close();
    }
  });
  it('rejects v1 frames before invoking a v2 request handler', async () => {
    environment();
    const value = profile();
    const handle = vi.fn((request: RpcRequest) =>
      Promise.resolve(reply(request)),
    );
    const peer = new ExtensionBridge(value, { handle }, activity, () =>
      Promise.resolve(),
    );
    const socket = await connect(peer, value);
    socket.receive({
      protocolVersion: 1,
      id: crypto.randomUUID(),
      connectionId: wireId,
      method: 'browser_task_list',
      params: {},
    });
    await vi.waitFor(() => expect(socket.readyState).toBe(3));
    expect(handle).not.toHaveBeenCalled();
    await peer.close();
  });
  it('rejects a changed wire owner without disconnecting another peer', async () => {
    environment();
    const a = profile();
    const b = profile(17892);
    const handler = {
      handle: (request: RpcRequest) => Promise.resolve(reply(request)),
    };
    const first = new ExtensionBridge(a, handler, activity, () =>
      Promise.resolve(),
    );
    const second = new ExtensionBridge(b, handler, activity, () =>
      Promise.resolve(),
    );
    const socketA = await connect(first, a);
    const socketB = await connect(second, b);
    socketA.receive({
      protocolVersion: 2,
      id: crypto.randomUUID(),
      connectionId: crypto.randomUUID(),
      method: 'browser_task_list',
      params: {},
    });
    await vi.waitFor(() => expect(socketA.readyState).toBe(3));
    expect(socketB.readyState).toBe(1);
    await second.close();
  });
});

class Peer implements BridgePeer {
  socketOpen = true;
  status: 'connecting' | 'connected' | 'error' = 'connecting';
  closes = 0;
  fail = false;
  constructor(readonly value: GatewayProfile) {}
  identity(): ActiveConnection | undefined {
    return this.status === 'connected'
      ? {
          connectionId: parse(ConnectionIdSchema, this.value.id),
          client: { type: 'unknown' },
        }
      : undefined;
  }
  reconnect() {
    if (this.fail) return Promise.reject(new Error('Offline'));
    this.status = 'connected';
    return Promise.resolve();
  }
  close() {
    this.closes++;
    this.status = 'error';
    return Promise.resolve();
  }
}
describe('single-Gateway manager', () => {
  function setupManager() {
    let stored: unknown;
    const peers: Peer[] = [];
    const repository = new GatewayRepository(
      {
        load: () => Promise.resolve(structuredClone(stored)),
        save: (value) => {
          stored = structuredClone(value);
          return Promise.resolve();
        },
      },
      extensionId,
    );
    const manager = new BridgeManager(repository, (value) => {
      const peer = new Peer(value);
      peers.push(peer);
      return peer;
    });
    return {
      peers,
      manager,
    };
  }
  it('distinguishes pairing, transport and authentication without reconnecting', async () => {
    const { manager, peers } = setupManager();
    await manager.initialize();
    expect(manager.diagnosticStatus()).toBe('unpaired');
    await manager.configure(settings);
    const peer = peers[0];
    if (!peer) throw new Error('missing peer');
    expect(manager.diagnosticStatus()).toBe('authenticated');
    peer.status = 'connecting';
    expect(manager.diagnosticStatus()).toBe('waiting');
    peer.socketOpen = false;
    expect(manager.diagnosticStatus()).toBe('offline');
    peer.status = 'error';
    expect(manager.diagnosticStatus()).toBe('error');
  });
  it('keeps one live peer, replaces it on a new port and exposes no secrets', async () => {
    const { peers, manager } = setupManager();
    await manager.initialize();
    await manager.configure(settings);
    expect(manager.connections()).toHaveLength(1);
    expect(manager.identity()).toBeDefined();
    expect(JSON.stringify(manager.connections())).not.toContain(
      settings.secret,
    );
    // A different port replaces the sole pairing instead of adding a peer.
    await manager.configure({ ...settings, port: 17892 });
    expect(manager.connections()).toHaveLength(1);
    expect(manager.connections()[0]?.port).toBe(17892);
    const second = peers[1];
    if (!second) throw new Error('Missing peer');
    second.fail = true;
    await manager.reconnect();
    expect(second.status).toBe('error');
    expect(manager.status).toBe('error');
    await manager.configure({ ...settings, secret: 'c'.repeat(64) });
    expect(manager.connections()).toHaveLength(1);
    expect(peers.at(-1)?.value.settings.secret).toBe('c'.repeat(64));
  });
});
