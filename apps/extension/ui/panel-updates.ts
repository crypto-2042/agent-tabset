import { PanelDirtySchema, safeParse } from '@agent-tabset/protocol';
import type { PanelSection } from '@agent-tabset/protocol';
import { PANEL_RECOVERY_MS } from './panel-refresh.js';
import type { PanelRefresh } from './panel-refresh.js';

// Worker-side projection changes are announced on a port; a lost connection is
// recovered by exponential reconnect plus the recovery poll, so a dropped
// notification can never freeze the view. Both the Side Panel and the settings page
// observe the same epoch/revision stream, so this subscription has one definition.
export function subscribeToPanelUpdates(
  refresh: PanelRefresh,
  sections: PanelSection[] = ['live', 'adapters', 'activity'],
): () => void {
  const allowed = new Set<PanelSection>(sections);
  const requestAll = () => {
    if (sections.length) void refresh.request(sections);
  };
  let port: ReturnType<typeof chrome.runtime.connect> | undefined;
  let stopped = false;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = 1000;
  let epoch = '';
  let revision = -1;
  let handshakePending = false;
  const connect = () => {
    if (stopped) return;
    port = chrome.runtime.connect({ name: 'panel-updates' });
    handshakePending = true;
    requestAll();
    port.onMessage.addListener((raw: unknown) => {
      const parsed = safeParse(PanelDirtySchema, raw);
      if (!parsed.success) return;
      const value = parsed.output;
      reconnectDelay = 1000;
      if (handshakePending) {
        handshakePending = false;
        epoch = value.epoch;
        revision = value.revision;
        return;
      }
      if (value.epoch !== epoch) {
        epoch = value.epoch;
        revision = value.revision;
        requestAll();
      } else if (value.revision > revision) {
        revision = value.revision;
        const matched = value.sections.filter((section) =>
          allowed.has(section),
        );
        if (matched.length) void refresh.request(matched);
      }
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (!stopped) {
        reconnect = setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, PANEL_RECOVERY_MS);
      }
    });
  };
  connect();
  const timer = setInterval(() => {
    requestAll();
  }, PANEL_RECOVERY_MS);
  const wake = () => {
    if (document.visibilityState === 'visible') requestAll();
  };
  document.addEventListener('visibilitychange', wake);
  return () => {
    stopped = true;
    refresh.stop();
    clearInterval(timer);
    clearTimeout(reconnect);
    port?.disconnect();
    document.removeEventListener('visibilitychange', wake);
  };
}
