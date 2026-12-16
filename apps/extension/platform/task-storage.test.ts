import { afterEach, expect, it, vi } from 'vitest';
import { parse, TaskStoreSchema } from '@agent-tabset/protocol';
import { ChromeRuntimeRepository } from '../runtime/repository.js';

const task = {
  id: crypto.randomUUID(),
  title: 'Persisted task',
  owner: { connectionId: crypto.randomUUID(), client: { type: 'unknown' } },
  state: { status: 'PAUSED', reason: 'GATEWAY_DISCONNECTED' },
  createdAt: 1,
  updatedAt: 2,
};

afterEach(() => vi.unstubAllGlobals());

it('reads and writes v2 task stores without mutating on read', async () => {
  const set = vi.fn(() => Promise.resolve());
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: () => Promise.resolve({ tasks: { version: 2, tasks: [task] } }),
        set,
      },
    },
  });
  const repository = new ChromeRuntimeRepository();
  const tasks = await repository.loadTasks();
  expect(tasks).toEqual([task]);
  expect(set).not.toHaveBeenCalled();
  await repository.saveTasks(tasks);
  expect(set).toHaveBeenCalledWith({ tasks: { version: 2, tasks: [task] } });
});

it('rejects non-v2 task stores and paused tasks missing a reason', () => {
  expect(() => parse(TaskStoreSchema, { version: 1, tasks: [task] })).toThrow();
  expect(() =>
    parse(TaskStoreSchema, {
      version: 2,
      tasks: [{ ...task, state: { status: 'PAUSED' } }],
    }),
  ).toThrow();
});

it('normalizes legacy v1/v2 archived and ownership-review tasks on load while failing closed on corrupt stores', async () => {
  const archived = {
    ...task,
    id: crypto.randomUUID(),
    state: { status: 'ARCHIVED' },
  };
  const legacyPaused = {
    ...task,
    id: crypto.randomUUID(),
    state: { status: 'PAUSED', reason: 'OWNERSHIP_REVIEW_REQUIRED' },
    plan: ['  ', 'Keep this step'],
  };
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: () =>
          Promise.resolve({
            tasks: { version: 2, tasks: [archived, legacyPaused] },
          }),
        set: vi.fn(),
      },
    },
  });
  const repository = new ChromeRuntimeRepository();
  await expect(repository.loadTasks()).resolves.toEqual([
    {
      ...legacyPaused,
      plan: ['Keep this step'],
      state: { status: 'PAUSED', reason: 'GATEWAY_DISCONNECTED' },
    },
  ]);

  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: () => Promise.resolve({ tasks: { version: 3, tasks: [task] } }),
        set: vi.fn(),
      },
    },
  });
  await expect(repository.loadTasks()).rejects.toThrow();
});

it.each([
  [{ state: { status: 'ARCHIVED' } }],
  [{ ...task, state: { status: 'ARCHIVED', unexpected: true } }],
  [task, { ...task, state: { status: 'ARCHIVED' } }],
  [
    {
      ...task,
      state: { status: 'PAUSED', reason: 'OWNERSHIP_REVIEW_REQUIRED' },
    },
  ],
])('rejects malformed legacy records before migration', (...tasks) => {
  vi.stubGlobal('chrome', {
    storage: {
      local: { get: () => Promise.resolve({ tasks: { version: 1, tasks } }) },
    },
  });
  return expect(new ChromeRuntimeRepository().loadTasks()).rejects.toThrow();
});
