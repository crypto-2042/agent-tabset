import { afterEach, expect, it, vi } from 'vitest';
import { readAdapters, readLive } from '../ui/panel-read.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('rejects a valid panel response for another section', async () => {
  const sendMessage = vi.fn().mockResolvedValue({
    ok: true,
    page: { section: 'adapters', data: [] },
  });
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  await expect(readLive()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(readAdapters()).resolves.toEqual([]);
  expect(sendMessage.mock.calls).toEqual([
    [{ method: 'panel.read', section: 'live' }],
    [{ method: 'panel.read', section: 'adapters' }],
  ]);
});

it('rejects malformed adapter metadata before rendering', async () => {
  const sendMessage = vi.fn().mockResolvedValue({
    ok: true,
    page: { section: 'adapters', data: [{}] },
  });
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  await expect(readAdapters()).rejects.toThrow();
});
