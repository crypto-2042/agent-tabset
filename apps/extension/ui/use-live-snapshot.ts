import { readLive } from './panel-read.js';
import {
  PanelRequestSchema,
  PanelResponseSchema,
  parse,
  safeError,
} from '@agent-tabset/protocol';
import type { PanelLiveSnapshot, PanelSection } from '@agent-tabset/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { PanelRefresh } from './panel-refresh.js';
import { subscribeToPanelUpdates } from './panel-updates.js';
import type { PanelSend } from './actions.js';

// The settings page reads only the live projection: it never needs the Activity list,
// and it refreshes the Adapter views only when notified or after an adapter command.
// Commands re-read that projection instead of projecting the returned full snapshot
// a second time, which keeps one definition of what "live" contains (the protocol's).
export function useLiveSnapshot(options?: { onAdaptersDirty?: () => void }): {
  live: PanelLiveSnapshot | undefined;
  error: string;
  send: PanelSend;
  refreshLive: () => Promise<void>;
} {
  const [live, setLive] = useState<PanelLiveSnapshot>();
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const applied = useRef(0);
  const lastLiveJson = useRef('');
  const refreshRef = useRef<PanelRefresh>();
  const onAdaptersDirtyRef = useRef(options?.onAdaptersDirty);
  onAdaptersDirtyRef.current = options?.onAdaptersDirty;
  const read = useRef<(sections: PanelSection[]) => Promise<void>>(
    async () => {},
  );
  read.current = async (sections) => {
    const wantLive = sections.includes('live');
    const wantAdapters = sections.includes('adapters');
    if (wantAdapters) onAdaptersDirtyRef.current?.();
    if (!wantLive) return;
    const serial = ++sequence.current;
    try {
      const data = await readLive();
      if (serial < applied.current) return;
      applied.current = serial;
      const nextJson = JSON.stringify(data);
      if (nextJson !== lastLiveJson.current) {
        lastLiveJson.current = nextJson;
        setLive(data);
      }
      setError('');
    } catch (cause) {
      if (serial >= applied.current) {
        applied.current = serial;
        setError(safeError(cause).message);
      }
    }
  };
  useEffect(() => {
    const refresh = new PanelRefresh((sections) => read.current(sections));
    refreshRef.current = refresh;
    return subscribeToPanelUpdates(refresh, ['live', 'adapters']);
  }, []);
  const refreshLive = async (): Promise<void> => {
    await refreshRef.current?.request(['live']);
  };
  const send: PanelSend = async (input, onError) => {
    try {
      const response = parse(
        PanelResponseSchema,
        await chrome.runtime.sendMessage(parse(PanelRequestSchema, input)),
      );
      if (!response.ok) {
        onError?.(response.error.message);
        return false;
      }
      void refreshRef.current?.request(['live']);
      return true;
    } catch (cause) {
      onError?.(safeError(cause).message);
      return false;
    }
  };
  return { live, error, send, refreshLive };
}
