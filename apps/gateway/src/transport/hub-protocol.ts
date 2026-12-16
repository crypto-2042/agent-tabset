import {
  BridgePortSchema,
  ClientIdentitySchema,
  ConnectionIdSchema,
  ErrorCodeSchema,
  MAX_RPC_BYTES,
  NonceSchema,
  RequestIdSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  safeParse,
} from '@agent-tabset/protocol';
import type {
  ClientIdentity,
  ConnectionId,
  ErrorCode,
  RequestId,
  RpcRequest,
  RpcResponse,
} from '@agent-tabset/protocol';
import type { Socket } from 'node:net';

export const HUB_PROTOCOL_VERSION = 1;
export const MAX_HUB_FRAME_BYTES = MAX_RPC_BYTES + 16_384;

export interface HubDescriptor {
  version: 1;
  pid: number;
  port: number;
  token: string;
  configPath: string;
  buildId: string;
}

export interface HubLock {
  pid: number;
  createdAt: number;
}

export type HubClientMessage =
  | {
      type: 'auth';
      version: 1;
      token: string;
      configPath: string;
      role: 'session';
      connectionId: ConnectionId;
      callScopes?: true;
    }
  | {
      type: 'auth';
      version: 1;
      token: string;
      configPath: string;
      role: 'admin';
      clientVersion?: string;
      callScopes?: true;
    }
  | {
      type: 'connect';
      id: RequestId;
      client: ClientIdentity;
    }
  | {
      type: 'request';
      id: RequestId;
      client: ClientIdentity;
      request: RpcRequest;
      scopeId?: RequestId;
    }
  | {
      type: 'cancel';
      id: RequestId;
    }
  | { type: 'begin_call' | 'end_call'; id: RequestId }
  | {
      type: 'rebind';
    }
  | {
      type: 'upgrade';
      startup?: true;
    }
  | {
      type: 'bye';
    };

export interface HubStatus {
  gatewayVersion: string;
  state: 'unpaired' | 'disconnected' | 'waiting_for_task' | 'authenticated';
  extensionVersion?: string;
  userScriptsAvailable?: boolean;
}

function releaseVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value);
}
function parseStatus(raw: unknown): HubStatus | undefined {
  const obj = asStrictRecord(
    raw,
    ['gatewayVersion', 'state'],
    ['extensionVersion', 'userScriptsAvailable'],
  );
  if (!obj || !releaseVersion(obj['gatewayVersion'])) return undefined;
  const state = obj['state'];
  if (
    state !== 'unpaired' &&
    state !== 'disconnected' &&
    state !== 'waiting_for_task' &&
    state !== 'authenticated'
  )
    return undefined;
  const extension = obj['extensionVersion'];
  const scripts = obj['userScriptsAvailable'];
  if (
    extension !== undefined &&
    (!releaseVersion(extension) || state !== 'authenticated')
  )
    return undefined;
  if (
    scripts !== undefined &&
    (typeof scripts !== 'boolean' || state !== 'authenticated')
  )
    return undefined;
  return {
    gatewayVersion: obj['gatewayVersion'],
    state,
    ...(extension !== undefined ? { extensionVersion: extension } : {}),
    ...(scripts !== undefined ? { userScriptsAvailable: scripts } : {}),
  };
}

export type HubServerMessage =
  | { type: 'auth_ok'; callScopes?: true; status?: HubStatus }
  | { type: 'call_ok'; id: RequestId }
  | { type: 'connect_ok'; id: RequestId; extensionVersion?: string }
  | {
      type: 'response';
      id: RequestId;
      response: RpcResponse;
      extensionVersion?: string;
    }
  | { type: 'error'; id: RequestId; code: ErrorCode }
  | { type: 'rebind_ok'; port: number }
  | { type: 'rebind_error'; code: ErrorCode }
  | { type: 'upgrade_ok' }
  | { type: 'upgrade_error'; code: ErrorCode }
  | { type: 'bye_ok' };

