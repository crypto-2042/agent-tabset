import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Socket } from 'node:net';
import {
  MAX_AGENT_SESSIONS,
  NonceSchema,
  PAIRING_DISCOVERY_PORT,
  parse,
  parseBoundBridgeSettings,
  safeError,
} from '@agent-tabset/protocol';
import type {
  AgentSessions,
  BridgeSettings,
  ConnectionId,
  RequestId,
} from '@agent-tabset/protocol';
import { loadOrCreateBridgeSettings, resetBridgeSettings } from '../config.js';
import {
  computeGatewayBuildId,
  GATEWAY_VERSION,
  compareVersions,
} from '../version.js';
import { DeferredBridgeTransport } from './deferred.js';
import { startPairingResponder } from './pairing-responder.js';
import type { PairingResponder } from './pairing-responder.js';
import {
  attachLineReader,
  HUB_PROTOCOL_VERSION,
  MAX_HUB_FRAME_BYTES,
  parseHubClientMessage,
  writeHubMessage,
} from './hub-protocol.js';
import type { HubDescriptor, HubServerMessage } from './hub-protocol.js';
import {
  writeDescriptor,
  removeOwnDescriptor,
  hubDescriptorPath,
} from './hub-files.js';

export { hubDescriptorPath, hubLockPath } from './hub-files.js';
const AUTH_TIMEOUT_MS = 3_000;
const DEFAULT_STARTUP_GRACE_MS = 10_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000;

function tokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface GatewayHub {
  readonly descriptor: HubDescriptor;
  readonly closed: Promise<void>;
  settings(): BridgeSettings;
  close(): Promise<void>;
}

interface SessionState {
  readonly connectionId: ConnectionId;
  readonly socket: Socket;
  readonly inFlight: Map<RequestId, AbortController>;
  readonly calls: Set<RequestId>;
  readonly agent: AgentSessions[number];
}

