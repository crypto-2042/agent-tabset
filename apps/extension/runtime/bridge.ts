import {
  AGENT_SWITCH_CLOSE_CODE,
  PROTOCOL_VERSION,
} from '@agent-tabset/protocol';
import {
  createBridgeChannel,
  CHANNEL_OPEN,
  CHANNEL_CLOSING,
} from '../platform/bridge-channel.js';
import type { BridgeChannel } from '../platform/bridge-channel.js';
import { userScriptsAvailable } from '../platform/adapter-provider.js';
import type { ActivityLog } from './ports.js';
import {
  CancelSchema,
  SessionChallengeSchema,
  SessionCloseSchema,
  MAX_AGENT_SESSIONS,
  SessionUpdateSchema,
  type AgentSessions,
  MAX_RPC_BYTES,
  parse,
  REQUEST_TIMEOUT_MS,
  EXTENSION_RESPONSE_MARGIN_MS,
  RpcRequestSchema,
  RpcResponseSchema,
  safeError,
  safeParse,
  RuntimeFailure,
  TraceEventSchema,
  scopedConnectionId,
} from '@agent-tabset/protocol';
import type {
  ActiveConnection,
  BridgeSettings,
  GatewayProfile,
  ClientIdentity,
  ConnectionId,
  RpcRequest,
  RpcResponse,
} from '@agent-tabset/protocol';

const encoder = new TextEncoder();

