import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExtensionBridge } from '../runtime/bridge.js';
import {
  AGENT_SWITCH_CLOSE_CODE,
  BridgeChallengeSchema,
  ConnectionIdSchema,
  GatewayIdSchema,
  parse,
} from '@agent-tabset/protocol';
import type { GatewayProfile } from '@agent-tabset/protocol';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  frames: unknown[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  send(data: string): void {
    this.frames.push(JSON.parse(data));
  }
  receive(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  drop(code?: number): void {
    this.readyState = 3;
    this.onclose?.(code === undefined ? undefined : { code });
  }
}

const profile: GatewayProfile = {
  id: parse(GatewayIdSchema, '00000000-0000-4000-8000-000000000001'),
  settings: {
    extensionId: 'a'.repeat(32),
    port: 17891,
    secret: 'b'.repeat(64),
  },
};

function bridge(): ExtensionBridge {
  return new ExtensionBridge(
    profile,
    { handle: () => Promise.reject(new Error('unexpected request')) },
    { append: () => Promise.resolve(), list: () => Promise.resolve([]) },
    () => Promise.resolve(),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeSocket.instances = [];
});

describe('bridge reconnect', () => {
  it.each([
    { type: 'sessions.update', sessions: [] },
    {
      type: 'sessions.challenge',
      nonce: '1'.repeat(64),
      proof: '2'.repeat(64),
    },
  ])(
    'rejects unauthenticated $type without granting browser access',
    async (frame) => {
      vi.stubGlobal('chrome', {
        runtime: { id: profile.settings.extensionId },
      });
      vi.stubGlobal('WebSocket', FakeSocket);
      const peer = bridge();
      await peer.reconnect();
      const socket = FakeSocket.instances[0];
      if (!socket) throw new Error('Missing socket');
      socket.open();
      socket.receive(frame);
      await vi.waitFor(() => expect(socket.readyState).toBe(3));
      expect(peer.sessions).toBeUndefined();
      expect(peer.identity()).toBeUndefined();
      expect(socket.frames).toHaveLength(1);
      await peer.close();
    },
  );

  it('retries a dropped socket without waiting for the alarm or a reload', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('chrome', { runtime: { id: profile.settings.extensionId } });
    vi.stubGlobal('WebSocket', FakeSocket);
    const peer = bridge();
    await peer.reconnect();
    expect(FakeSocket.instances).toHaveLength(1);
    FakeSocket.instances[0]?.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    await peer.close();
  });

  it('stops retrying after an explicit close', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('chrome', { runtime: { id: profile.settings.extensionId } });
    vi.stubGlobal('WebSocket', FakeSocket);
    const peer = bridge();
    await peer.reconnect();
    await peer.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('keeps auto-reconnect active when reconnect() replaces a prior socket', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('chrome', { runtime: { id: profile.settings.extensionId } });
    vi.stubGlobal('WebSocket', FakeSocket);
    const peer = bridge();
    await peer.reconnect();
    expect(FakeSocket.instances).toHaveLength(1);
    const first = FakeSocket.instances[0];
    if (!first) throw new Error('Expected initial socket');
    first.readyState = 2;
    await peer.reconnect();
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]?.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(3);
    await peer.close();
  });

  it('reconnects rapidly once after an authenticated agent-switch close (4001), never when unauthenticated', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('chrome', {
      runtime: {
        id: profile.settings.extensionId,
        getManifest: () => ({ version: '0.7.0' }),
      },
    });
    vi.stubGlobal('WebSocket', FakeSocket);
    const disconnected: string[] = [];
    const peer = new ExtensionBridge(
      profile,
      { handle: () => Promise.reject(new Error('unexpected request')) },
      { append: () => Promise.resolve(), list: () => Promise.resolve([]) },
      (owner) => {
        disconnected.push(owner);
        return Promise.resolve();
      },
    );

    // Unauthenticated socket closed with 4001 still uses ordinary 1s backoff.
    await peer.reconnect();
    FakeSocket.instances[0]?.drop(AGENT_SWITCH_CLOSE_CODE);
    await vi.advanceTimersByTimeAsync(200);
    expect(FakeSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(800);
    expect(FakeSocket.instances).toHaveLength(2);

    // Authenticate socket #2 so attempts resets to 0 and owner is bound.
    const second = FakeSocket.instances[1];
    if (!second) throw new Error('Expected second socket');
    second.open();
    const nonce = parse(BridgeChallengeSchema, second.frames[0]).nonce;
    const wireId = parse(
      ConnectionIdSchema,
      '11111111-1111-4111-8111-111111111111',
    );
    second.receive({
      protocolVersion: 2,
      id: crypto.randomUUID(),
      connectionId: wireId,
      method: 'bridge.hello',
      params: {
        nonce,
        client: { type: 'claude-code', name: 'claude-code' },
        proof: createHmac('sha256', Buffer.from(profile.settings.secret, 'hex'))
          .update(`gateway:${wireId}:${nonce}`)
          .digest('hex'),
      },
    });
    await vi.waitFor(() => expect(second.frames).toHaveLength(2));

    // Intentional agent-switch close disconnects the previous owner and retries in 50ms.
    second.drop(AGENT_SWITCH_CLOSE_CODE);
    expect(disconnected).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(FakeSocket.instances).toHaveLength(3);

    // A subsequent drop before re-authenticating falls back to exponential backoff.
    FakeSocket.instances[2]?.drop(AGENT_SWITCH_CLOSE_CODE);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(FakeSocket.instances).toHaveLength(4);
    await peer.close();
  });
});
