import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  createTask,
  createTaskTab,
  detachTaskTab,
  DomainError,
  requireOwnedTab,
  requireTaskOperation,
  requireTaskOwner,
  transitionTask,
} from '../../packages/domain/src/index.js';
import type {
  DomainErrorCode,
  Task,
  TaskCommand,
  TaskState,
  TaskTab,
} from '../../packages/domain/src/index.js';
import {
  parse,
  TaskIdSchema,
  ConnectionIdSchema,
} from '../../packages/protocol/src/index.js';

const taskId = parse(TaskIdSchema, '11111111-1111-4111-8111-111111111111');
const otherTaskId = parse(TaskIdSchema, '22222222-2222-4222-8222-222222222222');
const owner = parse(ConnectionIdSchema, '33333333-3333-4333-8333-333333333333');
const otherOwner = parse(
  ConnectionIdSchema,
  '44444444-4444-4444-8444-444444444444',
);
const created = createTask({
  id: taskId,
  title: 'Research',
  ownerConnectionId: owner,
  at: 10,
});
const running = transitionTask(created, owner, { type: 'start' }, 20);
const paused = transitionTask(
  running,
  owner,
  { type: 'pause', reason: 'USER_CLOSED_WORKSPACE' },
  30,
);
const completed = transitionTask(running, owner, { type: 'complete' }, 30);
const failed = transitionTask(running, owner, { type: 'fail' }, 30);
const states = [created, running, paused, completed, failed];
const commands: readonly TaskCommand[] = [
  { type: 'start' },
  { type: 'pause', reason: 'USER_CLOSED_WORKSPACE' },
  { type: 'resume' },
  { type: 'complete' },
  { type: 'fail' },
];
const allowed: Record<
  TaskState['status'],
  Partial<Record<TaskCommand['type'], TaskState>>
> = {
  CREATED: {
    complete: { status: 'COMPLETED' },
    start: { status: 'RUNNING' },
    fail: { status: 'FAILED', reason: 'RUNTIME_ERROR' },
  },
  RUNNING: {
    pause: { status: 'PAUSED', reason: 'USER_CLOSED_WORKSPACE' },
    complete: { status: 'COMPLETED' },
    fail: { status: 'FAILED', reason: 'RUNTIME_ERROR' },
  },
  PAUSED: {
    complete: { status: 'COMPLETED' },
    resume: { status: 'RUNNING' },
    fail: { status: 'FAILED', reason: 'RUNTIME_ERROR' },
  },
  COMPLETED: { resume: { status: 'RUNNING' } },
  FAILED: {},
};

function expectDomainError(action: () => unknown, code: DomainErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code });
    return;
  }
  expect.fail(`Expected ${code}`);
}

