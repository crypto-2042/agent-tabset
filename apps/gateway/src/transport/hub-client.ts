import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  ConnectionIdSchema,
  parse,
  RequestIdSchema,
  RuntimeFailure,
} from '@agent-tabset/protocol';
import type {
  ClientIdentity,
  ConnectionId,
  RequestId,
  RpcRequest,
  RpcResponse,
} from '@agent-tabset/protocol';
import { loadOrCreateBridgeSettings, resetBridgeSettings } from '../config.js';
import { formatVersionMismatchNotice, GATEWAY_VERSION } from '../version.js';
import type { BrowserCall, BrowserTransport } from './browser-transport.js';
import { writeHubMessage } from './hub-protocol.js';
import { tryConnectExisting } from './hub-socket.js';
import type { AuthenticatedSocket } from './hub-socket.js';
import { acquireAndSpawnHub } from './hub-startup.js';

const BYE_TIMEOUT_MS = 3_000;

interface PendingConnect {
  kind: 'connect';
  resolve: () => void;
  reject: (error: RuntimeFailure) => void;
}
interface PendingScope {
  kind: 'scope';
  resolve: () => void;
  reject: (error: RuntimeFailure) => void;
  cleanup: () => void;
}
interface PendingRequest {
  kind: 'request';
  resolve: (response: RpcResponse) => void;
  reject: (error: RuntimeFailure) => void;
  cleanup: () => void;
}
type PendingCall = PendingConnect | PendingRequest | PendingScope;

export class HubClientTransport implements BrowserTransport {
  readonly connectionId: ConnectionId;
  private readonly canonicalConfig: string;
  private readonly cliPath: string;
  private readonly allowSpawn: boolean;
  private readonly gatewayVersion: string;
  private readonly onNotice: (message: string) => void;
  private active: AuthenticatedSocket | undefined;
  private connecting: Promise<AuthenticatedSocket> | undefined;
  private client: ClientIdentity = { type: 'unknown' };
  private readonly pending = new Map<RequestId, PendingCall>();
  private reportedExtensionVersion: string | undefined;
  private byeResolver: (() => void) | undefined;
  private closed = false;

  constructor(
    configPath: string,
    options: {
      cliPath: string;
      connectionId?: ConnectionId;
      initialConnection?: AuthenticatedSocket;
      allowSpawn?: boolean;
      gatewayVersion?: string;
      onNotice?: (message: string) => void;
    },
  ) {
    this.canonicalConfig = resolve(configPath);
    this.cliPath = options.cliPath;
    this.allowSpawn = options.allowSpawn ?? true;
    this.gatewayVersion = options.gatewayVersion ?? GATEWAY_VERSION;
    this.onNotice =
      options.onNotice ?? ((message: string) => console.error(message));
    this.connectionId =
      options.connectionId ?? parse(ConnectionIdSchema, randomUUID());
    if (options.initialConnection) this.attach(options.initialConnection);
  }

  private observeExtensionVersion(version: string | undefined): void {
    if (!version || version === this.reportedExtensionVersion) return;
    this.reportedExtensionVersion = version;
    const warning = formatVersionMismatchNotice(version, this.gatewayVersion);
    if (warning) this.onNotice(warning);
  }

  private attach(connection: AuthenticatedSocket): void {
    this.active = connection;
    connection.onMessage((message) => {
      if (this.active !== connection) return;
      if (message.type === 'bye_ok') {
        this.byeResolver?.();
        this.byeResolver = undefined;
        return;
      }
      if (message.type === 'connect_ok' || message.type === 'call_ok') {
        if (message.type === 'connect_ok')
          this.observeExtensionVersion(message.extensionVersion);
        const entry = this.pending.get(message.id);
        if (
          entry?.kind === (message.type === 'connect_ok' ? 'connect' : 'scope')
        ) {
          this.pending.delete(message.id);
          if (entry.kind === 'scope') entry.cleanup();
          entry.resolve();
        }
        return;
      }
      if (message.type === 'response') {
        this.observeExtensionVersion(message.extensionVersion);
        const entry = this.pending.get(message.id);
        if (entry?.kind === 'request') {
          this.pending.delete(message.id);
          entry.cleanup();
          entry.resolve(message.response);
        }
        return;
      }
      if (message.type === 'error') {
        const entry = this.pending.get(message.id);
        if (entry) {
          this.pending.delete(message.id);
          if (entry.kind !== 'connect') entry.cleanup();
          entry.reject(new RuntimeFailure(message.code));
        }
      }
    });
    connection.onClose(() => {
      if (this.active !== connection) return;
      this.active = undefined;
      this.byeResolver?.();
      this.byeResolver = undefined;
      for (const entry of this.pending.values()) {
        if (entry.kind !== 'connect') entry.cleanup();
        entry.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
      }
      this.pending.clear();
    });
  }