export async function startGatewayHub(
  configPath: string,
  options: {
    discoveryPort?: number;
    startupGraceMs?: number;
    buildId?: string;
    gatewayVersion?: string;
    drainTimeoutMs?: number;
  } = {},
): Promise<GatewayHub> {
  const gatewayVersion = options.gatewayVersion ?? GATEWAY_VERSION;
  const canonicalConfig = resolve(configPath);
  const descriptorFile = hubDescriptorPath(canonicalConfig);
  const discoveryPort = options.discoveryPort ?? PAIRING_DISCOVERY_PORT;
  const startupGraceMs = options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const buildId = parse(
    NonceSchema,
    options.buildId ??
      (await computeGatewayBuildId(
        join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.js'),
      )),
  );

  let currentSettings = await loadOrCreateBridgeSettings(canonicalConfig);
  let pairing: PairingResponder | undefined = await startPairingResponder(
    canonicalConfig,
    currentSettings,
    discoveryPort,
  ).catch(() => undefined);
  const bridge = new DeferredBridgeTransport({ allowAgentSwitch: true });
  let bindingGeneration = 0;
  let rebindQueue: Promise<void> = Promise.resolve();

  const watchBinding = (generation: number, responder: PairingResponder) => {
    void responder
      .waitForExtensionId()
      .then((bound) => {
        if (closing || generation !== bindingGeneration) return;
        currentSettings = bound;
        return bridge.bind(parseBoundBridgeSettings(bound));
      })
      .catch(() => {});
  };

  if (currentSettings.extensionId) {
    try {
      await bridge.bind(parseBoundBridgeSettings(currentSettings));
    } catch (error) {
      await pairing?.close().catch(() => {});
      throw error;
    }
  } else if (pairing) {
    watchBinding(bindingGeneration, pairing);
  }

  const token = randomBytes(32).toString('hex');
  const sessions = new Map<Socket, SessionState>();
  let sessionNumber = 0;
  const publishSessions = () => {
    bridge.updateSessions(
      [...sessions.values()].map(({ agent, calls, inFlight }) => ({
        ...agent,
        busy: calls.size > 0 || inFlight.size > 0,
      })),
    );
  };
  const sockets = new Set<Socket>();
  const drainWaiters = new Set<() => void>();
  let draining = false;
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let resolveClosed: (() => void) | undefined;
  const closed = new Promise<void>((resolveDone) => {
    resolveClosed = resolveDone;
  });

  const totalInFlight = (): number => {
    let count = 0;
    for (const item of sessions.values())
      count += item.inFlight.size + item.calls.size;
    return count;
  };

  const otherSessionIsBusy = (session: SessionState): boolean =>
    !bridge.multiplexed &&
    [...sessions.values()].some(
      (peer) =>
        peer !== session && (peer.calls.size > 0 || peer.inFlight.size > 0),
    );

  const notifyIfDrained = (): void => {
    if (totalInFlight() !== 0) return;
    for (const notify of drainWaiters) notify();
    drainWaiters.clear();
  };

  const waitUntilDrained = (timeoutMs: number): Promise<boolean> => {
    if (totalInFlight() === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolveWait) => {
      const onDrained = () => {
        clearTimeout(timer);
        drainWaiters.delete(onDrained);
        resolveWait(true);
      };
      const timer = setTimeout(() => {
        drainWaiters.delete(onDrained);
        resolveWait(totalInFlight() === 0);
      }, timeoutMs);
      timer.unref();
      drainWaiters.add(onDrained);
    });
  };

  const performRebind = async (): Promise<number> => {
    if (closing || draining) throw new Error('Hub is closing.');
    const install = async (fresh: BridgeSettings) => {
      const generation = ++bindingGeneration;
      currentSettings = fresh;
      try {
        await bridge.unbind();
      } finally {
        if (pairing && !closing) watchBinding(generation, pairing);
      }
    };
    let fresh: BridgeSettings;
    if (pairing) {
      fresh = await pairing.rebind(install);
    } else {
      fresh = await resetBridgeSettings(canonicalConfig);
      await install(fresh);
      pairing = await startPairingResponder(
        canonicalConfig,
        fresh,
        discoveryPort,
      ).catch(() => undefined);
      if (pairing && !closing) watchBinding(bindingGeneration, pairing);
    }
    return fresh.port;
  };

  let startupTimer: ReturnType<typeof setTimeout> | undefined;

  const shutdown = (
    ackSocket?: Socket,
    ackMessage: HubServerMessage = { type: 'bye_ok' },
    forUpgrade = false,
  ): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    draining = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    closePromise = (async () => {
      for (const session of sessions.values()) {
        for (const controller of session.inFlight.values()) controller.abort();
        session.inFlight.clear();
      }
      sessions.clear();
      await removeOwnDescriptor(descriptorFile, token);
      await Promise.all([
        bridge.close({ forUpgrade }).catch(() => {}),
        pairing?.close().catch(() => {}),
      ]);
      if (ackSocket && !ackSocket.destroyed) {
        writeHubMessage(ackSocket, ackMessage);
        ackSocket.end();
        const closeFallback = setTimeout(() => {
          if (!ackSocket.destroyed) ackSocket.destroy();
        }, 500);
        closeFallback.unref();
        ackSocket.once('close', () => clearTimeout(closeFallback));
      }
      for (const sock of sockets) {
        if (sock !== ackSocket && !sock.destroyed) sock.destroy();
      }
      await new Promise<void>((done) => {
        ipcServer.close(() => done());
      });
      resolveClosed?.();
    })();
    return closePromise;
  };

  const performUpgrade = async (adminSocket: Socket): Promise<void> => {
    if (closing) {
      writeHubMessage(adminSocket, {
        type: 'upgrade_error',
        code: 'GATEWAY_DISCONNECTED',
      });
      adminSocket.end();
      return;
    }
    if (draining) {
      writeHubMessage(adminSocket, {
        type: 'upgrade_error',
        code: 'RESOURCE_LIMIT',
      });
      adminSocket.end();
      return;
    }
    draining = true;
    const drained = await waitUntilDrained(drainTimeoutMs);
    if (!drained) {
      draining = false;
      writeHubMessage(adminSocket, {
        type: 'upgrade_error',
        code: 'RESOURCE_LIMIT',
      });
      adminSocket.end();
      return;
    }
    await shutdown(adminSocket, { type: 'upgrade_ok' }, true);
  };

  const detachSession = (socket: Socket, sendByeAck: boolean): void => {
    const session = sessions.get(socket);
    if (!session) {
      if (sendByeAck) {
        writeHubMessage(socket, { type: 'bye_ok' });
        socket.end();
      }
      return;
    }
    sessions.delete(socket);
    publishSessions();
    for (const controller of session.inFlight.values()) controller.abort();
    session.inFlight.clear();
    notifyIfDrained();
    bridge.releaseSession(session.connectionId);
    if (sessions.size === 0 && !draining) {
      void shutdown(sendByeAck ? socket : undefined);
      return;
    }
    if (sendByeAck) {
      writeHubMessage(socket, { type: 'bye_ok' });
      socket.end();
    }
  };

  const ipcServer = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let allowUpgrade = false;
    let role: 'session' | 'admin' | undefined;

    const authTimer = setTimeout(() => {
      if (!role) socket.destroy();
    }, AUTH_TIMEOUT_MS);
    authTimer.unref();

    socket.on('error', () => {
      socket.destroy();
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      sockets.delete(socket);
      detachSession(socket, false);
    });

    attachLineReader(
      socket,
      MAX_HUB_FRAME_BYTES,
      (raw) => {
        if (closing || socket.writableEnded) return;
        const message = parseHubClientMessage(raw);
        if (!message) {
          socket.destroy();
          return;
        }
        if (!role) {
          if (message.type !== 'auth') {
            socket.destroy();
            return;
          }
          if (
            message.version !== HUB_PROTOCOL_VERSION ||
            message.configPath !== canonicalConfig ||
            !tokenEquals(message.token, token)
          ) {
            socket.destroy();
            return;
          }
          clearTimeout(authTimer);
          role = message.role;
          if (message.role === 'session') {
            const id = message.connectionId;
            if (
              draining ||
              sessions.size >= MAX_AGENT_SESSIONS ||
              [...sessions.values()].some(
                (peer) => peer.connectionId.toLowerCase() === id.toLowerCase(),
              )
            ) {
              socket.destroy();
              return;
            }
            if (startupTimer) {
              clearTimeout(startupTimer);
              startupTimer = undefined;
            }
            const session: SessionState = {
              connectionId: message.connectionId,
              socket,
              inFlight: new Map(),
              calls: new Set(),
              agent: {
                number: ++sessionNumber,
                type: 'unknown',
                busy: false,
                stats: { requests: 0, toolCalls: 0, errors: 0 },
              },
            };
            sessions.set(socket, session);
            publishSessions();
          }
          const version =
            message.role === 'admin' ? message.clientVersion : undefined;
          allowUpgrade =
            !!version && compareVersions(version, gatewayVersion) > 0;
          writeHubMessage(socket, {
            type: 'auth_ok',
            ...(version
              ? { status: { gatewayVersion, ...bridge.browserState() } }
              : {}),
            ...(message.callScopes ? { callScopes: true } : {}),
          });
          return;
        }

        if (message.type === 'auth') {
          socket.destroy();
          return;
        }

        if (role === 'admin') {
          if (message.type === 'rebind') {
            const run = rebindQueue.then(
              () => performRebind(),
              () => performRebind(),
            );
            rebindQueue = run.then(
              () => undefined,
              () => undefined,
            );
            void run.then(
              (port) => {
                writeHubMessage(socket, { type: 'rebind_ok', port });
                socket.end();
              },
              (error: unknown) => {
                writeHubMessage(socket, {
                  type: 'rebind_error',
                  code: safeError(error).code,
                });
                socket.end();
              },
            );
            return;
          }
          if (message.type === 'upgrade') {
            // Old shims can request an upgrade on reconnect. Refuse that
            // ambiguous request so they can reattach without replacing this Hub.
            if (!message.startup || !allowUpgrade) {
              writeHubMessage(socket, {
                type: 'upgrade_error',
                code: 'RESOURCE_LIMIT',
              });
              socket.end();
              return;
            }
            void performUpgrade(socket);
            return;
          }
          if (message.type === 'bye') {
            writeHubMessage(socket, { type: 'bye_ok' });
            socket.end();
            return;
          }
          socket.destroy();
          return;
        }

        // Session messages.
        const currentSession = sessions.get(socket);
        if (!currentSession) {
          socket.destroy();
          return;
        }
        if (message.type === 'bye') {
          detachSession(socket, true);
          return;
        }
        if (message.type === 'end_call') {
          currentSession.calls.delete(message.id);
          publishSessions();
          notifyIfDrained();
          return;
        }
        if (message.type === 'cancel') {
          currentSession.inFlight.get(message.id)?.abort();
          return;
        }
        if (message.type === 'begin_call') {
          if (
            draining ||
            otherSessionIsBusy(currentSession) ||
            currentSession.calls.size >= 32
          ) {
            writeHubMessage(socket, {
              type: 'error',
              id: message.id,
              code: 'RESOURCE_LIMIT',
            });
          } else {
            currentSession.calls.add(message.id);
            publishSessions();
            writeHubMessage(socket, { type: 'call_ok', id: message.id });
          }
          return;
        }
        if (
          draining &&
          !(
            message.type === 'request' &&
            message.scopeId &&
            currentSession.calls.has(message.scopeId)
          )
        ) {
          if (message.type === 'connect' || message.type === 'request') {
            writeHubMessage(socket, {
              type: 'error',
              id: message.id,
              code: 'GATEWAY_DISCONNECTED',
            });
          }
          return;
        }
        if (message.type === 'connect') {
          if (currentSession.agent.type !== message.client.type) {
            currentSession.agent.type = message.client.type;
            publishSessions();
          }
          void bridge.connect(message.client).then(
            () => {
              const extensionVersion = bridge.extensionVersion();
              writeHubMessage(socket, {
                type: 'connect_ok',
                id: message.id,
                ...(extensionVersion !== undefined ? { extensionVersion } : {}),
              });
            },
            (error: unknown) => {
              writeHubMessage(socket, {
                type: 'error',
                id: message.id,
                code: safeError(error).code,
              });
            },
          );
          return;
        }
        if (message.type === 'request') {
          // A session may never act under another session's connectionId.
          if (
            message.id !== message.request.id ||
            message.request.connectionId !== currentSession.connectionId ||
            currentSession.inFlight.has(message.id) ||
            (message.scopeId !== undefined &&
              !currentSession.calls.has(message.scopeId))
          ) {
            writeHubMessage(socket, {
              type: 'error',
              id: message.id,
              code: 'INVALID_ARGUMENT',
            });
            return;
          }
          if (otherSessionIsBusy(currentSession)) {
            writeHubMessage(socket, {
              type: 'error',
              id: message.id,
              code: 'RESOURCE_LIMIT',
            });
            return;
          }
          const controller = new AbortController();
          currentSession.inFlight.set(message.id, controller);
          currentSession.agent.type = message.client.type;
          if (!currentSession.calls.size) publishSessions();
          void bridge
            .request(message.request, controller.signal, message.client)
            .then(
              (response) => {
                const stats = currentSession.agent.stats;
                stats.requests++;
                if (response.method === 'browser_webmcp_call')
                  stats.toolCalls++;
                if (response.status === 'error') stats.errors++;
                stats.lastResponseAt = Date.now();
                const extensionVersion = bridge.extensionVersion();
                writeHubMessage(socket, {
                  type: 'response',
                  id: message.id,
                  response,
                  ...(extensionVersion !== undefined
                    ? { extensionVersion }
                    : {}),
                });
              },
              (error: unknown) => {
                writeHubMessage(socket, {
                  type: 'error',
                  id: message.id,
                  code: safeError(error).code,
                });
              },
            )
            .finally(() => {
              if (currentSession.inFlight.get(message.id) === controller) {
                currentSession.inFlight.delete(message.id);
                publishSessions();
              }
              notifyIfDrained();
            });
          return;
        }
        socket.destroy();
      },
      () => {
        socket.destroy();
      },
    );
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      ipcServer.once('error', rejectListen);
      ipcServer.listen(0, '127.0.0.1', () => {
        ipcServer.removeListener('error', rejectListen);
        ipcServer.on('error', () => {});
        resolveListen();
      });
    });
  } catch (error) {
    await Promise.all([
      bridge.close().catch(() => {}),
      pairing?.close().catch(() => {}),
    ]);
    throw error;
  }

  const address = ipcServer.address();
  if (!address || typeof address === 'string') {
    await shutdown();
    throw new Error('Gateway Hub could not determine loopback port.');
  }

  const descriptor: HubDescriptor = {
    version: HUB_PROTOCOL_VERSION,
    pid: process.pid,
    port: address.port,
    token,
    configPath: canonicalConfig,
    buildId,
  };

  try {
    await writeDescriptor(descriptorFile, descriptor);
  } catch (error) {
    await shutdown();
    throw error;
  }

  if (startupGraceMs > 0) {
    startupTimer = setTimeout(() => {
      if (sessions.size === 0) void shutdown();
    }, startupGraceMs);
    startupTimer.unref();
  }

  return {
    descriptor,
    closed,
    settings: () => pairing?.settings() ?? currentSettings,
    close: () => shutdown(),
  };
}