describe('Task creation', () => {
  it('creates stable identity without browser IDs or implicit workspace resources', () => {
    expect(created).toEqual({
      id: taskId,
      title: 'Research',
      ownerConnectionId: owner,
      state: { status: 'CREATED' },
      createdAt: 10,
      updatedAt: 10,
    });
    expectTypeOf(created.id).toEqualTypeOf<typeof taskId>();
    expectTypeOf(created).toEqualTypeOf<Task>();
  });

  it('keeps the optional user-facing description and plan', () => {
    const task = createTask({
      id: taskId,
      title: 'Research',
      description: 'Find the current price.',
      plan: ['Open the site', 'Read the value'],
      ownerConnectionId: owner,
      at: 10,
    });
    expect(task.description).toBe('Find the current price.');
    expect(task.plan).toEqual(['Open the site', 'Read the value']);
  });

  it.each([
    { description: 'x'.repeat(501) },
    { plan: Array.from({ length: 11 }, () => 'step') },
    { plan: ['x'.repeat(201)] },
    { plan: [''] },
  ])('rejects invalid task context %#', (extra) => {
    expectDomainError(
      () =>
        createTask({
          id: taskId,
          title: 'Research',
          ...extra,
          ownerConnectionId: owner,
          at: 10,
        }),
      'INVALID_ARGUMENT',
    );
  });

  it.each(['', '  ', 'x'.repeat(201)])('rejects invalid title %#', (title) => {
    expectDomainError(
      () => createTask({ id: taskId, title, ownerConnectionId: owner, at: 10 }),
      'INVALID_ARGUMENT',
    );
  });

  it.each([-1, NaN, Infinity, 1.2, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid creation timestamp %s',
    (at) => {
      expectDomainError(
        () =>
          createTask({
            id: taskId,
            title: 'Research',
            ownerConnectionId: owner,
            at,
          }),
        'INVALID_ARGUMENT',
      );
    },
  );
});

describe('exhaustive lifecycle transition matrix', () => {
  for (const task of states) {
    for (const command of commands) {
      it(`${task.state.status} + ${command.type}`, () => {
        const snapshot = structuredClone(task);
        Object.freeze(task);
        Object.freeze(task.state);
        const expected = allowed[task.state.status][command.type];
        if (expected) {
          const result = transitionTask(task, owner, command, 40);
          expect(result.state).toEqual(expected);
          expect(result).toEqual({ ...task, state: expected, updatedAt: 40 });
          expect(result).not.toBe(task);
        } else {
          expectDomainError(
            () => transitionTask(task, owner, command, 40),
            'INVALID_TASK_TRANSITION',
          );
        }
        expect(task).toEqual(snapshot);
      });
    }
  }

  it('requires explicit resume after user closes the workspace', () => {
    expectDomainError(
      () => requireTaskOperation(paused, owner, 'open_tab'),
      'TASK_PAUSED',
    );
    expectDomainError(
      () => requireTaskOperation(paused, owner, 'use_tab'),
      'TASK_PAUSED',
    );
    expectDomainError(
      () => transitionTask(paused, owner, { type: 'start' }, 40),
      'INVALID_TASK_TRANSITION',
    );
    const resumed = transitionTask(paused, owner, { type: 'resume' }, 40);
    expect(resumed.state).toEqual({ status: 'RUNNING' });
    expect(requireTaskOperation(resumed, owner, 'open_tab')).toBe(resumed);
  });

  it.each(['USER_REQUESTED', 'GATEWAY_DISCONNECTED'] as const)(
    'preserves pause reason %s',
    (reason) => {
      expect(
        transitionTask(running, owner, { type: 'pause', reason }, 30).state,
      ).toEqual({ status: 'PAUSED', reason });
    },
  );

  it.each([-1, NaN, Infinity, 1.5, 19, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid or regressing update timestamp %s',
    (at) => {
      expectDomainError(
        () => transitionTask(running, owner, { type: 'complete' }, at),
        'INVALID_ARGUMENT',
      );
    },
  );

  it('permits same-millisecond transitions', () => {
    expect(
      transitionTask(running, owner, { type: 'complete' }, running.updatedAt)
        .updatedAt,
    ).toBe(running.updatedAt);
  });

  it.each(states)(
    'rejects another connection in state $state.status',
    (task) => {
      expectDomainError(
        () => transitionTask(task, otherOwner, { type: 'fail' }, 40),
        'TASK_NOT_OWNED',
      );
    },
  );

  it('rejects transitions for missing Tasks', () => {
    expectDomainError(
      () => transitionTask(undefined, owner, { type: 'start' }, 40),
      'TASK_NOT_FOUND',
    );
  });
});

describe('Task authorization', () => {
  const errors: Record<TaskState['status'], DomainErrorCode | undefined> = {
    CREATED: 'TASK_NOT_RUNNING',
    RUNNING: undefined,
    PAUSED: 'TASK_PAUSED',
    COMPLETED: 'TASK_COMPLETED',
    FAILED: 'TASK_FAILED',
  };
  for (const task of states) {
    it(`authorizes only permitted operations in ${task.state.status}`, () => {
      expect(requireTaskOperation(task, owner, 'inspect')).toBe(task);
      for (const operation of ['open_tab', 'use_tab'] as const) {
        const code =
          task.state.status === 'CREATED' && operation === 'open_tab'
            ? undefined
            : errors[task.state.status];
        if (code)
          expectDomainError(
            () => requireTaskOperation(task, owner, operation),
            code,
          );
        else expect(requireTaskOperation(task, owner, operation)).toBe(task);
      }
    });

    it(`checks ownership before revealing lifecycle in ${task.state.status}`, () => {
      for (const operation of ['inspect', 'open_tab', 'use_tab'] as const) {
        expectDomainError(
          () => requireTaskOperation(task, otherOwner, operation),
          'TASK_NOT_OWNED',
        );
      }
    });
  }

  it('rejects missing Tasks and preserves valid owned records', () => {
    expectDomainError(
      () => requireTaskOwner(undefined, owner),
      'TASK_NOT_FOUND',
    );
    expect(requireTaskOwner(created, owner)).toBe(created);
  });
});

describe('TaskTab ownership', () => {
  const tab = createTaskTab(running, owner, 7, 20);
  const otherTask = createTask({
    id: otherTaskId,
    title: 'Other',
    ownerConnectionId: owner,
    at: 10,
  });
  const otherTab = createTaskTab(otherTask, owner, 8, 20);

  it('creates transient membership for the first tab without starting the Task implicitly', () => {
    expect(createTaskTab(created, owner, 0, 10)).toEqual({
      taskId,
      tabId: 0,
      attachedAt: 10,
      membership: 'attached',
    });
    expect(created.state).toEqual({ status: 'CREATED' });
    expectTypeOf(tab).toEqualTypeOf<TaskTab>();
  });

  it('returns the authoritative owned tab record to act on', () => {
    expect(requireOwnedTab(running, owner, tab)).toBe(tab);
  });

  it('rejects a tab owned by another Task, including one owned by the same connection', () => {
    expectDomainError(
      () => requireOwnedTab(running, owner, otherTab),
      'TAB_NOT_OWNED',
    );
  });

  it('checks connection and Task state before tab lookup results', () => {
    expectDomainError(
      () => requireOwnedTab(running, otherOwner, tab),
      'TASK_NOT_OWNED',
    );
    expectDomainError(
      () => requireOwnedTab(paused, otherOwner, undefined),
      'TASK_NOT_OWNED',
    );
    expectDomainError(
      () => requireOwnedTab(paused, owner, undefined),
      'TASK_PAUSED',
    );
    expectDomainError(
      () => requireOwnedTab(undefined, owner, tab),
      'TASK_NOT_FOUND',
    );
    expectDomainError(
      () => requireOwnedTab(running, owner, undefined),
      'TAB_NOT_FOUND',
    );
  });

  it('revokes access on detach without mutating or forcing the tab back', () => {
    Object.freeze(tab);
    const detached = detachTaskTab(tab);
    expect(detached).toEqual({ ...tab, membership: 'detached' });
    expect(tab.membership).toBe('attached');
    expectDomainError(
      () => requireOwnedTab(running, owner, detached),
      'TAB_NOT_OWNED',
    );
    expect(detachTaskTab(detached)).toEqual(detached);
  });

  it.each([-1, NaN, Infinity, 1.2, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid tab ID %s',
    (tabId) => {
      expectDomainError(
        () => createTaskTab(running, owner, tabId, 20),
        'INVALID_ARGUMENT',
      );
    },
  );

  it.each([-1, NaN, Infinity, 1.2, 19])(
    'rejects invalid attachment timestamp %s',
    (at) => {
      expectDomainError(
        () => createTaskTab(running, owner, 7, at),
        'INVALID_ARGUMENT',
      );
    },
  );

  it('cannot add tab membership to paused/terminal Tasks or through a foreign connection', () => {
    expectDomainError(
      () => createTaskTab(running, otherOwner, 7, 20),
      'TASK_NOT_OWNED',
    );
    expectDomainError(() => createTaskTab(paused, owner, 7, 40), 'TASK_PAUSED');
    expectDomainError(
      () => createTaskTab(completed, owner, 7, 40),
      'TASK_COMPLETED',
    );
    expectDomainError(() => createTaskTab(failed, owner, 7, 40), 'TASK_FAILED');
  });
});

describe('paused workspace management', () => {
  it('permits explicit user resource management while still blocking tool execution', () => {
    expect(requireTaskOperation(paused, owner, 'manage_tab')).toBe(paused);
    const member = createTaskTab(paused, owner, 7, 40, 'manage_tab');
    expect(requireOwnedTab(paused, owner, member, 'manage_tab')).toBe(member);
    expectDomainError(
      () => requireOwnedTab(paused, owner, member),
      'TASK_PAUSED',
    );
    expectDomainError(
      () => requireOwnedTab(paused, otherOwner, member, 'manage_tab'),
      'TASK_NOT_OWNED',
    );
    expectDomainError(
      () => requireTaskOperation(completed, owner, 'manage_tab'),
      'TASK_COMPLETED',
    );
  });
});
