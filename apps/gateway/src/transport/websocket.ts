import {
  AGENT_SWITCH_CLOSE_CODE,
  PROTOCOL_VERSION,
} from '@agent-tabset/protocol';
import {
  randomBytes,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import {
  BridgeChallengeSchema,
  SESSION_PROTOCOL,
  SessionProofSchema,
  MAX_RPC_BYTES,
  parse,
  RpcRequestSchema,
  RpcResponseSchema,
  RuntimeFailure,
  REQUEST_TIMEOUT_MS,
  safeParse,
} from '@agent-tabset/protocol';
import type {
  AgentSessions,
  BridgeSettings,
  ClientIdentity,
  ConnectionId,
  RpcRequest,
  RpcResponse,
} from '@agent-tabset/protocol';
import type { BrowserTransport } from './browser-transport.js';

const AGENT_SWITCH_RECONNECT_TIMEOUT_MS = 5_000;

export function proof(
  secret: string,
  role: 'gateway' | 'extension' | 'sessions.gateway' | 'sessions.extension',
  connectionId: string,
  nonce: string,
): string {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(`${role}:${connectionId}:${nonce}`)
    .digest('hex');
}
interface Pending {
  request: RpcRequest;
  resolve: (response: RpcResponse) => void;
  reject: (error: RuntimeFailure) => void;
  cleanup: () => void;
}
interface SocketWaiter {
  resolve: () => void;
  reject: (error: RuntimeFailure) => void;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted)
    return Promise.reject(new RuntimeFailure('REQUEST_CANCELLED'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RuntimeFailure('REQUEST_CANCELLED'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(
          error instanceof Error ? error : new RuntimeFailure('INTERNAL_ERROR'),
        );
      },
    );
  });
}

export class LocalWebSocketTransport implements BrowserTransport {
  private server: WebSocketServer | undefined;
  private socket: WebSocket | undefined;
  private readonly authenticated = new Set<ConnectionId>();
  private readonly handshakes = new Map<ConnectionId, Promise<void>>();
  get multiplexed(): boolean {
    return this.allowAgentSwitch && this.socket?.protocol === SESSION_PROTOCOL;
  }
  private switching: Promise<void> | undefined;
  private switchingTarget: ConnectionId | undefined;
  private readonly socketWaiters = new Set<SocketWaiter>();
  private client: ClientIdentity = { type: 'unknown' };
  private challenge: string | undefined;
  private scripts: boolean | undefined;
  private peerExtensionVersion: string | undefined;
  private readonly pending = new Map<string, Pending>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private sessions: AgentSessions = [];
  private subscriber: WebSocket | undefined;

  updateSessions(sessions: AgentSessions): void {
    this.sessions = sessions;
    const socket = this.subscriber;
    if (
      socket &&
      socket === this.socket &&
      socket.readyState === WebSocket.OPEN
    )
      socket.send(JSON.stringify({ type: 'sessions.update', sessions }));
  }

  private readonly allowAgentSwitch: boolean;

