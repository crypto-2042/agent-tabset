import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReadPages } from '../../apps/extension/runtime/pages.js';
import { VersionedRead } from '../../apps/extension/runtime/panel-reads.js';
import { PanelRefresh } from '../../apps/extension/ui/panel-refresh.js';
import { PAGE_BYTES, PAGE_TTL_MS } from '../../packages/protocol/src/index.js';
afterEach(() => vi.restoreAllMocks());
describe('bounded read pages', () => {
  it('reads 1000 records without duplication, preserves the original deadline and accepts replay', async () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const pager = new ReadPages();
    const items = Array.from({ length: 1000 }, (_, id) => ({ id }));
    const first = await pager.read('owner:view:50', items, 50);
    now += PAGE_TTL_MS - 2000;
    const second = await pager.read(
      'owner:view:50',
      items,
      50,
      first.nextCursor,
    );
    expect(
      (await pager.read('owner:view:50', items, 50, first.nextCursor)).items,
    ).toEqual(second.items);
    const all = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await pager.read('owner:view:50', items, 50, cursor);
      all.push(...page.items);
      cursor = page.nextCursor;
    }
    expect(all).toEqual(items);
    now = 1000 + PAGE_TTL_MS;
    await expect(
      pager.read('owner:view:50', items, 50, second.nextCursor),
    ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  });
  it('rejects forged, cross-owner/filter/limit, changed-data and post-restart cursors', async () => {
    const pager = new ReadPages();
    const data = [1, 2, 3];
    const first = await pager.read('alice:task:1', data, 1);
    for (const scope of ['bob:task:1', 'alice:other:1', 'alice:task:2'])
      await expect(
        pager.read(scope, data, 1, first.nextCursor),
      ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
    await expect(
      pager.read('alice:task:1', [1, 4, 3], 1, first.nextCursor),
    ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
    await expect(
      new ReadPages().read('alice:task:1', data, 1, first.nextCursor),
    ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
    await expect(
      pager.read(
        'alice:task:1',
        data,
        1,
        `${first.nextCursor?.slice(0, -1)}${first.nextCursor?.endsWith('0') ? '1' : '0'}`,
      ),
    ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  });
  it('returns an explicit next cursor at the byte boundary and rejects an oversized first record', async () => {
    const pager = new ReadPages();
    const data = Array.from({ length: 10 }, (_, id) => ({
      id,
      text: 'x'.repeat(20000),
    }));
    const first = await pager.read('bytes', data, 50);
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(data.length);
    expect(new TextEncoder().encode(JSON.stringify(first)).length).toBeLessThan(
      PAGE_BYTES,
    );
    expect(first.nextCursor).toBeDefined();
    await expect(
      pager.read('bytes', ['x'.repeat(PAGE_BYTES)], 25),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });
});
describe('coalesced panel reads', () => {
  it('shares one load, but never joins a view invalidated during a mutation', async () => {
    const releases: Array<(value: number) => void> = [];
    const load = vi.fn(
      () => new Promise<number>((resolve) => releases.push(resolve)),
    );
    const view = new VersionedRead(load);
    const a = view.read();
    const b = view.read();
    expect(a).toBe(b);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    view.invalidate();
    const c = view.read();
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(2);
    releases[1]?.(2);
    expect(await c).toBe(2);
    releases[0]?.(1);
    expect(await a).toBe(1);
  });
  it('recovers after a failed read without retaining a rejected promise', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('storage'))
      .mockResolvedValue(2);
    const view = new VersionedRead<number>(load);
    await expect(view.read()).rejects.toThrow('storage');
    expect(await view.read()).toBe(2);
  });
  it('coalesces dirty events during slow reads, never overlaps, and stops cleanly', async () => {
    const releases: Array<() => void> = [];
    const read = vi.fn(
      () => new Promise<void>((resolve) => releases.push(resolve)),
    );
    const refresh = new PanelRefresh(read);
    const run = refresh.request(['live']);
    for (let index = 0; index < 20; index++)
      void refresh.request(['activity', 'live']);
    expect(read).toHaveBeenCalledTimes(1);
    releases[0]?.();
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]).toEqual([['activity', 'live']]);
    refresh.stop();
    releases[1]?.();
    await run;
    await refresh.request();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

it('does not lose a dirty event between drain completion and flight cleanup', async () => {
  const read = vi.fn(() => Promise.resolve());
  const refresh = new PanelRefresh(read);
  const first = refresh.request(['live']);
  await Promise.resolve();
  const second = refresh.request(['activity']);
  await Promise.all([first, second]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1]).toEqual([['activity']]);
});
