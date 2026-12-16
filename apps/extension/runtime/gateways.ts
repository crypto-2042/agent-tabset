import {
  BridgeSettingsSchema,
  GatewayProfileSchema,
  GatewayStoreSchema,
  parse,
  RuntimeFailure,
} from '@agent-tabset/protocol';
import type { GatewayProfile } from '@agent-tabset/protocol';

export interface GatewayStorage {
  load(): Promise<unknown>;
  save(value: unknown): Promise<void>;
}
// Pairing mutations serialize here so concurrent user imports cannot lose peers.
export class GatewayRepository {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly storage: GatewayStorage,
    private readonly extensionId: string,
  ) {}
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.catch(() => {});
    return next;
  }
  private check(profiles: GatewayProfile[]): GatewayProfile[] {
    if (profiles.some((item) => item.settings.extensionId !== this.extensionId))
      throw new RuntimeFailure('INVALID_HANDSHAKE');
    return profiles;
  }
  private normalizeLegacy(value: unknown): unknown {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return value;
    const gateways: unknown = Reflect.get(value, 'gateways');
    if (!Array.isArray(gateways)) return value;
    let changed = false;
    const normalized = gateways.map((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
        return entry;
      const settings: unknown = Reflect.get(entry, 'settings');
      if (
        typeof settings !== 'object' ||
        settings === null ||
        Array.isArray(settings) ||
        Reflect.get(settings, 'transport') !== 'websocket'
      )
        return entry;
      changed = true;
      const cleaned: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(settings)) {
        if (key !== 'transport') cleaned[key] = field;
      }
      return { ...entry, settings: cleaned };
    });
    return changed ? { ...value, gateways: normalized } : value;
  }
  private validate(value: unknown): GatewayProfile[] {
    return this.check(
      parse(GatewayStoreSchema, this.normalizeLegacy(value)).gateways,
    );
  }
  async list(): Promise<GatewayProfile[]> {
    const raw = await this.storage.load();
    if (raw === undefined) return [];
    return this.validate(raw);
  }
  initialize(): Promise<void> {
    return this.serial(async () => {
      const current = await this.storage.load();
      if (current !== undefined) this.validate(current);
    });
  }
  pair(input: unknown): Promise<GatewayProfile> {
    return this.serial(async () => {
      const settings = parse(BridgeSettingsSchema, input);
      if (settings.extensionId !== this.extensionId)
        throw new RuntimeFailure('INVALID_HANDSHAKE');
      const profiles = await this.list();
      const current = profiles.find(
        (item) => item.settings.port === settings.port,
      );
      const profile = parse(GatewayProfileSchema, {
        id: current?.id ?? crypto.randomUUID(),
        settings,
      });
      // A different port replaces the sole pairing rather than adding a peer.
      await this.save([profile]);
      return profile;
    });
  }
  remove(id: GatewayProfile['id']): Promise<void> {
    return this.serial(async () => {
      const profiles = await this.list();
      if (!profiles.some((item) => item.id === id))
        throw new RuntimeFailure('GATEWAY_NOT_FOUND');
      await this.save(profiles.filter((item) => item.id !== id));
    });
  }
  private save(gateways: GatewayProfile[]): Promise<void> {
    const store = parse(GatewayStoreSchema, { version: 1, gateways });
    this.check(store.gateways);
    return this.storage.save(store);
  }
}
