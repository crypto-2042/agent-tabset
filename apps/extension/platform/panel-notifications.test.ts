import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PanelNotifications } from './panel-notifications.js';
import { isExactPanelSender, isPanelSender } from './panel-pages.js';
import { PanelDirtySchema, parse } from '@agent-tabset/protocol';
type Port = Parameters<PanelNotifications['connect']>[0];
const id = 'a'.repeat(32);
function port(url = `chrome-extension://${id}/sidepanel.html`, senderId = id) {
  const postMessage = vi.fn();
  const disconnect = vi.fn();
  return {
    value: {
      name: 'panel-updates',
      sender: { id: senderId, url },
      postMessage,
      disconnect,
      onDisconnect: {
        addRules: vi.fn(),
        getRules: vi.fn(),
        removeRules: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        hasListener: vi.fn(() => false),
        hasListeners: vi.fn(() => false),
      },
      onMessage: {
        addRules: vi.fn(),
        getRules: vi.fn(),
        removeRules: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        hasListener: vi.fn(() => false),
        hasListeners: vi.fn(() => false),
      },
    } satisfies Port,
    postMessage,
    disconnect,
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('chrome', {
    runtime: {
      id,
      getURL: (path: string) => `chrome-extension://${id}${path}`,
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('rejects non-panel senders and bounds connected ports', () => {
  const updates = new PanelNotifications();
  for (const fake of [
    port('https://example.test'),
    port(undefined, 'b'.repeat(32)),
    // A lookalike extension path must not pass the exact-URL comparison.
    port(`chrome-extension://${id}/options.html.evil`),
    port(`chrome-extension://${id}/evil-options.html`),
  ]) {
    updates.connect(fake.value);
    expect(fake.disconnect).toHaveBeenCalledOnce();
  }
  const clients = Array.from({ length: 9 }, () => port());
  clients.forEach((client) => updates.connect(client.value));
  expect(clients[8]?.disconnect).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(25);
  expect(clients[8]?.postMessage).not.toHaveBeenCalled();
  expect(clients[0]?.postMessage).toHaveBeenCalledOnce();
});
it('accepts the settings page as a trusted panel sender', () => {
  const updates = new PanelNotifications();
  const client = port(`chrome-extension://${id}/options.html`);
  updates.connect(client.value);
  expect(client.disconnect).not.toHaveBeenCalled();
  vi.advanceTimersByTime(25);
  expect(client.postMessage).toHaveBeenCalledOnce();
});
it('coalesces bursts into bounded metadata and never sends resource data', () => {
  const updates = new PanelNotifications();
  const client = port();
  updates.connect(client.value);
  vi.advanceTimersByTime(25);
  client.postMessage.mockClear();
  for (let i = 0; i < 100; i++) updates.dirty('live', 'activity');
  expect(client.postMessage).not.toHaveBeenCalled();
  vi.advanceTimersByTime(25);
  expect(client.postMessage).toHaveBeenCalledOnce();
  const message = parse(
    PanelDirtySchema,
    client.postMessage.mock.calls[0]?.[0],
  );
  expect(message.sections).toEqual(['live', 'activity']);
  expect(Object.keys(message).sort()).toEqual([
    'epoch',
    'revision',
    'sections',
    'type',
  ]);
});

it('matches exact extension page senders for privilege boundaries', () => {
  expect(
    isExactPanelSender(
      { id, url: `chrome-extension://${id}/options.html` },
      '/options.html',
    ),
  ).toBe(true);
  // Same-document hash fragments (section jump links) keep exact-page identity.
  expect(
    isExactPanelSender(
      { id, url: `chrome-extension://${id}/options.html#section-site-access` },
      '/options.html',
    ),
  ).toBe(true);
  expect(
    isExactPanelSender(
      {
        id,
        url: `chrome-extension://${id}/options.html?foo=1#section-site-access`,
      },
      '/options.html',
    ),
  ).toBe(false);
  expect(
    isExactPanelSender(
      { id, url: `chrome-extension://${id}/popup.html` },
      '/options.html',
    ),
  ).toBe(false);
  expect(
    isExactPanelSender(
      { id, url: `chrome-extension://${id}/popup.html?foo=1` },
      '/popup.html',
    ),
  ).toBe(false);
  expect(
    isExactPanelSender(
      { id: 'b'.repeat(32), url: `chrome-extension://${id}/options.html` },
      '/options.html',
    ),
  ).toBe(false);
});

it('recognizes the isolated review page without giving it general panel privileges', () => {
  const base = `chrome-extension://${id}/review.html`;
  const sender = { id, url: base + '#refresh' };
  expect(isExactPanelSender(sender, '/review.html')).toBe(true);
  expect(isPanelSender(sender)).toBe(false);
  for (const url of [
    base + '?query',
    base + '.evil',
    'https://example.com/review.html',
  ]) {
    expect(isExactPanelSender({ id, url }, '/review.html')).toBe(false);
  }
});
