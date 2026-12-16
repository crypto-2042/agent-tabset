import { describe, expect, it } from 'vitest';
import { GatewayRepository } from '../../apps/extension/runtime/gateways.js';
import type { GatewayStorage } from '../../apps/extension/runtime/gateways.js';
import {
  GatewayIdSchema,
  GatewayStoreSchema,
  ConnectionIdSchema,
  TaskIdSchema,
  RequestIdSchema,
  MAX_GATEWAYS,
  parse,
  safeParse,
  scopedConnectionId,
} from '../../packages/protocol/src/index.js';

const extensionId = 'a'.repeat(32);
const settings = { extensionId, port: 17891, secret: 'b'.repeat(64) };
class MemoryStorage implements GatewayStorage {
  current: unknown;
  failSave = false;
  events: string[] = [];
  load() {
    return Promise.resolve(structuredClone(this.current));
  }
  save(value: unknown) {
    this.events.push('save');
    if (this.failSave) return Promise.reject(new Error('Save failed'));
    this.current = structuredClone(value);
    return Promise.resolve();
  }
}
function setup() {
  const storage = new MemoryStorage();
  return { storage, repository: new GatewayRepository(storage, extensionId) };
}

describe('versioned Gateway profiles', () => {
  it('replaces the sole pairing when a different port is imported', async () => {
    const { repository } = setup();
    const first = await repository.pair(settings);
    const second = await repository.pair({ ...settings, port: 17892 });
    expect(second.id).not.toBe(first.id);
    expect(await repository.list()).toEqual([second]);
  });
  it('serializes concurrent pairing imports without leaving a second pairing', async () => {
    const { repository } = setup();
    await Promise.all([
      repository.pair(settings),
      repository.pair({ ...settings, port: 17892 }),
    ]);
    expect(await repository.list()).toHaveLength(1);
  });
  it('keeps stable identity on explicit updates and renews identity after removal', async () => {
    const { repository } = setup();
    const first = await repository.pair(settings);
    const updated = await repository.pair({
      ...settings,
      secret: 'c'.repeat(64),
    });
    expect(updated.id).toBe(first.id);
    expect(await repository.list()).toEqual([updated]);
    await repository.remove(first.id);
    const replacement = await repository.pair(settings);
    expect(replacement.id).not.toBe(first.id);
    await expect(repository.remove(first.id)).rejects.toMatchObject({
      code: 'GATEWAY_NOT_FOUND',
    });
  });
  it('rejects malformed current storage', async () => {
    for (const raw of [
      null,
      { version: 2, gateways: [] },
      { version: 1, gateways: 'invalid' },
    ]) {
      const { storage, repository } = setup();
      storage.current = raw;
      await expect(repository.initialize()).rejects.toThrow();
      expect(storage.events).toEqual([]);
    }
  });
  it('rejects malformed/foreign extension settings without writes', async () => {
    const { storage, repository } = setup();
    await expect(
      repository.pair({ ...settings, extensionId: 'c'.repeat(32) }),
    ).rejects.toMatchObject({ code: 'INVALID_HANDSHAKE' });
    await expect(repository.pair({ ...settings, port: 80 })).rejects.toThrow();
    await expect(
      repository.pair({ ...settings, approved: true }),
    ).rejects.toThrow();
    storage.current = {
      version: 1,
      gateways: [
        {
          id: crypto.randomUUID(),
          settings: { ...settings, extensionId: 'c'.repeat(32) },
        },
      ],
    };
    await expect(repository.initialize()).rejects.toMatchObject({
      code: 'INVALID_HANDSHAKE',
    });
    expect(storage.events).toEqual([]);
  });
  it('strips legacy transport: websocket on load while rejecting native transport', async () => {
    const { storage, repository } = setup();
    const id = crypto.randomUUID();
    storage.current = {
      version: 1,
      gateways: [{ id, settings: { ...settings, transport: 'websocket' } }],
    };
    await expect(repository.list()).resolves.toEqual([{ id, settings }]);
    storage.current = {
      version: 1,
      gateways: [{ id, settings: { ...settings, transport: 'native' } }],
    };
    await expect(repository.initialize()).rejects.toThrow();
  });
  it('rejects duplicate IDs, duplicate ports and overflow at the storage boundary', () => {
    const profile = { id: crypto.randomUUID(), settings };
    for (const profiles of [
      [profile, { ...profile, settings: { ...settings, port: 17892 } }],
      [profile, { ...profile, id: crypto.randomUUID() }],
      Array.from({ length: MAX_GATEWAYS + 1 }, (_, i) => ({
        id: crypto.randomUUID(),
        settings: { ...settings, port: 17891 + i },
      })),
    ])
      expect(
        safeParse(GatewayStoreSchema, { version: 1, gateways: profiles })
          .success,
      ).toBe(false);
  });
});

describe('per-Gateway connection namespace', () => {
  const gateway = parse(
    GatewayIdSchema,
    '11111111-1111-4111-8111-111111111111',
  );
  const peer = parse(GatewayIdSchema, '22222222-2222-4222-8222-222222222222');
  const wire = parse(
    ConnectionIdSchema,
    '33333333-3333-4333-8333-333333333333',
  );
  it('matches the stable UUIDv8 vector across repeated derivations', async () => {
    expect(await scopedConnectionId(gateway, wire)).toBe(
      'a314fc5d-e444-87a0-bc75-1305bf5fbb64',
    );
    expect(await scopedConnectionId(gateway, wire)).toBe(
      await scopedConnectionId(gateway, wire),
    );
  });
  it('isolates identical wire IDs from distinct Gateways', async () => {
    expect(await scopedConnectionId(gateway, wire)).not.toBe(
      await scopedConnectionId(peer, wire),
    );
    expect(await scopedConnectionId(gateway, wire)).not.toBe(
      await scopedConnectionId(gateway, parse(ConnectionIdSchema, peer)),
    );
    expect(await scopedConnectionId(gateway, wire)).not.toBe(wire);
  });
  it('normalizes UUID letter case and keeps other identifier types restricted to v4', async () => {
    const id = 'abcdefab-abcd-4abc-8abc-abcdefabcdef';
    expect(await scopedConnectionId(parse(GatewayIdSchema, id), wire)).toBe(
      await scopedConnectionId(parse(GatewayIdSchema, id.toUpperCase()), wire),
    );
    const derived = await scopedConnectionId(gateway, wire);
    expect(safeParse(ConnectionIdSchema, derived).success).toBe(true);
    for (const schema of [GatewayIdSchema, TaskIdSchema, RequestIdSchema])
      expect(safeParse(schema, derived).success).toBe(false);
  });
  it('rejects UUID versions outside the v4/v8 connection contract', () => {
    for (const version of ['1', '5', '7', '9'])
      expect(
        safeParse(
          ConnectionIdSchema,
          `33333333-3333-${version}333-8333-333333333333`,
        ).success,
      ).toBe(false);
  });
});