  private ensureConnected(): Promise<AuthenticatedSocket> {
    if (this.closed)
      return Promise.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
    if (this.active && !this.active.socket.destroyed)
      return Promise.resolve(this.active);
    if (this.connecting) return this.connecting;
    const run = (async () => {
      const connection = this.allowSpawn
        ? await acquireAndSpawnHub(
            this.canonicalConfig,
            this.connectionId,
            this.cliPath,
            { skipUpgrade: true, onNotice: this.onNotice },
          )
        : await tryConnectExisting(this.canonicalConfig, {
            role: 'session',
            connectionId: this.connectionId,
          });
      if (!connection) throw new RuntimeFailure('GATEWAY_DISCONNECTED');
      if (this.closed) {
        connection.socket.destroy();
        throw new RuntimeFailure('GATEWAY_DISCONNECTED');
      }
      this.attach(connection);
      return connection;
    })().finally(() => {
      if (this.connecting === run) this.connecting = undefined;
    });
    this.connecting = run;
    return run;
  }

  async status() {
    if (this.closed) throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    const admin = await tryConnectExisting(this.canonicalConfig, {
      role: 'admin',
      clientVersion: GATEWAY_VERSION,
    });
    if (!admin) throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    admin.socket.destroy();
    if (!admin.status) throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    return admin.status;
  }

  async connect(client: ClientIdentity): Promise<void> {
    this.client = client;
    const connection = await this.ensureConnected();
    const id = parse(RequestIdSchema, randomUUID());
    return new Promise<void>((resolveConnect, rejectConnect) => {
      this.pending.set(id, {
        kind: 'connect',
        resolve: resolveConnect,
        reject: rejectConnect,
      });
      if (
        !writeHubMessage(connection.socket, { type: 'connect', id, client })
      ) {
        this.pending.delete(id);
        rejectConnect(new RuntimeFailure('GATEWAY_DISCONNECTED'));
      }
    });
  }

