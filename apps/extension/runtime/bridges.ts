import {
  parse,
  GatewayConnectionSchema,
  RuntimeFailure,
} from '@agent-tabset/protocol';
import type {
  ActiveConnection,
  BridgeSettings,
  ConnectionId,
  GatewayProfile,
  GatewayConnection,
} from '@agent-tabset/protocol';
import type { GatewayId } from '@agent-tabset/domain';
import type { GatewayRepository } from './gateways.js';

export interface BridgePeer {
  retryState?(): GatewayConnection['retry'];
  readonly socketOpen: boolean;
  status: 'connecting' | 'connected' | 'error';
  identity(): ActiveConnection | undefined;
  reconnect(): Promise<void>;
  close(): Promise<void>;
}
export class BridgeManager {
  private readonly peers = new Map<
    GatewayId,
    { profile: GatewayProfile; peer: BridgePeer }
  >();
  private queue: Promise<unknown> = Promise.resolve();
  private failed = false;
  private initialized = false;
  constructor(
    private readonly repository: GatewayRepository,
    private readonly create: (profile: GatewayProfile) => BridgePeer,
  ) {}
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => {});
    return result;
  }
  get status(): 'unpaired' | 'connecting' | 'connected' | 'error' {
    if (this.failed) return 'error';
    const states = [...this.peers.values()].map((item) => item.peer.status);
    if (!states.length) return 'unpaired';
    return states.includes('connected')
      ? 'connected'
      : states.includes('connecting')
        ? 'connecting'
        : 'error';
  }
  set status(value: 'unpaired' | 'connecting' | 'connected' | 'error') {
    this.failed = value === 'error';
  }
  initialize(): Promise<void> {
    return this.serial(async () => {
      if (this.initialized) return;
      await this.repository.initialize();
      for (const profile of await this.repository.list())
        this.peers.set(profile.id, { profile, peer: this.create(profile) });
      this.initialized = true;
    });
  }
  diagnosticStatus() {
    if (this.status === 'error') return 'error';
    const current = this.peers.values().next().value;
    if (!current) return 'unpaired';
    if (current.peer.identity()) return 'authenticated';
    return current.peer.socketOpen ? 'waiting' : 'offline';
  }
  connections(): GatewayConnection[] {
    return [...this.peers.values()].map(({ profile, peer }) => {
      const connection = peer.identity();
      return parse(GatewayConnectionSchema, {
        gatewayId: profile.id,
        port: profile.settings.port,
        status: peer.status,
        ...(peer.retryState?.() ? { retry: peer.retryState() } : {}),
        ...(connection ? { connection } : {}),
      });
    });
  }
  identity(id?: ConnectionId): ActiveConnection | undefined {
    const active = this.connections().flatMap((peer) =>
      peer.connection ? [peer.connection] : [],
    );
    return id
      ? active.find((item) => item.connectionId === id)
      : active.length === 1
        ? active[0]
        : undefined;
  }
  reconnect(id?: GatewayId): Promise<void> {
    return this.serial(async () => {
      if (id && !this.peers.has(id))
        throw new RuntimeFailure('GATEWAY_NOT_FOUND');
      await Promise.all(
        [...this.peers.entries()]
          .filter(([key]) => !id || id === key)
          .map(async ([, item]) => {
            try {
              await item.peer.reconnect();
            } catch {
              item.peer.status = 'error';
            }
          }),
      );
    });
  }
  configure(settings: BridgeSettings): Promise<void> {
    return this.serial(async () => {
      const profile = await this.repository.pair(settings);
      const previous = [...this.peers.values()];
      const peer = this.create(profile);
      // Persistence is already committed. Never retry the old credentials if
      // pausing the previous owner fails during replacement.
      this.peers.clear();
      this.peers.set(profile.id, { profile, peer });
      try {
        for (const item of previous) await item.peer.close();
      } catch (error) {
        peer.status = 'error';
        throw error;
      }
      try {
        await peer.reconnect();
      } catch {
        peer.status = 'error';
      }
    });
  }
  remove(id: GatewayId): Promise<void> {
    return this.serial(async () => {
      await this.repository.remove(id);
      const item = this.peers.get(id);
      this.peers.delete(id);
      await item?.peer.close();
    });
  }
}
