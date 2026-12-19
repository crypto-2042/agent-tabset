import { describe, expect, it, vi } from 'vitest';
import {
  ProviderScheduler,
  PROVIDER_LIMITS,
} from '../../apps/extension/runtime/scheduler.js';
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
describe('bounded provider scheduling', () => {
  it('runs distinct Tasks concurrently but keeps the same Task serial', async () => {
    const scheduler = new ProviderScheduler();
    const blocked = gate();
    const started: string[] = [];
    const signal = new AbortController().signal;
    const first = scheduler.run('a', 'task-a', signal, async () => {
      started.push('a1');
      await blocked.promise;
    });
    const next = scheduler.run('a', 'task-a', signal, () => {
      started.push('a2');
      return Promise.resolve();
    });
    const other = scheduler.run('b', 'task-b', signal, () => {
      started.push('b');
      return Promise.resolve();
    });
    await other;
    expect(started).toEqual(['a1', 'b']);
    blocked.release();
    await Promise.all([first, next]);
    expect(started).toEqual(['a1', 'b', 'a2']);
  });
  it('does not let background work overtake a foreground job of the same task', async () => {
    const scheduler = new ProviderScheduler();
    const gateA = gate();
    const signal = new AbortController().signal;
    const order: string[] = [];
    const first = scheduler.run('a', 'one', signal, () => gateA.promise, true);
    const write = scheduler.run(
      'b',
      'two',
      signal,
      () => {
        order.push('write');
        return Promise.resolve();
      },
      true,
    );
    const read = scheduler.run('b', 'two', signal, () => {
      order.push('read');
      return Promise.resolve();
    });
    await scheduler.run('b', 'three', signal, () => {
      order.push('other');
      return Promise.resolve();
    });
    gateA.release();
    await Promise.all([first, write, read]);
    expect(order).toEqual(['other', 'write', 'read']);
  });

  it('bounds a peer and bypasses its blocked jobs for another peer', async () => {
    const scheduler = new ProviderScheduler();
    const blocked = gate();
    const started: number[] = [];
    const signal = new AbortController().signal;
    const pending = Array.from(
      { length: PROVIDER_LIMITS.outstandingPerPeer },
      (_, index) =>
        scheduler.run('a', `task-${index}`, signal, async () => {
          started.push(index);
          await blocked.promise;
        }),
    );
    await vi.waitFor(() => expect(started).toEqual([0, 1]));
    await expect(
      scheduler.run('a', 'overflow', signal, async () => {}),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    expect(
      await scheduler.run('b', 'other', signal, () =>
        Promise.resolve('responsive'),
      ),
    ).toBe('responsive');
    blocked.release();
    await Promise.all(pending);
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
  it('bounds total admission even when every peer remains under its own cap', async () => {
    const scheduler = new ProviderScheduler();
    const blocked = gate();
    const signal = new AbortController().signal;
    const pending = Array.from(
      { length: PROVIDER_LIMITS.outstanding },
      (_, i) =>
        scheduler.run(
          `peer-${Math.floor(i / 8)}`,
          `task-${i}`,
          signal,
          () => blocked.promise,
        ),
    );
    await expect(
      scheduler.run('another', 'extra', signal, async () => {}),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    blocked.release();
    await Promise.all(pending);
  });
  it('removes cancelled queued jobs without invoking them and frees admission', async () => {
    const scheduler = new ProviderScheduler();
    const blocked = gate();
    const signal = new AbortController().signal;
    const controller = new AbortController();
    const first = scheduler.run('a', 'task', signal, () => blocked.promise);
    const invoked = vi.fn(() => Promise.resolve());
    const queued = scheduler.run('a', 'task', controller.signal, invoked);
    const cancelled = expect(queued).rejects.toMatchObject({
      code: 'REQUEST_CANCELLED',
    });
    controller.abort();
    await cancelled;
    expect(invoked).not.toHaveBeenCalled();
    blocked.release();
    await first;
    await scheduler.run('a', 'task', signal, invoked);
    expect(invoked).toHaveBeenCalledTimes(1);
  });
  it('bounds each Task and releases slots after provider failure', async () => {
    const scheduler = new ProviderScheduler();
    const blocked = gate();
    const signal = new AbortController().signal;
    const pending = Array.from({ length: 4 }, () =>
      scheduler.run('a', 'task', signal, () => blocked.promise),
    );
    await expect(
      scheduler.run('a', 'task', signal, async () => {}),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    blocked.release();
    await Promise.all(pending);
    await expect(
      scheduler.run('a', 'task', signal, () =>
        Promise.reject(new Error('provider failed')),
      ),
    ).rejects.toThrow('provider failed');
    expect(
      await scheduler.run('b', 'task', signal, () => Promise.resolve(42)),
    ).toBe(42);
  });
});

it('gives another waiting peer the next foreground slot', async () => {
  const scheduler = new ProviderScheduler();
  const first = gate();
  const signal = new AbortController().signal;
  const order: string[] = [];
  const block = scheduler.run('a', 'one', signal, () => first.promise, true);
  const ready = (peer: string) =>
    scheduler.run(
      peer,
      peer,
      signal,
      () => {
        order.push(peer);
        return Promise.resolve();
      },
      true,
    );
  const waiting = [ready('a'), ready('b')];
  first.release();
  await Promise.all([block, ...waiting]);
  expect(order).toEqual(['b', 'a']);
});
