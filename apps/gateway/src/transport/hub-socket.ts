import { connect as tcpConnect } from 'node:net';
import type { Socket } from 'node:net';
import type { ConnectionId } from '@agent-tabset/protocol';
import { readDescriptor, hubDescriptorPath } from './hub-files.js';
import {
  attachLineReader,
  HUB_PROTOCOL_VERSION,
  MAX_HUB_FRAME_BYTES,
  parseHubServerMessage,
  writeHubMessage,
} from './hub-protocol.js';
import type {
  HubDescriptor,
  HubServerMessage,
  HubStatus,
} from './hub-protocol.js';

const CONNECT_TIMEOUT_MS = 1_500;
export interface AuthenticatedSocket {
  socket: Socket;
  descriptor: HubDescriptor;
  callScopes: boolean;
  status?: HubStatus;
  onMessage(handler: (message: HubServerMessage) => void): void;
  onClose(handler: () => void): void;
}

export function connectAndAuth(
  descriptor: HubDescriptor,
  auth:
    | { role: 'session'; connectionId: ConnectionId }
    | { role: 'admin'; clientVersion?: string },
  requestCallScopes = false,
): Promise<AuthenticatedSocket> {
  return new Promise((resolveAuth, rejectAuth) => {
    const socket = tcpConnect({ host: '127.0.0.1', port: descriptor.port });
    let authenticated = false;
    let settled = false;
    let messageHandler: ((message: HubServerMessage) => void) | undefined;
    let closeHandler: (() => void) | undefined;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      rejectAuth(error);
    };

    const timer = setTimeout(
      () => fail(new Error('Hub authentication timed out.')),
      CONNECT_TIMEOUT_MS,
    );
    timer.unref();

    socket.on('error', (error) => {
      if (!authenticated) fail(error);
      else socket.destroy();
    });
    socket.on('close', () => {
      if (!authenticated) fail(new Error('Hub closed before auth.'));
      else closeHandler?.();
    });

    attachLineReader(
      socket,
      MAX_HUB_FRAME_BYTES,
      (raw) => {
        const message = parseHubServerMessage(raw);
        if (!message) {
          socket.destroy();
          return;
        }
        if (!authenticated) {
          if (message.type !== 'auth_ok') {
            fail(new Error('Unexpected Hub auth reply.'));
            return;
          }
          authenticated = true;
          settled = true;
          clearTimeout(timer);
          resolveAuth({
            socket,
            descriptor,
            callScopes: message.callScopes === true,
            ...(message.status ? { status: message.status } : {}),
            onMessage: (handler) => {
              messageHandler = handler;
            },
            onClose: (handler) => {
              closeHandler = handler;
            },
          });
          return;
        }
        messageHandler?.(message);
      },
      () => {
        if (!authenticated) fail(new Error('Malformed Hub frame.'));
        else socket.destroy();
      },
    );

    socket.once('connect', () => {
      const ok = writeHubMessage(socket, {
        type: 'auth',
        version: HUB_PROTOCOL_VERSION,
        token: descriptor.token,
        configPath: descriptor.configPath,
        ...auth,
        ...(requestCallScopes ? { callScopes: true } : {}),
      });
      if (!ok) fail(new Error('Failed to write Hub auth frame.'));
    });
  });
}

export async function tryConnectExisting(
  canonicalConfig: string,
  auth:
    | { role: 'session'; connectionId: ConnectionId }
    | { role: 'admin'; clientVersion?: string },
): Promise<AuthenticatedSocket | undefined> {
  const descriptor = await readDescriptor(hubDescriptorPath(canonicalConfig));
  if (!descriptor) return undefined;
  if (descriptor.configPath !== canonicalConfig) return undefined;
  if (auth.role === 'session') {
    const scoped = await connectAndAuth(descriptor, auth, true).catch(
      () => undefined,
    );
    if (scoped) return scoped;
  }
  try {
    return await connectAndAuth(descriptor, auth);
  } catch {
    return undefined;
  }
}