  async request(
    request: RpcRequest,
    signal?: AbortSignal,
  ): Promise<RpcResponse> {
    if (signal?.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    const connection = await this.ensureConnected();
    return this.requestOnConnection(connection, request, signal);
  }

  async beginCall(signal: AbortSignal): Promise<BrowserCall> {
    if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    const connection = await this.ensureConnected();
    if (signal.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    if (!connection.callScopes) throw new RuntimeFailure('RESOURCE_LIMIT');
    const id = parse(RequestIdSchema, randomUUID());
    const close = () => {
      writeHubMessage(connection.socket, { type: 'end_call', id });
    };
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        close();
        reject(new RuntimeFailure('REQUEST_CANCELLED'));
      };
      this.pending.set(id, { kind: 'scope', resolve, reject, cleanup });
      signal.addEventListener('abort', onAbort, { once: true });
      if (!writeHubMessage(connection.socket, { type: 'begin_call', id })) {
        this.pending.delete(id);
        cleanup();
        reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
      }
    });
    return {
      close,
      request: (request, requestSignal) =>
        this.requestOnConnection(
          connection,
          request,
          requestSignal ?? signal,
          id,
        ),
    };
  }

  private async requestOnConnection(
    connection: AuthenticatedSocket,
    request: RpcRequest,
    signal?: AbortSignal,
    scopeId?: RequestId,
  ): Promise<RpcResponse> {
    if (signal?.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    if (this.active !== connection || connection.socket.destroyed)
      throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    const id = request.id;
    if (this.pending.has(id)) throw new RuntimeFailure('INVALID_ARGUMENT');
    return new Promise<RpcResponse>((resolveRequest, rejectRequest) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.kind === 'request') entry.cleanup();
        writeHubMessage(connection.socket, { type: 'cancel', id });
        rejectRequest(new RuntimeFailure('REQUEST_CANCELLED'));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      this.pending.set(id, {
        kind: 'request',
        resolve: resolveRequest,
        reject: rejectRequest,
        cleanup,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (
        !writeHubMessage(connection.socket, {
          type: 'request',
          id,
          client: this.client,
          request,
          ...(scopeId ? { scopeId } : {}),
        })
      ) {
        this.pending.delete(id);
        cleanup();
        rejectRequest(new RuntimeFailure('GATEWAY_DISCONNECTED'));
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.connecting?.catch(() => {});
    const connection = this.active;
    if (!connection || connection.socket.destroyed) return;
    for (const entry of this.pending.values()) {
      if (entry.kind !== 'connect') entry.cleanup();
      entry.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
    }
    this.pending.clear();
    await new Promise<void>((resolveBye) => {
      const timer = setTimeout(() => {
        this.byeResolver = undefined;
        resolveBye();
      }, BYE_TIMEOUT_MS);
      timer.unref();
      this.byeResolver = () => {
        clearTimeout(timer);
        resolveBye();
      };
      if (!writeHubMessage(connection.socket, { type: 'bye' })) {
        clearTimeout(timer);
        this.byeResolver = undefined;
        resolveBye();
      }
    });
    connection.socket.destroy();
    this.active = undefined;
  }
}

export async function connectHubSession(
  configPath: string,
  options: {
    cliPath: string;
    allowSpawn?: boolean;
    expectedBuildId?: string;
    gatewayVersion?: string;
    onNotice?: (message: string) => void;
  },
): Promise<HubClientTransport> {
  // Validate/create gateway.json in the shim first so malformed configs fail fast.
  await loadOrCreateBridgeSettings(configPath);
  const canonicalConfig = resolve(configPath);
  const connectionId = parse(ConnectionIdSchema, randomUUID());
  const allowSpawn = options.allowSpawn ?? true;
  const initialConnection = allowSpawn
    ? await acquireAndSpawnHub(canonicalConfig, connectionId, options.cliPath, {
        ...(options.expectedBuildId !== undefined
          ? { expectedBuildId: options.expectedBuildId }
          : {}),
        ...(options.onNotice !== undefined
          ? { onNotice: options.onNotice }
          : {}),
      })
    : await tryConnectExisting(canonicalConfig, {
        role: 'session',
        connectionId,
      });
  if (!initialConnection) throw new Error('Could not connect to Gateway Hub.');
  return new HubClientTransport(canonicalConfig, {
    cliPath: options.cliPath,
    connectionId,
    initialConnection,
    allowSpawn,
    ...(options.gatewayVersion !== undefined
      ? { gatewayVersion: options.gatewayVersion }
      : {}),
    ...(options.onNotice !== undefined ? { onNotice: options.onNotice } : {}),
  });
}

// Explicit CLI `rebind`: if a Hub is already running for `configPath`, updates it live
// over the private 0600-authenticated IPC without restarting any connected MCP client;
// otherwise resets `gateway.json` on disk so the next start awaits pairing.
export async function rebindGateway(
  configPath: string,
): Promise<{ live: boolean; port: number }> {
  const canonicalConfig = resolve(configPath);
  const connection = await tryConnectExisting(canonicalConfig, {
    role: 'admin',
  });
  if (connection) {
    try {
      const port = await new Promise<number>((resolvePort, rejectPort) => {
        const timer = setTimeout(
          () => rejectPort(new Error('Gateway rebind timed out.')),
          5_000,
        );
        timer.unref();
        connection.onMessage((message) => {
          if (message.type === 'rebind_ok') {
            clearTimeout(timer);
            resolvePort(message.port);
          } else if (message.type === 'rebind_error') {
            clearTimeout(timer);
            rejectPort(new RuntimeFailure(message.code));
          }
        });
        connection.onClose(() => {
          clearTimeout(timer);
          rejectPort(new Error('Gateway Hub closed during rebind.'));
        });
        if (!writeHubMessage(connection.socket, { type: 'rebind' })) {
          clearTimeout(timer);
          rejectPort(new Error('Failed to send rebind command.'));
        }
      });
      return { live: true, port };
    } catch (error) {
      if (error instanceof RuntimeFailure) throw error;
      // Hub may have been shutting down between connect and rebind; fall through if gone.
      const stillAlive = await tryConnectExisting(canonicalConfig, {
        role: 'admin',
      });
      if (stillAlive) {
        stillAlive.socket.destroy();
        throw error;
      }
    } finally {
      connection.socket.destroy();
    }
  }
  const settings = await resetBridgeSettings(canonicalConfig);
  return { live: false, port: settings.port };
}