export interface RequestHandler {
  handle(
    request: RpcRequest,
    client: ClientIdentity,
    signal: AbortSignal,
  ): Promise<RpcResponse>;
}
export class ExtensionBridge {
  sessions: AgentSessions | undefined;
  private socket: BridgeChannel | undefined;
  private readonly owners = new Map<ConnectionId, ActiveConnection>();
  private readonly authenticating = new Map<ConnectionId, BridgeChannel>();
  private readonly pending = new Map<string, AbortController>();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private reconnecting: Promise<void> | undefined;
  private attempts = 0;
  private retryAt = 0;
  private cause: 'switch' | 'closed' | 'transport' | 'authentication' =
    'closed';
  retryState() {
    return this.retry
      ? { attempts: this.attempts, next: this.retryAt, cause: this.cause }
      : undefined;
  }
  private closed = false;
  status: 'connecting' | 'connected' | 'error' = 'connecting';
  constructor(
    private readonly profile: GatewayProfile,
    private readonly handler: RequestHandler,
    private readonly activity: ActivityLog,
    private readonly disconnected: (
      owner: ConnectionId,
      switched?: boolean,
    ) => Promise<void>,
    private readonly onStatusChange: () => void = () => {},
    private readonly onResponse: () => void = () => {},
  ) {}
  get socketOpen() {
    return this.socket?.readyState === CHANNEL_OPEN;
  }
  get ownerIds(): ConnectionId[] {
    return [...this.owners.values()].map((owner) => owner.connectionId);
  }
  identity(id?: ConnectionId): ActiveConnection | undefined {
    if (this.status !== 'connected' || !this.socketOpen) return undefined;
    const owner = id
      ? [...this.owners.values()].find((item) => item.connectionId === id)
      : this.owners.size === 1
        ? this.owners.values().next().value
        : undefined;
    return (
      owner && {
        ...owner,
        ...(owner.stats ? { stats: { ...owner.stats } } : {}),
      }
    );
  }
  private clearOwners(): ConnectionId[] {
    const ids = this.ownerIds;
    this.owners.clear();
    this.authenticating.clear();
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    return ids;
  }
  private setStatus(next: 'connecting' | 'connected' | 'error'): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatusChange();
  }
  // Retry closed sockets with a bounded backoff instead of waiting for the 30-second
  // alarm: a Gateway started after the extension (or restarted under it) must
  // reconnect without a manual extension reload. When the Gateway Hub intentionally
  // closes an authenticated socket for an active-agent handoff (4001), reconnect once
  // quickly (50ms) while still incrementing attempts so failures fall back to backoff.
  private scheduleReconnect(fastSwitch = false): void {
    if (this.closed || this.retry) return;
    const delay =
      fastSwitch && this.attempts === 0
        ? 50
        : Math.min(30_000, 1_000 * 2 ** Math.min(this.attempts, 5));
    this.retryAt = Date.now() + delay;
    this.attempts += 1;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.reconnect().catch(() => this.scheduleReconnect());
    }, delay);
    this.onStatusChange();
  }
  private async resetSocket(): Promise<void> {
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    const socket = this.socket;
    this.sessions = undefined;
    this.socket = undefined;
    const owners = this.clearOwners();
    socket?.close();
    await Promise.all(owners.map((owner) => this.disconnected(owner)));
  }
  reconnect(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.reconnecting) return this.reconnecting;
    const run = this.performReconnect().finally(() => {
      if (this.reconnecting === run) this.reconnecting = undefined;
    });
    this.reconnecting = run;
    return run;
  }
  private async performReconnect(): Promise<void> {
    if (this.closed) return;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    if (this.socket && this.socket.readyState < CHANNEL_CLOSING) return;
    if (this.socket) await this.resetSocket();
    if (this.closed) return;
    const settings = this.profile.settings;
    if (settings.extensionId !== chrome.runtime.id)
      throw new RuntimeFailure('INVALID_HANDSHAKE');
    this.setStatus('connecting');
    this.cause = 'closed';
    const socket = await createBridgeChannel(settings).catch(
      (error: unknown) => {
        this.cause = 'transport';
        this.setStatus('error');
        this.scheduleReconnect();
        throw error;
      },
    );
    if (this.closed) {
      socket.close();
      return;
    }
    this.socket = socket;
    const nonce = Array.from(
      crypto.getRandomValues(new Uint8Array(32)),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          type: 'challenge',
          nonce,
        }),
      );
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      const owners = this.clearOwners();
      const fastSwitch =
        event?.code === AGENT_SWITCH_CLOSE_CODE && owners.length > 0;
      this.sessions = undefined;
      this.socket = undefined;
      if (this.status !== 'error') this.setStatus('connecting');
      else this.onStatusChange();
      void Promise.all(
        owners.map((owner) => this.disconnected(owner, fastSwitch)),
      ).catch(() => this.setStatus('error'));
      if (fastSwitch) this.cause = 'switch';
      this.scheduleReconnect(fastSwitch);
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      this.cause = 'transport';
      this.setStatus('error');
      socket.close();
      void this.activity
        .append(
          parse(TraceEventSchema, {
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            type: 'TRANSPORT_ERROR',
          }),
        )
        .catch(() => {});
    };
    socket.onmessage = (event) => {
      void this.receive(socket, event.data, settings, nonce).catch((error) => {
        if (this.socket === socket) {
          this.cause =
            safeError(error).code === 'INVALID_HANDSHAKE'
              ? 'authentication'
              : 'transport';
          this.setStatus('error');
          void this.activity
            .append(
              parse(TraceEventSchema, {
                id: crypto.randomUUID(),
                timestamp: Date.now(),
                type: 'TRANSPORT_ERROR',
                code: safeError(error).code,
              }),
            )
            .catch(() => {});
          socket.close();
        }
      });
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.resetSocket();
  }
  private async hmacKey(
    settings: BridgeSettings,
    usage: 'sign' | 'verify',
  ): Promise<CryptoKey> {
    const bytes = Uint8Array.from(settings.secret.match(/../g) ?? [], (hex) =>
      Number.parseInt(hex, 16),
    );
    return crypto.subtle.importKey(
      'raw',
      bytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      [usage],
    );
  }
  private async sign(
    settings: BridgeSettings,
    message: string,
  ): Promise<string> {
    const key = await this.hmacKey(settings, 'sign');
    const signature = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode(message),
    );
    return Array.from(new Uint8Array(signature), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  }
  private async verify(
    settings: BridgeSettings,
    message: string,
    proofHex: string,
  ): Promise<boolean> {
    const proofBytes = Uint8Array.from(proofHex.match(/../g) ?? [], (hex) =>
      Number.parseInt(hex, 16),
    );
    const key = await this.hmacKey(settings, 'verify');
    return crypto.subtle.verify(
      'HMAC',
      key,
      proofBytes,
      encoder.encode(message),
    );
  }
  private async receive(
    socket: BridgeChannel,
    data: unknown,
    settings: BridgeSettings,
    nonce: string,
  ): Promise<void> {
    if (this.socket !== socket) return;
    if (
      typeof data !== 'string' ||
      encoder.encode(data).byteLength > MAX_RPC_BYTES
    )
      throw new RuntimeFailure('INVALID_ARGUMENT');
    const raw: unknown = JSON.parse(data);
    if (typeof raw === 'object' && raw !== null) {
      const type: unknown = Reflect.get(raw, 'type');
      if (type === 'sessions.challenge') {
        const challenge = parse(SessionChallengeSchema, raw);
        const suffix = challenge.nonce + ':' + nonce;
        if (
          !(await this.verify(
            settings,
            'sessions.gateway:' + suffix,
            challenge.proof,
          ))
        )
          throw new RuntimeFailure('INVALID_HANDSHAKE');
        const proof = await this.sign(settings, 'sessions.extension:' + suffix);
        if (this.socket !== socket || socket.readyState !== CHANNEL_OPEN)
          return;
        if (this.sessions) throw new RuntimeFailure('INVALID_HANDSHAKE');
        this.sessions = [];
        socket.send(JSON.stringify({ type: 'sessions.proof', proof }));
        return;
      }
      if (type === 'sessions.close') {
        const { connectionId } = parse(SessionCloseSchema, raw);
        const owner = this.owners.get(connectionId);
        if (!owner) throw new RuntimeFailure('INVALID_HANDSHAKE');
        this.owners.delete(connectionId);
        for (const [key, controller] of this.pending)
          if (key.startsWith(connectionId + ':')) controller.abort();
        if (!this.owners.size) this.setStatus('connecting');
        else this.onStatusChange();
        await this.disconnected(owner.connectionId);
        return;
      }
      if (type === 'sessions.update') {
        if (!this.sessions) throw new RuntimeFailure('INVALID_HANDSHAKE');
        this.sessions = parse(SessionUpdateSchema, raw).sessions;
        this.onResponse();
        return;
      }
    }
    if (
      typeof raw === 'object' &&
      raw !== null &&
      Reflect.get(raw, 'type') === 'cancel'
    ) {
      const cancel = safeParse(CancelSchema, raw);
      if (cancel.success) {
        if (!this.owners.has(cancel.output.connectionId))
          throw new RuntimeFailure('INVALID_HANDSHAKE');
        this.pending
          .get(cancel.output.connectionId + ':' + cancel.output.id)
          ?.abort(
            new RuntimeFailure(cancel.output.reason ?? 'REQUEST_CANCELLED'),
          );
        return;
      }
    }
    const request = parse(RpcRequestSchema, raw);
    if (request.method === 'bridge.hello') {
      if (
        this.authenticating.has(request.connectionId) ||
        this.owners.has(request.connectionId) ||
        this.owners.size + this.authenticating.size >= MAX_AGENT_SESSIONS
      )
        throw new RuntimeFailure('INVALID_HANDSHAKE');
      this.authenticating.set(request.connectionId, socket);
      try {
        if (
          request.params.nonce !== nonce ||
          !(await this.verify(
            settings,
            `gateway:${request.connectionId}:${request.params.nonce}`,
            request.params.proof,
          ))
        )
          throw new RuntimeFailure('INVALID_HANDSHAKE');
        if (this.socket !== socket || socket.readyState !== CHANNEL_OPEN)
          return;
        const [runtimeId, responseProof, adaptersAvailable] = await Promise.all(
          [
            scopedConnectionId(this.profile.id, request.connectionId),
            this.sign(
              settings,
              `extension:${request.connectionId}:${request.params.nonce}`,
            ),
            userScriptsAvailable(),
          ],
        );
        if (this.socket !== socket || socket.readyState !== CHANNEL_OPEN)
          return;
        if (this.ownerIds.includes(runtimeId))
          throw new RuntimeFailure('INVALID_HANDSHAKE');
        this.owners.set(request.connectionId, {
          connectionId: runtimeId,
          client: request.params.client,
          stats: { requests: 0, toolCalls: 0, errors: 0 },
        });
        this.attempts = 0;
        if (this.retry) {
          clearTimeout(this.retry);
          this.retry = undefined;
        }
        this.status = 'connected';
        this.onStatusChange();
        socket.send(
          JSON.stringify(
            parse(RpcResponseSchema, {
              protocolVersion: PROTOCOL_VERSION,
              id: request.id,
              connectionId: request.connectionId,
              method: request.method,
              status: 'success',
              result: {
                nonce: request.params.nonce,
                proof: responseProof,
                extensionId: chrome.runtime.id,
                extensionVersion: chrome.runtime.getManifest().version,
                capabilities: {
                  tasks: true,
                  webmcp: true,
                  adapters: adaptersAvailable,
                  // Older wire-v2 Gateways require this retired capability.
                  approvals: false,
                },
              },
            }),
          ),
        );
        void this.activity
          .append(
            parse(TraceEventSchema, {
              id: crypto.randomUUID(),
              timestamp: Date.now(),
              type: 'TRANSPORT_CONNECTED',
            }),
          )
          .catch(() => {});
        return;
      } finally {
        if (this.authenticating.get(request.connectionId) === socket)
          this.authenticating.delete(request.connectionId);
      }
    }
    const owner = this.owners.get(request.connectionId);
    if (!owner) throw new RuntimeFailure('INVALID_HANDSHAKE');
    const key = request.connectionId + ':' + request.id;
    if (this.pending.has(key)) throw new RuntimeFailure('INVALID_ARGUMENT');
    const respond = (encoded: string, failed: boolean) => {
      if (
        this.socket !== socket ||
        socket.readyState !== CHANNEL_OPEN ||
        this.owners.get(request.connectionId) !== owner
      )
        return;
      socket.send(encoded);
      if (owner.stats) {
        owner.stats.requests++;
        if (request.method === 'browser_webmcp_call') owner.stats.toolCalls++;
        if (failed) owner.stats.errors++;
        owner.stats.lastResponseAt = Date.now();
      }
      this.onResponse();
    };
    if (this.pending.size >= 128) {
      respond(
        JSON.stringify(
          parse(RpcResponseSchema, {
            protocolVersion: PROTOCOL_VERSION,
            id: request.id,
            connectionId: request.connectionId,
            method: request.method,
            status: 'error',
            error: safeError(new RuntimeFailure('RESOURCE_LIMIT')),
          }),
        ),
        true,
      );
      return;
    }
    const deadlineAt =
      Math.min(
        request.deadlineAt ?? Date.now() + REQUEST_TIMEOUT_MS,
        Date.now() + REQUEST_TIMEOUT_MS,
      ) - EXTENSION_RESPONSE_MARGIN_MS;
    const controller = new AbortController();
    this.pending.set(key, controller);
    const timer = setTimeout(
      () => controller.abort(new RuntimeFailure('REQUEST_TIMEOUT')),
      Math.max(0, deadlineAt - Date.now()),
    );
    let encoded: string;
    let failed: boolean;
    try {
      const response = await this.handler.handle(
        parse(RpcRequestSchema, {
          ...request,
          deadlineAt,
          connectionId: owner.connectionId,
        }),
        owner.client,
        controller.signal,
      );
      if (
        response.id !== request.id ||
        response.method !== request.method ||
        response.connectionId !== owner.connectionId
      )
        throw new RuntimeFailure('INTERNAL_ERROR');
      encoded = JSON.stringify(
        parse(RpcResponseSchema, {
          ...response,
          connectionId: request.connectionId,
        }),
      );
      if (encoder.encode(encoded).byteLength > MAX_RPC_BYTES)
        throw new RuntimeFailure('RESPONSE_TOO_LARGE');
      failed = response.status === 'error';
    } catch (error) {
      failed = true;
      encoded = JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        id: request.id,
        connectionId: request.connectionId,
        method: request.method,
        status: 'error',
        error: safeError(error),
      });
    } finally {
      clearTimeout(timer);
      if (this.pending.get(key) === controller) this.pending.delete(key);
    }
    respond(encoded, failed);
  }
}