  constructor(
    private readonly settings: BridgeSettings,
    options: { allowAgentSwitch?: boolean } = {},
  ) {
    this.allowAgentSwitch = options.allowAgentSwitch ?? false;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({
        host: '127.0.0.1',
        port: this.settings.port,
        maxPayload: MAX_RPC_BYTES,
        verifyClient: (info: { origin: string }) =>
          info.origin === `chrome-extension://${this.settings.extensionId}` &&
          !this.socket,
      });
      this.server = server;
      server.once('error', reject);
      server.once('listening', () => {
        server.removeListener('error', reject);
        server.on('error', () => {});
        resolve();
      });
      server.on('connection', (socket) => {
        if (this.socket) {
          socket.close();
          return;
        }
        this.socket = socket;
        this.authenticated.clear();
        this.handshakes.clear();
        this.challenge = undefined;
        for (const waiter of this.socketWaiters) waiter.resolve();
        this.socketWaiters.clear();
        let sessionNonce: string | undefined;
        socket.on('message', (data, binary) => {
          if (this.socket !== socket) return;
          if (binary) {
            socket.terminate();
            return;
          }
          try {
            const bytes = Buffer.isBuffer(data)
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : Buffer.concat(data);
            const raw: unknown = JSON.parse(utf8Decoder.decode(bytes));
            if (!this.challenge) {
              const challenge = safeParse(BridgeChallengeSchema, raw);
              if (challenge.success) {
                this.challenge = challenge.output.nonce;
                if (
                  this.allowAgentSwitch &&
                  (socket.protocol === SESSION_PROTOCOL ||
                    socket.protocol === 'agent-tabset.sessions.v1')
                ) {
                  sessionNonce = randomBytes(32).toString('hex');
                  socket.send(
                    JSON.stringify({
                      type: 'sessions.challenge',
                      nonce: sessionNonce,
                      proof: proof(
                        this.settings.secret,
                        'sessions.gateway',
                        sessionNonce,
                        this.challenge,
                      ),
                    }),
                  );
                }
                return;
              }
            }
            if (sessionNonce && this.challenge) {
              const reply = safeParse(SessionProofSchema, raw);
              if (reply.success) {
                const expected = proof(
                  this.settings.secret,
                  'sessions.extension',
                  sessionNonce,
                  this.challenge,
                );
                if (
                  !timingSafeEqual(
                    Buffer.from(expected, 'hex'),
                    Buffer.from(reply.output.proof, 'hex'),
                  )
                ) {
                  socket.terminate();
                  return;
                }
                sessionNonce = undefined;
                this.subscriber = socket;
                this.updateSessions(this.sessions);
                return;
              }
            }
            const result = safeParse(RpcResponseSchema, raw);
            if (!result.success) {
              socket.terminate();
              return;
            }
            const response = result.output;
            const key = response.connectionId + ':' + response.id;
            const pending = this.pending.get(key);
            if (!pending) return; // A canceled request can still finish remotely.
            if (
              response.connectionId !== pending.request.connectionId ||
              response.method !== pending.request.method
            ) {
              socket.terminate();
              return;
            }
            this.pending.delete(key);
            pending.cleanup();
            pending.resolve(response);
          } catch {
            socket.terminate();
          }
        });
        socket.on('error', () => socket.terminate());
        socket.on('close', () => {
          if (this.subscriber === socket) this.subscriber = undefined;
          if (this.socket !== socket) return;
          this.socket = undefined;
          this.challenge = undefined;
          this.authenticated.clear();
          this.handshakes.clear();

          for (const item of this.pending.values()) {
            item.cleanup();
            item.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
          }
          this.pending.clear();
        });
      });
      this.heartbeat = setInterval(() => this.socket?.ping(), 15_000);
      this.heartbeat.unref();
    });
  }

  connect(client: ClientIdentity): Promise<void> {
    if (!this.allowAgentSwitch) this.client = client;
    return Promise.resolve();
  }

  extensionVersion(): string | undefined {
    return this.authenticated.size ? this.peerExtensionVersion : undefined;
  }

  browserState() {
    if (this.socket?.readyState !== WebSocket.OPEN)
      return { state: 'disconnected' as const };
    if (!this.authenticated.size) return { state: 'waiting_for_task' as const };
    return {
      state: 'authenticated' as const,
      ...(this.peerExtensionVersion
        ? { extensionVersion: this.peerExtensionVersion }
        : {}),
      ...(this.scripts !== undefined
        ? { userScriptsAvailable: this.scripts }
        : {}),
    };
  }

  releaseSession(connectionId: ConnectionId): void {
    const socket = this.socket;
    if (!socket) return;
    const handshake = this.handshakes.get(connectionId);
    if (handshake) {
      void handshake.then(
        () => {
          if (this.socket === socket) this.releaseSession(connectionId);
        },
        () => {},
      );
      return;
    }
    if (!this.authenticated.delete(connectionId)) return;
    if (this.multiplexed && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'sessions.close', connectionId }));
    } else if (!this.switching) this.detachSocketForSwitch(socket);
  }

  private detachSocketForSwitch(old: WebSocket): void {
    this.socket = undefined;
    this.challenge = undefined;
    this.authenticated.clear();
    this.handshakes.clear();

    for (const item of this.pending.values()) {
      item.cleanup();
      item.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
    }
    this.pending.clear();
    if (old.readyState === WebSocket.OPEN) {
      old.close(AGENT_SWITCH_CLOSE_CODE, 'agent-switch');
      const fallback = setTimeout(() => {
        if (old.readyState !== WebSocket.CLOSED) old.terminate();
      }, 500);
      fallback.unref();
      old.once('close', () => clearTimeout(fallback));
    } else {
      old.terminate();
    }
  }

  private switchActiveAgent(target: ConnectionId): Promise<void> {
    const existing = this.socket;
    if (!existing)
      return Promise.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
    const run = new Promise<void>((resolve, reject) => {
      const waiter: SocketWaiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.socketWaiters.delete(waiter);
        reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
      }, AGENT_SWITCH_RECONNECT_TIMEOUT_MS);
      timer.unref();
      this.socketWaiters.add(waiter);
      this.detachSocketForSwitch(existing);
    }).finally(() => {
      if (this.switching === run) {
        this.switching = undefined;
        this.switchingTarget = undefined;
      }
    });
    this.switching = run;
    this.switchingTarget = target;
    return run;
  }

  async request(
    request: RpcRequest,
    signal?: AbortSignal,
    client?: ClientIdentity,
  ): Promise<RpcResponse> {
    if (request.method === 'bridge.hello')
      throw new RuntimeFailure('INVALID_ARGUMENT');
    if (signal?.aborted) throw new RuntimeFailure('REQUEST_CANCELLED');
    if (this.switching) {
      if (
        !this.allowAgentSwitch ||
        this.switchingTarget !== request.connectionId
      )
        throw new RuntimeFailure('RESOURCE_LIMIT');
      await awaitWithSignal(this.switching, signal);
    }
    if (this.socket?.readyState !== WebSocket.OPEN)
      throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    const id = request.connectionId;
    if (!this.multiplexed) {
      if (this.handshakes.size && !this.handshakes.has(id))
        throw new RuntimeFailure('RESOURCE_LIMIT');
      if (this.authenticated.size && !this.authenticated.has(id)) {
        if (!this.allowAgentSwitch) throw new RuntimeFailure('TASK_NOT_OWNED');
        if (this.pending.size || this.handshakes.size)
          throw new RuntimeFailure('RESOURCE_LIMIT');
        await awaitWithSignal(this.switchActiveAgent(id), signal);
      }
    }
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN)
      throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    if (!this.authenticated.has(id)) {
      let handshake = this.handshakes.get(id);
      if (!handshake) {
        if (this.pending.size >= 128)
          throw new RuntimeFailure('RESOURCE_LIMIT');
        const run = this.authenticate(id, client ?? this.client)
          .catch((error: unknown) => {
            socket.terminate();
            throw error;
          })
          .finally(() => {
            if (this.handshakes.get(id) === run) this.handshakes.delete(id);
          });
        this.handshakes.set(id, run);
        handshake = run;
      }
      await awaitWithSignal(handshake, signal);
    }
    if (socket !== this.socket || !this.authenticated.has(id))
      throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    return this.send(request, signal);
  }

  private async authenticate(
    connectionId: ConnectionId,
    client: ClientIdentity,
  ): Promise<void> {
    const socket = this.socket;
    if (!this.challenge && socket) {
      await new Promise<void>((resolve, reject) => {
        const clean = () => {
          clearTimeout(timer);
          socket.off('message', onMessage);
          socket.off('close', onClose);
          socket.off('error', onClose);
        };
        const onMessage = () => {
          clean();
          resolve();
        };
        const onClose = () => {
          clean();
          reject(new RuntimeFailure('INVALID_HANDSHAKE'));
        };
        const timer = setTimeout(() => {
          clean();
          reject(new RuntimeFailure('INVALID_HANDSHAKE'));
        }, 1000);
        socket.once('message', onMessage);
        socket.once('close', onClose);
        socket.once('error', onClose);
      });
    }
    const nonce = this.challenge;
    if (!nonce) throw new RuntimeFailure('INVALID_HANDSHAKE');
    const request = parse(RpcRequestSchema, {
      protocolVersion: PROTOCOL_VERSION,
      id: randomUUID(),
      connectionId,
      method: 'bridge.hello',
      params: {
        nonce,
        proof: proof(this.settings.secret, 'gateway', connectionId, nonce),
        client,
      },
    });
    const response = await this.send(request);
    if (
      response.status !== 'success' ||
      response.method !== 'bridge.hello' ||
      response.result.nonce !== nonce ||
      response.result.extensionId !== this.settings.extensionId ||
      !timingSafeEqual(
        Buffer.from(response.result.proof, 'hex'),
        Buffer.from(
          proof(this.settings.secret, 'extension', connectionId, nonce),
          'hex',
        ),
      )
    ) {
      this.socket?.terminate();
      throw new RuntimeFailure('INVALID_HANDSHAKE');
    }
    if (this.socket !== socket || socket?.readyState !== WebSocket.OPEN)
      throw new RuntimeFailure('GATEWAY_DISCONNECTED');
    this.client = client;
    this.peerExtensionVersion = response.result.extensionVersion;
    this.scripts = response.result.capabilities.adapters;
    this.authenticated.add(connectionId);
  }

  private send(
    request: RpcRequest,
    signal?: AbortSignal,
  ): Promise<RpcResponse> {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN)
      return Promise.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
    if (signal?.aborted)
      return Promise.reject(new RuntimeFailure('REQUEST_CANCELLED'));
    const key = request.connectionId + ':' + request.id;
    if (this.pending.has(key))
      return Promise.reject(new RuntimeFailure('INVALID_ARGUMENT'));
    if (this.pending.size >= 128)
      return Promise.reject(new RuntimeFailure('RESOURCE_LIMIT'));
    if (request.method !== 'bridge.hello')
      request = { ...request, deadlineAt: Date.now() + REQUEST_TIMEOUT_MS };
    const text = JSON.stringify(request);
    if (Buffer.byteLength(text) > MAX_RPC_BYTES)
      return Promise.reject(new RuntimeFailure('INVALID_ARGUMENT'));
    return new Promise((resolve, reject) => {
      const finish = (
        code: 'REQUEST_TIMEOUT' | 'REQUEST_CANCELLED' | 'GATEWAY_DISCONNECTED',
      ) => {
        const item = this.pending.get(key);
        if (!item) return;
        this.pending.delete(key);
        item.cleanup();
        reject(new RuntimeFailure(code));
        if (
          code !== 'GATEWAY_DISCONNECTED' &&
          request.method !== 'bridge.hello' &&
          socket.readyState === WebSocket.OPEN
        )
          socket.send(
            JSON.stringify({
              protocolVersion: PROTOCOL_VERSION,
              type: 'cancel',
              reason:
                code === 'REQUEST_TIMEOUT'
                  ? 'REQUEST_TIMEOUT'
                  : 'REQUEST_CANCELLED',
              id: request.id,
              connectionId: request.connectionId,
            }),
            () => {},
          );
      };
      const timer = setTimeout(
        () => finish('REQUEST_TIMEOUT'),
        REQUEST_TIMEOUT_MS,
      );
      const abort = () => finish('REQUEST_CANCELLED');
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      this.pending.set(key, { request, resolve, reject, cleanup });
      signal?.addEventListener('abort', abort, { once: true });
      socket.send(text, (error) => {
        if (error) finish('GATEWAY_DISCONNECTED');
      });
    });
  }

  async close(options: { forUpgrade?: boolean } = {}): Promise<void> {
    clearInterval(this.heartbeat);
    for (const waiter of this.socketWaiters)
      waiter.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
    this.socketWaiters.clear();
    const currentSocket = this.socket;
    this.socket = undefined;
    this.authenticated.clear();
    this.handshakes.clear();
    this.challenge = undefined;
    if (options.forUpgrade && currentSocket?.readyState === WebSocket.OPEN) {
      // Signal the extension with close code 4001 so it reconnects rapidly to the
      // newly spawned Hub instead of waiting through the ordinary error backoff.
      currentSocket.close(AGENT_SWITCH_CLOSE_CODE, 'hub-upgrade');
      const fallback = setTimeout(() => {
        if (currentSocket.readyState !== WebSocket.CLOSED)
          currentSocket.terminate();
      }, 300);
      fallback.unref();
      currentSocket.once('close', () => clearTimeout(fallback));
    } else {
      currentSocket?.terminate();
    }
    for (const item of this.pending.values()) {
      item.cleanup();
      item.reject(new RuntimeFailure('GATEWAY_DISCONNECTED'));
    }
    this.pending.clear();
    const server = this.server;
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    this.server = undefined;
  }
}
