import { SESSION_PROTOCOL, type BridgeSettings } from '@agent-tabset/protocol';

export const CHANNEL_OPEN = 1;
export const CHANNEL_CLOSING = 2;
export interface BridgeChannel {
  readonly readyState: number;
  onopen: (() => void) | null;
  onclose: ((event?: { code?: number }) => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  send(data: string): void;
  close(): void;
}

export function createBridgeChannel(
  settings: BridgeSettings,
): Promise<BridgeChannel> {
  // WebSocket callback arguments are ignored or reduced to untrusted data.
  const socket = new WebSocket(
    `ws://127.0.0.1:${settings.port}`,
    SESSION_PROTOCOL,
  );
  const channel: BridgeChannel = {
    get readyState() {
      return socket.readyState;
    },
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: (data) => socket.send(data),
    close: () => socket.close(),
  };
  socket.onopen = () => channel.onopen?.();
  socket.onclose = (event) =>
    channel.onclose?.(
      typeof event?.code === 'number' ? { code: event.code } : undefined,
    );
  socket.onerror = () => channel.onerror?.();
  socket.onmessage = (event) => channel.onmessage?.({ data: event.data });
  return Promise.resolve(channel);
}
