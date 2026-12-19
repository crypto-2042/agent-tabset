import { RuntimeFailure } from '@agent-tabset/protocol';
import type {
  AgentSessions,
  BoundBridgeSettings,
  ClientIdentity,
  ConnectionId,
  RpcRequest,
  RpcResponse,
} from '@agent-tabset/protocol';
import type { BrowserTransport } from './browser-transport.js';
import { LocalWebSocketTransport } from './websocket.js';

// Lets the MCP stdio server start immediately before the extension has paired.
// While unbound, tool calls return GATEWAY_REVIEW_REQUIRED instead of stalling
// client initialization; once pairing supplies the extension ID, the WebSocket
// bridge starts live without requiring an MCP client restart. Supports live
// unbind/rebind when explicit CLI `rebind` rotates the secret and extension ID.
export class DeferredBridgeTransport implements BrowserTransport {
  private sessions: AgentSessions = [];
  updateSessions(sessions: AgentSessions): void {
    this.sessions = sessions;
    this.active?.updateSessions(sessions);
  }
  private active: LocalWebSocketTransport | undefined;
  private lifecycle: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly allowAgentSwitch: boolean;

  constructor(options: { allowAgentSwitch?: boolean } = {}) {
    this.allowAgentSwitch = options.allowAgentSwitch ?? false;
  }

  private serial(operation: () => Promise<void>): Promise<void> {
    const next = this.lifecycle.then(operation, operation);
    this.lifecycle = next.catch(() => {});
    return next;
  }

  bind(settings: BoundBridgeSettings): Promise<void> {
    return this.serial(async () => {
      if (this.closed || this.active) return;
      const transport = new LocalWebSocketTransport(settings, {
        allowAgentSwitch: this.allowAgentSwitch,
      });
      await transport.start();
      if (this.closed) {
        await transport.close();
        return;
      }
      this.active = transport;
      transport.updateSessions(this.sessions);
    });
  }

  unbind(): Promise<void> {
    return this.serial(async () => {
      const current = this.active;
      this.active = undefined;
      if (current) await current.close();
    });
  }

  rebind(settings: BoundBridgeSettings): Promise<void> {
    return this.serial(async () => {
      const current = this.active;
      this.active = undefined;
      if (current) await current.close();
      if (this.closed) return;
      const transport = new LocalWebSocketTransport(settings, {
        allowAgentSwitch: this.allowAgentSwitch,
      });
      await transport.start();
      if (this.closed) {
        await transport.close();
        return;
      }
      this.active = transport;
      transport.updateSessions(this.sessions);
    });
  }

  get multiplexed(): boolean {
    return this.active?.multiplexed ?? false;
  }

  releaseSession(connectionId: ConnectionId): void {
    this.active?.releaseSession(connectionId);
  }

  browserState() {
    return this.active?.browserState() ?? { state: 'unpaired' as const };
  }

  extensionVersion(): string | undefined {
    return this.active?.extensionVersion();
  }

  async connect(client: ClientIdentity): Promise<void> {
    await this.lifecycle;
    if (!this.active) throw new RuntimeFailure('GATEWAY_REVIEW_REQUIRED');
    return this.active.connect(client);
  }

  async request(
    request: RpcRequest,
    signal?: AbortSignal,
    client?: ClientIdentity,
  ): Promise<RpcResponse> {
    await this.lifecycle;
    if (!this.active) throw new RuntimeFailure('GATEWAY_REVIEW_REQUIRED');
    return this.active.request(request, signal, client);
  }

  async close(options: { forUpgrade?: boolean } = {}): Promise<void> {
    this.closed = true;
    await this.serial(async () => {
      const current = this.active;
      this.active = undefined;
      if (current) await current.close(options);
    });
  }
}
