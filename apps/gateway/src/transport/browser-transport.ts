import type { HubStatus } from './hub-protocol.js';
import type {
  ClientIdentity,
  RpcRequest,
  RpcResponse,
} from '@agent-tabset/protocol';

export interface BrowserTransport {
  status?(): Promise<HubStatus>;
  connect(client: ClientIdentity): Promise<void>;
  beginCall?(signal: AbortSignal): Promise<BrowserCall>;
  request(request: RpcRequest, signal?: AbortSignal): Promise<RpcResponse>;
  close(): Promise<void>;
}

export interface BrowserCall {
  request(request: RpcRequest, signal?: AbortSignal): Promise<RpcResponse>;
  close(): void;
}