function asStrictRecord(
  raw: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return undefined;
  const keys = Object.keys(raw);
  const required = new Set(requiredKeys);
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const record: Record<string, unknown> = {};
  let requiredSeen = 0;
  for (const key of keys) {
    if (!allowed.has(key)) return undefined;
    if (required.has(key)) requiredSeen += 1;
    record[key] = Reflect.get(raw, key);
  }
  if (requiredSeen !== required.size) return undefined;
  return record;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function parseOptionalVersion(
  value: unknown,
): { ok: true; value: string | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string' || value.length === 0 || value.length > 64)
    return { ok: false };
  return { ok: true, value };
}

export function parseHubDescriptor(raw: unknown): HubDescriptor | undefined {
  const obj = asStrictRecord(raw, [
    'version',
    'pid',
    'port',
    'token',
    'configPath',
    'buildId',
  ]);
  if (!obj) return undefined;
  if (obj['version'] !== HUB_PROTOCOL_VERSION) return undefined;
  if (!isPositiveInt(obj['pid'])) return undefined;
  const port = safeParse(BridgePortSchema, obj['port']);
  if (!port.success) return undefined;
  const token = safeParse(NonceSchema, obj['token']);
  if (!token.success) return undefined;
  const buildId = safeParse(NonceSchema, obj['buildId']);
  if (!buildId.success) return undefined;
  if (typeof obj['configPath'] !== 'string' || obj['configPath'].length === 0)
    return undefined;
  return {
    version: 1,
    pid: obj['pid'],
    port: port.output,
    token: token.output,
    configPath: obj['configPath'],
    buildId: buildId.output,
  };
}

export function parseHubLock(raw: unknown): HubLock | undefined {
  const obj = asStrictRecord(raw, ['pid', 'createdAt']);
  if (!obj) return undefined;
  if (!isPositiveInt(obj['pid'])) return undefined;
  if (
    typeof obj['createdAt'] !== 'number' ||
    !Number.isFinite(obj['createdAt']) ||
    obj['createdAt'] < 0
  )
    return undefined;
  return { pid: obj['pid'], createdAt: obj['createdAt'] };
}

export function parseHubClientMessage(
  raw: unknown,
): HubClientMessage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return undefined;
  const type: unknown = Reflect.get(raw, 'type');
  if (type === 'auth') {
    const role: unknown = Reflect.get(raw, 'role');
    if (role === 'session') {
      const obj = asStrictRecord(
        raw,
        ['type', 'version', 'token', 'configPath', 'role', 'connectionId'],
        ['callScopes'],
      );
      if (!obj) return undefined;
      if (obj['version'] !== HUB_PROTOCOL_VERSION) return undefined;
      if (obj['callScopes'] !== undefined && obj['callScopes'] !== true)
        return undefined;
      const token = safeParse(NonceSchema, obj['token']);
      const connectionId = safeParse(ConnectionIdSchema, obj['connectionId']);
      if (
        !token.success ||
        !connectionId.success ||
        typeof obj['configPath'] !== 'string' ||
        obj['configPath'].length === 0
      )
        return undefined;
      return {
        type: 'auth',
        version: 1,
        token: token.output,
        configPath: obj['configPath'],
        role: 'session',
        connectionId: connectionId.output,
        ...(obj['callScopes'] === true ? { callScopes: true } : {}),
      };
    }
    if (role === 'admin') {
      const obj = asStrictRecord(
        raw,
        ['type', 'version', 'token', 'configPath', 'role'],
        ['callScopes', 'clientVersion'],
      );
      if (!obj) return undefined;
      if (obj['version'] !== HUB_PROTOCOL_VERSION) return undefined;
      if (obj['callScopes'] !== undefined && obj['callScopes'] !== true)
        return undefined;
      const clientVersion = obj['clientVersion'];
      if (clientVersion !== undefined && !releaseVersion(clientVersion))
        return undefined;
      const token = safeParse(NonceSchema, obj['token']);
      if (
        !token.success ||
        typeof obj['configPath'] !== 'string' ||
        obj['configPath'].length === 0
      )
        return undefined;
      return {
        type: 'auth',
        version: 1,
        token: token.output,
        configPath: obj['configPath'],
        role: 'admin',
        ...(clientVersion ? { clientVersion } : {}),
        ...(obj['callScopes'] === true ? { callScopes: true } : {}),
      };
    }
    return undefined;
  }
  if (type === 'connect') {
    const obj = asStrictRecord(raw, ['type', 'id', 'client']);
    if (!obj) return undefined;
    const id = safeParse(RequestIdSchema, obj['id']);
    const client = safeParse(ClientIdentitySchema, obj['client']);
    if (!id.success || !client.success) return undefined;
    return { type: 'connect', id: id.output, client: client.output };
  }
  if (type === 'request') {
    const obj = asStrictRecord(
      raw,
      ['type', 'id', 'client', 'request'],
      ['scopeId'],
    );
    if (!obj) return undefined;
    const id = safeParse(RequestIdSchema, obj['id']);
    const client = safeParse(ClientIdentitySchema, obj['client']);
    const request = safeParse(RpcRequestSchema, obj['request']);
    const scope = safeParse(RequestIdSchema, obj['scopeId']);
    if (!id.success || !client.success || !request.success) return undefined;
    if (obj['scopeId'] !== undefined && !scope.success) return undefined;
    return {
      type: 'request',
      id: id.output,
      client: client.output,
      request: request.output,
      ...(scope.success ? { scopeId: scope.output } : {}),
    };
  }
  if (type === 'cancel' || type === 'begin_call' || type === 'end_call') {
    const obj = asStrictRecord(raw, ['type', 'id']);
    if (!obj) return undefined;
    const id = safeParse(RequestIdSchema, obj['id']);
    if (!id.success) return undefined;
    return { type, id: id.output };
  }
  if (type === 'rebind') {
    return asStrictRecord(raw, ['type']) ? { type: 'rebind' } : undefined;
  }
  if (type === 'upgrade') {
    const obj = asStrictRecord(raw, ['type'], ['startup']);
    if (!obj || (obj['startup'] !== undefined && obj['startup'] !== true))
      return undefined;
    return { type, ...(obj['startup'] === true ? { startup: true } : {}) };
  }
  if (type === 'bye') {
    return asStrictRecord(raw, ['type']) ? { type: 'bye' } : undefined;
  }
  return undefined;
}

export function parseHubServerMessage(
  raw: unknown,
): HubServerMessage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return undefined;
  const type: unknown = Reflect.get(raw, 'type');
  if (type === 'auth_ok') {
    const obj = asStrictRecord(raw, ['type'], ['callScopes', 'status']);
    if (!obj || (obj['callScopes'] !== undefined && obj['callScopes'] !== true))
      return undefined;
    const status = parseStatus(obj['status']);
    if (obj['status'] !== undefined && !status) return undefined;
    return {
      type,
      ...(status ? { status } : {}),
      ...(obj['callScopes'] === true ? { callScopes: true } : {}),
    };
  }
  if (type === 'call_ok') {
    const obj = asStrictRecord(raw, ['type', 'id']);
    const id = safeParse(RequestIdSchema, obj?.['id']);
    return id.success ? { type, id: id.output } : undefined;
  }
  if (type === 'connect_ok') {
    const obj = asStrictRecord(raw, ['type', 'id'], ['extensionVersion']);
    if (!obj) return undefined;
    const id = safeParse(RequestIdSchema, obj['id']);
    const version = parseOptionalVersion(obj['extensionVersion']);
    if (!id.success || !version.ok) return undefined;
    return {
      type: 'connect_ok',
      id: id.output,
      ...(version.value !== undefined
        ? { extensionVersion: version.value }
        : {}),
    };
  }
  if (type === 'response') {
    const obj = asStrictRecord(
      raw,
      ['type', 'id', 'response'],
      ['extensionVersion'],
    );
    if (!obj) return undefined;
    const id = safeParse(RequestIdSchema, obj['id']);
    const response = safeParse(RpcResponseSchema, obj['response']);
    const version = parseOptionalVersion(obj['extensionVersion']);
    if (!id.success || !response.success || !version.ok) return undefined;
    return {
      type: 'response',
      id: id.output,
      response: response.output,
      ...(version.value !== undefined
        ? { extensionVersion: version.value }
        : {}),
    };
  }
  if (type === 'error') {
    const obj = asStrictRecord(raw, ['type', 'id', 'code']);
    if (!obj) return undefined;
    const id = safeParse(RequestIdSchema, obj['id']);
    const code = safeParse(ErrorCodeSchema, obj['code']);
    if (!id.success || !code.success) return undefined;
    return { type: 'error', id: id.output, code: code.output };
  }
  if (type === 'rebind_ok') {
    const obj = asStrictRecord(raw, ['type', 'port']);
    if (!obj) return undefined;
    const port = safeParse(BridgePortSchema, obj['port']);
    return port.success ? { type: 'rebind_ok', port: port.output } : undefined;
  }
  if (type === 'rebind_error') {
    const obj = asStrictRecord(raw, ['type', 'code']);
    if (!obj) return undefined;
    const code = safeParse(ErrorCodeSchema, obj['code']);
    return code.success
      ? { type: 'rebind_error', code: code.output }
      : undefined;
  }
  if (type === 'upgrade_ok') {
    return asStrictRecord(raw, ['type']) ? { type: 'upgrade_ok' } : undefined;
  }
  if (type === 'upgrade_error') {
    const obj = asStrictRecord(raw, ['type', 'code']);
    if (!obj) return undefined;
    const code = safeParse(ErrorCodeSchema, obj['code']);
    return code.success
      ? { type: 'upgrade_error', code: code.output }
      : undefined;
  }
  if (type === 'bye_ok') {
    return asStrictRecord(raw, ['type']) ? { type: 'bye_ok' } : undefined;
  }
  return undefined;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function attachLineReader(
  socket: Socket,
  maxBytes: number,
  onMessage: (raw: unknown) => void,
  onViolation: () => void,
): void {
  let buffered: Buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buffered = buffered.length > 0 ? Buffer.concat([buffered, chunk]) : chunk;
    for (;;) {
      const newline = buffered.indexOf(0x0a);
      if (newline === -1) {
        if (buffered.length > maxBytes) {
          buffered = Buffer.alloc(0);
          onViolation();
        }
        return;
      }
      if (newline > maxBytes) {
        buffered = Buffer.alloc(0);
        onViolation();
        return;
      }
      const lineBytes = buffered.subarray(0, newline);
      buffered = buffered.subarray(newline + 1);
      if (lineBytes.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(utf8Decoder.decode(lineBytes));
      } catch {
        buffered = Buffer.alloc(0);
        onViolation();
        return;
      }
      onMessage(parsed);
      if (socket.destroyed) return;
    }
  });
}

export function writeHubMessage(
  socket: Socket,
  message: HubClientMessage | HubServerMessage,
): boolean {
  if (socket.destroyed || !socket.writable) return false;
  const line = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(line) > MAX_HUB_FRAME_BYTES) return false;
  socket.write(line);
  return true;
}
